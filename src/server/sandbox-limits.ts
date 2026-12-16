import { MAX_SESSIONS } from './session-config'

/** Resource limits for one local sandbox. */
export const SANDBOX_MAX_PROCESSES = 64
export const SANDBOX_MAX_ENTRIES = 20_000
export const SANDBOX_MAX_MEMORY_BYTES = 512 * 1024 * 1024
export const SANDBOX_MAX_DISK_BYTES = 256 * 1024 * 1024
export const SANDBOX_MONITOR_INTERVAL_MS = 100
export const SANDBOX_DISK_CHECK_INTERVAL_MS = 250

/**
 * Shared RLIMIT_NPROC ceiling for sandbox shells. Linux counts this limit for
 * the server user across all sandboxes, so it stays above the sum of all
 * per-sandbox limits plus room for the server. A per-sandbox monitor stops a
 * sandbox that passes its own limit well below this ceiling.
 */
export const SANDBOX_SHARED_PROCESS_CEILING = Math.max(
  256,
  MAX_SESSIONS * SANDBOX_MAX_PROCESSES + 256,
)

export type SandboxLimitKind = 'process' | 'memory' | 'disk'

export const SANDBOX_LIMIT_MESSAGES: Record<SandboxLimitKind, string> = {
  process: 'This session reached its process limit and was stopped.',
  memory: 'This session reached its memory limit and was stopped.',
  disk: 'This session reached its disk limit and was stopped.',
}
