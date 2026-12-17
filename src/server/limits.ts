import { isIP } from 'node:net'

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

export type LimitResult =
  | { ok: true; release: () => void }
  | { ok: false; message: string; reason: SessionLimitReason }

export class SessionLimiter {
  private liveByUser = new Map<string, number>()
  private liveByIp = new Map<string, number>()
  private startsByUser = new Map<string, number[]>()
  private startsByIp = new Map<string, number[]>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  /**
   * Checks the live session limits and the start rate limits, then reserves
   * one live slot. Call release() when the sandbox has stopped.
   */
  reserve(userKey: string, ip: string): LimitResult {
    const now = this.now()
    const userStarts = this.recentStarts(this.startsByUser, userKey, now)
    const ipStarts = this.recentStarts(this.startsByIp, ip, now)
    if ((this.liveByUser.get(userKey) ?? 0) >= MAX_LIVE_SESSIONS_PER_USER) {
      return {
        ok: false,
        reason: 'user-live',
        message: 'This account already has a live session. Close it before you start another.',
      }
    }
    if ((this.liveByIp.get(ip) ?? 0) >= MAX_LIVE_SESSIONS_PER_IP) {
      return {
        ok: false,
        reason: 'ip-live',
        message:
          'Too many live sessions from this network address. Wait for one to end and try again.',
      }
    }
    if (userStarts.length >= MAX_STARTS_PER_USER) {
      return {
        ok: false,
        reason: 'user-start-rate',
        message: 'This account started too many sessions. Wait a few minutes and try again.',
      }
    }
    if (ipStarts.length >= MAX_STARTS_PER_IP) {
      return {
        ok: false,
        reason: 'ip-start-rate',
        message: 'This network address started too many sessions. Wait a few minutes and try again.',
      }
    }

    userStarts.push(now)
    ipStarts.push(now)
    this.startsByUser.set(userKey, userStarts)
    this.startsByIp.set(ip, ipStarts)
    this.liveByUser.set(userKey, (this.liveByUser.get(userKey) ?? 0) + 1)
    this.liveByIp.set(ip, (this.liveByIp.get(ip) ?? 0) + 1)

    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        this.decrement(this.liveByUser, userKey)
        this.decrement(this.liveByIp, ip)
      },
    }
  }

  /** Drops start records outside the time window. */
  prune(now = this.now()): void {
    for (const map of [this.startsByUser, this.startsByIp]) {
      for (const [key, times] of map) {
        const fresh = times.filter((time) => now - time < START_WINDOW_MS)
        if (fresh.length === 0) map.delete(key)
        else map.set(key, fresh)
      }
    }
  }

  private recentStarts(
    map: Map<string, number[]>,
    key: string,
    now: number,
  ): number[] {
    const fresh = (map.get(key) ?? []).filter((time) => now - time < START_WINDOW_MS)
    if (fresh.length === 0) map.delete(key)
    else map.set(key, fresh)
    return fresh
  }

  private decrement(map: Map<string, number>, key: string): void {
    const next = (map.get(key) ?? 0) - 1
    if (next <= 0) map.delete(key)
    else map.set(key, next)
  }
}

/** Sliding-window counter for sign-in failures and HTTP API rate limits. */
export class RateLimiter {
  private records = new Map<string, number[]>()

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private fresh(key: string, now: number): number[] {
    const fresh = (this.records.get(key) ?? []).filter(
      (time) => now - time < this.windowMs,
    )
    if (fresh.length === 0) this.records.delete(key)
    else this.records.set(key, fresh)
    return fresh
  }

  /** True when the key is under its limit now. */
  canUse(key: string): boolean {
    return this.fresh(key, this.now()).length < this.limit
  }

  /** Records one hit when the key is under its limit. */
  take(key: string): boolean {
    const now = this.now()
    const fresh = this.fresh(key, now)
    if (fresh.length >= this.limit) return false
    fresh.push(now)
    this.records.set(key, fresh)
    return true
  }

  /** Records one hit without a limit check, for counting failed attempts. */
  record(key: string): void {
    const now = this.now()
    const fresh = this.fresh(key, now)
    fresh.push(now)
    this.records.set(key, fresh)
  }

  retryAfterSeconds(key: string): number {
    const now = this.now()
    const fresh = this.fresh(key, now)
    if (fresh.length < this.limit) return 0
    // Wait until enough of the oldest records expire to drop below the limit.
    const oldest = fresh[fresh.length - this.limit]!
    return Math.max(1, Math.ceil((this.windowMs - (now - oldest)) / 1000))
  }

  reset(key: string): void {
    this.records.delete(key)
  }

  prune(now = this.now()): void {
    for (const key of [...this.records.keys()]) this.fresh(key, now)
  }
}
