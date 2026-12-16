import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  AllowlistAuth,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  normalizeEmail,
  workspaceIdForEmail,
} from '../src/server/auth'
import { projectRoot } from '../src/server/container'
import {
  MAX_REQUESTS_PER_USER,
  MAX_SIGN_IN_FAILURES_PER_EMAIL,
  RateLimiter,
} from '../src/server/limits'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  TEST_SIGN_IN_CODE,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(30_000)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(30)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(''),
  })
  const port = probe.port
  await probe.stop(true)
  if (!port) throw new Error('Could not find a free port for the test server')
  return port
}

async function startTestServer(): Promise<{
  base: string
  tempRoot: string
  proc: ReturnType<typeof Bun.spawn>
}> {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-auth-'))
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await waitFor('server health', async () => {
    try {
      const response = await fetch(`${base}/api/health`)
      if (!response.ok) return false
      const data = (await response.json()) as { ok?: boolean; authConfigured?: boolean }
      return Boolean(data.ok && data.authConfigured)
    } catch {
      return false
    }
  })
  return { base, tempRoot, proc }
}

async function stopTestServer(proc: ReturnType<typeof Bun.spawn>, tempRoot: string) {
  try {
    proc.kill('SIGKILL')
  } catch {}
  await proc.exited
  rmSync(tempRoot, { recursive: true, force: true })
}

test('AllowlistAuth checks allowlist emails, code and signed tokens', () => {
  const auth = new AllowlistAuth({
    allowedEmails: 'Alice@Example.test, bob@example.test',
    signInCode: 'secret-code',
    sessionSecret: 'unit-secret',
  })
  expect(auth.configured()).toBe(true)
  expect(auth.signIn(' ALICE@example.test ', ' secret-code ')).toEqual({
    ok: true,
    email: 'alice@example.test',
  })
  expect(auth.signIn('eve@example.test', 'secret-code').ok).toBe(false)
  expect(auth.signIn('alice@example.test', 'wrong').ok).toBe(false)
  expect(auth.signIn('alice@example.test', '').ok).toBe(false)

  const token = auth.createToken('alice@example.test', 1_000)
  expect(auth.verifyToken(token, 1_000)).toBe('alice@example.test')
  expect(auth.verifyToken(`${token}x`, 1_000)).toBeNull()
  expect(auth.verifyToken('not-a-token', 1_000)).toBeNull()
  expect(
    auth.verifyToken(
      auth.createToken('alice@example.test', 1_000),
      1_000 + AUTH_COOKIE_MAX_AGE_SECONDS * 1000 + 1,
    ),
  ).toBeNull()

  // Removing an email from the allowlist invalidates its old cookie.
  const bobOnly = new AllowlistAuth({
    allowedEmails: 'bob@example.test',
    signInCode: 'secret-code',
    sessionSecret: 'unit-secret',
  })
  expect(bobOnly.verifyToken(token, 1_000)).toBeNull()

  const unconfigured = new AllowlistAuth({
    allowedEmails: '',
    signInCode: '',
    sessionSecret: 'x',
  })
  expect(unconfigured.configured()).toBe(false)
  expect(unconfigured.signIn('alice@example.test', 'x').ok).toBe(false)

  expect(normalizeEmail('bad')).toBeNull()
  expect(normalizeEmail(' A@B.test ')).toBe('a@b.test')
  expect(workspaceIdForEmail('alice@example.test')).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
  expect(workspaceIdForEmail('alice@example.test')).toBe(
    workspaceIdForEmail('ALICE@example.test'),
  )
  expect(workspaceIdForEmail('alice@example.test')).not.toBe(
    workspaceIdForEmail('bob@example.test'),
  )
})

test('RateLimiter enforces sliding windows, records and resets', () => {
  let now = 1_000
  const limiter = new RateLimiter(2, 1_000, () => now)
  expect(limiter.take('a')).toBe(true)
  expect(limiter.take('a')).toBe(true)
  expect(limiter.take('a')).toBe(false)
  expect(limiter.canUse('a')).toBe(false)
  expect(limiter.retryAfterSeconds('a')).toBe(1)
  limiter.reset('a')
  expect(limiter.canUse('a')).toBe(true)

  limiter.record('b')
  limiter.record('b')
  expect(limiter.canUse('b')).toBe(false)
  now += 1_000
  expect(limiter.canUse('b')).toBe(true)
  expect(limiter.retryAfterSeconds('b')).toBe(0)

  expect(limiter.take('c')).toBe(true)
  now += 500
  expect(limiter.take('c')).toBe(true)
  expect(limiter.retryAfterSeconds('c')).toBe(1)
  limiter.prune(now + 1_000)
  expect(limiter.canUse('c')).toBe(true)
})

test('allowlist sign-in gates the app and rate-limits failed attempts', async () => {
  const { base, proc, tempRoot } = await startTestServer()
  try {
    const signedOut = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      configured: boolean
      signedIn: boolean
    }
    expect(signedOut).toEqual({ configured: true, signedIn: false })
    expect((await fetch(`${base}/api/session`)).status).toBe(401)
    expect((await fetch(`${base}/api/workspace/download`)).status).toBe(401)
    expect((await fetch(`${base}/ws`)).status).toBe(401)

    const denied = await signIn(base, new Map(), 'eve@example.test')
    expect(denied.status).toBe(401)
    expect(((await denied.json()) as { error: string }).error).toContain('not correct')
    const wrongCode = await signIn(base, new Map(), 'alice@example.test', 'wrong-code')
    expect(wrongCode.status).toBe(401)

    const jar: CookieJar = new Map()
    const response = await signIn(base, jar)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, email: 'alice@example.test' })
    const setCookies = response.headers.getSetCookie()
    const authCookie = setCookies.find((item) => item.startsWith('ct_user='))
    expect(authCookie).toBeTruthy()
    expect(authCookie).toContain('Path=/')
    expect(authCookie).toContain('HttpOnly')
    expect(authCookie).toContain('SameSite=Lax')
    const workspaceCookie = setCookies.find((item) => item.startsWith('ct_workspace='))
    expect(workspaceCookie).toContain(
      `ct_workspace=${workspaceIdForEmail('alice@example.test')}`,
    )

    const me = (await (
      await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookieHeader(jar) } })
    ).json()) as { configured: boolean; signedIn: boolean; email: string }
    expect(me).toEqual({
      configured: true,
      signedIn: true,
      email: 'alice@example.test',
    })

    const sessionResponse = await fetch(`${base}/api/session`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(sessionResponse.status).toBe(200)
    expect((await sessionResponse.json()) as { token: string }).toHaveProperty('token')

    const out = await fetch(`${base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(out.status).toBe(200)
    absorbCookies(out, jar)
    expect(jar.has('ct_user')).toBe(false)
    expect(
      (await fetch(`${base}/api/session`, { headers: { Cookie: cookieHeader(jar) } })).status,
    ).toBe(401)

    // Failed sign-in attempts for one email are blocked after the limit.
    for (let i = 0; i < MAX_SIGN_IN_FAILURES_PER_EMAIL; i++) {
      const failed = await signIn(base, new Map(), 'bob@example.test', `wrong-${i}`)
      expect(failed.status).toBe(401)
    }
    const blocked = await signIn(base, new Map(), 'bob@example.test', TEST_SIGN_IN_CODE)
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    expect(((await blocked.json()) as { error: string }).error).toContain(
      'Too many sign-in attempts',
    )
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('signed-in API requests are rate limited per user', async () => {
  const { base, proc, tempRoot } = await startTestServer()
  try {
    const jar: CookieJar = new Map()
    expect((await signIn(base, jar)).status).toBe(200)
    for (let i = 0; i < MAX_REQUESTS_PER_USER; i++) {
      const response = await fetch(`${base}/api/session`, {
        headers: { Cookie: cookieHeader(jar) },
      })
      expect(response.status).toBe(200)
    }
    const blocked = await fetch(`${base}/api/session`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
    expect(((await blocked.json()) as { error: string }).error).toContain(
      'Too many requests',
    )
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})
