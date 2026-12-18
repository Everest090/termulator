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
import { pruneWorkspaces, savedWorkspaceRoot } from './workspace'
import { withWorkspaceLock } from './workspace-lock'

const STOP_FAILED =
  'The managed sandbox could not be stopped cleanly. It will end at its time limit.'

export type ManagedSandboxPtyHandle = {
  readonly pid: number
  wait(): Promise<{ exitCode?: number }>
}

export type ManagedSandboxInputHandle = {
  send(data: string | Uint8Array): Promise<void>
  close(): Promise<void>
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
    streamInput(pid: number, opts?: { timeoutMs?: number }): ManagedSandboxInputHandle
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

  constructor(options: E2BSandboxRuntimeOptions = {}) {
    const apiKey = options.apiKey ?? process.env.E2B_API_KEY ?? ''
    this.apiKey = apiKey.trim()
    const template = options.template ?? process.env.E2B_TEMPLATE ?? ''
    this.template = template.trim() || undefined
    this.createSandbox = options.createSandbox ?? createE2BSandbox
    this.workspacesDir = options.workspacesDir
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
      await withWorkspaceLock(
        workspaceId,
        async () => {
          throwIfAborted(signal)
          if (!savedWorkspaceRoot(workspaceId, this.workspacesDir)) return
          if (!sandbox.files) throw new Error('Managed sandbox file access is not available')
          await restoreSandboxWorkspace(sandbox, workspaceId, this.workspacesDir)
          throwIfAborted(signal)
        },
        this.workspacesDir,
        signal,
      )
      throwIfAborted(signal)
    } catch (error) {
      await sandbox.kill().catch(() => {})
      throw error
    }

    let stopping = false
    let handle: ManagedSandboxPtyHandle
    let input: ManagedSandboxInputHandle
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
      // The input stream has its own 60 second default timeout. Keep it open
      // for the whole session, just like the PTY itself.
      input = sandbox.pty.streamInput(handle.pid, { timeoutMs: 0 })
      throwIfAborted(signal)
    } catch (error) {
      await sandbox.kill().catch(() => {})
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
    const workspace = sandbox.files
      ? createManagedWorkspace(sandbox, workspaceId, this.workspacesDir)
      : undefined

    const session: ContainerSession = {
      homeDir: null,
      sandboxMemoryQuota: 'managed',
      sandboxCpuQuota: 'managed',
      ...(workspace ? { workspace } : {}),
      write(data: string) {
        if (stopping || data.length === 0) return
        void input.send(data).catch(() => {})
      },
      resize(nextCols: number, nextRows: number) {
        if (stopping) return
        void sandbox.pty
          .resize(handle.pid, { cols: nextCols, rows: nextRows })
          .catch(() => {})
      },
      stop: () => {
        if (stopPromise) return stopPromise
        stopPromise = withWorkspaceLock<ContainerStopResult>(
          workspaceId,
          async () => {
            stopping = true
            void input.close().catch(() => {})
            try {
              await sandbox.pty.kill(handle.pid)
            } catch {}
            let saved: { ok: true } | { ok: false; message: string } | null = null
            if (sandbox.files) {
              saved = await saveSandboxWorkspace(
                sandbox,
                workspaceId,
                this.workspacesDir,
              )
            }
            try {
              if (!(await sandbox.kill())) return { ok: false, message: STOP_FAILED }
            } catch {
              return { ok: false, message: STOP_FAILED }
            }
            if (saved && !saved.ok) return { ok: false, message: saved.message }
            return { ok: true }
          },
          this.workspacesDir,
        ).then(async (result) => {
          // Prune after the workspace lock is free so pruning cannot wait on a
          // lock that this stop holds.
          await pruneWorkspaces(this.workspacesDir)
          return result
        })
        return stopPromise
      },
    }
    return session
  }
}
