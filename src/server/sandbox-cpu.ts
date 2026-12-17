import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SANDBOX_CPU_FALLBACK_BURST_MS,
  SANDBOX_CPU_WATCHDOG_INTERVAL_MS,
  SANDBOX_MAX_CPU_SECONDS,
} from './sandbox-limits'
import { processBelongsToSandbox, readProcessStartTime } from './sandbox-process'

/** Linux /proc stat reports CPU time in USER_HZ, which is 100 on Linux. */
const PROC_TICKS_PER_SECOND = 100

export type ProcessCpu = {
  pid: number
  /** CPU time used by this process itself, in milliseconds. */
  cpuMs: number
}

export type ProcessTreeCpu = {
  pids: number[]
  /** Total CPU time for the tree, including waited child time, in ms. */
  cpuMs: number
  processes: ProcessCpu[]
}

export type SandboxCpuWatchOptions = {
  pid: number
  /** Use cpu.stat from this cgroup when it is present and readable. */
  cgroupPath?: string | null
  /** Call once when the sandbox passes its total CPU time cap. */
  onExceeded: () => void
  /** Overrides for tests. */
  intervalMs?: number
  maxCpuMs?: number
  burstCpuMs?: number
  procRoot?: string
  kill?: (pid: number, signal?: NodeJS.Signals | number) => unknown
  /** Runs before each sandbox membership check in the kill loop. Test hook. */
  beforeKill?: () => void
}

export type SandboxCpuWatch = {
  stop(): void
}

/** Reads total CPU time used by one cgroup, in milliseconds. */
export function readCgroupCpuUsageMs(path: string): number | null {
  try {
    const stat = readFileSync(join(path, 'cpu.stat'), 'utf8')
    const match = stat.match(/^usage_usec\s+(\d+)\s*$/m)
    if (!match) return null
    const usec = Number(match[1])
    return Number.isFinite(usec) ? usec / 1000 : null
  } catch {
    return null
  }
}

type ProcStat = {
  ppid: number
  selfTicks: number
  ticks: number
}

function readProcStat(procRoot: string, pid: number): ProcStat | null {
  try {
    const raw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const end = raw.lastIndexOf(')')
    if (end < 0) return null
    const fields = raw.slice(end + 2).trim().split(' ')
    const ppid = Number(fields[1])
    const utime = Number(fields[11])
    const stime = Number(fields[12])
    const cutime = Number(fields[13])
    const cstime = Number(fields[14])
    if (![ppid, utime, stime, cutime, cstime].every(Number.isFinite)) return null
    const selfTicks = utime + stime
    return { ppid, selfTicks, ticks: selfTicks + cutime + cstime }
  } catch {
    return null
  }
}

/**
 * Sums CPU time for a process and every living descendant on the host. The
 * kernel keeps time from exited and reaped children in cutime/cstime, so the
 * total stays monotonic for the sandbox.
 */
export function readProcessTreeCpu(
  rootPid: number,
  procRoot = '/proc',
): ProcessTreeCpu | null {
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return null
  }
  const stats = new Map<number, ProcStat>()
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const stat = readProcStat(procRoot, pid)
    if (stat) stats.set(pid, stat)
  }
  if (!stats.has(rootPid)) return null

  const children = new Map<number, number[]>()
  for (const [pid, stat] of stats) {
    if (pid === stat.ppid) continue
    const list = children.get(stat.ppid)
    if (list) list.push(pid)
    else children.set(stat.ppid, [pid])
  }

  const pids: number[] = []
  const processes: ProcessCpu[] = []
  let ticks = 0
  const seen = new Set<number>()
  const stack = [rootPid]
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    const stat = stats.get(pid)
    if (!stat) continue
    pids.push(pid)
    ticks += stat.ticks
    processes.push({
      pid,
      cpuMs: (stat.selfTicks * 1000) / PROC_TICKS_PER_SECOND,
    })
    for (const child of children.get(pid) ?? []) stack.push(child)
  }
  return { pids, cpuMs: (ticks * 1000) / PROC_TICKS_PER_SECOND, processes }
}

/**
 * Watches a local sandbox's total CPU use. With a usable CPU cgroup, cpu.max
 * limits the rate and cpu.stat provides the total. Without one, this watches
 * the host process tree: it kills the busiest processes when their combined
 * rate passes one CPU, and stops the sandbox at the total CPU time cap.
 */
export function startSandboxCpuWatch(
  options: SandboxCpuWatchOptions,
): SandboxCpuWatch {
  const intervalMs = Math.max(10, options.intervalMs ?? SANDBOX_CPU_WATCHDOG_INTERVAL_MS)
  const maxCpuMs = options.maxCpuMs ?? SANDBOX_MAX_CPU_SECONDS * 1000
  const burstCpuMs = Math.max(1, options.burstCpuMs ?? SANDBOX_CPU_FALLBACK_BURST_MS)
  let useCgroup = Boolean(options.cgroupPath)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastAt = performance.now()
  let lastTreeCpuMs: number | null = null
  let totalCpuMs = 0
  let budgetMs = burstCpuMs
  const previousSelf = new Map<number, number>()
  const kill =
    options.kill ??
    ((pid: number, signal?: NodeJS.Signals | number) => {
      process.kill(pid, signal)
    })
  const procRoot = options.procRoot ?? '/proc'
  const rootStartTime = readProcessStartTime(procRoot, options.pid)

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimer()
    previousSelf.clear()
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
      if (useCgroup && options.cgroupPath) {
        const usageMs = readCgroupCpuUsageMs(options.cgroupPath)
        if (usageMs !== null) {
          if (usageMs >= maxCpuMs) {
            stop()
            options.onExceeded()
            return
          }
          schedule()
          return
        }
        // The cgroup stat file is gone or unreadable. Use the safe fallback.
        useCgroup = false
      }

      const tree = readProcessTreeCpu(options.pid, procRoot)
      if (!tree) {
        schedule()
        return
      }
      totalCpuMs = Math.max(totalCpuMs, tree.cpuMs)
      if (totalCpuMs >= maxCpuMs) {
        stop()
        options.onExceeded()
        return
      }

      const now = performance.now()
      if (lastTreeCpuMs === null) {
        // Ignore CPU used before the first sample, such as container setup.
        lastTreeCpuMs = tree.cpuMs
        lastAt = now
        for (const proc of tree.processes) previousSelf.set(proc.pid, proc.cpuMs)
        schedule()
        return
      }
      const wallDelta = Math.max(0, now - lastAt)
      lastAt = now
      const cpuDelta = Math.max(0, tree.cpuMs - lastTreeCpuMs)
      lastTreeCpuMs = tree.cpuMs
      budgetMs = Math.min(burstCpuMs, budgetMs + wallDelta) - cpuDelta

      const current = new Set<number>()
      const usage: { pid: number; deltaMs: number }[] = []
      for (const proc of tree.processes) {
        current.add(proc.pid)
        const before = previousSelf.get(proc.pid) ?? 0
        const deltaMs = Math.max(0, proc.cpuMs - before)
        previousSelf.set(proc.pid, proc.cpuMs)
        if (deltaMs > 0) usage.push({ pid: proc.pid, deltaMs })
      }
      for (const pid of previousSelf.keys()) {
        if (!current.has(pid)) previousSelf.delete(pid)
      }

      if (budgetMs < 0) {
        // Remove enough of the busiest processes to fit back under one CPU.
        const overage = -budgetMs
        usage.sort((a, b) => b.deltaMs - a.deltaMs)
        let removedMs = 0
        for (const item of usage) {
          if (removedMs >= overage) break
          options.beforeKill?.()
          if (
            !processBelongsToSandbox(
              options.pid,
              item.pid,
              procRoot,
              rootStartTime,
            )
          ) {
            continue
          }
          try {
            kill(item.pid, 'SIGKILL')
            removedMs += item.deltaMs
          } catch {}
        }
        if (removedMs > 0) budgetMs = Math.min(burstCpuMs, budgetMs + removedMs)
      }
      schedule()
    } catch {
      schedule()
    }
  }

  schedule()
  return { stop }
}
