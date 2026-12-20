import {
  AUTH_COOKIE,
  LOCAL_DEV_EMAIL,
  normalizeEmail,
  SHARED_CODE_DISABLED,
  SIGN_IN_NOT_CONFIGURED,
  workspaceIdForEmail,
  type AllowlistAuth,
} from './auth'
import { createAuthFlow, type AuthFlowDeps } from './auth-flow'
import { createGitHubSignIn } from './github-sign-in'
import {
  clearCookieHeader,
  json,
  SESSION_COOKIE,
  sessionIdFrom,
} from './http'
import { blockedRetrySeconds, normalizeClientIp } from './limits'
import { logError } from './log'
import { readBodyLimited } from './upload'

const MAX_SIGN_IN_BODY_BYTES = 4096

export type AuthRoutesDeps = AuthFlowDeps

export type AuthRoutes = {
  handle(
    req: Request,
    url: URL,
    socketAddress?: string | null,
  ): Promise<Response | null>
  currentUser(req: Request): string | null
}

/**
 * `/api/auth/*` route dispatch, local shared-code sign-in, and sign-out.
 * GitHub OAuth start/callback lives in github-sign-in.ts. Both methods use the
 * same auth-flow helpers for completion, failures, limiter resets, and session
 * teardown.
 */
export function createAuthRoutes(deps: AuthRoutesDeps): AuthRoutes {
  const { auth, manager, localOpen } = deps
  const flow = createAuthFlow(deps)
  const githubSignIn = createGitHubSignIn({ auth, flow })
  const decoder = new TextDecoder()

  async function handleCodeSignIn(req: Request, ip: string): Promise<Response> {
    if (!auth.configured()) {
      flow.recordSignInFailure('not-configured', ip, null)
      return json({ error: SIGN_IN_NOT_CONFIGURED }, 503)
    }
    if (!auth.methods().code) {
      return json({ error: SHARED_CODE_DISABLED }, 403)
    }
    let ipRetry: number
    try {
      ipRetry = await flow.signInFailuresByIp.retryAfterSeconds(ip)
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
    }
    if (ipRetry > 0) {
      const seconds = flow.recordRateLimited(ipRetry, ip, null, `ip:${ip}`)
      return flow.rateLimitJsonResponse(seconds)
    }
    const mediaType = (req.headers.get('content-type') ?? '')
      .split(';', 1)[0]!
      .trim()
      .toLowerCase()
    if (mediaType !== 'application/json') {
      return json({ error: 'Send JSON with email and code.' }, 415)
    }
    const bodyBytes = await readBodyLimited(req, MAX_SIGN_IN_BODY_BYTES)
    if (!bodyBytes) {
      await flow.recordFailedAttempt(ip, null)
      flow.recordSignInFailure('body-too-large', ip, null)
      return json({ error: 'Request body is too large.' }, 413)
    }
    const rawBody = decoder.decode(bodyBytes)
    let body: Record<string, unknown>
    try {
      const parsed = JSON.parse(rawBody) as unknown
      if (!parsed || typeof parsed !== 'object') throw new Error('bad body')
      body = parsed as Record<string, unknown>
    } catch {
      await flow.recordFailedAttempt(ip, null)
      flow.recordSignInFailure('bad-request', ip, null)
      return json({ error: 'Send JSON with email and code.' }, 400)
    }
    const emailInput = typeof body.email === 'string' ? body.email : ''
    const normalizedEmail = normalizeEmail(emailInput)
    const attemptedEmail =
      normalizedEmail ?? (emailInput.trim().toLowerCase().slice(0, 254) || null)
    const emailKey =
      normalizedEmail ?? `invalid:${emailInput.trim().toLowerCase().slice(0, 80)}`
    let retry: number | null
    try {
      retry = await blockedRetrySeconds(
        flow.signInFailuresByEmail,
        emailKey,
        flow.signInFailuresByIp,
        ip,
      )
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
    }
    if (retry !== null) {
      const seconds = flow.recordRateLimited(retry, ip, attemptedEmail, `account:${ip}:${emailKey}`)
      return flow.rateLimitJsonResponse(seconds)
    }
    const result = auth.signIn(emailInput, body.code)
    if (!result.ok) {
      await flow.recordFailedAttempt(ip, emailKey)
      flow.recordSignInFailure('wrong-credentials', ip, attemptedEmail)
      return json({ error: result.error }, 401)
    }
    await flow.resetFailedAttempts(ip, emailKey)

    const cookies = await flow.completeSignIn(req, result.email)
    return json({ ok: true, email: result.email }, 200, cookies)
  }

  async function handle(
    req: Request,
    url: URL,
    socketAddress?: string | null,
  ): Promise<Response | null> {
    switch (url.pathname) {
      case '/api/auth/me': {
        if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
        const email = flow.currentUser(req)
        return json({
          configured: auth.configured(),
          methods: auth.methods(),
          signedIn: email !== null,
          ...(email ? { email } : {}),
          ...(localOpen ? { local: true } : {}),
        })
      }
      case '/api/auth/github/start': {
        if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
        const ip = normalizeClientIp(req, socketAddress)
        return githubSignIn.start(req, ip)
      }
      case '/api/auth/github/callback': {
        if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
        const ip = normalizeClientIp(req, socketAddress)
        return githubSignIn.callback(req, url, ip)
      }
      case '/api/auth/sign-in': {
        if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
        if (localOpen) return json({ ok: true, email: LOCAL_DEV_EMAIL })
        const ip = normalizeClientIp(req, socketAddress)
        return handleCodeSignIn(req, ip)
      }
      case '/api/auth/sign-out': {
        if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
        const user = flow.currentUser(req)
        const current = sessionIdFrom(req)
        if (user && current) {
          await manager.endSession(
            current,
            'stopped',
            'You signed out. Start a new session after you sign in.',
            workspaceIdForEmail(user),
          )
        }
        return json({ ok: true }, 200, [
          clearCookieHeader(req, AUTH_COOKIE),
          clearCookieHeader(req, SESSION_COOKIE),
        ])
      }
      default:
        return null
    }
  }

  return { handle, currentUser: flow.currentUser }
}
