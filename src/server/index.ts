import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { buildWorkspaceZip } from './archive'
import { auditLog, type SignInFailureReason } from './audit'
import {
  AllowlistAuth,
  AUTH_COOKIE,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  LOCAL_DEV_EMAIL,
  normalizeEmail,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SECONDS,
  SHARED_CODE_DISABLED,
  sharedCodeAllowed,
  SIGN_IN_NOT_CONFIGURED,
  workspaceIdForEmail,
} from './auth'
import { projectRoot } from './container'
import { GitHubOAuth } from './github-oauth'
import {
  API_RATE_WINDOW_MS,
  MAX_LIVE_SESSIONS_PER_IP,
  MAX_LIVE_SESSIONS_PER_USER,
  MAX_REQUESTS_PER_IP,
  MAX_REQUESTS_PER_USER,
  MAX_SIGN_IN_FAILURES_PER_EMAIL,
  MAX_SIGN_IN_FAILURES_PER_IP,
  MAX_STARTS_PER_IP,
  MAX_STARTS_PER_USER,
  normalizeClientIp,
  RateLimiter,
  SessionLimiter,
  SharedLimitStore,
  SIGN_IN_WINDOW_MS,
} from './limits'
import { parsePort, resolveListenHost } from './listen'
import { operatorMetrics } from './metrics'
import { createContainerRuntime } from './runtime'
import { sandboxCgroups } from './sandbox-cgroup'
import {
  acquireServerInstanceLease,
  type ServerInstanceLease,
} from './server-instance-lock'
import {
  SANDBOX_MAX_CPU_PERCENT,
  SANDBOX_MAX_CPU_SECONDS,
  SANDBOX_MAX_DISK_BYTES,
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MAX_PROCESSES,
} from './sandbox-limits'
import {
  MAX_SESSIONS,
  SESSION_TTL_MS,
  SessionManager,
} from './session'
import {
  TEST_SKIP_E2B_RESET_WARNING,
  testSkipE2BReset,
  testThrowOnRequest,
} from './test-hooks'
import { MAX_UPLOAD_BODY_BYTES, readBodyLimited, saveUploads } from './upload'
import {
  measureUsage,
  pruneWorkspaces,
  WORKSPACE_FILE_MAX_BYTES,
  WORKSPACE_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  workspaceStoreReady,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

const port = parsePort(process.env.PORT)
const metricsToken = (process.env.TERMINAL_METRICS_TOKEN ?? '').trim()
const clientDir = join(projectRoot, 'dist')
const runtime = createContainerRuntime()
const workspacesDir = defaultWorkspacesDir()
const limitStore = new SharedLimitStore(workspacesDir)
const manager = new SessionManager(runtime, new SessionLimiter(() => Date.now(), limitStore))
const githubOAuth = new GitHubOAuth()
const auth = new AllowlistAuth({
  githubConfigured: githubOAuth.configured(),
  allowSharedCode: sharedCodeAllowed(runtime.name),
})
// Local development runs on the local runtime and only outside production.
// It is open when sign-in is not configured, or when TERMINAL_LOCAL_OPEN=1 is
// set. Open local development listens on loopback unless TERMINAL_HOST is set.
// Production and the managed runtime always require sign-in so a public server
// cannot start in an open state.
const localOpen =
  runtime.name === 'local' &&
  process.env.NODE_ENV !== 'production' &&
  (!auth.configured() || process.env.TERMINAL_LOCAL_OPEN === '1')
const listen = resolveListenHost(process.env, localOpen)
// Managed startup cleanup kills every sandbox tagged for this E2B project.
// Hold a renewable lease first so a second server on the same workspace store
// cannot start and kill live sessions.
let serverLease: ServerInstanceLease | null = null
if (runtime.name === 'managed') {
  try {
    serverLease = await acquireServerInstanceLease(workspacesDir)
  } catch (error) {
    console.error(
      `Could not lease the workspace store at ${workspacesDir}: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }
  if (!serverLease) {
    console.error(
      `Another coding terminal server already uses the workspace store at ${workspacesDir}. Stop it before you start this server. Run one server for each workspace store and E2B project.`,
    )
    process.exit(1)
  }
  process.on('exit', () => serverLease?.release())
}
const skipManagedStartupE2B = runtime.name === 'managed' && testSkipE2BReset()
if (skipManagedStartupE2B) {
  console.warn(TEST_SKIP_E2B_RESET_WARNING)
}
if (!skipManagedStartupE2B) {
  try {
    if (runtime.name === 'managed' && !runtime.ready()) {
      throw new Error('E2B_API_KEY is not set. Set E2B_API_KEY for the managed runtime.')
    }
    await manager.reset()
    await runtime.preflight?.()
  } catch (error) {
    console.error(
      `Managed E2B startup check failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }
}
await pruneWorkspaces()
manager.startSweeper()
const WORKSPACE_CLEANUP_MS = 60 * 60 * 1000
const workspaceCleanup = setInterval(() => {
  void pruneWorkspaces()
}, WORKSPACE_CLEANUP_MS)

const signInFailuresByEmail = new RateLimiter(
  MAX_SIGN_IN_FAILURES_PER_EMAIL,
  SIGN_IN_WINDOW_MS,
  () => Date.now(),
  { store: limitStore, name: 'sign-in-email' },
)
const signInFailuresByIp = new RateLimiter(
  MAX_SIGN_IN_FAILURES_PER_IP,
  SIGN_IN_WINDOW_MS,
  () => Date.now(),
  { store: limitStore, name: 'sign-in-ip' },
)
const apiLimitsByUser = new RateLimiter(
  MAX_REQUESTS_PER_USER,
  API_RATE_WINDOW_MS,
  () => Date.now(),
  { store: limitStore, name: 'api-user' },
)
const apiLimitsByIp = new RateLimiter(
  MAX_REQUESTS_PER_IP,
  API_RATE_WINDOW_MS,
  () => Date.now(),
  { store: limitStore, name: 'api-ip' },
)
const uploadsInProgress = new Set<string>()
const WORKSPACE_READY_CACHE_MS = 5000
let workspaceReadyCache: { value: boolean; checkedAt: number } | null = null
let shuttingDown = false
function cachedWorkspaceStoreReady(): boolean {
  const now = Date.now()
  if (workspaceReadyCache && now - workspaceReadyCache.checkedAt < WORKSPACE_READY_CACHE_MS) {
    return workspaceReadyCache.value
  }
  const value = workspaceStoreReady()
  workspaceReadyCache = { value, checkedAt: now }
  return value
}
function readinessSnapshot() {
  const containerImageReady = runtime.ready()
  const workspaceStoreReady = cachedWorkspaceStoreReady()
  const authConfigured = auth.configured()
  const signInRequired = !localOpen
  const ready =
    containerImageReady &&
    workspaceStoreReady &&
    (!signInRequired || authConfigured) &&
    !shuttingDown
  return {
    ready,
    containerImageReady,
    workspaceStoreReady,
    runtime: runtime.name,
    authConfigured,
    signInRequired,
    shuttingDown,
  }
}
const RATE_LIMIT_CLEANUP_MS = 60 * 1000
const recentRateLimitAudits = new Map<string, number>()
function shouldRecordRateLimit(key: string): boolean {
  const now = Date.now()
  for (const [entry, at] of recentRateLimitAudits) {
    if (now - at >= SIGN_IN_WINDOW_MS) recentRateLimitAudits.delete(entry)
  }
  const previous = recentRateLimitAudits.get(key)
  if (previous !== undefined) return false
  recentRateLimitAudits.set(key, now)
  return true
}
const rateLimitCleanup = setInterval(() => {
  void Promise.all([
    signInFailuresByEmail.prune(),
    signInFailuresByIp.prune(),
    apiLimitsByUser.prune(),
    apiLimitsByIp.prune(),
  ]).catch(() => {})
}, RATE_LIMIT_CLEANUP_MS)

const COOKIE = 'ct_session'
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const MAX_SIGN_IN_BODY_BYTES = 4096
const encoder = new TextEncoder()
const decoder = new TextDecoder()

// Signs a short-lived token for each session. The token proves that the
// WebSocket client came from this site, even behind a preview proxy that
// rewrites the Host header.
const tokenKey = crypto.subtle.importKey(
  'raw',
  crypto.getRandomValues(new Uint8Array(32)),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign'],
)

async function wsToken(sessionId: string): Promise<string> {
  const signature = await crypto.subtle.sign('HMAC', await tokenKey, encoder.encode(sessionId))
  return Buffer.from(signature).toString('base64url')
}

function tokensMatch(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
}

const PAGE_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=') || null
  }
  return null
}

function sessionIdFrom(req: Request): string | null {
  const value = cookieValue(req, COOKIE)
  return value && ID_PATTERN.test(value) ? value : null
}

// Add Secure when a proxy reports HTTPS, so the cookie never travels in clear text.
function secureSuffix(req: Request): string {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return proto === 'https' ? '; Secure' : ''
}

function authCookieHeader(req: Request, token: string): string {
  return `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}${secureSuffix(req)}`
}

function oauthStateCookieHeader(req: Request, state: string): string {
  return `${OAUTH_STATE_COOKIE}=${state}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${OAUTH_STATE_MAX_AGE_SECONDS}${secureSuffix(req)}`
}

function sessionCookieHeader(req: Request, id: string): string {
  return `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureSuffix(req)}`
}

function clearCookieHeader(req: Request, name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureSuffix(req)}`
}

function redirectResponse(
  location: string,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
  status = 303,
): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(null, { status, headers })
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

function json(
  body: unknown,
  status = 200,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(JSON.stringify(body), { status, headers })
}

function currentUser(req: Request): string | null {
  if (localOpen) return LOCAL_DEV_EMAIL
  return auth.verifyToken(cookieValue(req, AUTH_COOKIE))
}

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
    authCookieHeader(req, auth.createToken(email)),
    sessionCookieHeader(req, crypto.randomUUID()),
    ...extraCookies,
  ]
}

async function blockedRetrySeconds(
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

async function discardBody(req: Request): Promise<void> {
  if (!req.body) return
  const reader = req.body.getReader()
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value?.byteLength ?? 0
      if (total > MAX_UPLOAD_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        break
      }
    }
  } catch {
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function logError(scope: string, error: unknown): void {
  console.error(`${scope}: ${errorMessage(error)}`)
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

function signInRateLimitResponse(
  retryAfterSeconds: number,
  ip: string,
  attemptedEmail: string | null,
  auditKey: string,
): Response {
  const seconds = Math.max(1, retryAfterSeconds)
  // Repeated blocked requests must not fill the audit log or disk.
  if (shouldRecordRateLimit(auditKey)) {
    recordSignInFailure('rate-limited', ip, attemptedEmail, seconds)
  }
  return json(
    { error: 'Too many sign-in attempts. Wait a few minutes and try again.' },
    429,
    [],
    { 'Retry-After': String(seconds) },
  )
}

async function checkApiRateLimit(email: string, ip: string): Promise<Response | null> {
  try {
    const retry = await blockedRetrySeconds(apiLimitsByUser, email, apiLimitsByIp, ip)
    if (retry !== null) {
      return json(
        { error: 'Too many requests. Wait a moment and try again.' },
        429,
        [],
        { 'Retry-After': String(Math.max(1, retry)) },
      )
    }
    const [userTaken, ipTaken] = await Promise.all([
      apiLimitsByUser.take(email),
      apiLimitsByIp.take(ip),
    ])
    if (!userTaken || !ipTaken) {
      const [userRetry, ipRetry] = await Promise.all([
        apiLimitsByUser.retryAfterSeconds(email),
        apiLimitsByIp.retryAfterSeconds(ip),
      ])
      return json(
        { error: 'Too many requests. Wait a moment and try again.' },
        429,
        [],
        { 'Retry-After': String(Math.max(1, userRetry, ipRetry)) },
      )
    }
    return null
  } catch (error) {
    logError('Could not check request limits', error)
    return json({ error: 'Could not check request limits. Please try again.' }, 503)
  }
}

function serveStatic(req: Request, pathname: string): Response {
  if (!existsSync(clientDir)) {
    return new Response(
      'The page is not built yet. Run "bun run build" on the server.',
      { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
    )
  }
  let path = pathname
  try {
    path = decodeURIComponent(pathname)
  } catch {
    return new Response('Bad request', { status: 400 })
  }
  if (path.includes('\0')) return new Response('Bad request', { status: 400 })
  if (path === '/') path = '/index.html'
  const file = normalize(join(clientDir, path))
  if (file !== clientDir && !file.startsWith(clientDir + sep)) {
    return new Response('Not found', { status: 404 })
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    return new Response('Not found', { status: 404 })
  }
  const ext = extname(file)
  const immutable = path.startsWith('/assets/')
  const headers: Record<string, string> = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  }
  if (path === '/index.html') Object.assign(headers, PAGE_HEADERS)
  if (req.method === 'HEAD') return new Response(null, { headers })
  return new Response(readFileSync(file), { headers })
}

type SocketData = {
  sessionId: string
  workspaceId: string
  ip: string
  userKey: string
}

const server = Bun.serve<SocketData>({
  port,
  hostname: listen.hostname,
  // The upload handler also enforces this while streaming the request body.
  maxRequestBodySize: MAX_UPLOAD_BODY_BYTES,
  async fetch(req, srv) {
    const url = new URL(req.url)
    testThrowOnRequest(url.pathname)

    if (url.pathname === '/api/auth/me') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const email = currentUser(req)
      return json({
        configured: auth.configured(),
        methods: auth.methods(),
        signedIn: email !== null,
        ...(email ? { email } : {}),
        ...(localOpen ? { local: true } : {}),
      })
    }

    if (url.pathname === '/api/auth/github/start') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      if (!auth.methods().github) {
        recordSignInFailure('not-configured', ip, null)
        return json({ error: SIGN_IN_NOT_CONFIGURED }, 503)
      }
      if (localOpen) return redirectResponse('/', [], {}, 303)
      let ipRetry: number
      try {
        ipRetry = await signInFailuresByIp.retryAfterSeconds(ip)
      } catch (error) {
        logError('Could not check sign-in attempts', error)
        return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
      }
      if (ipRetry > 0) {
        const seconds = Math.max(1, ipRetry)
        if ((req.headers.get('accept') ?? '').toLowerCase().includes('text/html')) {
          if (shouldRecordRateLimit(`ip:${ip}`)) {
            recordSignInFailure('rate-limited', ip, null, seconds)
          }
          return redirectResponse(
            '/?auth_error=rate-limited',
            [],
            { 'Retry-After': String(seconds) },
            303,
          )
        }
        return signInRateLimitResponse(ipRetry, ip, null, `ip:${ip}`)
      }
      const state = auth.createOAuthState()
      return redirectResponse(
        githubOAuth.authorizeUrl(oauthRedirectUri(req), state),
        [oauthStateCookieHeader(req, state)],
        {},
        302,
      )
    }

    if (url.pathname === '/api/auth/github/callback') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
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
      const recordIpFailure = async (): Promise<void> => {
        await Promise.resolve(signInFailuresByIp.record(ip)).catch((error) =>
          logError('Could not record sign-in failure', error),
        )
      }
      const failOAuth = async (
        reason: SignInFailureReason,
        errorCode: string,
        email: string | null = null,
        emailKey: string | null = null,
      ): Promise<Response> => {
        if (emailKey) {
          await Promise.all([
            Promise.resolve(signInFailuresByIp.record(ip)),
            Promise.resolve(signInFailuresByEmail.record(emailKey)),
          ]).catch((error) => logError('Could not record sign-in failure', error))
        } else {
          await recordIpFailure()
        }
        recordSignInFailure(reason, ip, email)
        return errorRedirect(errorCode)
      }

      if (!auth.methods().github) {
        recordSignInFailure('not-configured', ip, null)
        return errorRedirect('not-configured')
      }
      let ipRetry: number
      try {
        ipRetry = await signInFailuresByIp.retryAfterSeconds(ip)
      } catch (error) {
        logError('Could not check sign-in attempts', error)
        return errorRedirect('unavailable')
      }
      if (ipRetry > 0) {
        if (shouldRecordRateLimit(`ip:${ip}:oauth`)) {
          recordSignInFailure('rate-limited', ip, null, ipRetry)
        }
        return errorRedirect('rate-limited', ipRetry)
      }

      const stateParam = url.searchParams.get('state')
      const stateCookie = cookieValue(req, OAUTH_STATE_COOKIE)
      const stateValid = Boolean(
        stateParam &&
          stateCookie &&
          tokensMatch(stateParam, stateCookie) &&
          auth.verifyOAuthState(stateParam),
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

      const exchanged = await githubOAuth.exchangeCode(code, oauthRedirectUri(req))
      if (!exchanged.ok) {
        return exchanged.reason === 'unavailable'
          ? failOAuth('oauth-unavailable', 'github-unavailable')
          : failOAuth('oauth-failed', 'oauth-failed')
      }
      const profile = await githubOAuth.fetchVerifiedEmails(exchanged.accessToken)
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
          signInFailuresByEmail,
          candidate,
          signInFailuresByIp,
          ip,
        )
      } catch (error) {
        logError('Could not check sign-in attempts', error)
        return errorRedirect('unavailable')
      }
      if (retry !== null) {
        if (shouldRecordRateLimit(`account:${ip}:${candidate}:oauth`)) {
          recordSignInFailure('rate-limited', ip, candidate, retry)
        }
        return errorRedirect('rate-limited', retry)
      }
      if (!email) {
        return failOAuth('not-allowed', 'not-allowed', candidate, candidate)
      }

      await Promise.all([
        signInFailuresByIp.reset(ip),
        signInFailuresByEmail.reset(email),
      ]).catch((error) => logError('Could not reset sign-in failures', error))
      const cookies = await completeSignIn(req, email, [clearState()])
      return redirectResponse('/', cookies, {}, 303)
    }

    if (url.pathname === '/api/auth/sign-in') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      if (localOpen) return json({ ok: true, email: LOCAL_DEV_EMAIL })
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      if (!auth.configured()) {
        recordSignInFailure('not-configured', ip, null)
        return json({ error: SIGN_IN_NOT_CONFIGURED }, 503)
      }
      if (!auth.methods().code) {
        return json({ error: SHARED_CODE_DISABLED }, 403)
      }
      let ipRetry: number
      try {
        ipRetry = await signInFailuresByIp.retryAfterSeconds(ip)
      } catch (error) {
        logError('Could not check sign-in attempts', error)
        return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
      }
      if (ipRetry > 0) {
        return signInRateLimitResponse(ipRetry, ip, null, `ip:${ip}`)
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
        await Promise.resolve(signInFailuresByIp.record(ip)).catch((error) =>
          logError('Could not record sign-in failure', error),
        )
        recordSignInFailure('body-too-large', ip, null)
        return json({ error: 'Request body is too large.' }, 413)
      }
      const rawBody = decoder.decode(bodyBytes)
      let body: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawBody) as unknown
        if (!parsed || typeof parsed !== 'object') throw new Error('bad body')
        body = parsed as Record<string, unknown>
      } catch {
        await Promise.resolve(signInFailuresByIp.record(ip)).catch((error) =>
          logError('Could not record sign-in failure', error),
        )
        recordSignInFailure('bad-request', ip, null)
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
          signInFailuresByEmail,
          emailKey,
          signInFailuresByIp,
          ip,
        )
      } catch (error) {
        logError('Could not check sign-in attempts', error)
        return json({ error: 'Could not check sign-in attempts. Please try again.' }, 503)
      }
      if (retry !== null) {
        return signInRateLimitResponse(retry, ip, attemptedEmail, `account:${ip}:${emailKey}`)
      }
      const result = auth.signIn(emailInput, body.code)
      if (!result.ok) {
        await Promise.all([
          signInFailuresByIp.record(ip),
          signInFailuresByEmail.record(emailKey),
        ]).catch((error) => logError('Could not record sign-in failure', error))
        recordSignInFailure('wrong-credentials', ip, attemptedEmail)
        return json({ error: result.error }, 401)
      }
      await Promise.all([
        signInFailuresByIp.reset(ip),
        signInFailuresByEmail.reset(emailKey),
      ]).catch((error) => logError('Could not reset sign-in failures', error))

      const cookies = await completeSignIn(req, result.email)
      return json({ ok: true, email: result.email }, 200, cookies)
    }

    if (url.pathname === '/api/auth/sign-out') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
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
        clearCookieHeader(req, COOKIE),
      ])
    }

    if (url.pathname === '/ws') {
      const user = currentUser(req)
      if (!user) return new Response('Sign in required', { status: 401 })
      const id = sessionIdFrom(req)
      if (!id) return new Response('Session cookie required', { status: 401 })
      const token = url.searchParams.get('token')
      if (!token || !tokensMatch(token, await wsToken(id))) {
        return new Response('Forbidden', { status: 403 })
      }
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const workspaceId = workspaceIdForEmail(user)
      if (
        srv.upgrade(req, {
          data: { sessionId: id, workspaceId, ip, userKey: user },
        })
      ) {
        return undefined
      }
      return new Response('Expected a WebSocket upgrade', { status: 400 })
    }

    if (url.pathname === '/api/session') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
      if (!user) return json({ error: 'Sign in required.' }, 401)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const limited = await checkApiRateLimit(user, ip)
      if (limited) return limited
      const cookies: string[] = []
      let id = sessionIdFrom(req)
      if (!id || manager.reconnectTimedOut(id)) {
        id = crypto.randomUUID()
        cookies.push(sessionCookieHeader(req, id))
      }
      return json({ token: await wsToken(id) }, 200, cookies)
    }

    if (url.pathname === '/api/ready') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json({ error: 'Method not allowed.' }, 405)
      }
      const state = readinessSnapshot()
      return json({ ok: state.ready, ...state }, state.ready ? 200 : 503)
    }

    if (url.pathname === '/api/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json({ error: 'Method not allowed.' }, 405)
      }
      const state = readinessSnapshot()
      return json({
        ok: true,
        containerImageReady: state.containerImageReady,
        workspaceStoreReady: state.workspaceStoreReady,
        runtime: state.runtime,
        listenHost: listen.hostname,
        authConfigured: state.authConfigured,
        signInRequired: state.signInRequired,
        sessions: manager.count(),
        maxSessions: MAX_SESSIONS,
        maxSessionsPerUser: MAX_LIVE_SESSIONS_PER_USER,
        maxSessionsPerIp: MAX_LIVE_SESSIONS_PER_IP,
        maxStartsPerUser: MAX_STARTS_PER_USER,
        maxStartsPerIp: MAX_STARTS_PER_IP,
        maxRequestsPerUser: MAX_REQUESTS_PER_USER,
        maxRequestsPerIp: MAX_REQUESTS_PER_IP,
        sandboxMaxProcesses: SANDBOX_MAX_PROCESSES,
        sandboxMaxMemoryBytes: SANDBOX_MAX_MEMORY_BYTES,
        sandboxMemoryQuota:
          runtime.name === 'local' ? sandboxCgroups.mode : 'managed',
        sandboxMaxCpuSeconds: SANDBOX_MAX_CPU_SECONDS,
        sandboxMaxCpuPercent: SANDBOX_MAX_CPU_PERCENT,
        sandboxCpuQuota:
          runtime.name === 'local' ? sandboxCgroups.cpuMode : 'managed',
        sandboxMaxDiskBytes: SANDBOX_MAX_DISK_BYTES,
        sessionTtlMs: SESSION_TTL_MS,
      })
    }

    if (url.pathname === '/api/metrics') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return json({ error: 'Method not allowed.' }, 405)
      }
      if (metricsToken) {
        const authorization = (req.headers.get('authorization') ?? '').trim()
        const match = /^Bearer\s+(.+)$/i.exec(authorization)
        const supplied = match?.[1]?.trim() ?? ''
        if (!tokensMatch(supplied, metricsToken)) {
          return json({ error: 'Not authorized.' }, 401, [], { 'WWW-Authenticate': 'Bearer' })
        }
      }
      return json({
        ok: true,
        runtime: runtime.name,
        ...operatorMetrics.snapshot({
          activeSessions: manager.count(),
          startingSessions: manager.startingCount(),
          maxSessions: MAX_SESSIONS,
        }),
      })
    }

    if (url.pathname === '/api/session/end') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
      if (!user) return json({ error: 'Sign in required.' }, 401)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const limited = await checkApiRateLimit(user, ip)
      if (limited) return limited
      const current = sessionIdFrom(req)
      if (current) {
        await manager.endSession(
          current,
          'stopped',
          'You ended this session. Start a new session to continue.',
          workspaceIdForEmail(user),
        )
      }
      const cookies = [sessionCookieHeader(req, crypto.randomUUID())]
      return json({ ok: true }, 200, cookies)
    }

    if (url.pathname === '/api/workspace/upload') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
      if (!user) return json({ error: 'Sign in required.' }, 401)
      const sessionId = sessionIdFrom(req)
      if (!sessionId) return json({ error: 'Session cookie required.' }, 401)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const limited = await checkApiRateLimit(user, ip)
      if (limited) return limited
      const token = req.headers.get('x-terminal-token')
      if (!token || !tokensMatch(token, await wsToken(sessionId))) {
        return json({ error: 'Forbidden.' }, 403)
      }
      const workspaceId = workspaceIdForEmail(user)
      if (uploadsInProgress.has(workspaceId)) {
        await discardBody(req)
        return json(
          { error: 'An upload is already in progress for this workspace. Wait for it to finish.' },
          409,
        )
      }
      uploadsInProgress.add(workspaceId)
      try {
        return await withWorkspaceLock(workspaceId, async () => {
          const live = manager.workspaceForSession(sessionId, workspaceId)
          if (!live) {
            const error = manager.hasLiveSession(sessionId, workspaceId)
              ? 'File upload is not available in this sandbox yet.'
              : 'Start a session before uploading files.'
            return json({ error }, 409)
          }
          if (!live.homeDir && !live.workspace && !live.upload) {
            return json({ error: 'File upload is not available in this sandbox yet.' }, 409)
          }
          const result = live.upload
            ? await live.upload(req)
            : live.homeDir
              ? await saveUploads(req, live.homeDir)
              : await live.workspace!.upload(req)
          if (!result.ok) return json({ error: result.error }, result.status)
          return json({ ok: true, files: result.files, bytes: result.bytes })
        })
      } finally {
        uploadsInProgress.delete(workspaceId)
      }
    }

    if (url.pathname === '/api/workspace/usage') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
      if (!user) return json({ error: 'Sign in required.' }, 401)
      const sessionId = sessionIdFrom(req)
      if (!sessionId) return json({ error: 'Session cookie required.' }, 401)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const limited = await checkApiRateLimit(user, ip)
      if (limited) return limited
      const token = req.headers.get('x-terminal-token')
      if (!token || !tokensMatch(token, await wsToken(sessionId))) {
        return json({ error: 'Forbidden.' }, 403)
      }
      const workspaceId = workspaceIdForEmail(user)
      return withWorkspaceLock(workspaceId, async () => {
        const live = manager.activeWorkspaceForWorkspace(workspaceId)
        let usage = null
        if (live?.homeDir) {
          usage = measureUsage(live.homeDir)
        } else if (live?.workspace) {
          usage = await live.workspace.usage()
        } else if (!live) {
          const home = runtime.savedHomeDir(workspaceId)
          if (home) {
            usage = measureUsage(home)
          } else if (runtime.ready()) {
            return json({ error: 'No saved files yet. Start a session to check workspace usage.' }, 409)
          } else {
            return json({ error: runtime.notReadyMessage }, 503)
          }
        }
        if (!usage) return json({ error: 'Could not read the files in /root.' }, 409)
        return json({
          ok: true,
          ...usage,
          maxBytes: WORKSPACE_MAX_BYTES,
          maxEntries: WORKSPACE_MAX_ENTRIES,
          maxFileBytes: WORKSPACE_FILE_MAX_BYTES,
        })
      })
    }

    if (url.pathname === '/api/workspace/download') {
      if (req.method !== 'GET') return json({ error: 'Method not allowed.' }, 405)
      const user = currentUser(req)
      if (!user) return json({ error: 'Sign in required.' }, 401)
      const sessionId = sessionIdFrom(req)
      if (!sessionId) return json({ error: 'Session cookie required.' }, 401)
      const ip = normalizeClientIp(req, srv.requestIP(req)?.address)
      const limited = await checkApiRateLimit(user, ip)
      if (limited) return limited
      const token = req.headers.get('x-terminal-token')
      if (!token || !tokensMatch(token, await wsToken(sessionId))) {
        return json({ error: 'Forbidden.' }, 403)
      }
      const workspaceId = workspaceIdForEmail(user)
      return withWorkspaceLock(workspaceId, async () => {
        const live = manager.activeWorkspaceForWorkspace(workspaceId)
        let zip
        if (live?.workspace) {
          zip = await live.workspace.zip()
        } else if (live?.homeDir) {
          zip = buildWorkspaceZip(live.homeDir)
        } else if (!live) {
          const home = runtime.savedHomeDir(workspaceId)
          if (!home) {
            if (runtime.ready()) {
              return json({ error: 'No saved files yet. Start a session to download files.' }, 409)
            }
            return json({ error: runtime.notReadyMessage }, 503)
          }
          zip = buildWorkspaceZip(home)
        } else {
          return json({ error: 'File download is not available in this sandbox yet.' }, 409)
        }
        if (!zip.ok) return json({ error: zip.message }, zip.status)
        return new Response(zip.data, {
          status: 200,
          headers: {
            'Content-Type': 'application/zip',
            'Content-Disposition': 'attachment; filename="workspace.zip"',
            'Content-Length': String(zip.data.byteLength),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        })
      })
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('Method not allowed', { status: 405 })
    }

    return serveStatic(req, url.pathname)
  },
  error(error) {
    logError('Request failed', error)
    return json(
      { error: 'The server could not complete this request. Please try again.' },
      500,
    )
  },
  websocket: {
    idleTimeout: 0,
    maxPayloadLength: 128 * 1024,
    open(ws) {
      void manager.attach(
        ws.data.sessionId,
        ws.data.workspaceId,
        ws.data.ip,
        ws,
        ws.data.userKey,
      )
    },
    message(ws, message) {
      if (typeof message === 'string') {
        manager.handleMessage(ws.data.sessionId, message)
      }
    },
    close(ws) {
      manager.detach(ws.data.sessionId, ws)
    },
  },
})

const shownHost =
  listen.hostname === '0.0.0.0'
    ? 'localhost'
    : listen.hostname.includes(':') && !listen.hostname.startsWith('[')
      ? `[${listen.hostname}]`
      : listen.hostname
console.log(`Coding terminal server listening on http://${shownHost}:${port} (runtime: ${runtime.name})`)
if (localOpen) {
  if (listen.loopbackOnly) {
    console.warn('Local development is open without sign-in. It listens on loopback only.')
  } else {
    console.warn(
      `Local development is open without sign-in on ${listen.hostname}. Anyone who can reach this address can use the terminal. Set TERMINAL_HOST to a loopback address, or remove TERMINAL_LOCAL_OPEN and set up sign-in, to close this access.`,
    )
  }
} else {
  if (!auth.configured()) {
    console.warn(
      process.env.NODE_ENV === 'production'
        ? 'Sign-in is not configured. Set TERMINAL_ALLOWED_EMAILS, GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET.'
        : 'Sign-in is not configured. Set TERMINAL_ALLOWED_EMAILS and GITHUB_OAUTH_CLIENT_ID plus GITHUB_OAUTH_CLIENT_SECRET. For local development, you can set TERMINAL_SIGN_IN_CODE instead.',
    )
  }
  if (!auth.hasStableSessionSecret()) {
    console.warn(
      'TERMINAL_SESSION_SECRET is not set. The server made a temporary secret, so everyone must sign in again after a restart.',
    )
  }
}
if (!runtime.ready()) {
  console.warn(runtime.notReadyMessage)
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  clearInterval(workspaceCleanup)
  clearInterval(rateLimitCleanup)
  await manager.shutdown()
  server.stop(true)
  process.exit(manager.shutdownTimedOut ? 1 : 0)
}
process.on('SIGINT', () => void shutdown())
process.on('SIGTERM', () => void shutdown())
