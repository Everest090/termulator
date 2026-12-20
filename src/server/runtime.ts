import type { SandboxQuotaMode } from '../shared/types'
import type { ZipResult } from './archive'
import { E2BSandboxRuntime } from './e2b-runtime'
import { LocalContainerRuntime } from './local-runtime'
import type { SandboxLimitKind } from './sandbox-limits'
import type { UploadResult } from './upload'
import type { WorkspaceUsage } from './workspace'

export type { SandboxLimitKind }

export type ContainerStartOptions = {
  sessionId: string
  workspaceId: string
  cols: number
  rows: number
  /** Sandbox lifetime in milliseconds, when the backend supports a limit. */
  timeoutMs: number
  /** Called for each chunk of terminal output. */
  onData: (data: Uint8Array) => void
  /** Called once when the sandbox stops. */
  onExit: (code: number) => void
  /** Called when a per-sandbox resource limit stops the sandbox. */
  onLimit?: (kind: SandboxLimitKind) => void
  /** Aborts an in-progress start and removes any sandbox it created. */
  signal?: AbortSignal
}

export function abortError(): Error {
  const error = new Error('Sandbox start aborted')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

/** Waits for a promise, but rejects as soon as the signal aborts. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

export type ContainerStopResult =
  | { ok: true }
  | { ok: false; message: string }

export type ContainerWorkspace = {
  upload(req: Request): Promise<UploadResult>
  zip(): Promise<ZipResult>
  usage(): Promise<WorkspaceUsage | null>
  /** Removes all files and folders in the live workspace home. */
  clear?(): Promise<boolean>
}

export type ContainerSession = {
  /**
   * Local home folder for uploads and downloads, or null when the backend
   * does not use a local path.
   */
  readonly homeDir: string | null
  /** Memory quota mode that this sandbox actually uses. */
  readonly sandboxMemoryQuota: SandboxQuotaMode
  /** CPU quota mode that this sandbox actually uses. */
  readonly sandboxCpuQuota: SandboxQuotaMode
  /** File operations for a live sandbox that has no local home path. */
  readonly workspace?: ContainerWorkspace
  /** Local upload hook that coordinates with the shell exit snapshot. */
  upload?(req: Request): Promise<UploadResult>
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
  /** True when stop() saves workspace files in the workspace store. */
  readonly savesWorkspace: boolean
  /** True when the runtime can start a sandbox now. */
  ready(): boolean
  /** Starts a sandbox with its input, output and resize handlers attached. */
  start(options: ContainerStartOptions): Promise<ContainerSession>
  /** Cleans up sandboxes left by an earlier server run. */
  reset(): Promise<void>
  /**
   * Optional early check that proves the backend can start a sandbox.
   * Throws a clear error when the check fails.
   */
  preflight?(): Promise<void>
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
