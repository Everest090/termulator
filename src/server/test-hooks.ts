import { writeFileSync } from 'node:fs'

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
} {
  let failMemory = process.env.TERMINAL_TEST_SANDBOX_MEMORY_CGROUP_FAIL_ONCE === '1'
  let failCpu = process.env.TERMINAL_TEST_SANDBOX_CPU_CGROUP_FAIL_ONCE === '1'
  if (!failMemory && !failCpu) return {}
  return {
    writeFile(path, data) {
      if (failMemory && path.endsWith('memory.oom.group')) {
        failMemory = false
        throw new Error('Test memory quota failure')
      }
      if (failCpu && path.endsWith('cpu.max')) {
        failCpu = false
        throw new Error('Test CPU quota failure')
      }
      writeFileSync(path, data)
    },
  }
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
