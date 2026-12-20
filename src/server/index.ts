import { existsSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import { buildWorkspaceZip } from './archive'
import { AllowlistAuth, sharedCodeAllowed, workspaceIdForEmail } from './auth'
import { createAuthRoutes } from './auth-routes'
import { projectRoot } from './container'
import { tokensMatch } from './crypto'
import { json, sessionCookieHeader, sessionIdFrom } from './http'
import {
  API_RATE_WINDOW_MS,
  blockedRetrySeconds,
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
import { logError } from './log'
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
import { MAX_UPLOAD_BODY_BYTES, saveUploads } from './upload'
import {
  handleOperatorWorkspaceDelete,
  handleUserWorkspaceDelete,
  handleWorkspaceReset,
  UPLOAD_IN_PROGRESS,
  uploadInProgressBody,
} from './workspace-actions'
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
const auth = new AllowlistAuth({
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
const rateLimitCleanup = setInterval(() => {
  void Promise.all([
    signInFailuresByEmail.prune(),
    signInFailuresByIp.prune(),
    apiLimitsByUser.prune(),
    apiLimitsByIp.prune(),
  ]).catch(() => {})
}, RATE_LIMIT_CLEANUP_MS)

const encoder = new TextEncoder()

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

const authRoutes = createAuthRoutes({
  auth,
  manager,
  signInFailuresByEmail,
  signInFailuresByIp,
  localOpen,
})

function currentUser(req: Request): string | null {
  return authRoutes.currentUser(req)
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

type WorkspaceRequestAuth = { sessionId: string; workspaceId: string }

async function authenticateWorkspaceRequest(
  req: Request,
  ip: string,
): Promise<WorkspaceRequestAuth | Response> {
  const user = currentUser(req)
  if (!user) return json({ error: 'Sign in required.' }, 401)
  const sessionId = sessionIdFrom(req)
  if (!sessionId) return json({ error: 'Session cookie required.' }, 401)
  const limited = await checkApiRateLimit(user, ip)
  if (limited) return limited
  const token = req.headers.get('x-terminal-token')
  if (!token || !tokensMatch(token, await wsToken(sessionId))) {
    return json({ error: 'Forbidden.' }, 403)
  }
  return { sessionId, workspaceId: workspaceIdForEmail(user) }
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

    if (url.pathname.startsWith('/api/auth/')) {
      const authResponse = await authRoutes.handle(req, url, srv.requestIP(req)?.address)
      if (authResponse) return authResponse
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
      const authz = await authenticateWorkspaceRequest(
        req,
        normalizeClientIp(req, srv.requestIP(req)?.address),
      )
      if (authz instanceof Response) return authz
      const { sessionId, workspaceId } = authz
      if (uploadsInProgress.has(workspaceId)) {
        await discardBody(req)
        return json(uploadInProgressBody(), UPLOAD_IN_PROGRESS.status)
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
      const authz = await authenticateWorkspaceRequest(
        req,
        normalizeClientIp(req, srv.requestIP(req)?.address),
      )
      if (authz instanceof Response) return authz
      const { workspaceId } = authz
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
      const authz = await authenticateWorkspaceRequest(
        req,
        normalizeClientIp(req, srv.requestIP(req)?.address),
      )
      if (authz instanceof Response) return authz
      const { workspaceId } = authz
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

    if (url.pathname === '/api/workspace/reset') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      const authz = await authenticateWorkspaceRequest(
        req,
        normalizeClientIp(req, srv.requestIP(req)?.address),
      )
      if (authz instanceof Response) return authz
      const { workspaceId } = authz
      const result = await handleWorkspaceReset(workspaceId, {
        sessions: manager,
        isUploadInProgress: () => uploadsInProgress.has(workspaceId),
      })
      return json(result.body, result.status)
    }

    if (url.pathname === '/api/workspace/delete') {
      if (req.method !== 'POST') return json({ error: 'Method not allowed.' }, 405)
      const authz = await authenticateWorkspaceRequest(
        req,
        normalizeClientIp(req, srv.requestIP(req)?.address),
      )
      if (authz instanceof Response) return authz
      const { workspaceId } = authz
      const result = await handleUserWorkspaceDelete(workspaceId, {
        sessions: manager,
        isUploadInProgress: () => uploadsInProgress.has(workspaceId),
      })
      return json(result.body, result.status)
    }

    if (url.pathname === '/api/operator/workspaces/delete') {
      const result = await handleOperatorWorkspaceDelete(req, {
        metricsToken,
        sessions: manager,
      })
      return json(result.body, result.status, [], result.headers ?? {})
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
