import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join, resolve } from 'node:path'
import { isProcessAlive, processStartTime } from './process-info'
import { removeTree } from './remove-tree'
import { defaultWorkspacesDir } from './workspace-store'

// A managed server holds this lease for its whole lifetime. Unlike workspace
// locks, a server on another host is kept alive by a heartbeat, so a live
// server never loses its lease because its clock or age passed a limit.
const LOCK_DIR = '.locks'
const LOCK_NAME = 'server-instance'
export const SERVER_INSTANCE_LEASE_MS = 10_000
export const SERVER_INSTANCE_RENEW_MS = 2_000
const RETRY_MS = 200
const UNREADABLE_STALE_MS = 5_000
const HOST = hostname()
const heldTokens = new Set<string>()

type LeaseInfo = {
  pid: number
  host: string
  token: string
  createdAt: number
  processStart?: string
}

type LeaseSnapshot = {
  stale: boolean
  waitable: boolean
  entries: string[]
}

type LeaseCandidate = {
  path: string
  token: string
  tempDir: string
}

export type ServerInstanceLease = {
  release: () => void
}

export type ServerInstanceLeaseOptions = {
  leaseMs?: number
  renewMs?: number
  retryMs?: number
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms))
}

function lockPath(dir: string): string {
  return join(resolve(dir), LOCK_DIR, `${LOCK_NAME}.lock`)
}

function fileOlderThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms
  } catch {
    return false
  }
}

function parseLease(raw: string): LeaseInfo | null {
  try {
    const info = JSON.parse(raw) as Partial<LeaseInfo>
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
      return info as LeaseInfo
    }
  } catch {}
  return null
}

function isStale(ownerPath: string, info: LeaseInfo, leaseMs: number): boolean {
  if (info.host !== HOST) return fileOlderThan(ownerPath, leaseMs)
  if (info.pid === process.pid) return !heldTokens.has(info.token)
  if (!isProcessAlive(info.pid)) return true
  const currentStart = processStartTime(info.pid)
  if (info.processStart && currentStart !== null) return info.processStart !== currentStart
  // Without a process start time, a live process keeps the lease fresh.
  return fileOlderThan(ownerPath, leaseMs)
}

function inspectLock(path: string, leaseMs: number): LeaseSnapshot {
  let entries: string[]
  try {
    entries = readdirSync(path)
  } catch {
    return {
      stale: fileOlderThan(path, Math.min(UNREADABLE_STALE_MS, leaseMs)),
      waitable: true,
      entries: [],
    }
  }
  if (entries.length === 1) {
    const name = entries[0]!
    const ownerPath = join(path, name)
    try {
      const info = parseLease(readFileSync(ownerPath, 'utf8'))
      if (info && info.token === name) {
        return {
          stale: isStale(ownerPath, info, leaseMs),
          waitable: info.host !== HOST,
          entries,
        }
      }
    } catch {}
    return {
      stale: fileOlderThan(ownerPath, Math.min(UNREADABLE_STALE_MS, leaseMs)),
      waitable: true,
      entries,
    }
  }
  return {
    stale: fileOlderThan(path, Math.min(UNREADABLE_STALE_MS, leaseMs)),
    waitable: true,
    entries,
  }
}

function removeStaleLock(path: string, leaseMs: number): boolean {
  const observed = inspectLock(path, leaseMs)
  if (!observed.stale) return false
  // Each owner file has a unique token name. Removing only the names in the
  // stale snapshot cannot touch a newer owner's file.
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

function prepareCandidate(dir: string): LeaseCandidate {
  const locksDir = join(resolve(dir), LOCK_DIR)
  mkdirSync(locksDir, { recursive: true })
  const path = join(locksDir, `${LOCK_NAME}.lock`)
  const token = crypto.randomUUID()
  const tempDir = join(locksDir, `.acquire-${LOCK_NAME}-${process.pid}-${token}`)
  const processStart = processStartTime(process.pid)
  const body = JSON.stringify({
    pid: process.pid,
    host: HOST,
    token,
    createdAt: Date.now(),
    ...(processStart ? { processStart } : {}),
  } satisfies LeaseInfo)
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

function tryClaim(candidate: LeaseCandidate): boolean {
  try {
    // The owner file may have waited for an earlier lease to expire. Refresh
    // its time just before the atomic folder rename that takes the lease.
    const now = new Date()
    utimesSync(join(candidate.tempDir, candidate.token), now, now)
    renameSync(candidate.tempDir, candidate.path)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false
    throw error
  }
}

function requirePositive(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive number of milliseconds.`)
  }
  return value
}

/**
 * Takes the managed server lease for one workspace store. A lock from the same
 * host is reclaimed at once when its process is gone. A lock from another host
 * must pass one lease interval without a heartbeat. When another live server
 * holds the store, this waits up to one lease interval for a stale lock, then
 * returns null.
 */
export async function acquireServerInstanceLease(
  dir = defaultWorkspacesDir(),
  options: ServerInstanceLeaseOptions = {},
): Promise<ServerInstanceLease | null> {
  const leaseMs = requirePositive(
    options.leaseMs ?? SERVER_INSTANCE_LEASE_MS,
    'leaseMs',
  )
  const renewMs = requirePositive(
    options.renewMs ?? Math.min(SERVER_INSTANCE_RENEW_MS, Math.max(1, Math.floor(leaseMs / 3))),
    'renewMs',
  )
  const retryMs = requirePositive(options.retryMs ?? RETRY_MS, 'retryMs')
  const candidate = prepareCandidate(dir)
  const deadline = Date.now() + leaseMs + retryMs
  let acquired = false
  try {
    while (true) {
      if (tryClaim(candidate)) {
        acquired = true
        heldTokens.add(candidate.token)
        const ownerPath = join(candidate.path, candidate.token)
        const timer = setInterval(() => {
          try {
            const now = new Date()
            utimesSync(ownerPath, now, now)
          } catch {}
        }, renewMs)
        timer.unref?.()
        let released = false
        return {
          release: () => {
            if (released) return
            released = true
            clearInterval(timer)
            try {
              unlinkSync(ownerPath)
            } catch {}
            try {
              rmdirSync(candidate.path)
            } catch {}
            heldTokens.delete(candidate.token)
          },
        }
      }
      const snapshot = inspectLock(candidate.path, leaseMs)
      if (!snapshot.stale) {
        if (!snapshot.waitable || Date.now() >= deadline) return null
        await sleep(retryMs)
        continue
      }
      if (removeStaleLock(candidate.path, leaseMs)) continue
      if (Date.now() >= deadline) return null
      await sleep(retryMs)
    }
  } finally {
    if (!acquired) {
      try {
        removeTree(candidate.tempDir)
      } catch {}
    }
  }
}
