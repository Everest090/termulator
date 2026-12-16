import { E2BSandboxRuntime } from './e2b-runtime'
import { LocalContainerRuntime } from './local-runtime'

export type ContainerStartOptions = {
  sessionId: string
  workspaceId: string
  cols: number
  rows: number
  /** Sandbox lifetime in milliseconds, when the backend supports a limit. */
  timeoutMs?: number
  /** Called for each chunk of terminal output. */
  onData: (data: Uint8Array) => void
  /** Called once when the sandbox stops. */
  onExit: (code: number) => void
}

export type ContainerStopResult =
  | { ok: true }
  | { ok: false; message: string }

export type ContainerSession = {
  /**
   * Local home folder for uploads and downloads, or null when the backend
   * does not use a local path.
   */
  readonly homeDir: string | null
  write(data: string): void
  resize(cols: number, rows: number): void
  /**
   * Stops the sandbox and saves the workspace files when the backend supports
   * saved files. Safe to call more than once; every call returns the same
   * result.
   */
  stop(): Promise<ContainerStopResult>
}

export interface ContainerRuntime {
  readonly name: string
  readonly notReadyMessage: string
  /**
   * True when stop() saves workspace files. False for backends that have no
   * workspace storage yet. Defaults to true when omitted.
   */
  readonly savesWorkspace?: boolean
  /** True when the runtime can start a sandbox now. */
  ready(): boolean
  /** Starts a sandbox with its input, output and resize handlers attached. */
  start(options: ContainerStartOptions): Promise<ContainerSession>
  /** Saves and removes sandboxes left by an earlier server run. */
  reset(): Promise<void>
  /** Home folder for a saved workspace download, or null when unavailable. */
  savedHomeDir(workspaceId: string): string | null
}

/**
 * Picks the sandbox backend. Local development uses the local namespace
 * runtime. Hosted mode uses the managed E2B sandbox API, which needs an
 * account sign-in key in E2B_API_KEY.
 */
export function createContainerRuntime(
  name = process.env.CONTAINER_RUNTIME || 'local',
): ContainerRuntime {
  if (name === 'local') return new LocalContainerRuntime()
  if (name === 'managed' || name === 'e2b') return new E2BSandboxRuntime()
  throw new Error(
    `Unknown CONTAINER_RUNTIME "${name}". Use "local" or "managed".`,
  )
}
