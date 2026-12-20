import { normalizeEmail, SIGN_IN_NOT_CONFIGURED, type AllowlistAuth } from './auth'
import type { AuthFlow } from './auth-flow'
import { tokensMatch } from './crypto'
import {
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SECONDS,
} from './github-oauth'
import {
  clearCookieHeader,
  cookieValue,
  json,
  redirectResponse,
  secureSuffix,
} from './http'
import { blockedRetrySeconds } from './limits'
import { logError } from './log'

export type GitHubSignInDeps = {
  auth: AllowlistAuth
  flow: AuthFlow
}

export type GitHubSignIn = {
  start(req: Request, ip: string): Promise<Response>
  callback(req: Request, url: URL, ip: string): Promise<Response>
}

/** Public base URL for the GitHub OAuth callback. */
function publicBaseUrl(req: Request): string {
  const configured = (process.env.TERMINAL_PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? '').trim()
  if (configured) {
    try {
      return new URL(configured).origin
    } catch {}
  }
  const forwardedProto = req.headers
    .get('x-forwarded-proto')
    ?.split(',')[0]
    ?.trim()
    .toLowerCase()
  const proto = forwardedProto === 'https' ? 'https' : 'http'
  const host = req.headers.get('host')?.trim() || new URL(req.url).host
  return `${proto}://${host}`
}

function oauthRedirectUri(req: Request): string {
  return `${publicBaseUrl(req)}/api/auth/github/callback`
}

function oauthStateCookieHeader(req: Request, state: string): string {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${OAUTH_STATE_MAX_AGE_SECONDS}${secureSuffix(req)}`
}

/**
 * GitHub OAuth start and callback flow. State signing lives in GitHubOAuth;
 * completion, failure recording, limiter reset, and session teardown use the
 * same shared auth-flow helpers as shared-code sign-in.
 */
export function createGitHubSignIn(deps: GitHubSignInDeps): GitHubSignIn {
  const { auth, flow } = deps
  const github = auth.github

  async function start(req: Request, ip: string): Promise<Response> {
    if (!auth.methods().github) {
      flow.recordSignInFailure('not-configured', ip, null)
      return json({ error: SIGN_IN_NOT_CONFIGURED }, 503)
    }
    if (flow.localOpen) return redirectResponse('/', [], {}, 303)
    let ipRetry: number
    try {
      ipRetry = await flow.signInFailuresByIp.retryAfterSeconds(ip)
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
    }
    if (ipRetry > 0) {
      const seconds = flow.recordRateLimited(ipRetry, ip, null, `ip:${ip}`)
      if ((req.headers.get('accept') ?? '').toLowerCase().includes('text/html')) {
        return redirectResponse(
          '/?auth_error=rate-limited',
          [],
          { 'Retry-After': String(seconds) },
          303,
        )
      }
      return flow.rateLimitJsonResponse(seconds)
    }
    const state = github.createOAuthState()
    return redirectResponse(
      github.authorizeUrl(oauthRedirectUri(req), state),
      [oauthStateCookieHeader(req, state)],
      {},
      302,
    )
  }

  async function callback(req: Request, url: URL, ip: string): Promise<Response> {
    const clearState = () => clearCookieHeader(req, OAUTH_STATE_COOKIE)
    const errorRedirect = (code: string, retryAfterSeconds?: number): Response =>
      redirectResponse(
        `/?auth_error=${encodeURIComponent(code)}`,
        [clearState()],
        retryAfterSeconds !== undefined && retryAfterSeconds > 0
          ? { 'Retry-After': String(Math.max(1, retryAfterSeconds)) }
          : {},
        303,
      )
    const failOAuth = async (
      reason: Parameters<AuthFlow['recordSignInFailure']>[0],
      errorCode: string,
      email: string | null = null,
      emailKey: string | null = null,
    ): Promise<Response> => {
      await flow.recordFailedAttempt(ip, emailKey)
      flow.recordSignInFailure(reason, ip, email)
      return errorRedirect(errorCode)
    }

    if (!auth.methods().github) {
      flow.recordSignInFailure('not-configured', ip, null)
      return errorRedirect('not-configured')
    }
    let ipRetry: number
    try {
      ipRetry = await flow.signInFailuresByIp.retryAfterSeconds(ip)
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return errorRedirect('unavailable')
    }
    if (ipRetry > 0) {
      const seconds = flow.recordRateLimited(ipRetry, ip, null, `ip:${ip}:oauth`)
      return errorRedirect('rate-limited', seconds)
    }

    const stateParam = url.searchParams.get('state')
    const stateCookie = cookieValue(req, OAUTH_STATE_COOKIE)
    const stateValid = Boolean(
      stateParam &&
        stateCookie &&
        tokensMatch(stateParam, stateCookie) &&
        github.verifyOAuthState(stateParam),
    )
    if (!stateValid) {
      return failOAuth('oauth-state', 'oauth-state')
    }

    const providerError = url.searchParams.get('error')
    if (providerError) {
      return providerError === 'access_denied'
        ? failOAuth('oauth-denied', 'oauth-denied')
        : failOAuth('oauth-failed', 'oauth-failed')
    }
    const code = url.searchParams.get('code')?.trim() ?? ''
    if (!code) return failOAuth('oauth-failed', 'oauth-failed')

    const exchanged = await github.exchangeCode(code, oauthRedirectUri(req))
    if (!exchanged.ok) {
      return exchanged.reason === 'unavailable'
        ? failOAuth('oauth-unavailable', 'github-unavailable')
        : failOAuth('oauth-failed', 'oauth-failed')
    }
    const profile = await github.fetchVerifiedEmails(exchanged.accessToken)
    if (!profile.ok) {
      if (profile.reason === 'unverified') {
        return failOAuth('email-unverified', 'email-unverified')
      }
      return profile.reason === 'unavailable'
        ? failOAuth('oauth-unavailable', 'github-unavailable')
        : failOAuth('oauth-failed', 'oauth-failed')
    }
    const verifiedEmails = profile.emails
      .map(normalizeEmail)
      .filter((candidate): candidate is string => candidate !== null)
    if (verifiedEmails.length === 0) {
      return failOAuth('email-unverified', 'email-unverified')
    }
    // Use the primary verified email when allowed; otherwise use another
    // verified allowlisted email on the same GitHub account.
    const email = verifiedEmails.find((candidate) => auth.allowedEmail(candidate))
    const candidate = email ?? verifiedEmails[0]!

    let retry: number | null
    try {
      retry = await blockedRetrySeconds(
        flow.signInFailuresByEmail,
        candidate,
        flow.signInFailuresByIp,
        ip,
      )
    } catch (error) {
      logError('Could not check sign-in attempts', error)
      return errorRedirect('unavailable')
    }
    if (retry !== null) {
      const seconds = flow.recordRateLimited(
        retry,
        ip,
        candidate,
        `account:${ip}:${candidate}:oauth`,
      )
      return errorRedirect('rate-limited', seconds)
    }
    if (!email) {
      return failOAuth('not-allowed', 'not-allowed', candidate, candidate)
    }

    await flow.resetFailedAttempts(ip, email)
    const cookies = await flow.completeSignIn(req, email, [clearState()])
    return redirectResponse('/', cookies, {}, 303)
  }

  return { start, callback }
}
