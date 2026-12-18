import { closeSync, readFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'
import { getSystemErrorName } from 'node:util'
import { dlopen, FFIType, read } from 'bun:ffi'

const SYS_PIDFD_SEND_SIGNAL = 424
const SYS_PIDFD_OPEN = 434
const ESRCH = 3

type Syscall = (
  number: number,
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
) => number

type Libc = {
  syscall: Syscall
  errno(): number
}

export type PidfdHost = {
  platform?: string
  arch?: string
  openLib?: typeof dlopen
}

let libcHandle: ReturnType<typeof dlopen> | null = null
let defaultPidfdOps: SandboxPidfdOps | null | undefined
const reportedPidfdIssues = new Set<string>()

function reportPidfdIssue(reason: string): void {
  if (reportedPidfdIssues.has(reason)) return
  reportedPidfdIssues.add(reason)
  console.warn(`Sandbox watchdog kills are skipped: ${reason}.`)
}

function errnoLabel(errno: number): string {
  try {
    return getSystemErrorName(-errno)
  } catch {
    return `errno ${errno}`
  }
}

function loadLibc(host: PidfdHost): { calls: Libc | null; error: string | null } {
  const platform = host.platform ?? process.platform
  const targetArch = host.arch ?? process.arch
  if (platform !== 'linux') {
    return {
      calls: null,
      error: `pidfd is only available on Linux (host is ${platform})`,
    }
  }
  if (targetArch !== 'x64' && targetArch !== 'arm64') {
    return {
      calls: null,
      error: `pidfd syscall numbers are not known for ${targetArch}`,
    }
  }
  const arch = targetArch === 'x64' ? 'x86_64' : 'aarch64'
  const errors: string[] = []
  const openLib = host.openLib ?? dlopen
  for (const name of [
    'libc.so.6',
    `libc.musl-${arch}.so.1`,
    `ld-musl-${arch}.so.1`,
    'libc.so',
  ]) {
    try {
      const lib = openLib(name, {
        syscall: {
          args: [
            FFIType.i64,
            FFIType.i64,
            FFIType.i64,
            FFIType.i64,
            FFIType.i64,
            FFIType.i64,
          ],
          returns: FFIType.i64,
        },
        __errno_location: { args: [], returns: FFIType.ptr },
      })
      // Keep the library handle alive for the process lifetime.
      libcHandle = lib
      const raw = lib.symbols.syscall
      const errnoLocation = lib.symbols.__errno_location
      return {
        calls: {
          syscall: (number, a, b, c, d, e) => Number(raw(number, a, b, c, d, e)),
          errno: () => {
            const ptr = errnoLocation()
            return ptr === null ? 0 : read.i32(ptr)
          },
        },
        error: null,
      }
    } catch (error) {
      errors.push(
        `${name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return {
    calls: null,
    error: `could not load libc (${errors.join('; ')})`,
  }
}

function signalNumber(
  signal: NodeJS.Signals | number | undefined,
): number | null {
  if (signal === undefined) return constants.signals.SIGKILL
  if (typeof signal === 'number') {
    return Number.isInteger(signal) && signal > 0 ? signal : null
  }
  const value = constants.signals[signal]
  return typeof value === 'number' ? value : null
}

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

export type SandboxPidfdOps = {
  open(pid: number): number | null
  /** Reason for the last failed open, when available. */
  openError?(): string | null
  signal(fd: number, signal: number): boolean
  /** Reason for the last failed signal, when available. */
  signalError?(): string | null
  close(fd: number): void
}

export function createNativePidfdOps(host: PidfdHost = {}): SandboxPidfdOps | null {
  const { calls, error } = loadLibc(host)
  if (!calls) {
    reportPidfdIssue(error ?? 'pidfd support is unavailable')
    return null
  }
  let lastOpenError: string | null = null
  let lastSignalError: string | null = null
  return {
    open(pid) {
      lastOpenError = null
      const fd = calls.syscall(SYS_PIDFD_OPEN, pid, 0, 0, 0, 0)
      if (Number.isInteger(fd) && fd >= 0) return fd
      const errno = calls.errno()
      if (errno !== ESRCH) {
        lastOpenError = `pidfd_open failed with ${errnoLabel(errno)}`
      }
      return null
    },
    openError: () => lastOpenError,
    signal(fd, signal) {
      lastSignalError = null
      if (calls.syscall(SYS_PIDFD_SEND_SIGNAL, fd, signal, 0, 0, 0) === 0) {
        return true
      }
      const errno = calls.errno()
      if (errno !== ESRCH) {
        lastSignalError = `pidfd_send_signal failed with ${errnoLabel(errno)}`
      }
      return false
    },
    signalError: () => lastSignalError,
    close(fd) {
      try {
        closeSync(fd)
      } catch {}
    },
  }
}

function nativePidfdOps(): SandboxPidfdOps | null {
  if (defaultPidfdOps === undefined) {
    defaultPidfdOps = createNativePidfdOps()
  }
  return defaultPidfdOps
}

/**
 * Sends a signal to a process only if it belongs to this sandbox. It opens a
 * pidfd before reading /proc. The pidfd stays bound to the original process if
 * the PID is reused, so the signal cannot reach a new process that took the
 * same PID. If pidfd is unavailable, it leaves the process alone.
 */
export function killSandboxProcess(options: {
  rootPid: number
  pid: number
  procRoot?: string
  rootStartTime?: string | null
  signal?: NodeJS.Signals | number
  /** Test override for pidfd calls. */
  pidfd?: SandboxPidfdOps
  /** Runs after the membership check and before the signal. Test hook. */
  beforeSignal?: () => void
}): boolean {
  const pidfd = options.pidfd ?? nativePidfdOps()
  if (!pidfd) return false
  const signal = signalNumber(options.signal)
  if (signal === null) return false
  const {
    rootPid,
    pid,
    procRoot = '/proc',
    rootStartTime = null,
  } = options
  if (!Number.isInteger(pid) || pid <= 0) return false
  const fd = pidfd.open(pid)
  if (fd === null || !Number.isInteger(fd) || fd < 0) {
    const reason = pidfd.openError?.()
    if (
      reason &&
      processBelongsToSandbox(rootPid, pid, procRoot, rootStartTime)
    ) {
      reportPidfdIssue(reason)
    }
    return false
  }
  try {
    if (!processBelongsToSandbox(rootPid, pid, procRoot, rootStartTime)) {
      return false
    }
    options.beforeSignal?.()
    if (pidfd.signal(fd, signal)) return true
    const reason = pidfd.signalError?.()
    if (
      reason &&
      processBelongsToSandbox(rootPid, pid, procRoot, rootStartTime)
    ) {
      reportPidfdIssue(reason)
    }
    return false
  } finally {
    pidfd.close(fd)
  }
}

export type SandboxProcessKill = (
  pid: number,
  signal?: NodeJS.Signals | number,
) => boolean

/**
 * Returns a kill function that first checks sandbox membership. A test kill
 * override runs after that check. The default uses a pidfd opened before the
 * check, so a PID reuse between the check and the signal is safe.
 */
export function createSandboxProcessKiller(options: {
  rootPid: number
  procRoot?: string
  rootStartTime?: string | null
  /** Test override for the kill call. */
  kill?: (pid: number, signal?: NodeJS.Signals | number) => unknown
}): SandboxProcessKill {
  const { rootPid, procRoot = '/proc', rootStartTime = null, kill } = options
  if (kill) {
    return (pid, signal) => {
      if (!processBelongsToSandbox(rootPid, pid, procRoot, rootStartTime)) {
        return false
      }
      try {
        kill(pid, signal)
        return true
      } catch {
        return false
      }
    }
  }
  return (pid, signal) => {
    try {
      return killSandboxProcess({ rootPid, pid, procRoot, rootStartTime, signal })
    } catch {
      return false
    }
  }
}
