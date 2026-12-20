import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { isProcessAlive, processStartTime } from './process-info'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

/** Basic abuse limits for public hosting. Users are identified by their
 * signed-in email address; network limits use the client IP address. */
export const MAX_LIVE_SESSIONS_PER_USER = 1
export const MAX_LIVE_SESSIONS_PER_IP = 2
export const MAX_STARTS_PER_USER = 10
export const MAX_STARTS_PER_IP = 20
export const START_WINDOW_MS = 10 * 60 * 1000

export const MAX_SIGN_IN_FAILURES_PER_EMAIL = 5
export const MAX_SIGN_IN_FAILURES_PER_IP = 10
export const SIGN_IN_WINDOW_MS = 10 * 60 * 1000

export const MAX_REQUESTS_PER_USER = 60
export const MAX_REQUESTS_PER_IP = 120
export const API_RATE_WINDOW_MS = 60 * 1000

export const GLOBAL_CAPACITY_MESSAGE =
  'All terminal slots are busy. Close another session or try again in a few minutes.'

const HOST = hostname()
const LIMITS_DIR = '.limits'
const STATE_FILE = 'state.json'
const LIMITS_LOCK_ID = '__limits__'
const LIVE_LEASE_MS = 16 * 60 * 1000
const MAX_RATE_WINDOW_MS = Math.max(START_WINDOW_MS, SIGN_IN_WINDOW_MS, API_RATE_WINDOW_MS)
const localLiveTokens = new Set<string>()

function normalizeIp(value: string | null | undefined): string | null {
  if (!value) return null
  let ip = value.trim().toLowerCase()
  if (ip.startsWith('::ffff:')) ip = ip.slice(7)
  return isIP(ip) === 0 ? null : ip
}

/**
 * Gets the client IP for limits. By default it uses the socket address, which
 * a client cannot fake. Behind a trusted reverse proxy, set TRUST_PROXY=1 to
 * use the first X-Forwarded-For address instead.
 */
export function normalizeClientIp(
  req: Request,
  socketAddress: string | null | undefined,
  trustProxy = process.env.TRUST_PROXY === '1',
): string {
  const socket = normalizeIp(socketAddress) ?? 'unknown'
  if (!trustProxy) return socket
  const forwarded = req.headers.get('x-forwarded-for')
  if (!forwarded) return socket
  const first = forwarded.split(',')[0]
  return normalizeIp(first) ?? socket
}

export type SessionLimitReason =
  | 'user-live'
  | 'ip-live'
  | 'user-start-rate'
  | 'ip-start-rate'
  | 'global-capacity'
  | 'limit-error'

type LimitFailure = { ok: false; message: string; reason: SessionLimitReason }

export type LimitResult =
  | { ok: true; release: () => void | Promise<void> }
  | LimitFailure

type LiveLease = {
  userKey: string
  ip: string
  host: string
  pid: number
  /** Last time the owning process refreshed this lease. */
  seenAt: number
  /** Start time of the owning process, to detect PID reuse. */
  processStart?: string
}

type SharedLimitState = {
  live: Record<string, LiveLease>
  startsByUser: Record<string, number[]>
  startsByIp: Record<string, number[]>
  rates: Record<string, Record<string, number[]>>
}

function emptyState(): SharedLimitState {
  return { live: {}, startsByUser: {}, startsByIp: {}, rates: {} }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function toTimeLists(value: unknown): Record<string, number[]> {
  const result: Record<string, number[]> = {}
  if (!isRecord(value)) return result
  for (const [key, times] of Object.entries(value)) {
    if (!Array.isArray(times)) continue
    const fresh = times.filter(isFiniteNumber)
    if (fresh.length > 0) result[key] = fresh
  }
  return result
}

function parseState(raw: string): SharedLimitState {
  const parsed: unknown = JSON.parse(raw)
  if (!isRecord(parsed)) return emptyState()
  const live: Record<string, LiveLease> = {}
  if (isRecord(parsed.live)) {
    for (const [token, value] of Object.entries(parsed.live)) {
      if (!isRecord(value)) continue
      const { userKey, ip, host, pid, seenAt, processStart } = value
      if (
        typeof userKey !== 'string' ||
        typeof ip !== 'string' ||
        typeof host !== 'string' ||
        typeof pid !== 'number' ||
        !Number.isInteger(pid) ||
        pid <= 0 ||
        !isFiniteNumber(seenAt) ||
        (processStart !== undefined && typeof processStart !== 'string')
      ) {
        continue
      }
      live[token] = {
        userKey,
        ip,
        host,
        pid,
        seenAt,
        ...(processStart !== undefined ? { processStart } : {}),
      }
    }
  }
  const rates: Record<string, Record<string, number[]>> = {}
  if (isRecord(parsed.rates)) {
    for (const [name, value] of Object.entries(parsed.rates)) {
      const records = toTimeLists(value)
      if (Object.keys(records).length > 0) rates[name] = records
    }
  }
  return {
    live,
    startsByUser: toTimeLists(parsed.startsByUser),
    startsByIp: toTimeLists(parsed.startsByIp),
    rates,
  }
}

function pruneTimestampList(
  map: Record<string, number[]>,
  windowMs: number,
  now: number,
): void {
  for (const key of Object.keys(map)) {
    const fresh = map[key]!.filter((time) => now - time < windowMs)
    if (fresh.length === 0) delete map[key]
    else map[key] = fresh
  }
}

function pruneState(state: SharedLimitState, now: number): void {
  for (const [token, lease] of Object.entries(state.live)) {
    if (lease.host === HOST) {
      if (lease.pid === process.pid) {
        if (localLiveTokens.has(token)) lease.seenAt = now
        else delete state.live[token]
      } else if (!isProcessAlive(lease.pid)) {
        delete state.live[token]
      } else {
        const currentStart = lease.processStart ? processStartTime(lease.pid) : null
        if (lease.processStart && currentStart !== null) {
          if (currentStart !== lease.processStart) delete state.live[token]
        } else if (!lease.processStart && now - lease.seenAt > LIVE_LEASE_MS) {
          delete state.live[token]
        }
      }
    } else if (now - lease.seenAt > LIVE_LEASE_MS) {
      delete state.live[token]
    }
  }
  pruneTimestampList(state.startsByUser, START_WINDOW_MS, now)
  pruneTimestampList(state.startsByIp, START_WINDOW_MS, now)
  for (const name of Object.keys(state.rates)) {
    const records = state.rates[name]!
    pruneTimestampList(records, MAX_RATE_WINDOW_MS, now)
    if (Object.keys(records).length === 0) delete state.rates[name]
  }
}

/**
 * Small JSON state file in the shared workspace store. Every read and write
 * runs under the workspace lock, so server processes using the same store see
 * one shared set of live session slots and rate limit windows.
 */
export class SharedLimitStore {
  constructor(private readonly dir = defaultWorkspacesDir()) {}

  transaction<T>(now: number, task: (state: SharedLimitState) => T): Promise<T> {
    return withWorkspaceLock(
      LIMITS_LOCK_ID,
      () => {
        const limitsDir = join(this.dir, LIMITS_DIR)
        mkdirSync(limitsDir, { recursive: true })
        const statePath = join(limitsDir, STATE_FILE)
        let state = emptyState()
        try {
          state = parseState(readFileSync(statePath, 'utf8'))
        } catch {}
        pruneState(state, now)
        const result = task(state)
        const tempPath = join(limitsDir, `.state-${process.pid}-${crypto.randomUUID()}.tmp`)
        try {
          writeFileSync(tempPath, JSON.stringify(state), { mode: 0o600 })
          renameSync(tempPath, statePath)
        } catch (error) {
          try {
            rmSync(tempPath, { force: true })
          } catch {}
          throw error
        }
        return result
      },
      this.dir,
    )
  }
}

type ReserveResult = LimitFailure | { ok: true; token: string }

function fail(reason: SessionLimitReason, message: string): LimitFailure {
  return { ok: false, reason, message }
}

function reserveInState(
  state: SharedLimitState,
  userKey: string,
  ip: string,
  maxLiveSessions: number,
  now: number,
): ReserveResult {
  const live = Object.values(state.live)
  if (live.length >= maxLiveSessions) {
    return fail('global-capacity', GLOBAL_CAPACITY_MESSAGE)
  }
  if (live.filter((lease) => lease.userKey === userKey).length >= MAX_LIVE_SESSIONS_PER_USER) {
    return fail(
      'user-live',
      'This account already has a live session. Close it before you start another.',
    )
  }
  if (live.filter((lease) => lease.ip === ip).length >= MAX_LIVE_SESSIONS_PER_IP) {
    return fail(
      'ip-live',
      'Too many live sessions from this network address. Wait for one to end and try again.',
    )
  }
  const userStarts = state.startsByUser[userKey] ?? []
  if (userStarts.length >= MAX_STARTS_PER_USER) {
    return fail(
      'user-start-rate',
      'This account started too many sessions. Wait a few minutes and try again.',
    )
  }
  const ipStarts = state.startsByIp[ip] ?? []
  if (ipStarts.length >= MAX_STARTS_PER_IP) {
    return fail(
      'ip-start-rate',
      'This network address started too many sessions. Wait a few minutes and try again.',
    )
  }

  const token = crypto.randomUUID()
  const processStart = processStartTime(process.pid)
  state.startsByUser[userKey] = [...userStarts, now]
  state.startsByIp[ip] = [...ipStarts, now]
  state.live[token] = {
    userKey,
    ip,
    host: HOST,
    pid: process.pid,
    seenAt: now,
    ...(processStart ? { processStart } : {}),
  }
  return { ok: true, token }
}

export class SessionLimiter {
  private readonly state = emptyState()

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly shared?: SharedLimitStore,
  ) {}

  /**
   * Checks the live session limits and the start rate limits, then reserves
   * one live slot. Call release() when the sandbox has stopped.
   */
  reserve(
    userKey: string,
    ip: string,
    maxLiveSessions = Number.POSITIVE_INFINITY,
  ): LimitResult | Promise<LimitResult> {
    const now = this.now()
    const shared = this.shared
    if (!shared) {
      pruneState(this.state, now)
      const result = reserveInState(this.state, userKey, ip, maxLiveSessions, now)
      if (!result.ok) return result
      localLiveTokens.add(result.token)
      return { ok: true, release: this.releaseToken(result.token) }
    }

    return this.reserveShared(shared, userKey, ip, maxLiveSessions, now)
  }

  private async reserveShared(
    shared: SharedLimitStore,
    userKey: string,
    ip: string,
    maxLiveSessions: number,
    now: number,
  ): Promise<LimitResult> {
    let token: string | null = null
    try {
      const result = await shared.transaction(now, (state) => {
        const reserved = reserveInState(state, userKey, ip, maxLiveSessions, now)
        if (reserved.ok) {
          token = reserved.token
          localLiveTokens.add(reserved.token)
        }
        return reserved
      })
      if (!result.ok) return result
      return { ok: true, release: this.releaseToken(result.token, shared) }
    } catch (error) {
      if (token) localLiveTokens.delete(token)
      throw error
    }
  }

  /** Refreshes local live leases and drops expired records. */
  prune(now = this.now()): void | Promise<void> {
    if (!this.shared) {
      pruneState(this.state, now)
      return
    }
    return this.shared.transaction(now, () => undefined)
  }

  private releaseToken(
    token: string,
    shared?: SharedLimitStore,
  ): () => void | Promise<void> {
    let released = false
    return () => {
      if (released) return
      released = true
      if (!shared) {
        delete this.state.live[token]
        localLiveTokens.delete(token)
        return
      }
      return shared
        .transaction(this.now(), (state) => {
          delete state.live[token]
        })
        .catch(() => {
          // The lease expires or is removed when the process or host is gone.
        })
        .finally(() => {
          localLiveTokens.delete(token)
        })
    }
  }
}

type SharedRateLimiterOptions = {
  store: SharedLimitStore
  name: string
}

/** Sliding-window counter for sign-in failures and HTTP API rate limits. */
export class RateLimiter {
  private records: Record<string, number[]> = {}

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
    private readonly shared?: SharedRateLimiterOptions,
  ) {}

  private fresh(records: Record<string, number[]>, key: string, now: number): number[] {
    const fresh = (records[key] ?? []).filter((time) => now - time < this.windowMs)
    if (fresh.length === 0) delete records[key]
    else records[key] = fresh
    return fresh
  }

  private withRecords<T>(now: number, task: (records: Record<string, number[]>) => T): T | Promise<T> {
    const shared = this.shared
    if (!shared) return task(this.records)
    return shared.store.transaction(now, (state) => {
      const records = (state.rates[shared.name] ??= {})
      return task(records)
    })
  }

  /** True when the key is under its limit now. */
  canUse(key: string): boolean | Promise<boolean> {
    const now = this.now()
    return this.withRecords(now, (records) => this.fresh(records, key, now).length < this.limit)
  }

  /** Records one hit when the key is under its limit. */
  take(key: string): boolean | Promise<boolean> {
    const now = this.now()
    return this.withRecords(now, (records) => {
      const fresh = this.fresh(records, key, now)
      if (fresh.length >= this.limit) return false
      records[key] = [...fresh, now]
      return true
    })
  }

  /** Records one hit without a limit check, for counting failed attempts. */
  record(key: string): void | Promise<void> {
    const now = this.now()
    return this.withRecords(now, (records) => {
      const fresh = this.fresh(records, key, now)
      records[key] = [...fresh, now]
    })
  }

  retryAfterSeconds(key: string): number | Promise<number> {
    const now = this.now()
    return this.withRecords(now, (records) => {
      const fresh = this.fresh(records, key, now)
      if (fresh.length < this.limit) return 0
      // Wait until enough of the oldest records expire to drop below the limit.
      const oldest = fresh[fresh.length - this.limit]!
      return Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000))
    })
  }

  reset(key: string): void | Promise<void> {
    const now = this.now()
    return this.withRecords(now, (records) => {
      delete records[key]
    })
  }

  prune(now = this.now()): void | Promise<void> {
    return this.withRecords(now, (records) => {
      for (const key of Object.keys(records)) this.fresh(records, key, now)
    })
  }
}

/** Returns the longest retry wait when either limiter blocks the keys. */
export async function blockedRetrySeconds(
  userLimiter: RateLimiter,
  userKey: string,
  ipLimiter: RateLimiter,
  ipKey: string,
): Promise<number | null> {
  const [userRetry, ipRetry] = await Promise.all([
    userLimiter.retryAfterSeconds(userKey),
    ipLimiter.retryAfterSeconds(ipKey),
  ])
  return userRetry === 0 && ipRetry === 0 ? null : Math.max(userRetry, ipRetry)
}
