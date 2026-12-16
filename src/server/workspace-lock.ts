import { AsyncLocalStorage } from 'node:async_hooks'
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultWorkspacesDir } from './workspace-store'

// Tracks the workspace locks held by the current async call chain, so a
// nested call for the same workspace can join the outer lock without queuing
// behind itself. Other call chains still wait.
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>()
const HOST = hostname()
const LOCK_DIR = '.locks'
const LOCK_STALE_MS = 15 * 60 * 1000
const UNREADABLE_STALE_MS = 5 * 1000
const RETRY_MS = 20

type LockInfo = {
  pid: number
  host: string
  token: string
  createdAt: number
}

function lockKey(workspaceId: string, dir: string): string {
  return `${resolve(dir)}\0${workspaceId}`
}

function lockPath(workspaceId: string, dir: string): string {
  return join(resolve(dir), LOCK_DIR, `${encodeURIComponent(workspaceId)}.lock`)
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

function isStaleLock(path: string): boolean {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    // The owner may have just removed the file.
    return false
  }
  let info: Partial<LockInfo>
  try {
    info = JSON.parse(raw) as Partial<LockInfo>
  } catch {
    try {
      return Date.now() - statSync(path).mtimeMs > UNREADABLE_STALE_MS
    } catch {
      return false
    }
  }
  if (
    typeof info.pid !== 'number' ||
    typeof info.host !== 'string' ||
    typeof info.createdAt !== 'number'
  ) {
    try {
      return Date.now() - statSync(path).mtimeMs > UNREADABLE_STALE_MS
    } catch {
      return false
    }
  }
  if (info.pid === process.pid) return true
  if (info.host !== HOST) return Date.now() - info.createdAt > LOCK_STALE_MS
  return !isProcessAlive(info.pid)
}

async function acquireLock(
  workspaceId: string,
  dir: string,
): Promise<{ path: string; token: string }> {
  const resolvedDir = resolve(dir)
  const path = lockPath(workspaceId, resolvedDir)
  mkdirSync(join(resolvedDir, LOCK_DIR), { recursive: true })
  const token = crypto.randomUUID()
  const body = JSON.stringify({
    pid: process.pid,
    host: HOST,
    token,
    createdAt: Date.now(),
  } satisfies LockInfo)
  while (true) {
    try {
      writeFileSync(path, body, { flag: 'wx', mode: 0o600 })
      return { path, token }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (isStaleLock(path)) {
        try {
          rmSync(path, { force: true })
        } catch {}
        continue
      }
      await new Promise<void>((done) => setTimeout(done, RETRY_MS))
    }
  }
}

function releaseLock(path: string, token: string): void {
  try {
    const info = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockInfo>
    if (info.token === token) rmSync(path, { force: true })
  } catch {}
}

/**
 * One queue per workspace ID and store folder, plus a lock file in the shared
 * workspace store so other server processes wait too. Tasks for the same
 * workspace run one at a time in arrival order. Tasks for other workspaces do
 * not wait for each other.
 */
export class WorkspaceLock {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(
    workspaceId: string,
    task: () => T | Promise<T>,
    dir = defaultWorkspacesDir(),
  ): Promise<T> {
    const resolvedDir = resolve(dir)
    const key = lockKey(workspaceId, resolvedDir)
    if (heldLocks.getStore()?.has(key)) {
      return Promise.resolve().then(task)
    }
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const tail = new Promise<void>((resolveTail) => {
      release = resolveTail
    })
    this.tails.set(key, tail)
    return previous.then(async () => {
      const next = new Set(heldLocks.getStore())
      next.add(key)
      try {
        return await heldLocks.run(next, async () => {
          const lock = await acquireLock(workspaceId, resolvedDir)
          try {
            return await task()
          } finally {
            releaseLock(lock.path, lock.token)
          }
        })
      } finally {
        if (this.tails.get(key) === tail) this.tails.delete(key)
        release()
      }
    })
  }
}

export const workspaceLocks = new WorkspaceLock()

export function withWorkspaceLock<T>(
  workspaceId: string,
  task: () => T | Promise<T>,
  dir = defaultWorkspacesDir(),
): Promise<T> {
  return workspaceLocks.run(workspaceId, task, dir)
}
