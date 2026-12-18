import {
  createManagedWorkspace,
  restoreSandboxWorkspace,
  saveSandboxWorkspace,
} from './managed-workspace'
import {
  abortable,
  throwIfAborted,
  type ContainerRuntime,
  type ContainerSession,
  type ContainerStartOptions,
  type ContainerStopResult,
} from './runtime'
import {
  pruneWorkspaces,
  savedWorkspaceRoot,
  WORKSPACE_SAVE_FAILED,
  type SaveResult,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'

const STOP_FAILED =
  'The managed sandbox could not be stopped cleanly. It will end at its time limit.'
const MAX_QUEUED_INPUT_BYTES = 64 * 1024
const SANDBOX_CONTROL_TIMEOUT_MS = 1000
const STOP_SAVE_TIMEOUT_MS = 30_000

export type ManagedSandboxPtyHandle = {
  readonly pid: number
  wait(): Promise<{ exitCode?: number }>
}

export type ManagedSandboxEntry = {
  name: string
  type?: string
  size?: number
  mode?: number
  path?: string
  symlinkTarget?: string
}

export type ManagedSandboxFiles = {
  list(path: string, opts?: { user?: string }): Promise<ManagedSandboxEntry[]>
  read(
    path: string,
    opts?: { format?: 'bytes'; user?: string },
  ): Promise<Uint8Array | ArrayBuffer | string>
  write(
    path: string,
    data: Uint8Array | string,
    opts?: { user?: string },
  ): Promise<unknown>
  makeDir(path: string, opts?: { user?: string }): Promise<unknown>
  rename(oldPath: string, newPath: string, opts?: { user?: string }): Promise<unknown>
  remove(path: string, opts?: { user?: string }): Promise<unknown>
  getInfo?(path: string, opts?: { user?: string }): Promise<ManagedSandboxEntry>
}

export type ManagedSandboxCommands = {
  run(
    cmd: string,
    opts?: {
      user?: string
      cwd?: string
      shell?: readonly string[]
      timeoutMs?: number
    },
  ): Promise<{ exitCode?: number; stdout?: string }>
}

export type ManagedSandbox = {
  readonly pty: {
    create(options: {
      cols: number
      rows: number
      onData: (data: Uint8Array) => void | Promise<void>
      timeoutMs?: number
      cwd?: string
      user?: string
    }): Promise<ManagedSandboxPtyHandle>
    sendInput(pid: number, data: Uint8Array): Promise<void>
    resize(pid: number, size: { cols: number; rows: number }): Promise<void>
    kill(pid: number): Promise<boolean>
  }
  readonly files?: ManagedSandboxFiles
  readonly commands?: ManagedSandboxCommands
  kill(): Promise<boolean>
}

export type ManagedSandboxCreateOptions = {
  apiKey: string
  template?: string
  timeoutMs: number
  allowInternetAccess: false
  network: { allowPublicTraffic: false }
  metadata: Record<string, string>
}

export type ManagedSandboxFactory = (
  options: ManagedSandboxCreateOptions,
) => Promise<ManagedSandbox>

async function createE2BSandbox(
  options: ManagedSandboxCreateOptions,
): Promise<ManagedSandbox> {
  const { Sandbox } = await import('e2b')
  const { template, ...createOptions } = options
  const sandbox = template
    ? await Sandbox.create(template, createOptions)
    : await Sandbox.create(createOptions)
  return sandbox as unknown as ManagedSandbox
}

async function bounded<T>(
  task: () => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const attempt = Promise.resolve()
      .then(task)
      .catch(() => fallback)
    return await Promise.race([
      attempt,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

function killSandbox(sandbox: ManagedSandbox): Promise<boolean> {
  return bounded<boolean>(
    () => sandbox.kill().then(Boolean),
    SANDBOX_CONTROL_TIMEOUT_MS,
    false,
  )
}

function stopPty(sandbox: ManagedSandbox, pid: number): Promise<void> {
  return bounded<void>(
    () => sandbox.pty.kill(pid).then(() => undefined),
    SANDBOX_CONTROL_TIMEOUT_MS,
    undefined,
  )
}

function exitCodeFromError(error: unknown): number {
  if (error && typeof error === 'object') {
    const code = (error as { exitCode?: unknown }).exitCode
    if (typeof code === 'number' && Number.isFinite(code)) return code
  }
  return 1
}

export type E2BSandboxRuntimeOptions = {
  apiKey?: string
  template?: string
  createSandbox?: ManagedSandboxFactory
  workspacesDir?: string
  /** Maximum time to wait for a workspace save while stopping. */
  stopSaveTimeoutMs?: number
}

/**
 * Hosted runtime backed by the E2B managed sandbox API. It needs an E2B
 * account sign-in key in E2B_API_KEY. Every sandbox starts with no internet
 * access and no public traffic, and runs an interactive PTY as root in /root.
 * Live files are transferred with the sandbox files API, and /root snapshots
 * are kept in the server workspace store between sessions.
 */
export class E2BSandboxRuntime implements ContainerRuntime {
  readonly name = 'managed'
  readonly savesWorkspace = true
  readonly notReadyMessage =
    'Managed sandboxes need sign-in. Set E2B_API_KEY on the server, then reload.'

  private readonly apiKey: string
  private readonly template: string | undefined
  private readonly createSandbox: ManagedSandboxFactory
  private readonly workspacesDir: string | undefined
  private readonly stopSaveTimeoutMs: number

  constructor(options: E2BSandboxRuntimeOptions = {}) {
    const apiKey = options.apiKey ?? process.env.E2B_API_KEY ?? ''
    this.apiKey = apiKey.trim()
    const template = options.template ?? process.env.E2B_TEMPLATE ?? ''
    this.template = template.trim() || undefined
    this.createSandbox = options.createSandbox ?? createE2BSandbox
    this.workspacesDir = options.workspacesDir
    this.stopSaveTimeoutMs = options.stopSaveTimeoutMs ?? STOP_SAVE_TIMEOUT_MS
  }

  ready(): boolean {
    return this.apiKey.length > 0
  }

  async reset(): Promise<void> {
    // Managed sandboxes end at their time limit. Saved snapshots stay in the
    // local workspace store and are pruned by the server cleanup job.
  }

  savedHomeDir(workspaceId: string): string | null {
    return savedWorkspaceRoot(workspaceId, this.workspacesDir)
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    if (!this.ready()) throw new Error('E2B_API_KEY is not set')

    const { sessionId, workspaceId, cols, rows, timeoutMs, onData, onExit, signal } = options
    throwIfAborted(signal)
    const createPromise = this.createSandbox({
      apiKey: this.apiKey,
      template: this.template,
      timeoutMs,
      allowInternetAccess: false,
      network: { allowPublicTraffic: false },
      metadata: {
        app: 'coding-terminal',
        sessionId,
        workspaceId,
      },
    })
    let sandbox: ManagedSandbox
    try {
      sandbox = await abortable(createPromise, signal)
    } catch (error) {
      if (signal?.aborted) {
        // Kill a sandbox that finishes creating after the start was cancelled.
        void createPromise.then((late) => late.kill().catch(() => {})).catch(() => {})
      }
      throw error
    }

    try {
      throwIfAborted(signal)
      if (!sandbox.files) throw new Error('Managed sandbox file access is not available')
      await withWorkspaceLock(
        workspaceId,
        async () => {
          throwIfAborted(signal)
          if (!savedWorkspaceRoot(workspaceId, this.workspacesDir)) return
          await restoreSandboxWorkspace(sandbox, workspaceId, this.workspacesDir, signal)
          throwIfAborted(signal)
        },
        this.workspacesDir,
        signal,
      )
      throwIfAborted(signal)
    } catch (error) {
      await killSandbox(sandbox)
      throw error
    }

    let stopping = false
    let handle: ManagedSandboxPtyHandle
    try {
      throwIfAborted(signal)
      handle = await abortable(
        sandbox.pty.create({
          cols,
          rows,
          cwd: '/root',
          user: 'root',
          // 0 disables the PTY timeout; the sandbox lifetime limits the session.
          timeoutMs: 0,
          onData: (data) => {
            if (!stopping) onData(data)
          },
        }),
        signal,
      )
      throwIfAborted(signal)
    } catch (error) {
      await killSandbox(sandbox)
      throw error
    }

    let exitReported = false
    const reportExit = (code: number) => {
      if (exitReported) return
      exitReported = true
      onExit(code)
    }
    void handle.wait().then(
      (result) =>
        reportExit(typeof result?.exitCode === 'number' ? result.exitCode : 0),
      (error) => reportExit(exitCodeFromError(error)),
    )

    let stopPromise: Promise<ContainerStopResult> | null = null
    const workspace = createManagedWorkspace(sandbox, workspaceId, this.workspacesDir)
    const textEncoder = new TextEncoder()
    // E2B's streaming input buffers in Bun until close, so send each write as
    // a direct request and chain them to keep input in order. Bound the queued
    // bytes so a fast client cannot grow memory while requests are in flight.
    let inputQueue: Promise<void> = Promise.resolve()
    let queuedInputBytes = 0

    const session: ContainerSession = {
      homeDir: null,
      sandboxMemoryQuota: 'managed',
      sandboxCpuQuota: 'managed',
      workspace,
      write(data: string) {
        if (stopping || data.length === 0) return
        const bytes = textEncoder.encode(data)
        if (queuedInputBytes + bytes.byteLength > MAX_QUEUED_INPUT_BYTES) return
        queuedInputBytes += bytes.byteLength
        inputQueue = inputQueue
          .then(async () => {
            if (stopping) return
            await sandbox.pty.sendInput(handle.pid, bytes).catch(() => {})
          })
          .finally(() => {
            queuedInputBytes -= bytes.byteLength
          })
      },
      resize(nextCols: number, nextRows: number) {
        if (stopping) return
        void sandbox.pty
          .resize(handle.pid, { cols: nextCols, rows: nextRows })
          .catch(() => {})
      },
      stop: () => {
        if (stopPromise) return stopPromise
        stopping = true
        stopPromise = withWorkspaceLock<ContainerStopResult>(
          workspaceId,
          async () => {
            await stopPty(sandbox, handle.pid)
            let saved: SaveResult
            const saveAbort = new AbortController()
            const saveTimer = setTimeout(() => saveAbort.abort(), this.stopSaveTimeoutMs)
            try {
              saved = await saveSandboxWorkspace(
                sandbox,
                workspaceId,
                this.workspacesDir,
                saveAbort.signal,
              )
            } catch {
              saved = { ok: false, message: WORKSPACE_SAVE_FAILED }
            } finally {
              clearTimeout(saveTimer)
            }
            if (!(await killSandbox(sandbox))) return { ok: false, message: STOP_FAILED }
            if (!saved.ok) return { ok: false, message: saved.message }
            return { ok: true }
          },
          this.workspacesDir,
        )
          .catch(async (): Promise<ContainerStopResult> => {
            // Without the workspace lock the files cannot be saved, but the
            // sandbox still must stop so it does not stay alive.
            await stopPty(sandbox, handle.pid)
            return (await killSandbox(sandbox))
              ? { ok: false, message: WORKSPACE_SAVE_FAILED }
              : { ok: false, message: STOP_FAILED }
          })
          .then(async (result) => {
            // Prune after the workspace lock is free so pruning cannot wait on a
            // lock that this stop holds.
            try {
              await pruneWorkspaces(this.workspacesDir)
            } catch {}
            return result
          })
        return stopPromise
      },
    }
    return session
  }
}
