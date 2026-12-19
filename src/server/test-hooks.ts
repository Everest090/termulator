import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Test-only environment hooks. Keep all of them here and out of runtime code. */

export function testSandboxCpuSeconds(): number {
  const value = process.env.TERMINAL_TEST_SANDBOX_CPU_SECONDS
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

export function testQuotaOptions(): {
  writeFile?: (path: string, data: string) => void
  mkdir?: (path: string) => void
} {
  let failMemory = process.env.TERMINAL_TEST_SANDBOX_MEMORY_CGROUP_FAIL_ONCE === '1'
  let failCpu = process.env.TERMINAL_TEST_SANDBOX_CPU_CGROUP_FAIL_ONCE === '1'
  const conflictManager =
    process.env.TERMINAL_TEST_SANDBOX_CGROUP_MANAGER_EEXIST === '1'
  const options: {
    writeFile?: (path: string, data: string) => void
    mkdir?: (path: string) => void
  } = {}
  if (failMemory || failCpu) {
    options.writeFile = (path, data) => {
      if (failMemory && path.endsWith('memory.oom.group')) {
        failMemory = false
        throw new Error('Test memory quota failure')
      }
      if (failCpu && path.endsWith('cpu.max')) {
        failCpu = false
        throw new Error('Test CPU quota failure')
      }
      writeFileSync(path, data)
    }
  }
  if (conflictManager) {
    options.mkdir = (path) => {
      // Simulate another server creating the shared manager folder first.
      mkdirSync(path)
      writeFileSync(join(path, 'cgroup.controllers'), 'cpu memory pids\n')
      writeFileSync(join(path, 'cgroup.subtree_control'), '\n')
      const error = new Error('already exists') as NodeJS.ErrnoException
      error.code = 'EEXIST'
      throw error
    }
  }
  return options
}

export function testFailSandboxAfterQuota(): boolean {
  return process.env.TERMINAL_TEST_SANDBOX_FAIL_AFTER_QUOTA === '1'
}

export function testRequireSandboxCgroup(): boolean {
  return process.env.TERMINAL_TEST_REQUIRE_SANDBOX_CGROUP === '1'
}

function pauseUntilAborted(
  enabled: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (!enabled || !signal || signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

export function testPauseSandboxAfterQuota(
  signal?: AbortSignal,
): Promise<void> {
  return pauseUntilAborted(
    process.env.TERMINAL_TEST_SANDBOX_PAUSE_AFTER_QUOTA === '1',
    signal,
  )
}

export function testPauseSandboxAfterAttach(
  signal?: AbortSignal,
): Promise<void> {
  return pauseUntilAborted(
    process.env.TERMINAL_TEST_SANDBOX_PAUSE_AFTER_ATTACH === '1',
    signal,
  )
}

/**
 * Skips managed startup E2B reclamation and the template check only when both
 * NODE_ENV=test and TERMINAL_TEST_SKIP_E2B_RESET=1 are set. This is for tests
 * with a fake key; a deployment cannot bypass startup checks with the flag.
 */
export function testSkipE2BReset(): boolean {
  return (
    process.env.NODE_ENV === 'test' &&
    process.env.TERMINAL_TEST_SKIP_E2B_RESET === '1'
  )
}

/** Warning logged whenever the test-only E2B startup skip is active. */
export const TEST_SKIP_E2B_RESET_WARNING =
  'WARNING: TERMINAL_TEST_SKIP_E2B_RESET=1 skipped the managed startup E2B sandbox reclamation and template check because NODE_ENV=test. Never set this flag in a deployment.'

/** Pauses graceful shutdown in tests so readiness can be checked during a drain. */
export function testPauseShutdownMs(): number {
  if (process.env.NODE_ENV !== 'test') return 0
  const raw = process.env.TERMINAL_TEST_PAUSE_SHUTDOWN_MS?.trim() ?? ''
  if (!/^\d+$/.test(raw)) return 0
  const parsed = Number(raw)
  return Number.isSafeInteger(parsed) && parsed <= 10_000 ? parsed : 0
}

/** Throws inside a request for the configured pathname, for error fallback tests. */
export function testThrowOnRequest(pathname: string): void {
  const target = process.env.TERMINAL_TEST_THROW_REQUEST_PATH?.trim()
  if (target && target === pathname) {
    throw new Error('Test request failure')
  }
}
