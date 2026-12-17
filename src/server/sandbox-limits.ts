/** Resource limits for one local sandbox. */
export const SANDBOX_MAX_PROCESSES = 64
export const SANDBOX_MAX_ENTRIES = 20_000
/** Total sandbox memory cap when cgroup v2 is usable, else an RLIMIT_AS cap per process. */
export const SANDBOX_MAX_MEMORY_BYTES = 512 * 1024 * 1024
export const SANDBOX_MAX_DISK_BYTES = 256 * 1024 * 1024

export type SandboxLimitKind = 'process' | 'memory' | 'disk'

export const SANDBOX_LIMIT_MESSAGES: Record<SandboxLimitKind, string> = {
  process: 'This session reached its process limit and was stopped.',
  memory: 'This session reached its memory limit and was stopped.',
  disk: 'This session reached its disk limit and was stopped.',
}
