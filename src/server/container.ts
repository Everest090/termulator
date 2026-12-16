import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { SANDBOX_SHARED_PROCESS_CEILING } from './sandbox-limits'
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
    existsSync(join(rootfsDir, 'usr', 'bin', 'npm')) &&
    existsSync(enterScript)
  )
}

/** Makes a private, writable copy of the base image for one session. */
export function createInstance(id: string): string {
  const dir = instanceDir(id)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  writeInstanceServerPid(id)
  const root = join(dir, 'rootfs')
  cpSync(rootfsDir, root, { recursive: true, verbatimSymlinks: true })
  return root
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
      // Another live server process still owns this instance and its session.
      if (ownedByLiveServer(id, dir)) continue
      killStaleLauncher(id, dir)
      if (save) {
        try {
          const workspaceId = readFileSync(join(dir, id, 'workspace'), 'utf8').trim()
          if (workspaceId) {
            await withWorkspaceLock(
              workspaceId,
              () => save(workspaceId, join(dir, id, 'rootfs')),
              workspacesDir,
            )
          }
        } catch {}
      }
      try {
        rmSync(join(dir, id), { recursive: true, force: true })
      } catch {}
    }
  }
  mkdirSync(dir, { recursive: true })
}

function killStaleLauncher(id: string, dir: string): void {
  try {
    const pid = Number(readFileSync(join(dir, id, 'pid'), 'utf8')) || 0
    if (pid <= 1) return
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    // Only kill a process that is still this session's unshare launcher.
    if (cmdline.includes('unshare') && cmdline.includes(join(dir, id))) {
      process.kill(pid, 'SIGKILL')
    }
  } catch {}
}

/**
 * Docker is not available in this environment, so each container is built
 * from Linux namespaces: a private user map, PID tree, mount table, UTS,
 * IPC and network stack, plus a chroot into the session's own root filesystem.
 * Only the unshare command is built here; the mounts and limits live in
 * scripts/container-enter.sh.
 */
export function containerCommand(root: string): string[] {
  return [
    '/usr/bin/unshare',
    '--user',
    '--map-root-user',
    '--mount',
    '--uts',
    '--ipc',
    '--pid',
    '--net',
    '--fork',
    '--kill-child=SIGKILL',
    '--',
    '/bin/sh',
    enterScript,
    root,
    String(SANDBOX_SHARED_PROCESS_CEILING),
  ]
}
