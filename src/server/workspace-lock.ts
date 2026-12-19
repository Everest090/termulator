import { AsyncLocalStorage } from 'node:async_hooks'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { isProcessAlive, processStartTime } from './process-info'
import { removeTree } from './remove-tree'
import { defaultWorkspacesDir } from './workspace-store'

// Tracks the workspace locks held by the current async call chain, so a
// nested call for the same workspace can join the outer lock without queuing
// behind itself. Other call chains still wait.
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>()
const heldTokens = new Set<string>()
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
  processStart?: string
}

type LockSnapshot = {
  stale: boolean
  entries: string[]
}

function lockAbortError(): Error {
  const error = new Error('Workspace lock wait aborted')
  error.name = 'AbortError'
  return error
}

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return previous
  if (signal.aborted) return Promise.reject(lockAbortError())
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(lockAbortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    previous.then(
      () => {
        cleanup()
        resolve()
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function waitRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise<void>((done) => setTimeout(done, ms))
  if (signal.aborted) return Promise.reject(lockAbortError())
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(lockAbortError())
    }
    timer = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

function lockKey(workspaceId: string, resolvedDir: string): string {
  return `${resolvedDir}\0${workspaceId}`
}

/**
 * Returns the per-workspace lock directory under the resolved workspace store.
 * The lock entry is a directory so each owner can write its token file inside
 * it before claiming the lock with an atomic rename.
 */
export function workspaceLockPath(workspaceId: string, workspacesDir: string): string {
  return join(resolve(workspacesDir), LOCK_DIR, `${encodeURIComponent(workspaceId)}.lock`)
}

function fileOlderThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms
  } catch {
    return false
  }
}

function parseLock(raw: string): LockInfo | null {
  try {
    const info = JSON.parse(raw) as Partial<LockInfo>
    if (
      typeof info.pid === 'number' &&
      Number.isInteger(info.pid) &&
      info.pid > 0 &&
      typeof info.host === 'string' &&
      info.host.length > 0 &&
      typeof info.token === 'string' &&
      info.token.length > 0 &&
      typeof info.createdAt === 'number' &&
      Number.isFinite(info.createdAt) &&
      (info.processStart === undefined || typeof info.processStart === 'string')
    ) {
      return info as LockInfo
    }
  } catch {}
  return null
}

function isStaleInfo(path: string, info: LockInfo): boolean {
  if (info.host !== HOST) return fileOlderThan(path, LOCK_STALE_MS)
  if (info.pid === process.pid) return !heldTokens.has(info.token)
  if (!isProcessAlive(info.pid)) return true
  const currentStart = processStartTime(info.pid)
  if (info.processStart && currentStart !== null) return info.processStart !== currentStart
  // Older lock files have no process start time. Age them out so a reused
  // PID cannot keep a stale lock forever.
  return fileOlderThan(path, LOCK_STALE_MS)
}

function inspectLock(path: string): LockSnapshot {
  let entries: string[]
  try {
    entries = readdirSync(path)
  } catch {
    return { stale: fileOlderThan(path, UNREADABLE_STALE_MS), entries: [] }
  }
  if (entries.length === 1) {
    const name = entries[0]!
    const ownerPath = join(path, name)
    try {
      const info = parseLock(readFileSync(ownerPath, 'utf8'))
      if (info && info.token === name) {
        return { stale: isStaleInfo(ownerPath, info), entries }
      }
    } catch {}
    return { stale: fileOlderThan(ownerPath, UNREADABLE_STALE_MS), entries }
  }
  return { stale: fileOlderThan(path, UNREADABLE_STALE_MS), entries }
}

function removeStaleLock(path: string): boolean {
  const observed = inspectLock(path)
  if (!observed.stale) return false

  // Each owner writes a file named by its unique token. Removing only the
  // names seen in the stale snapshot cannot touch a newer owner's file.
  for (const name of observed.entries) {
    try {
      unlinkSync(join(path, name))
    } catch {}
  }
  try {
    rmdirSync(path)
    return true
  } catch {
    return false
  }
}

type LockCandidate = {
  path: string
  token: string
  tempDir: string
}

function prepareLock(name: string, resolvedDir: string): LockCandidate {
  const locksDir = join(resolvedDir, LOCK_DIR)
  mkdirSync(locksDir, { recursive: true })
  const path = workspaceLockPath(name, resolvedDir)
  const token = crypto.randomUUID()
  const tempDir = join(locksDir, `.acquire-${process.pid}-${token}`)
  const processStart = processStartTime(process.pid)
  const body = JSON.stringify({
    pid: process.pid,
    host: HOST,
    token,
    createdAt: Date.now(),
    ...(processStart ? { processStart } : {}),
  } satisfies LockInfo)
  try {
    mkdirSync(tempDir)
    writeFileSync(join(tempDir, token), body, { mode: 0o600 })
  } catch (error) {
    try {
      removeTree(tempDir)
    } catch {}
    throw error
  }
  return { path, token, tempDir }
}

function tryClaimLock(candidate: LockCandidate): boolean {
  try {
    // The lock folder appears complete, with its owner file already inside.
    // Renaming over a non-empty folder fails, so only one process can win.
    renameSync(candidate.tempDir, candidate.path)
    heldTokens.add(candidate.token)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
    return false
  }
}

function discardCandidate(candidate: LockCandidate): void {
  try {
    removeTree(candidate.tempDir)
  } catch {}
}

async function acquireLock(
  name: string,
  resolvedDir: string,
  signal?: AbortSignal,
): Promise<{ path: string; token: string }> {
  if (signal?.aborted) throw lockAbortError()
  const candidate = prepareLock(name, resolvedDir)
  let acquired = false
  try {
    while (true) {
      if (signal?.aborted) throw lockAbortError()
      if (tryClaimLock(candidate)) {
        acquired = true
        return { path: candidate.path, token: candidate.token }
      }
      if (removeStaleLock(candidate.path)) continue
      await waitRetry(RETRY_MS, signal)
    }
  } finally {
    if (!acquired) discardCandidate(candidate)
  }
}

function releaseLock(path: string, token: string): void {
  try {
    unlinkSync(join(path, token))
  } catch {}
  try {
    rmdirSync(path)
  } catch {}
  heldTokens.delete(token)
}

/**
 * One queue per workspace ID and store folder, plus a lock entry in the shared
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
    signal?: AbortSignal,
  ): Promise<T> {
    const resolvedDir = resolve(dir)
    if (signal?.aborted) return Promise.reject(lockAbortError())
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
    const finishTail = () => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
      release()
    }
    return (async () => {
      try {
        await waitForTurn(previous, signal)
        const next = new Set(heldLocks.getStore())
        next.add(key)
        return await heldLocks.run(next, async () => {
          const lock = await acquireLock(workspaceId, resolvedDir, signal)
          try {
            if (signal?.aborted) throw lockAbortError()
            return await task()
          } finally {
            releaseLock(lock.path, lock.token)
          }
        })
      } finally {
        finishTail()
      }
    })()
  }
}

export const workspaceLocks = new WorkspaceLock()

export function withWorkspaceLock<T>(
  workspaceId: string,
  task: () => T | Promise<T>,
  dir = defaultWorkspacesDir(),
  signal?: AbortSignal,
): Promise<T> {
  return workspaceLocks.run(workspaceId, task, dir, signal)
}
