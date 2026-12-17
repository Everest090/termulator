import { readFileSync } from 'node:fs'
import { join } from 'node:path'

function readStatFields(procRoot: string, pid: number): string[] | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const end = raw.lastIndexOf(')')
    if (end < 0) return null
    return raw.slice(end + 2).trim().split(' ')
  } catch {
    return null
  }
}

export function readProcessParentPid(procRoot: string, pid: number): number | null {
  const fields = readStatFields(procRoot, pid)
  if (!fields) return null
  const ppid = Number(fields[1])
  return Number.isFinite(ppid) ? ppid : null
}

/** True for the session leader that owns the sandbox controlling terminal. */
export function isSessionLeader(procRoot: string, pid: number): boolean {
  const fields = readStatFields(procRoot, pid)
  if (!fields) return false
  const session = Number(fields[3])
  const tty = Number(fields[4])
  return (
    Number.isFinite(session) &&
    session === pid &&
    Number.isFinite(tty) &&
    tty !== 0
  )
}

/** Linux process start time from /proc/<pid>/stat, or null when it is not readable. */
export function readProcessStartTime(procRoot: string, pid: number): string | null {
  const value = readStatFields(procRoot, pid)?.[19]
  return value && /^\d+$/.test(value) ? value : null
}

/**
 * Checks that a process ID still names a living process in this sandbox's
 * process tree. The parent chain is read fresh from /proc, so a reused host
 * PID does not pass as a sandbox process.
 */
export function processBelongsToSandbox(
  rootPid: number,
  pid: number,
  procRoot = '/proc',
  rootStartTime: string | null = null,
): boolean {
  if (
    !Number.isInteger(rootPid) ||
    !Number.isInteger(pid) ||
    rootPid <= 0 ||
    pid <= 0
  ) {
    return false
  }
  if (
    rootStartTime !== null &&
    readProcessStartTime(procRoot, rootPid) !== rootStartTime
  ) {
    return false
  }
  let current = pid
  const seen = new Set<number>()
  while (current !== rootPid) {
    if (seen.has(current)) return false
    seen.add(current)
    const parent = readProcessParentPid(procRoot, current)
    if (parent === null || parent <= 1) return false
    current = parent
  }
  return readProcessParentPid(procRoot, rootPid) !== null
}
