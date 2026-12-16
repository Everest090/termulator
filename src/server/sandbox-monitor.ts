import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  SANDBOX_DISK_CHECK_INTERVAL_MS,
  SANDBOX_MAX_DISK_BYTES,
  SANDBOX_MAX_ENTRIES,
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MAX_PROCESSES,
  SANDBOX_MONITOR_INTERVAL_MS,
  type SandboxLimitKind,
} from './sandbox-limits'

const PAGE_SIZE = 4096

type ProcessStat = {
  ppid: number
  threads: number
  rssBytes: number
}

export type ProcessTable = {
  stats: Map<number, ProcessStat>
  children: Map<number, number[]>
}

function readProcStat(pid: number, procRoot: string): ProcessStat | null {
  try {
    const stat = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8')
    const end = stat.lastIndexOf(')')
    if (end < 0) return null
    const fields = stat.slice(end + 2).split(' ')
    const ppid = Number(fields[1])
    const threads = Number(fields[17])
    const rssPages = Number(fields[21])
    if (![ppid, threads, rssPages].every(Number.isFinite)) return null
    return {
      ppid,
      threads: Math.max(0, threads),
      rssBytes: Math.max(0, rssPages) * PAGE_SIZE,
    }
  } catch {
    return null
  }
}

/** Reads the current process table once for all active sandboxes. */
export function readProcessTable(procRoot = '/proc'): ProcessTable {
  const stats = new Map<number, ProcessStat>()
  const children = new Map<number, number[]>()
  let names: string[] = []
  try {
    names = readdirSync(procRoot)
  } catch {
    return { stats, children }
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const stat = readProcStat(pid, procRoot)
    if (!stat) continue
    stats.set(pid, stat)
    if (stat.ppid > 0) {
      const list = children.get(stat.ppid)
      if (list) list.push(pid)
      else children.set(stat.ppid, [pid])
    }
  }
  return { stats, children }
}

/** Counts tasks (threads) and resident memory for one sandbox process tree. */
export function measureProcessTree(
  rootPid: number,
  table: ProcessTable,
): { tasks: number; memoryBytes: number } {
  let tasks = 0
  let memoryBytes = 0
  const stack = [rootPid]
  const seen = new Set<number>()
  while (stack.length > 0) {
    const pid = stack.pop()!
    if (seen.has(pid)) continue
    seen.add(pid)
    const stat = table.stats.get(pid)
    if (stat) {
      tasks += stat.threads
      memoryBytes += stat.rssBytes
    }
    for (const child of table.children.get(pid) ?? []) stack.push(child)
  }
  return { tasks, memoryBytes }
}

/**
 * Measures allocated disk blocks and entries under one instance folder. It
 * stops early once a limit is passed so a folder with many files stays cheap.
 */
export function measureDisk(
  rootDir: string,
  stopBytes = SANDBOX_MAX_DISK_BYTES,
  stopEntries = SANDBOX_MAX_ENTRIES,
): { bytes: number; entries: number } {
  let bytes = 0
  let entries = 0
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()!
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      entries += 1
      if (entries > stopEntries) return { bytes, entries }
      const path = join(dir, name)
      let stat
      try {
        stat = lstatSync(path)
      } catch {
        continue
      }
      bytes += stat.blocks * 512
      if (bytes > stopBytes) return { bytes, entries }
      if (stat.isDirectory()) stack.push(path)
    }
  }
  return { bytes, entries }
}

type MonitoredSandbox = {
  rootDir: string
  onLimit: (kind: SandboxLimitKind) => void
}

/**
 * Checks active sandboxes from the host. Local sandboxes share one user ID,
 * so Linux limits cannot set a separate process or disk quota for each one
 * without a writable cgroup. This monitor stops the sandbox that passes its
 * own limit before it can use the shared server limits.
 */
export class SandboxLimitMonitor {
  private monitored = new Map<number, MonitoredSandbox>()
  private timer: ReturnType<typeof setInterval> | null = null
  private lastDiskCheck = 0

  add(launcherPid: number, rootDir: string, onLimit: (kind: SandboxLimitKind) => void): void {
    this.monitored.set(launcherPid, { rootDir, onLimit })
    if (!this.timer) {
      this.timer = setInterval(() => this.tick(), SANDBOX_MONITOR_INTERVAL_MS)
      ;(this.timer as { unref?: () => void }).unref?.()
    }
  }

  remove(launcherPid: number): void {
    this.monitored.delete(launcherPid)
    if (this.monitored.size === 0) this.stopTimer()
  }

  private stopTimer(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private tick(): void {
    if (this.monitored.size === 0) {
      this.stopTimer()
      return
    }
    const table = readProcessTable()
    const now = Date.now()
    const checkDisk = now - this.lastDiskCheck >= SANDBOX_DISK_CHECK_INTERVAL_MS
    if (checkDisk) this.lastDiskCheck = now

    for (const [launcherPid, item] of [...this.monitored]) {
      const proc = measureProcessTree(launcherPid, table)
      let kind: SandboxLimitKind | null = null
      if (proc.tasks > SANDBOX_MAX_PROCESSES) {
        kind = 'process'
      } else if (proc.memoryBytes > SANDBOX_MAX_MEMORY_BYTES) {
        kind = 'memory'
      } else if (checkDisk) {
        const disk = measureDisk(item.rootDir)
        if (disk.bytes > SANDBOX_MAX_DISK_BYTES || disk.entries > SANDBOX_MAX_ENTRIES) {
          kind = 'disk'
        }
      }
      if (!kind) continue
      this.monitored.delete(launcherPid)
      try {
        item.onLimit(kind)
      } catch {}
    }
    if (this.monitored.size === 0) this.stopTimer()
  }
}

export const sandboxLimitMonitor = new SandboxLimitMonitor()
