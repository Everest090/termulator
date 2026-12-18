import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { operatorMetrics } from './metrics'
import {
  SANDBOX_CPU_PERIOD_US,
  SANDBOX_CPU_QUOTA_US,
  SANDBOX_MAX_MEMORY_BYTES,
} from './sandbox-limits'
import { testQuotaOptions } from './test-hooks'

const CGROUP_ROOT = '/sys/fs/cgroup'
const MANAGER_NAME = 'coding-terminal'

export type SandboxMemoryQuotaMode = 'cgroup' | 'per-process'

export type SandboxMemoryQuota = {
  readonly path: string
  /** True when memory.max and memory.oom.group were written. */
  readonly memory: boolean
  /** True when cpu.max was written and this cgroup caps total CPU bandwidth. */
  readonly cpu: boolean
  /** Moves one stopped launcher process into this sandbox's cgroup. */
  attach(pid: number): void
  /** Removes the cgroup folder. Returns false while it still has processes. */
  remove(): boolean
}

export type SandboxMemoryQuotaOptions = {
  /** cgroup2 mount point, used by tests and overrides. */
  mountRoot?: string
  /** Empty or delegated cgroup folder where sandbox cgroups are created. */
  managerDir?: string
  /** Test override for writing cgroup control files. */
  writeFile?: (path: string, data: string) => void
  /** Test override for creating the shared manager folder. */
  mkdir?: (path: string) => void
}

type ManagerInfo = {
  path: string
  cpu: boolean
}

function readTrim(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

function hasController(value: string, name: string): boolean {
  return value.split(/\s+/).includes(name)
}

function enableControllers(dir: string, names: string[]): boolean {
  const path = join(dir, 'cgroup.subtree_control')
  if (!existsSync(path)) return false
  const current = readTrim(path)
  const missing = names.filter((name) => !hasController(current, name))
  if (missing.length === 0) return true
  try {
    writeFileSync(path, missing.map((name) => `+${name}`).join(' '))
    return true
  } catch {
    return false
  }
}

function cgroup2Mount(): string | null {
  try {
    for (const line of readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      const fields = line.split(' ')
      const separator = fields.indexOf('-')
      if (separator > 0 && fields[separator + 1] === 'cgroup2') {
        return fields[4]!.replace(/\\040/g, ' ')
      }
    }
  } catch {}
  return existsSync(join(CGROUP_ROOT, 'cgroup.controllers')) ? CGROUP_ROOT : null
}

function prepareManager(path: string, controllers: string): ManagerInfo | null {
  if (!hasController(controllers, 'memory')) return null
  const names = ['memory', ...(hasController(controllers, 'cpu') ? ['cpu'] : [])]
  if (!enableControllers(path, names)) return null
  return { path, cpu: names.includes('cpu') }
}

function detectManager(options: SandboxMemoryQuotaOptions): ManagerInfo | null {
  if (
    options.managerDir === undefined &&
    options.mountRoot === undefined &&
    process.env.TERMINAL_DISABLE_SANDBOX_CGROUPS === '1'
  ) {
    return null
  }
  const configured =
    options.managerDir ?? process.env.TERMINAL_SANDBOX_CGROUP_DIR?.trim()
  if (configured) {
    const manager = resolve(configured)
    return prepareManager(manager, readTrim(join(manager, 'cgroup.controllers')))
  }

  const mountRoot = options.mountRoot ?? cgroup2Mount()
  if (!mountRoot) return null
  const rootControllers = readTrim(join(mountRoot, 'cgroup.controllers'))
  if (!prepareManager(mountRoot, rootControllers)) return null
  const manager = join(mountRoot, MANAGER_NAME)
  if (!existsSync(manager)) {
    try {
      const createManager = options.mkdir ?? mkdirSync
      createManager(manager)
    } catch (error) {
      // Another server process may create the sharing folder first.
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
    }
  }
  return prepareManager(
    manager,
    readTrim(join(manager, 'cgroup.controllers')) || rootControllers,
  )
}

function removeCgroup(path: string): boolean {
  try {
    rmdirSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
  }
  // Fake cgroup folders in tests are plain folders with control files.
  // On a real cgroup mount, unlinking these files fails and is harmless.
  for (const name of [
    'memory.max',
    'memory.swap.max',
    'memory.oom.group',
    'cpu.max',
    'cgroup.procs',
  ]) {
    try {
      unlinkSync(join(path, name))
    } catch {}
  }
  try {
    rmdirSync(path)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

function cgroupName(id: string): string {
  return `sandbox-${encodeURIComponent(id)}`
}

export class SandboxMemoryQuotaManager {
  private resolved: ManagerInfo | null | undefined
  private observedMemory: SandboxMemoryQuotaMode | null = null
  private observedCpu: SandboxMemoryQuotaMode | null = null

  constructor(private readonly options: SandboxMemoryQuotaOptions = {}) {}

  /** Folder that holds sandbox cgroup folders, or null when cgroups are unavailable. */
  get rootPath(): string | null {
    return this.resolve()?.path ?? null
  }

  get mode(): SandboxMemoryQuotaMode {
    if (!this.resolve()) return 'per-process'
    return this.observedMemory ?? 'cgroup'
  }

  get cpuMode(): SandboxMemoryQuotaMode {
    if (!this.resolve()?.cpu) return 'per-process'
    return this.observedCpu ?? 'cgroup'
  }

  /** Records the mode that one sandbox actually uses after creation or attach. */
  recordSandboxQuota(quota: SandboxMemoryQuota | null): void {
    this.observedMemory = quota?.memory ? 'cgroup' : 'per-process'
    this.observedCpu = quota?.cpu ? 'cgroup' : 'per-process'
  }

  create(id: string): SandboxMemoryQuota | null {
    const info = this.resolve()
    if (!info) {
      this.recordSandboxQuota(null)
      return null
    }
    const path = join(info.path, cgroupName(id))
    const write = this.options.writeFile ?? writeFileSync
    try {
      mkdirSync(path)
    } catch {
      removeCgroup(path)
      this.resolved = null
      this.recordSandboxQuota(null)
      return null
    }
    let memory = false
    try {
      const swapMax = join(path, 'memory.swap.max')
      if (existsSync(swapMax)) write(swapMax, '0')
      // Treat the sandbox as one unit, so a cgroup OOM stops the whole session
      // and memory.events records it as an oom_group_kill.
      write(join(path, 'memory.oom.group'), '1')
      write(join(path, 'memory.max'), String(SANDBOX_MAX_MEMORY_BYTES))
      memory = true
    } catch {
      // Missing or unwritable memory controls fall back to the memory watchdog
      // for this sandbox only. The CPU cgroup and later sandboxes still work.
    }
    let cpu = false
    if (info.cpu) {
      try {
        write(
          join(path, 'cpu.max'),
          `${SANDBOX_CPU_QUOTA_US} ${SANDBOX_CPU_PERIOD_US}`,
        )
        cpu = true
      } catch {
        // Keep the memory cgroup. CPU falls back to the host watchdog for this
        // sandbox only. Later sandboxes still try the CPU cgroup.
        cpu = false
      }
    }
    if (!memory && !cpu) {
      removeCgroup(path)
      this.recordSandboxQuota(null)
      return null
    }
    const quota: SandboxMemoryQuota = {
      path,
      memory,
      cpu,
      attach(pid: number) {
        writeFileSync(join(path, 'cgroup.procs'), String(pid))
      },
      remove() {
        return removeCgroup(path)
      },
    }
    this.recordSandboxQuota(quota)
    return quota
  }

  private resolve(): ManagerInfo | null {
    if (this.resolved === undefined) this.resolved = detectManager(this.options)
    return this.resolved
  }
}

export const sandboxCgroups = new SandboxMemoryQuotaManager(testQuotaOptions())

/** Wraps a command so it stops itself until the server moves it into a cgroup. */
export function gatedCommand(command: string[]): string[] {
  return ['/bin/sh', '-c', 'kill -STOP $$; exec "$@"', 'sh', ...command]
}

/** Attaches a stopped launcher, then lets it run. Returns false on failure. */
export async function attachGatedProcess(
  quota: SandboxMemoryQuota,
  pid: number,
): Promise<boolean> {
  const deadline = Date.now() + 1_000
  let stopped = false
  while (Date.now() < deadline) {
    try {
      if (/^State:\s*T/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) {
        stopped = true
        break
      }
    } catch {
      break
    }
    await Bun.sleep(1)
  }
  if (!stopped) {
    try {
      process.kill(pid, 'SIGCONT')
    } catch {}
    return false
  }
  let attached = false
  try {
    quota.attach(pid)
    attached = true
  } catch {}
  try {
    process.kill(pid, 'SIGCONT')
  } catch {}
  return attached
}

/** Removes a sandbox cgroup, retrying briefly while its last processes exit. */
export async function releaseSandboxMemoryQuota(
  quota: SandboxMemoryQuota,
): Promise<boolean> {
  for (let attempt = 0; attempt < 25; attempt++) {
    if (quota.remove()) return true
    await Bun.sleep(10)
  }
  console.warn(`Could not remove sandbox cgroup ${quota.path} after retries.`)
  operatorMetrics.recordCgroupRemovalFailure()
  return false
}
