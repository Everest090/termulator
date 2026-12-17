/** Resource limits for one local sandbox. */
export const SANDBOX_MAX_PROCESSES = 64
export const SANDBOX_MAX_ENTRIES = 20_000
/** Total sandbox memory cap: cgroup v2 memory.max when usable, else a host watchdog plus an RLIMIT_AS cap per process. */
export const SANDBOX_MAX_MEMORY_BYTES = 512 * 1024 * 1024
/** How often the host checks total memory when the memory cgroup is not usable. */
export const SANDBOX_MEMORY_WATCHDOG_INTERVAL_MS = 50
export const SANDBOX_MAX_DISK_BYTES = 256 * 1024 * 1024

/** Test-only override for the total CPU time cap. */
function parseTestSandboxCpuSeconds(value: string | undefined): number {
  const trimmed = value?.trim() ?? ''
  if (!trimmed) return 60
  const parsed = Number(trimmed)
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(
      'TERMINAL_TEST_SANDBOX_CPU_SECONDS must be a positive whole number.',
    )
  }
  return parsed
}

/** Total CPU time one local sandbox may use, in seconds. */
export const SANDBOX_MAX_CPU_SECONDS = parseTestSandboxCpuSeconds(
  process.env.TERMINAL_TEST_SANDBOX_CPU_SECONDS,
)
/** Total CPU bandwidth cap for one sandbox: one CPU core (100% of one CPU). */
export const SANDBOX_MAX_CPU_PERCENT = 100
export const SANDBOX_CPU_PERIOD_US = 100_000
/** One full CPU period of quota is one CPU core. */
export const SANDBOX_CPU_QUOTA_US = SANDBOX_CPU_PERIOD_US
/** How often the host checks CPU use when the CPU cgroup is not usable. */
export const SANDBOX_CPU_WATCHDOG_INTERVAL_MS = 50
/** How much CPU time the fallback may burst before it kills over-limit processes. */
export const SANDBOX_CPU_FALLBACK_BURST_MS = 100

export type SandboxLimitKind = 'process' | 'memory' | 'cpu' | 'disk'

export const SANDBOX_LIMIT_MESSAGES: Record<SandboxLimitKind, string> = {
  process: 'This session reached its process limit and was stopped.',
  memory: 'This session reached its memory limit and was stopped.',
  cpu: 'This session reached its CPU limit and was stopped.',
  disk: 'This session reached its disk limit and was stopped.',
}
