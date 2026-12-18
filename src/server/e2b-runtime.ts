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
  E2B_CONTROL_TIMEOUT_MS,
  E2B_STARTUP_HEADROOM_MS,
  E2B_STOP_HEADROOM_SLACK_MS,
  E2B_STOP_SAVE_TIMEOUT_MS,
} from './timeouts'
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
/** Every E2B sandbox created by this app carries this metadata tag. */
export const E2B_APP_TAG = 'coding-terminal'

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
  setTimeout(timeoutMs: number): Promise<void>
  kill(): Promise<boolean>
}

export type ManagedSandboxCreateOptions = {
  apiKey: string
  template?: string
  timeoutMs: number
  idempotencyKey: string
  allowInternetAccess: false
  network: { allowPublicTraffic: false }
  metadata: Record<string, string>
}

export type ManagedSandboxFactory = (
  options: ManagedSandboxCreateOptions,
) => Promise<ManagedSandbox>

export type ManagedSandboxSummary = {
  sandboxId: string
  metadata?: Record<string, string>
}

export type ManagedSandboxLister = (
  apiKey: string,
  metadata: Record<string, string>,
) => Promise<ManagedSandboxSummary[]>

export type ManagedSandboxKiller = (
  apiKey: string,
  sandboxId: string,
) => Promise<boolean>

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

async function listE2BSandboxes(
  apiKey: string,
  metadata: Record<string, string>,
): Promise<ManagedSandboxSummary[]> {
  const { Sandbox } = await import('e2b')
  const paginator = Sandbox.list({
    apiKey,
    limit: 100,
    query: { metadata, state: ['running', 'paused'] },
    requestTimeoutMs: E2B_CONTROL_TIMEOUT_MS,
  })
  const found: ManagedSandboxSummary[] = []
  while (paginator.hasNext) {
    const items = await paginator.nextItems({
      apiKey,
      requestTimeoutMs: E2B_CONTROL_TIMEOUT_MS,
    })
    for (const item of items) {
      found.push({ sandboxId: item.sandboxId, metadata: item.metadata })
    }
  }
  return found
}

async function killE2BSandboxById(
  apiKey: string,
  sandboxId: string,
): Promise<boolean> {
  const { Sandbox } = await import('e2b')
  return Sandbox.kill(sandboxId, {
    apiKey,
    requestTimeoutMs: E2B_CONTROL_TIMEOUT_MS,
  })
}

type BoundedOutcome<T> =
  | { status: 'done'; value: T }
  | { status: 'timeout' }
  | { status: 'error'; error: unknown }

async function boundedOutcome<T>(
  task: () => Promise<T>,
  timeoutMs: number,
): Promise<BoundedOutcome<T>> {
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const attempt = Promise.resolve()
      .then(task)
      .then(
        (value): BoundedOutcome<T> => ({ status: 'done', value }),
        (error): BoundedOutcome<T> => ({ status: 'error', error }),
      )
    return await Promise.race([
      attempt,
      new Promise<BoundedOutcome<T>>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timeout' }), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

async function bounded<T>(
  task: () => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  const outcome = await boundedOutcome(task, timeoutMs)
  return outcome.status === 'done' ? outcome.value : fallback
}

function killSandbox(sandbox: ManagedSandbox, timeoutMs: number): Promise<boolean> {
  return bounded<boolean>(
    () => sandbox.kill().then(Boolean),
    timeoutMs,
    false,
  )
}

function stopPty(
  sandbox: ManagedSandbox,
  pid: number,
  timeoutMs: number,
): Promise<void> {
  return bounded<void>(
    () => sandbox.pty.kill(pid).then(() => undefined),
    timeoutMs,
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export type E2BSandboxRuntimeOptions = {
  apiKey?: string
  template?: string
  createSandbox?: ManagedSandboxFactory
  listSandboxes?: ManagedSandboxLister
  killSandboxById?: ManagedSandboxKiller
  workspacesDir?: string
  /** Maximum time to wait for a workspace save while stopping. */
  stopSaveTimeoutMs?: number
  /** Maximum time for one E2B PTY stop or sandbox kill request. */
  controlTimeoutMs?: number
}

/**
 * Hosted runtime backed by the E2B managed sandbox API. It needs an E2B
 * account sign-in key in E2B_API_KEY. Every sandbox starts with no internet
 * access and no public traffic, and runs an interactive PTY as root in /root.
 * Live files are transferred with the sandbox files API, and /root snapshots
 * are kept in the server workspace store between sessions.
 *
 * Each sandbox is tagged with app=coding-terminal metadata. reset() lists and
 * kills those tagged sandboxes so a crash or failed create cannot leave
 * untracked sandboxes running.
 */
export class E2BSandboxRuntime implements ContainerRuntime {
  readonly name = 'managed'
  readonly savesWorkspace = true
  readonly notReadyMessage =
    'Managed sandboxes need sign-in. Set E2B_API_KEY on the server, then reload.'

  private readonly apiKey: string
  private readonly template: string | undefined
  private readonly createSandbox: ManagedSandboxFactory
  private readonly listSandboxes: ManagedSandboxLister
  private readonly killSandboxById: ManagedSandboxKiller
  private readonly workspacesDir: string | undefined
  private readonly stopSaveTimeoutMs: number
  private readonly controlTimeoutMs: number
  private readonly unreclaimedCreates = new Map<
    string,
    { sessionId: string; workspaceId: string }
  >()

  constructor(options: E2BSandboxRuntimeOptions = {}) {
    const apiKey = options.apiKey ?? process.env.E2B_API_KEY ?? ''
    this.apiKey = apiKey.trim()
    const template = options.template ?? process.env.E2B_TEMPLATE ?? ''
    this.template = template.trim() || undefined
    this.createSandbox = options.createSandbox ?? createE2BSandbox
    this.listSandboxes = options.listSandboxes ?? listE2BSandboxes
    this.killSandboxById = options.killSandboxById ?? killE2BSandboxById
    this.workspacesDir = options.workspacesDir
    this.stopSaveTimeoutMs = options.stopSaveTimeoutMs ?? E2B_STOP_SAVE_TIMEOUT_MS
    this.controlTimeoutMs = options.controlTimeoutMs ?? E2B_CONTROL_TIMEOUT_MS
  }

  ready(): boolean {
    return this.apiKey.length > 0
  }

  private stopHeadroomMs(): number {
    return (
      this.controlTimeoutMs + this.stopSaveTimeoutMs + E2B_STOP_HEADROOM_SLACK_MS
    )
  }

  private creationIdempotencyKey(sessionId: string): string {
    const safeSessionId = sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '-')
    return `coding-terminal-${safeSessionId}-${crypto.randomUUID()}`
  }

  private async reclaimSandboxes(metadata: Record<string, string>): Promise<void> {
    const listed = await this.listSandboxes(this.apiKey, metadata)
    const seen = new Set<string>()
    const targets: ManagedSandboxSummary[] = []
    for (const item of listed) {
      const sandboxId = item?.sandboxId
      if (typeof sandboxId !== 'string' || sandboxId.length === 0) continue
      if (item.metadata?.app !== E2B_APP_TAG) continue
      if (seen.has(sandboxId)) continue
      seen.add(sandboxId)
      targets.push(item)
    }
    const failures: string[] = []
    await Promise.all(
      targets.map(async (target) => {
        const outcome = await boundedOutcome(
          () => this.killSandboxById(this.apiKey, target.sandboxId),
          this.controlTimeoutMs,
        )
        if (outcome.status === 'timeout') {
          failures.push(`${target.sandboxId} (timed out)`)
        } else if (outcome.status === 'error') {
          failures.push(`${target.sandboxId} (${errorMessage(outcome.error)})`)
        }
      }),
    )
    if (failures.length > 0) {
      throw new Error(
        `Could not reclaim ${failures.length} E2B sandbox(es): ${failures.join('; ')}`,
      )
    }
  }

  private async cleanupFailedCreate(
    sessionId: string,
    workspaceId: string,
  ): Promise<void> {
    const outcome = await boundedOutcome(
      () => this.reclaimSandboxes({ app: E2B_APP_TAG, sessionId }),
      this.controlTimeoutMs,
    )
    if (outcome.status !== 'done') {
      this.unreclaimedCreates.set(sessionId, { sessionId, workspaceId })
      const reason =
        outcome.status === 'timeout' ? 'timed out' : errorMessage(outcome.error)
      console.warn(
        `Could not reclaim an E2B sandbox for failed session ${sessionId}: ${reason}. The next start for this session or workspace will retry before creating a new sandbox.`,
      )
    }
  }

  private pendingReclaims(
    sessionId: string,
    workspaceId: string,
  ): { sessionId: string; workspaceId: string }[] {
    return [...this.unreclaimedCreates.values()].filter(
      (entry) => entry.sessionId === sessionId || entry.workspaceId === workspaceId,
    )
  }

  private async reclaimPendingCreates(
    pending: { sessionId: string; workspaceId: string }[],
  ): Promise<void> {
    for (const entry of pending) {
      const outcome = await boundedOutcome(
        () => this.reclaimSandboxes({ app: E2B_APP_TAG, sessionId: entry.sessionId }),
        this.controlTimeoutMs,
      )
      if (outcome.status === 'timeout') {
        throw new Error(
          'Could not reclaim a previous E2B sandbox for this session: timed out',
        )
      }
      if (outcome.status === 'error') throw outcome.error
      this.unreclaimedCreates.delete(entry.sessionId)
    }
  }

  async reset(): Promise<void> {
    if (!this.ready()) return
    await this.reclaimSandboxes({ app: E2B_APP_TAG })
    this.unreclaimedCreates.clear()
  }

  savedHomeDir(workspaceId: string): string | null {
    return savedWorkspaceRoot(workspaceId, this.workspacesDir)
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    if (!this.ready()) throw new Error('E2B_API_KEY is not set')

    const { sessionId, workspaceId, cols, rows, timeoutMs, onData, onExit, signal } = options
    throwIfAborted(signal)
    const pendingReclaims = this.pendingReclaims(sessionId, workspaceId)
    if (pendingReclaims.length > 0) {
      await abortable(this.reclaimPendingCreates(pendingReclaims), signal)
      throwIfAborted(signal)
    }
    const stopHeadroomMs = this.stopHeadroomMs()
    const createPromise = this.createSandbox({
      apiKey: this.apiKey,
      template: this.template,
      timeoutMs: timeoutMs + E2B_STARTUP_HEADROOM_MS + stopHeadroomMs,
      idempotencyKey: this.creationIdempotencyKey(sessionId),
      allowInternetAccess: false,
      network: { allowPublicTraffic: false },
      metadata: {
        app: E2B_APP_TAG,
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
      } else {
        // A failed create can still leave a tagged sandbox when the response
        // was lost. Reclaim any sandbox tagged for this session.
        await this.cleanupFailedCreate(sessionId, workspaceId)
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
      await killSandbox(sandbox, this.controlTimeoutMs)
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
      // Create carried startup headroom. Now that setup is done, reset the
      // timeout from this point so the sandbox outlives the advertised expiry
      // by enough time to stop the PTY and save the final workspace.
      await abortable(sandbox.setTimeout(timeoutMs + stopHeadroomMs), signal)
      throwIfAborted(signal)
    } catch (error) {
      await killSandbox(sandbox, this.controlTimeoutMs)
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
            await stopPty(sandbox, handle.pid, this.controlTimeoutMs)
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
            if (!(await killSandbox(sandbox, this.controlTimeoutMs))) {
              return { ok: false, message: STOP_FAILED }
            }
            if (!saved.ok) return { ok: false, message: saved.message }
            return { ok: true }
          },
          this.workspacesDir,
        )
          .catch(async (): Promise<ContainerStopResult> => {
            // Without the workspace lock the files cannot be saved, but the
            // sandbox still must stop so it does not stay alive.
            await stopPty(sandbox, handle.pid, this.controlTimeoutMs)
            return (await killSandbox(sandbox, this.controlTimeoutMs))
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
