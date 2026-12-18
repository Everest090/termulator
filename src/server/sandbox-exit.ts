import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SandboxLimitKind } from './sandbox-limits'

const SIGXFSZ = 25

export type SandboxExitFlags = {
  /** Signal that killed the login shell, or 0 when it exited normally. */
  signal: number
  /** True when the login shell exited with status 2 and a fork probe failed. */
  processLimit: boolean
  /** True when a small write to the sandbox writable disk failed with ENOSPC. */
  diskFull: boolean
}

export function readSandboxExitFlags(
  instanceDir: string,
): SandboxExitFlags | null {
  try {
    const raw = JSON.parse(
      readFileSync(join(instanceDir, 'limit-flags'), 'utf8'),
    ) as unknown
    if (!raw || typeof raw !== 'object') return null
    const data = raw as Record<string, unknown>
    return {
      signal: typeof data.signal === 'number' ? data.signal : 0,
      processLimit: data.processLimit === true,
      diskFull: data.diskFull === true,
    }
  } catch {
    return null
  }
}

/**
 * True when a sandbox cgroup's memory.events shows a kernel OOM group kill.
 * The sandbox sets memory.oom.group=1, so this means the OOM stopped the whole
 * session. A single-process oom_kill can come from an earlier worker kill and
 * stays in memory.events after a later user kill.
 */
export function readCgroupOomKilled(cgroupPath: string): boolean {
  try {
    const raw = readFileSync(join(cgroupPath, 'memory.events'), 'utf8')
    return /^oom_group_kill\s+[1-9]\d*\s*$/m.test(raw)
  } catch {
    return false
  }
}

export function classifySandboxExit(options: {
  code: number
  flags: SandboxExitFlags | null
  memoryStop: boolean
  oomKilled: boolean
  explicitStop: boolean
}): SandboxLimitKind | null {
  if (options.explicitStop) return null
  const { code, flags, memoryStop, oomKilled } = options
  if (flags?.signal === SIGXFSZ) return 'disk'
  if (code === 137 && (oomKilled || memoryStop)) return 'memory'
  if (code === 2 && flags?.processLimit) return 'process'
  if (code !== 0 && flags?.diskFull) return 'disk'
  return null
}
