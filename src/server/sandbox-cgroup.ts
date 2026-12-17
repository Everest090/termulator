import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { SANDBOX_MAX_MEMORY_BYTES } from './sandbox-limits'

const CGROUP_ROOT = '/sys/fs/cgroup'
const MANAGER_NAME = 'coding-terminal'

export type SandboxMemoryQuotaMode = 'cgroup' | 'per-process'

export type SandboxMemoryQuota = {
  readonly path: string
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

function enableController(dir: string): boolean {
  const path = join(dir, 'cgroup.subtree_control')
  if (!existsSync(path)) return false
  if (hasController(readTrim(path), 'memory')) return true
  try {
    writeFileSync(path, '+memory')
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

function detectManager(options: SandboxMemoryQuotaOptions): string | null {
  const configured =
    options.managerDir ?? process.env.TERMINAL_SANDBOX_CGROUP_DIR?.trim()
  if (configured) {
    const manager = resolve(configured)
    if (!hasController(readTrim(join(manager, 'cgroup.controllers')), 'memory')) {
      return null
    }
    return enableController(manager) ? manager : null
  }

  const mountRoot = options.mountRoot ?? cgroup2Mount()
  if (!mountRoot) return null
  if (!hasController(readTrim(join(mountRoot, 'cgroup.controllers')), 'memory')) {
    return null
  }
  if (!enableController(mountRoot)) return null
  const manager = join(mountRoot, MANAGER_NAME)
  if (!existsSync(manager)) {
    try {
      mkdirSync(manager)
    } catch {
      return null
    }
  }
  return enableController(manager) ? manager : null
}

function removeCgroup(path: string): boolean {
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
  private manager: string | null | undefined

  constructor(private readonly options: SandboxMemoryQuotaOptions = {}) {}

  get mode(): SandboxMemoryQuotaMode {
    return this.resolve() ? 'cgroup' : 'per-process'
  }

  create(id: string): SandboxMemoryQuota | null {
    const manager = this.resolve()
    if (!manager) return null
    const path = join(manager, cgroupName(id))
    try {
      mkdirSync(path)
      writeFileSync(
        join(path, 'memory.max'),
        String(SANDBOX_MAX_MEMORY_BYTES),
      )
      const swapMax = join(path, 'memory.swap.max')
      if (existsSync(swapMax)) writeFileSync(swapMax, '0')
    } catch {
      removeCgroup(path)
      this.manager = null
      return null
    }
    return {
      path,
      attach(pid: number) {
        writeFileSync(join(path, 'cgroup.procs'), String(pid))
      },
      remove() {
        return removeCgroup(path)
      },
    }
  }

  private resolve(): string | null {
    if (this.manager === undefined) this.manager = detectManager(this.options)
    return this.manager
  }
}

export const sandboxCgroups = new SandboxMemoryQuotaManager()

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
): Promise<void> {
  for (let attempt = 0; attempt < 25; attempt++) {
    if (quota.remove()) return
    await Bun.sleep(10)
  }
}
