import { auditLog, type SignInFailureReason } from './audit'
import {
  AUTH_COOKIE,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  LOCAL_DEV_EMAIL,
  workspaceIdForEmail,
  type AllowlistAuth,
} from './auth'
import {
  cookieHeader,
  cookieValue,
  json,
  SESSION_COOKIE,
  SESSION_COOKIE_MAX_AGE_SECONDS,
  sessionIdFrom,
} from './http'
import { SIGN_IN_WINDOW_MS, type RateLimiter } from './limits'
import { logError } from './log'
import { operatorMetrics } from './metrics'
import type { SessionManager } from './session'

export type AuthFlowDeps = {
  auth: AllowlistAuth
  manager: Pick<SessionManager, 'endSession'>
  signInFailuresByEmail: RateLimiter
  signInFailuresByIp: RateLimiter
  localOpen: boolean
}

export type AuthFlow = {
  readonly localOpen: boolean
  readonly signInFailuresByEmail: RateLimiter
  readonly signInFailuresByIp: RateLimiter
  currentUser(req: Request): string | null
  completeSignIn(
    req: Request,
    email: string,
    extraCookies?: string[],
  ): Promise<string[]>
  recordSignInFailure(
    reason: SignInFailureReason,
    ip: string,
    email: string | null,
    retryAfterSeconds?: number,
  ): void
  recordFailedAttempt(ip: string, emailKey: string | null): Promise<void>
  resetFailedAttempts(ip: string, emailKey: string): Promise<void>
  recordRateLimited(
    retryAfterSeconds: number,
    ip: string,
    attemptedEmail: string | null,
    auditKey: string,
  ): number
  checkIpRateLimit(
    ip: string,
    auditKey: string,
  ): Promise<{ ok: true; retryAfter: number | null } | { ok: false }>
  rateLimitJsonResponse(seconds: number): Response
}

/**
 * Shared sign-in plumbing for every auth method: account cookie checks, cookie
 * issue, session teardown on re-sign-in, failure auditing, and limiter
 * record/reset helpers.
 */
export function createAuthFlow(deps: AuthFlowDeps): AuthFlow {
  const { auth, manager, signInFailuresByEmail, signInFailuresByIp, localOpen } = deps
  const recentRateLimitAudits = new Map<string, number>()

  function shouldRecordRateLimit(key: string): boolean {
    const now = Date.now()
    for (const [entry, at] of recentRateLimitAudits) {
      if (now - at >= SIGN_IN_WINDOW_MS) recentRateLimitAudits.delete(entry)
    }
    const previous = recentRateLimitAudits.get(key)
    if (previous !== undefined && now - previous < SIGN_IN_WINDOW_MS) return false
    recentRateLimitAudits.set(key, now)
    return true
  }

  function recordSignInFailure(
    reason: SignInFailureReason,
    ip: string,
    email: string | null,
    retryAfterSeconds?: number,
  ): void {
    auditLog.record({
      event: 'sign_in.failed',
      email,
      ip,
      reason,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    })
    operatorMetrics.recordSignInFailure(reason)
  }

  /** Throttles repeated rate-limit audit records and returns the retry wait. */
  function recordRateLimited(
    retryAfterSeconds: number,
    ip: string,
    attemptedEmail: string | null,
    auditKey: string,
  ): number {
    const seconds = Math.max(1, retryAfterSeconds)
    // Repeated blocked requests must not fill the audit log or disk.
    if (shouldRecordRateLimit(auditKey)) {
      recordSignInFailure('rate-limited', ip, attemptedEmail, seconds)
    }
    return seconds
  }

  /** Returns retry seconds when blocked, null when allowed, or ok false on limiter error. */
  async function checkIpRateLimit(
    ip: string,
    auditKey: string,
  ): Promise<{ ok: true; retryAfter: number | null } | { ok: false }> {
    try {
      const retryAfter = await signInFailuresByIp.retryAfterSeconds(ip)
      if (retryAfter <= 0) return { ok: true, retryAfter: null }
      return { ok: true, retryAfter: recordRateLimited(retryAfter, ip, null, auditKey) }
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return { ok: false }
    }
  }

  function rateLimitJsonResponse(seconds: number): Response {
    return json(
      { error: 'Too many sign-in attempts. Wait a few minutes and try again.' },
      429,
      [],
      { 'Retry-After': String(seconds) },
    )
  }

  function currentUser(req: Request): string | null {
    if (localOpen) return LOCAL_DEV_EMAIL
    return auth.verifyToken(cookieValue(req, AUTH_COOKIE))
  }

  /** Records a failed attempt for the IP and optional email keys. */
  async function recordFailedAttempt(ip: string, emailKey: string | null): Promise<void> {
    const tasks: Promise<unknown>[] = [Promise.resolve(signInFailuresByIp.record(ip))]
    if (emailKey) tasks.push(Promise.resolve(signInFailuresByEmail.record(emailKey)))
    await Promise.all(tasks).catch((error) =>
      logError('Could not record sign-in failure', error),
    )
  }

  async function resetFailedAttempts(ip: string, emailKey: string): Promise<void> {
    await Promise.all([
      Promise.resolve(signInFailuresByIp.reset(ip)),
      Promise.resolve(signInFailuresByEmail.reset(emailKey)),
    ]).catch((error) => logError('Could not reset sign-in failures', error))
  }

  /** Shared completion path for GitHub OAuth and shared-code sign-in. */
  async function completeSignIn(
    req: Request,
    email: string,
    extraCookies: string[] = [],
  ): Promise<string[]> {
    const previousUser = currentUser(req)
    const previousSession = sessionIdFrom(req)
    if (previousSession) {
      await manager.endSession(
        previousSession,
        'stopped',
        'You signed in again. Start a new session to continue.',
        workspaceIdForEmail(previousUser ?? email),
      )
    }
    return [
      cookieHeader(req, AUTH_COOKIE, auth.createToken(email), AUTH_COOKIE_MAX_AGE_SECONDS),
      cookieHeader(
        req,
        SESSION_COOKIE,
        crypto.randomUUID(),
        SESSION_COOKIE_MAX_AGE_SECONDS,
      ),
      ...extraCookies,
    ]
  }

  return {
    localOpen,
    signInFailuresByEmail,
    signInFailuresByIp,
    currentUser,
    completeSignIn,
    recordSignInFailure,
    recordFailedAttempt,
    resetFailedAttempts,
    recordRateLimited,
    checkIpRateLimit,
    rateLimitJsonResponse,
  }
}
