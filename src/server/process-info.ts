import { readFileSync } from 'node:fs'

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Process start time from /proc/<pid>/stat. Together with the PID it tells
 * apart a live process from an unrelated process that later got the same PID.
 */
export function processStartTime(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const fields = stat.slice(close + 2).trim().split(/\s+/)
    // Field 3 is state after the command name; field 22 is starttime.
    return fields[19] ?? null
  } catch {
    return null
  }
}
