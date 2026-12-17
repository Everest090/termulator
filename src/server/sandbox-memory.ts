import {
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import {
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MEMORY_WATCHDOG_INTERVAL_MS,
} from './sandbox-limits'
import {
  isSessionLeader,
  processBelongsToSandbox,
  readProcessParentPid,
  readProcessStartTime,
} from './sandbox-process'

export type ProcessMemory = {
  pid: number
  /** Resident memory used by this process, in bytes. */
  rssBytes: number
}

export type ProcessTreeMemory = {
  pids: number[]
  /** Resident memory for the tree, in bytes. */
  rssBytes: number
  processes: ProcessMemory[]
}

export type StatfsResult = {
  blocks: number | bigint
  bfree: number | bigint
  bsize: number | bigint
}

export type SandboxMemoryStatfs = (path: string) => StatfsResult

export type SandboxMemoryWatchOptions = {
  pid: number
  /** Instance folder that contains this sandbox's writable tmpfs mounts. */
  instanceDir?: string
  /** Total cap for process RSS plus sandbox tmpfs use. */
  maxBytes?: number
  /** Overrides for tests. */
  intervalMs?: number
  procRoot?: string
  statfs?: SandboxMemoryStatfs
  kill?: (pid: number, signal?: NodeJS.Signals | number) => unknown
  /**
   * Called after the watchdog kills a process to bring memory under the cap.
   * stopsSandbox is true when the kill can end the sandbox, such as a kill of
   * the session leader or one of its parent launchers.
   */
  onKill?: (pid: number, stopsSandbox: boolean) => void
}

export type SandboxMemoryWatch = {
  stop(): void
}

type ProcStatus = {
  ppid: number
  rssBytes: number
}

function readProcStatus(procRoot: string, pid: number): ProcStatus | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'status'), 'utf8')
    const ppidMatch = raw.match(/^PPid:\s+(\d+)\s*$/m)
    if (!ppidMatch) return null
    const ppid = Number(ppidMatch[1])
    const rssMatch = raw.match(/^VmRSS:\s+(\d+)\s+kB\s*$/m)
    const rssBytes = rssMatch ? Number(rssMatch[1]) * 1024 : 0
    if (!Number.isFinite(ppid) || !Number.isFinite(rssBytes)) return null
    return { ppid, rssBytes }
  } catch {
    return null
  }
}

/** Sums resident memory for a process and every living descendant on the host. */
export function readProcessTreeMemory(
  rootPid: number,
  procRoot = '/proc',
): ProcessTreeMemory | null {
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return null
  }
  const stats = new Map<number, ProcStatus>()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const status = readProcStatus(procRoot, pid)
    if (status) stats.set(pid, status)
  }
  if (!stats.has(rootPid)) return null

  const children = new Map<number, number[]>()
  for (const [pid, status] of stats) {
    if (pid === status.ppid) continue
    const list = children.get(status.ppid)
    if (list) list.push(pid)
    else children.set(status.ppid, [pid])
  }

  const pids: number[] = []
  const processes: ProcessMemory[] = []
  let totalBytes = 0
  const seen = new Set<number>()
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    const status = stats.get(pid)
    if (!status) continue
    pids.push(pid)
    totalBytes += status.rssBytes
    processes.push({ pid, rssBytes: status.rssBytes })
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return { pids, rssBytes: totalBytes, processes }
}

function unescapeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, code: string) =>
    String.fromCharCode(Number.parseInt(code, 8)),
  )
}

/**
 * Measures the tmpfs mounts created for one sandbox by reading its mount
 * namespace through /proc. The outer launcher still has the host root, so the
 * tmpfs mount points under the instance folder resolve through its root link.
 */
export function readSandboxTmpfsBytes(
  rootPid: number,
  instanceDir: string,
  options: { procRoot?: string; statfs?: SandboxMemoryStatfs } = {},
): number {
  const procRoot = options.procRoot ?? '/proc'
  const statfs = options.statfs ?? ((path: string) => statfsSync(path))
  let base: string
  try {
    base = realpathSync(instanceDir)
  } catch {
    base = resolve(instanceDir)
  }
  let raw: string
  try {
    raw = readFileSync(join(procRoot, String(rootPid), 'mountinfo'), 'utf8')
  } catch {
    return 0
  }
  let total = 0
  const devices = new Set<string>()
  for (const line of raw.split('\n')) {
    if (!line) continue
    const fields = line.split(' ')
    const separator = fields.indexOf('-')
    if (separator < 0 || fields.length <= separator + 1) continue
    if (fields[separator + 1] !== 'tmpfs') continue
    const device = fields[2]
    const mountPoint = unescapeMountPath(fields[4] ?? '')
    if (!device || !mountPoint || devices.has(device)) continue
    if (mountPoint !== base && !mountPoint.startsWith(`${base}${sep}`)) continue
    devices.add(device)
    const target = `${procRoot}/${rootPid}/root${mountPoint}`
    try {
      const stats = statfs(target)
      const blocks = Number(stats.blocks)
      const free = Number(stats.bfree)
      const size = Number(stats.bsize)
      const used = (blocks - free) * size
      if (Number.isFinite(used) && used > 0) total += used
    } catch {}
  }
  return total
}

function criticalSandboxPids(
  pids: number[],
  procRoot: string,
  rootPid: number,
): Set<number> {
  const critical = new Set<number>([rootPid])
  for (const pid of pids) {
    if (!isSessionLeader(procRoot, pid)) continue
    let current: number | null = pid
    const seen = new Set<number>()
    while (current !== null && current > 1 && !seen.has(current)) {
      seen.add(current)
      critical.add(current)
      if (current === rootPid) break
      current = readProcessParentPid(procRoot, current)
    }
  }
  return critical
}

/**
 * Watches a local sandbox's total memory when it has no usable memory cgroup.
 * It sums host RSS for the process tree and the used bytes of the sandbox
 * tmpfs mounts. When the total passes the cap, it kills the largest processes
 * until the total fits again; if tmpfs alone passes the cap, it kills all
 * sandbox processes so the sandbox stops.
 */
export function startSandboxMemoryWatch(
  options: SandboxMemoryWatchOptions,
): SandboxMemoryWatch {
  const intervalMs = Math.max(
    10,
    options.intervalMs ?? SANDBOX_MEMORY_WATCHDOG_INTERVAL_MS,
  )
  const maxBytes = Math.max(1, options.maxBytes ?? SANDBOX_MAX_MEMORY_BYTES)
  const procRoot = options.procRoot ?? '/proc'
  const statfs = options.statfs ?? ((path: string) => statfsSync(path))
  const kill =
    options.kill ??
    ((pid: number, signal?: NodeJS.Signals | number) => {
      process.kill(pid, signal)
    })
  const rootStartTime = readProcessStartTime(procRoot, options.pid)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimer()
  }

  const schedule = () => {
    if (stopped) return
    timer = setTimeout(tick, intervalMs)
    timer.unref?.()
  }

  const tick = () => {
    timer = null
    if (stopped) return
    try {
      const tree = readProcessTreeMemory(options.pid, procRoot)
      if (!tree) {
        schedule()
        return
      }
      const tmpfsBytes = options.instanceDir
        ? readSandboxTmpfsBytes(options.pid, options.instanceDir, {
            procRoot,
            statfs,
          })
        : 0
      const totalBytes = tree.rssBytes + tmpfsBytes
      if (totalBytes > maxBytes) {
        let remaining = totalBytes
        const critical = criticalSandboxPids(tree.pids, procRoot, options.pid)
        const processes = [...tree.processes].sort(
          (a, b) => b.rssBytes - a.rssBytes,
        )
        for (const proc of processes) {
          if (remaining <= maxBytes) break
          if (
            !processBelongsToSandbox(
              options.pid,
              proc.pid,
              procRoot,
              rootStartTime,
            )
          ) {
            continue
          }
          try {
            kill(proc.pid, 'SIGKILL')
            remaining -= proc.rssBytes
            options.onKill?.(proc.pid, critical.has(proc.pid))
          } catch {}
        }
      }
      schedule()
    } catch {
      schedule()
    }
  }

  schedule()
  return { stop }
}
