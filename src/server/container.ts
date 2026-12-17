import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  SANDBOX_MAX_CPU_SECONDS,
  SANDBOX_MAX_DISK_BYTES,
  SANDBOX_MAX_ENTRIES,
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MAX_PROCESSES,
} from './sandbox-limits'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

export const projectRoot = resolve(import.meta.dir, '../..')
const runtimeDir = join(projectRoot, '.runtime')
const rootfsDir = join(runtimeDir, 'rootfs')
// Tests set this to a separate folder so they do not touch live sessions.
const instancesDir = process.env.TERMINAL_INSTANCES_DIR
  ? resolve(process.env.TERMINAL_INSTANCES_DIR)
  : join(runtimeDir, 'instances')
const enterScript = join(projectRoot, 'scripts', 'container-enter.sh')
const INSTANCE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function instanceDir(id: string): string {
  if (!INSTANCE_ID_PATTERN.test(id)) throw new Error('Invalid session ID')
  return join(instancesDir, id)
}

/** Home folder of the base image, used before a workspace has saved files. */
export function baseHomeDir(): string {
  return join(rootfsDir, 'root')
}

/** True when the base image has its tools and the launcher exists. */
export function rootfsReady(): boolean {
  return (
    existsSync(join(rootfsDir, 'bin', 'busybox')) &&
    existsSync(join(rootfsDir, 'usr', 'bin', 'python3')) &&
    existsSync(join(rootfsDir, 'usr', 'bin', 'node')) &&
    existsSync(join(rootfsDir, 'usr', 'bin', 'node.real')) &&
    existsSync(join(rootfsDir, 'usr', 'bin', 'npm')) &&
    existsSync(enterScript)
  )
}

/** Makes the host folders for one session. The container mounts its root here. */
export function createInstance(id: string): string {
  const dir = instanceDir(id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeInstanceServerPid(id)
  const root = join(dir, 'rootfs')
  mkdirSync(root, { recursive: true })
  mkdirSync(join(dir, 'seed'), { recursive: true })
  mkdirSync(join(dir, 'save'), { recursive: true })
  return root
}

/** Host path to one session's live root for a launcher process. */
export function liveInstanceRoot(pid: number, root: string): string {
  return `/proc/${pid}/root${root}`
}

/** Records the launcher PID so a later server run can stop a leftover container. */
export function writeInstancePid(id: string, pid: number): void {
  try {
    writeFileSync(join(instanceDir(id), 'pid'), String(pid))
  } catch {}
}

/** Records which saved workspace belongs to this instance. */
export function writeInstanceWorkspace(id: string, workspaceId: string): void {
  try {
    writeFileSync(join(instanceDir(id), 'workspace'), workspaceId)
  } catch {}
}

/** Records the server process that owns this instance. */
export function writeInstanceServerPid(id: string): void {
  try {
    writeFileSync(join(instanceDir(id), 'server'), String(process.pid))
  } catch {}
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function ownedByLiveServer(id: string, dir: string): boolean {
  try {
    const owner = Number(readFileSync(join(dir, id, 'server'), 'utf8').trim())
    return owner > 1 && owner !== process.pid && isProcessAlive(owner)
  } catch {
    return false
  }
}

export function removeInstance(id: string): void {
  rmSync(instanceDir(id), { recursive: true, force: true })
}

/**
 * Stops container launchers left by a crashed or killed server run, lets the
 * caller save their workspace files, then removes their instance folders.
 */
export async function resetInstances(
  save?: (workspaceId: string, instanceRoot: string) => void | Promise<void>,
  dir = instancesDir,
  workspacesDir = defaultWorkspacesDir(),
): Promise<void> {
  if (existsSync(dir)) {
    for (const id of readdirSync(dir)) {
      if (!INSTANCE_ID_PATTERN.test(id)) continue
      // Another live server process still owns this instance and its session.
      if (ownedByLiveServer(id, dir)) continue
      let workspaceId = ''
      try {
        workspaceId = readFileSync(join(dir, id, 'workspace'), 'utf8').trim()
      } catch {}
      const cleanup = async () => {
        // Recheck after waiting for the lock: another reset may have finished,
        // or this instance may now belong to a live server.
        if (ownedByLiveServer(id, dir)) return
        const instance = join(dir, id)
        if (!existsSync(instance)) return
        const { root, launcherPid } = staleInstanceSource(id, dir)
        if (save && workspaceId) {
          try {
            await save(workspaceId, root)
          } catch {}
        }
        if (launcherPid !== null) {
          try {
            process.kill(launcherPid, 'SIGKILL')
          } catch {}
        }
        try {
          rmSync(instance, { recursive: true, force: true })
        } catch {}
      }
      if (workspaceId) await withWorkspaceLock(workspaceId, cleanup, workspacesDir)
      else await cleanup()
    }
  }
  mkdirSync(dir, { recursive: true })
}

function staleInstanceSource(
  id: string,
  dir: string,
): { root: string; launcherPid: number | null } {
  const instance = join(dir, id)
  const root = join(instance, 'rootfs')
  const saveDir = join(instance, 'save')
  const launcherPid = staleLauncherPid(id, dir)
  if (launcherPid !== null) {
    const live = liveInstanceRoot(launcherPid, root)
    if (existsSync(join(live, 'root'))) return { root: live, launcherPid }
  }
  if (existsSync(join(saveDir, 'root'))) return { root: saveDir, launcherPid }
  return { root, launcherPid }
}

function staleLauncherPid(id: string, dir: string): number | null {
  try {
    const pid = Number(readFileSync(join(dir, id, 'pid'), 'utf8')) || 0
    if (pid <= 1) return null
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    // Only return a process that is still this session's unshare launcher.
    if (cmdline.includes('unshare') && cmdline.includes(join(dir, id))) return pid
  } catch {}
  return null
}

/**
 * Docker is not available in this environment, so each container is built
 * from Linux namespaces: a private user map, PID tree, mount table, UTS,
 * IPC and network stack, plus a chroot into the session's own root filesystem.
 * The base image is shared read-only with a small writable tmpfs upper layer
 * per sandbox. Only the unshare command is built here; the mounts and limits
 * live in scripts/container-enter.sh.
 */
export function containerCommand(root: string): string[] {
  const instance = dirname(root)
  return [
    '/usr/bin/unshare',
    '--user',
    '--map-root-user',
    '--mount',
    '--uts',
    '--ipc',
    '--net',
    '--fork',
    '--kill-child=SIGKILL',
    '--',
    '/bin/sh',
    enterScript,
    root,
    rootfsDir,
    join(instance, 'seed'),
    join(instance, 'save'),
    String(SANDBOX_MAX_PROCESSES),
    String(SANDBOX_MAX_MEMORY_BYTES),
    String(SANDBOX_MAX_DISK_BYTES),
    String(SANDBOX_MAX_ENTRIES),
    String(SANDBOX_MAX_CPU_SECONDS),
  ]
}
