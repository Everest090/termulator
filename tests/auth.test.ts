import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AllowlistAuth,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  LOCAL_DEV_EMAIL,
  normalizeEmail,
  workspaceIdForEmail,
} from '../src/server/auth'
import { projectRoot } from '../src/server/container'
import {
  MAX_REQUESTS_PER_USER,
  MAX_SIGN_IN_FAILURES_PER_EMAIL,
  MAX_SIGN_IN_FAILURES_PER_IP,
  RateLimiter,
  SharedLimitStore,
} from '../src/server/limits'
import { isLoopbackHost, parsePort, resolveListenHost } from '../src/server/listen'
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

async function startTestServer(envOverrides: Record<string, string> = {}): Promise<{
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
      ...envOverrides,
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
      const data = (await response.json()) as { ok?: boolean }
      return Boolean(data.ok)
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
  expect(auth.hasStableSessionSecret()).toBe(true)
  const generatedSecret = new AllowlistAuth({
    allowedEmails: 'alice@example.test',
    signInCode: 'secret-code',
    sessionSecret: '',
  })
  expect(generatedSecret.hasStableSessionSecret()).toBe(false)
  expect(generatedSecret.createToken('alice@example.test')).not.toBe(
    new AllowlistAuth({
      allowedEmails: 'alice@example.test',
      signInCode: 'secret-code',
      sessionSecret: '',
    }).createToken('alice@example.test'),
  )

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

test('RateLimiter enforces sliding windows, records and resets', async () => {
  let now = 1_000
  const limiter = new RateLimiter(2, 1_000, () => now)
  expect(await limiter.take('a')).toBe(true)
  expect(await limiter.take('a')).toBe(true)
  expect(await limiter.take('a')).toBe(false)
  expect(await limiter.canUse('a')).toBe(false)
  expect(await limiter.retryAfterSeconds('a')).toBe(1)
  await limiter.reset('a')
  expect(await limiter.canUse('a')).toBe(true)

  await limiter.record('b')
  await limiter.record('b')
  expect(await limiter.canUse('b')).toBe(false)
  now += 1_000
  expect(await limiter.canUse('b')).toBe(true)
  expect(await limiter.retryAfterSeconds('b')).toBe(0)

  expect(await limiter.take('c')).toBe(true)
  now += 500
  expect(await limiter.take('c')).toBe(true)
  expect(await limiter.retryAfterSeconds('c')).toBe(1)
  await limiter.prune(now + 1_000)
  expect(await limiter.canUse('c')).toBe(true)

  // Extra recorded hits wait for enough old hits to expire to get under the limit.
  const over = new RateLimiter(2, 4_000, () => now)
  await over.record('d')
  now += 1_000
  await over.record('d')
  now += 1_000
  await over.record('d')
  expect(await over.retryAfterSeconds('d')).toBe(3)
})

test('shared RateLimiter enforces sliding windows across stores', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-rate-limits-'))
  try {
    let now = 1_000
    const firstStore = new SharedLimitStore(dir)
    const secondStore = new SharedLimitStore(dir)
    const first = new RateLimiter(2, 1_000, () => now, {
      store: firstStore,
      name: 'api-user',
    })
    const second = new RateLimiter(2, 1_000, () => now, {
      store: secondStore,
      name: 'api-user',
    })
    expect(await first.take('key')).toBe(true)
    expect(await second.take('key')).toBe(true)
    expect(await first.take('key')).toBe(false)
    expect(await second.canUse('key')).toBe(false)
    expect(await second.retryAfterSeconds('key')).toBe(1)
    now += 1_000
    expect(await second.canUse('key')).toBe(true)

    await first.record('other')
    await second.record('other')
    expect(await first.canUse('other')).toBe(false)
    await second.reset('other')
    expect(await first.canUse('other')).toBe(true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('open local development listens on loopback unless TERMINAL_HOST overrides it', () => {
  expect(resolveListenHost({}, true)).toEqual({ hostname: '127.0.0.1', loopbackOnly: true })
  expect(resolveListenHost({ TERMINAL_HOST: '   ' }, true)).toEqual({
    hostname: '127.0.0.1',
    loopbackOnly: true,
  })
  expect(resolveListenHost({}, false)).toEqual({ hostname: '0.0.0.0', loopbackOnly: false })
  expect(resolveListenHost({ TERMINAL_HOST: '127.0.0.1' }, true)).toEqual({
    hostname: '127.0.0.1',
    loopbackOnly: true,
  })
  expect(resolveListenHost({ TERMINAL_HOST: '0.0.0.0' }, true)).toEqual({
    hostname: '0.0.0.0',
    loopbackOnly: false,
  })
  expect(resolveListenHost({ TERMINAL_HOST: '0.0.0.0' }, false)).toEqual({
    hostname: '0.0.0.0',
    loopbackOnly: false,
  })

  expect(isLoopbackHost('localhost')).toBe(true)
  expect(isLoopbackHost('127.0.0.1')).toBe(true)
  expect(isLoopbackHost('127.12.34.56')).toBe(true)
  expect(isLoopbackHost('::1')).toBe(true)
  expect(isLoopbackHost('[::1]')).toBe(true)
  expect(isLoopbackHost('::ffff:127.0.0.1')).toBe(true)
  expect(isLoopbackHost('0.0.0.0')).toBe(false)
  expect(isLoopbackHost('192.168.1.10')).toBe(false)
  expect(isLoopbackHost('example.test')).toBe(false)
})

test('PORT accepts only a whole number from 1 to 65535', () => {
  expect(parsePort(undefined)).toBe(3000)
  expect(parsePort('')).toBe(3000)
  expect(parsePort('  ')).toBe(3000)
  expect(parsePort(' 3000 ')).toBe(3000)
  expect(parsePort('1')).toBe(1)
  expect(parsePort('65535')).toBe(65535)
  for (const bad of ['0', '65536', '-1', '1.5', 'abc', '3000abc']) {
    expect(() => parsePort(bad)).toThrow('PORT must be a whole number from 1 to 65535.')
  }
})

test('server refuses an invalid PORT value at startup', async () => {
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-port-'))
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: 'not-a-number',
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  try {
    const result = await Promise.race([
      proc.exited.then((code) => ({ code })),
      sleep(5000).then(() => 'timeout' as const),
    ])
    if (result === 'timeout') {
      try {
        proc.kill('SIGKILL')
      } catch {}
      await proc.exited
      throw new Error('Server did not reject the invalid PORT value')
    }
    expect(result.code).not.toBe(0)
    const stderr = await new Response(proc.stderr).text()
    expect(stderr).toContain('PORT must be a whole number from 1 to 65535.')
  } finally {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL')
      } catch {}
      await proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('server warns at startup when TERMINAL_SESSION_SECRET is missing', async () => {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-secret-warning-'))
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_SESSION_SECRET: '',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  let stderr = ''
  const readStderr = (async () => {
    if (!(proc.stderr instanceof ReadableStream)) return
    const reader = proc.stderr.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) stderr += decoder.decode(value, { stream: true })
      }
    } catch {}
  })()
  try {
    await waitFor('server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        return response.ok && Boolean(((await response.json()) as { ok?: boolean }).ok)
      } catch {
        return false
      }
    })
    await waitFor('missing secret warning', () =>
      stderr.includes('TERMINAL_SESSION_SECRET is not set.'),
    )
    expect(stderr).toContain(
      'TERMINAL_SESSION_SECRET is not set. The server made a temporary secret, so everyone must sign in again after a restart.',
    )
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    await readStderr
    rmSync(tempRoot, { recursive: true, force: true })
  }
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
    expect(setCookies.some((item) => item.startsWith('ct_workspace='))).toBe(false)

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

test('sign-in requires JSON and limits repeated malformed requests', async () => {
  const { base, proc, tempRoot } = await startTestServer()
  try {
    const plain = await fetch(`${base}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ email: 'alice@example.test', code: TEST_SIGN_IN_CODE }),
    })
    expect(plain.status).toBe(415)
    expect(plain.headers.getSetCookie()).toEqual([])

    for (let i = 0; i < MAX_SIGN_IN_FAILURES_PER_IP; i++) {
      const bad = await fetch(`${base}/api/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      })
      expect(bad.status).toBe(400)
    }
    const blocked = await fetch(`${base}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('Retry-After')).toBeTruthy()
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('local development is open without sign-in and uses one local account', async () => {
  const { base, proc, tempRoot } = await startTestServer({
    TERMINAL_ALLOWED_EMAILS: '',
    TERMINAL_SIGN_IN_CODE: '',
    TERMINAL_LOCAL_OPEN: '',
  })
  try {
    const me = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      configured: boolean
      signedIn: boolean
      email: string
      local: boolean
    }
    expect(me).toEqual({
      configured: false,
      signedIn: true,
      email: LOCAL_DEV_EMAIL,
      local: true,
    })
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      signInRequired: boolean
      listenHost: string
    }
    expect(health.signInRequired).toBe(false)
    expect(health.listenHost).toBe('127.0.0.1')

    const signInResponse = await fetch(`${base}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(signInResponse.status).toBe(200)
    expect(await signInResponse.json()).toEqual({ ok: true, email: LOCAL_DEV_EMAIL })

    const sessionResponse = await fetch(`${base}/api/session`)
    expect(sessionResponse.status).toBe(200)
    const cookieJar: CookieJar = new Map()
    absorbCookies(sessionResponse, cookieJar)
    const { token } = (await sessionResponse.json()) as { token: string }

    // Auth checks pass without a sign-in cookie; a plain request is not an upgrade.
    const wsResponse = await fetch(`${base}/ws?token=${encodeURIComponent(token)}`, {
      headers: { Cookie: cookieHeader(cookieJar) },
    })
    expect(wsResponse.status).toBe(400)
    expect(await wsResponse.text()).toBe('Expected a WebSocket upgrade')

    const endResponse = await fetch(`${base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(cookieJar) },
    })
    expect(endResponse.status).toBe(200)
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('TERMINAL_LOCAL_OPEN opens local development even when sign-in is configured', async () => {
  const { base, proc, tempRoot } = await startTestServer({ TERMINAL_LOCAL_OPEN: '1' })
  try {
    const me = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      configured: boolean
      signedIn: boolean
      email: string
      local: boolean
    }
    expect(me).toEqual({
      configured: true,
      signedIn: true,
      email: LOCAL_DEV_EMAIL,
      local: true,
    })
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      listenHost: string
    }
    expect(health.listenHost).toBe('127.0.0.1')
    expect((await fetch(`${base}/api/session`)).status).toBe(200)
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('TERMINAL_HOST explicitly allows open local development on another address', async () => {
  const { base, proc, tempRoot } = await startTestServer({
    TERMINAL_LOCAL_OPEN: '1',
    TERMINAL_HOST: '0.0.0.0',
  })
  try {
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      signInRequired: boolean
      listenHost: string
    }
    expect(health.signInRequired).toBe(false)
    expect(health.listenHost).toBe('0.0.0.0')
    expect((await fetch(`${base}/api/session`)).status).toBe(200)
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('managed runtime requires sign-in even without auth settings or local open', async () => {
  const { base, proc, tempRoot } = await startTestServer({
    CONTAINER_RUNTIME: 'managed',
    E2B_API_KEY: '',
    // The production image refuses to start without a key. This test checks
    // sign-in behavior, so it uses the test-only startup skip.
    TERMINAL_TEST_SKIP_E2B_RESET: '1',
    TERMINAL_ALLOWED_EMAILS: '',
    TERMINAL_SIGN_IN_CODE: '',
    TERMINAL_LOCAL_OPEN: '1',
  })
  try {
    const me = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      configured: boolean
      signedIn: boolean
    }
    expect(me).toEqual({ configured: false, signedIn: false })
    const health = (await (await fetch(`${base}/api/health`)).json()) as {
      signInRequired: boolean
      listenHost: string
    }
    expect(health.signInRequired).toBe(true)
    expect(health.listenHost).toBe('0.0.0.0')
    expect((await fetch(`${base}/api/session`)).status).toBe(401)
    expect((await fetch(`${base}/api/workspace/download`)).status).toBe(401)
    const signInResponse = await fetch(`${base}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(signInResponse.status).toBe(503)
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
