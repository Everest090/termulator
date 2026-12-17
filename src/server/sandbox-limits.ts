/** Resource limits for one local sandbox. */
export const SANDBOX_MAX_PROCESSES = 64
export const SANDBOX_MAX_ENTRIES = 20_000
/** Total sandbox memory cap: cgroup v2 memory.max when usable, else a host watchdog plus an RLIMIT_AS cap per process. */
export const SANDBOX_MAX_MEMORY_BYTES = 512 * 1024 * 1024
/** How often the host checks total memory when the memory cgroup is not usable. */
export const SANDBOX_MEMORY_WATCHDOG_INTERVAL_MS = 50
export const SANDBOX_MAX_DISK_BYTES = 256 * 1024 * 1024

export type SandboxLimitKind = 'process' | 'memory' | 'disk'

export const SANDBOX_LIMIT_MESSAGES: Record<SandboxLimitKind, string> = {
  process: 'This session reached its process limit and was stopped.',
  memory: 'This session reached its memory limit and was stopped.',
  disk: 'This session reached its disk limit and was stopped.',
}
