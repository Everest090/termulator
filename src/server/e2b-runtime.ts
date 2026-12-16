import type {
  ContainerRuntime,
  ContainerSession,
  ContainerStartOptions,
  ContainerStopResult,
} from './runtime'

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
const encoder = new TextEncoder()

export type ManagedSandboxPtyHandle = {
  readonly pid: number
  wait(): Promise<{ exitCode?: number }>
}

export type ManagedSandbox = {
  readonly sandboxId: string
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
  const createOptions = {
    apiKey: options.apiKey,
    timeoutMs: options.timeoutMs,
    allowInternetAccess: false as const,
    network: { allowPublicTraffic: false as const },
    metadata: options.metadata,
  }
  const sandbox = options.template
    ? await Sandbox.create(options.template, createOptions)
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
}

/**
 * Hosted runtime backed by the E2B managed sandbox API. It needs an E2B
 * account sign-in key in E2B_API_KEY. Every sandbox starts with no internet
 * access and no public traffic, and runs an interactive PTY as root in /root.
 * Saved workspaces and file transfers are not connected to this backend yet.
 */
export class E2BSandboxRuntime implements ContainerRuntime {
  readonly name = 'managed'
  readonly savesWorkspace = false
  readonly notReadyMessage =
    'Managed sandboxes need sign-in. Set E2B_API_KEY on the server, then reload.'

  private readonly apiKey: string
  private readonly template: string | undefined
  private readonly createSandbox: ManagedSandboxFactory

  constructor(options: E2BSandboxRuntimeOptions = {}) {
    const apiKey = options.apiKey ?? process.env.E2B_API_KEY ?? ''
    this.apiKey = apiKey.trim()
    const template = options.template ?? process.env.E2B_TEMPLATE ?? ''
    this.template = template.trim() || undefined
    this.createSandbox = options.createSandbox ?? createE2BSandbox
  }

  ready(): boolean {
    return this.apiKey.length > 0
  }

  async reset(): Promise<void> {
    // Managed sandboxes end at their time limit. The server keeps no local
    // files for them, so there is nothing to clean up on startup.
  }

  savedHomeDir(_workspaceId: string): string | null {
    return null
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    if (!this.ready()) throw new Error('E2B_API_KEY is not set')

    const { sessionId, workspaceId, cols, rows, onData, onExit } = options
    const sandbox = await this.createSandbox({
      apiKey: this.apiKey,
      template: this.template,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      allowInternetAccess: false,
      network: { allowPublicTraffic: false },
      metadata: {
        app: 'coding-terminal',
        sessionId,
        workspaceId,
      },
    })

    let stopping = false
    let handle: ManagedSandboxPtyHandle
    try {
      handle = await sandbox.pty.create({
        cols,
        rows,
        cwd: '/root',
        user: 'root',
        timeoutMs: 0,
        onData: (data) => {
          if (!stopping) onData(data)
        },
      })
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

    // Send input one chunk at a time so keystrokes arrive in order.
    let inputQueue: Promise<void> = Promise.resolve()
    let stopPromise: Promise<ContainerStopResult> | null = null

    return {
      homeDir: null,
      write(data: string) {
        if (stopping || data.length === 0) return
        const bytes = encoder.encode(data)
        inputQueue = inputQueue
          .then(() => sandbox.pty.sendInput(handle.pid, bytes))
          .catch(() => {})
      },
      resize(nextCols: number, nextRows: number) {
        if (stopping) return
        void sandbox.pty
          .resize(handle.pid, { cols: nextCols, rows: nextRows })
          .catch(() => {})
      },
      stop: () => {
        if (stopPromise) return stopPromise
        stopPromise = (async () => {
          stopping = true
          try {
            await sandbox.pty.kill(handle.pid)
          } catch {}
          try {
            await sandbox.kill()
          } catch {
            return {
              ok: false,
              message:
                'The managed sandbox could not be stopped cleanly. It will end at its time limit.',
            }
          }
          return { ok: true }
        })()
        return stopPromise
      },
    }
  }
}
