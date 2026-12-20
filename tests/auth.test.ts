import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AllowlistAuth,
  AUTH_COOKIE_MAX_AGE_SECONDS,
  LOCAL_DEV_EMAIL,
  normalizeEmail,
  SHARED_CODE_DISABLED,
  sharedCodeAllowed,
  SIGN_IN_NOT_CONFIGURED,
  workspaceIdForEmail,
} from '../src/server/auth'
import {
  GitHubOAuth,
  OAUTH_STATE_COOKIE,
  OAUTH_STATE_MAX_AGE_SECONDS,
} from '../src/server/github-oauth'
import { projectRoot } from '../src/server/container'
import {
  MAX_REQUESTS_PER_USER,
  MAX_SIGN_IN_FAILURES_PER_EMAIL,
  MAX_SIGN_IN_FAILURES_PER_IP,
  RateLimiter,
  SharedLimitStore,
} from '../src/server/limits'
import { isLoopbackHost, parsePort, resolveListenHost } from '../src/server/listen'
import { startFakeGitHubOAuthServer } from '../scripts/fake-github-oauth'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  runtimeTempDir,
  signIn,
  sleep,
  TEST_SIGN_IN_CODE,
  TEST_SESSION_SECRET,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(30_000)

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

/**
 * Holds a port open until it is released, so servers that start later cannot
 * take it for themselves, then closes it so requests to it fail to connect.
 */
async function reserveClosedPort(): Promise<{ port: number; release: () => Promise<void> }> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port
  if (!port) throw new Error('Could not reserve a closed port for the OAuth unreachable test')
  let stopped = false
  return {
    port,
    release: async () => {
      if (stopped) return
      stopped = true
      await probe.stop(true)
    },
  }
}

class PortConflictError extends Error {}

function hasListeningLine(output: string, port: number): boolean {
  return output
    .split('\n')
    .some(
      (line) =>
        line.startsWith('Coding terminal server listening on ') && line.includes(`:${port} (`),
    )
}

type EnvOverrides = Record<string, string> | ((base: string) => Record<string, string>)

async function startTestServer(
  envOverrides: EnvOverrides = {},
  options: { auditLog?: boolean } = {},
): Promise<{
  base: string
  tempRoot: string
  proc: ReturnType<typeof Bun.spawn>
  auditLog?: string
}> {
  const maxAttempts = 5
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const port = await freePort()
    const tempRoot = runtimeTempDir('e2e-auth-')
    const base = `http://127.0.0.1:${port}`
    const overrides =
      typeof envOverrides === 'function' ? envOverrides(base) : envOverrides
    const auditLog = options.auditLog ? join(tempRoot, 'audit.jsonl') : undefined
    const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ...authTestEnv(),
        ...(auditLog ? { TERMINAL_AUDIT_LOG: auditLog } : {}),
        ...overrides,
        PORT: String(port),
        TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
        TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
      },
      stdout: 'pipe',
      stderr: 'ignore',
    })
    // The listening line is printed only after Bun.serve bound the port, so
    // it proves this process owns the port and not another test's server.
    let listening = false
    const drain = (async () => {
      const reader = proc.stdout.getReader()
      const decoder = new TextDecoder()
      let output = ''
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (listening) continue
          output += decoder.decode(value, { stream: true })
          if (hasListeningLine(output, port)) listening = true
        }
      } catch {}
    })()
    try {
      await waitFor('server health', async () => {
        if (proc.exitCode !== null) {
          throw new PortConflictError(
            `Test server exited with code ${proc.exitCode} before it was listening.`,
          )
        }
        if (!listening) return false
        try {
          const response = await fetch(`${base}/api/health`, {
            signal: AbortSignal.timeout(2_000),
          })
          if (!response.ok) return false
          const data = (await response.json()) as { ok?: boolean }
          return Boolean(data.ok)
        } catch {
          return false
        }
      })
      if (proc.exitCode !== null) {
        throw new PortConflictError('Test server stopped while it was starting.')
      }
      return { base, tempRoot, proc, ...(auditLog ? { auditLog } : {}) }
    } catch (error) {
      try {
        proc.kill('SIGKILL')
      } catch {}
      await Promise.race([
        (async () => {
          try {
            await proc.exited
          } catch {}
        })(),
        sleep(5_000),
      ])
      await Promise.race([drain, sleep(2_000)])
      rmSync(tempRoot, { recursive: true, force: true })
      lastError = error instanceof Error ? error : new Error(String(error))
      if (!(error instanceof PortConflictError) || attempt === maxAttempts) throw lastError
    }
  }
  throw lastError ?? new Error('Could not start the test server.')
}

type SignInAuditEntry = {
  event: string
  reason?: string
  email?: string | null
  ip?: string
  retryAfterSeconds?: number
}

function readSignInAudit(path: string): SignInAuditEntry[] {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SignInAuditEntry)
    .filter((entry) => entry.event === 'sign_in.failed')
}

async function stopTestServer(proc: ReturnType<typeof Bun.spawn>, tempRoot: string) {
  try {
    proc.kill('SIGKILL')
  } catch {}
  await Promise.race([
    (async () => {
      try {
        await proc.exited
      } catch {}
    })(),
    sleep(5_000),
  ])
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

  // Production disables the shared code. GitHub OAuth is then the only method.
  const productionCodeOnly = new AllowlistAuth({
    allowedEmails: 'alice@example.test',
    signInCode: 'secret-code',
    sessionSecret: 'unit-secret',
    allowSharedCode: false,
  })
  expect(productionCodeOnly.configured()).toBe(false)
  expect(productionCodeOnly.methods()).toEqual({ github: false, code: false })
  expect(productionCodeOnly.signIn('alice@example.test', 'secret-code').ok).toBe(false)

  const github = new GitHubOAuth({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    sessionSecret: 'unit-secret',
  })
  const githubAuth = new AllowlistAuth({
    allowedEmails: 'alice@example.test',
    signInCode: 'secret-code',
    sessionSecret: 'unit-secret',
    githubOAuth: github,
  })
  // AllowlistAuth uses the injected GitHubOAuth as the single configuration owner.
  expect(githubAuth.github).toBe(github)
  expect(githubAuth.configured()).toBe(true)
  expect(githubAuth.methods()).toEqual({ github: true, code: false })
  expect(githubAuth.signIn('alice@example.test', 'secret-code')).toEqual({
    ok: false,
    error: SHARED_CODE_DISABLED,
  })
  expect(githubAuth.allowedEmail(' ALICE@example.test ')).toBe('alice@example.test')
  expect(githubAuth.allowedEmail('eve@example.test')).toBeNull()

  // GitHubOAuth owns OAuth state signing, using the shared session secret.
  const state = github.createOAuthState(1_000)
  expect(github.verifyOAuthState(state, 1_000)).toBe(true)
  expect(
    github.verifyOAuthState(state, 1_000 + OAUTH_STATE_MAX_AGE_SECONDS * 1000 - 1),
  ).toBe(true)
  expect(
    github.verifyOAuthState(state, 1_000 + OAUTH_STATE_MAX_AGE_SECONDS * 1000),
  ).toBe(false)
  expect(github.verifyOAuthState(`${state}x`, 1_000)).toBe(false)
  expect(github.verifyOAuthState('not-a-state', 1_000)).toBe(false)
  expect(github.verifyOAuthState(null, 1_000)).toBe(false)
  // Another AllowlistAuth with the same session secret accepts the state.
  expect(auth.github.verifyOAuthState(state, 1_000)).toBe(true)
  const otherSecret = new AllowlistAuth({
    allowedEmails: 'alice@example.test',
    sessionSecret: 'other-secret',
  })
  expect(otherSecret.github.verifyOAuthState(state, 1_000)).toBe(false)

  // The shared code is for local development and tests only.
  expect(sharedCodeAllowed('local', undefined)).toBe(true)
  expect(sharedCodeAllowed('local', 'development')).toBe(true)
  expect(sharedCodeAllowed('local', 'production')).toBe(false)
  expect(sharedCodeAllowed('managed', 'test')).toBe(true)
  expect(sharedCodeAllowed('managed', 'development')).toBe(false)
  expect(sharedCodeAllowed('managed', '')).toBe(false)
  expect(sharedCodeAllowed('local', '')).toBe(true)
  expect(sharedCodeAllowed('managed', 'production')).toBe(false)
  expect(
    auth.verifyToken(
      auth.createToken('alice@example.test', 1_000),
      1_000 + AUTH_COOKIE_MAX_AGE_SECONDS * 1000,
    ),
  ).toBeNull()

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
  const tempRoot = runtimeTempDir('e2e-port-')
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
  const tempRoot = runtimeTempDir('e2e-secret-warning-')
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
      methods: { github: boolean; code: boolean }
      signedIn: boolean
    }
    expect(signedOut).toEqual({
      methods: { github: false, code: true },
      signedIn: false,
    })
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
    ).json()) as {
      methods: { github: boolean; code: boolean }
      signedIn: boolean
      email: string
    }
    expect(me).toEqual({
      methods: { github: false, code: true },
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

    const rejectedBodies = [
      {
        body: JSON.stringify({ email: 'alice@example.test', code: 'wrong', pad: 'x'.repeat(5000) }),
        status: 413,
        error: 'Request body is too large.',
      },
      { body: '{', status: 400, error: 'Send JSON with email and code.' },
      { body: '[]', status: 400, error: 'Send JSON with email and code.' },
      { body: 'null', status: 400, error: 'Send JSON with email and code.' },
    ]
    for (const item of rejectedBodies) {
      const bad = await fetch(`${base}/api/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: item.body,
      })
      expect(bad.status).toBe(item.status)
      expect(bad.headers.getSetCookie()).toEqual([])
      expect(((await bad.json()) as { error: string }).error).toBe(item.error)
    }
    for (let i = rejectedBodies.length; i < MAX_SIGN_IN_FAILURES_PER_IP; i++) {
      const bad = await fetch(`${base}/api/auth/sign-in`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: i % 2 === 0 ? '[]' : '{',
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
      methods: { github: boolean; code: boolean }
      signedIn: boolean
      email: string
      local: boolean
    }
    expect(me).toEqual({
      methods: { github: false, code: false },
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
      methods: { github: boolean; code: boolean }
      signedIn: boolean
      email: string
      local: boolean
    }
    expect(me).toEqual({
      methods: { github: false, code: true },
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
      methods: { github: boolean; code: boolean }
      signedIn: boolean
    }
    expect(me).toEqual({
      methods: { github: false, code: false },
      signedIn: false,
    })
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

test('GitHubOAuth builds authorize URLs and handles provider responses', async () => {
  type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>
  const make = (handler: Handler) =>
    new GitHubOAuth({
      clientId: 'client-id',
      clientSecret: 'client-secret',
      oauthBaseUrl: 'https://github.example',
      apiBaseUrl: 'https://api.github.example',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const raw =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        return handler(new URL(raw), init ?? {})
      }) as typeof fetch,
    })

  expect(new GitHubOAuth({ clientId: '', clientSecret: '' }).configured()).toBe(false)
  const oauth = make(() => new Response('', { status: 500 }))
  expect(oauth.configured()).toBe(true)
  const authorizeUrl = new URL(oauth.authorizeUrl('https://terminal.example/cb', 'state-1'))
  expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe(
    'https://github.example/login/oauth/authorize',
  )
  expect(authorizeUrl.searchParams.get('client_id')).toBe('client-id')
  expect(authorizeUrl.searchParams.get('redirect_uri')).toBe('https://terminal.example/cb')
  expect(authorizeUrl.searchParams.get('scope')).toBe('user:email')
  expect(authorizeUrl.searchParams.get('state')).toBe('state-1')

  expect(
    await make(() => new Response('', { status: 500 })).exchangeCode('code', 'cb'),
  ).toEqual({ ok: false, reason: 'unavailable' })
  expect(
    await make(() => new Response('', { status: 400 })).exchangeCode('code', 'cb'),
  ).toEqual({ ok: false, reason: 'rejected' })
  expect(
    await make(() => Response.json({ error: 'bad_verification_code' })).exchangeCode('code', 'cb'),
  ).toEqual({ ok: false, reason: 'rejected' })
  expect(
    await make(() => {
      throw new Error('offline')
    }).exchangeCode('code', 'cb'),
  ).toEqual({ ok: false, reason: 'unavailable' })
  expect(
    await make(() => Response.json({ access_token: 'token-1' })).exchangeCode('code', 'cb'),
  ).toEqual({ ok: true, accessToken: 'token-1' })

  let emailUrl = ''
  const listing = make((url) => {
    emailUrl = url.toString()
    return Response.json([
      { email: 'SECONDARY@Example.test', primary: false, verified: true },
      { email: 'primary@example.test', primary: true, verified: true },
      { email: 'unverified@example.test', primary: false, verified: false },
    ])
  })
  expect(await listing.fetchVerifiedEmails('token')).toEqual({
    ok: true,
    emails: ['primary@example.test', 'secondary@example.test'],
  })
  expect(new URL(emailUrl).searchParams.get('per_page')).toBe('100')
  expect(await make(() => Response.json([])).fetchVerifiedEmails('token')).toEqual({
    ok: false,
    reason: 'unverified',
  })
  expect(
    await make(() => Response.json({ message: 'Bad credentials' }, { status: 401 })).fetchVerifiedEmails(
      'token',
    ),
  ).toEqual({ ok: false, reason: 'failed' })
  expect(
    await make(() => new Response('', { status: 503 })).fetchVerifiedEmails('token'),
  ).toEqual({ ok: false, reason: 'unavailable' })
  expect(
    await make(() => Response.json({ not: 'an array' })).fetchVerifiedEmails('token'),
  ).toEqual({ ok: false, reason: 'unavailable' })
  expect(
    await make(() => new Response(null, { status: 200 })).fetchVerifiedEmails('token'),
  ).toEqual({ ok: false, reason: 'unavailable' })
  expect(
    await make(() => Response.json([{ primary: true, verified: true }])).fetchVerifiedEmails(
      'token',
    ),
  ).toEqual({ ok: false, reason: 'unverified' })
  expect(
    await make(() => {
      throw new Error('offline')
    }).fetchVerifiedEmails('token'),
  ).toEqual({ ok: false, reason: 'unavailable' })
})

async function startOAuthFlow(
  base: string,
  jar: CookieJar,
  providerUrl: string,
): Promise<{ authorizeUrl: URL; authorize: Response; callbackUrl: string }> {
  const start = await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })
  absorbCookies(start, jar)
  expect(start.status).toBe(302)
  const authorizeLocation = start.headers.get('location')
  if (!authorizeLocation) throw new Error('GitHub start response had no redirect location.')
  const authorizeUrl = new URL(authorizeLocation)
  expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe(
    `${providerUrl}/login/oauth/authorize`,
  )
  const authorize = await fetch(authorizeLocation, { redirect: 'manual' })
  expect(authorize.status).toBe(302)
  const callbackUrl = authorize.headers.get('location')
  if (!callbackUrl) throw new Error('Fake GitHub authorize response had no redirect location.')
  return { authorizeUrl, authorize, callbackUrl }
}

async function finishOAuthFlow(
  base: string,
  callbackUrl: string,
  jar: CookieJar,
): Promise<Response> {
  // The callback URL uses the public URL; send it to the local test server.
  const target = new URL(callbackUrl, base)
  const callback = await fetch(`${base}${target.pathname}${target.search}`, {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(jar) },
  })
  absorbCookies(callback, jar)
  return callback
}

test('GitHub OAuth signs in only verified allowlisted emails in production', async () => {
  const fake = await startFakeGitHubOAuthServer({
    clientId: 'test-github-client-id',
    clientSecret: 'test-github-client-secret',
    emails: [
      { email: 'primary@example.test', primary: true, verified: true },
      { email: 'alice@example.test', primary: false, verified: true },
    ],
  })
  try {
    const { base, proc, tempRoot } = await startTestServer(() => ({
      NODE_ENV: 'production',
      TERMINAL_LOCAL_OPEN: '1',
      TERMINAL_ALLOWED_EMAILS: 'alice@example.test,bob@example.test',
      TERMINAL_SIGN_IN_CODE: TEST_SIGN_IN_CODE,
      GITHUB_OAUTH_CLIENT_ID: fake.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: fake.clientSecret,
      TERMINAL_GITHUB_OAUTH_BASE_URL: fake.url,
      TERMINAL_GITHUB_API_BASE_URL: fake.url,
      TERMINAL_PUBLIC_URL: 'https://terminal.example.test',
    }))
    try {
      const signedOut = (await (await fetch(`${base}/api/auth/me`)).json()) as {
        methods: { github: boolean; code: boolean }
        signedIn: boolean
      }
      // Production ignores TERMINAL_LOCAL_OPEN and uses GitHub OAuth only.
      expect(signedOut).toEqual({
        methods: { github: true, code: false },
        signedIn: false,
      })

      const sharedCode = await signIn(base, new Map(), 'alice@example.test', TEST_SIGN_IN_CODE)
      expect(sharedCode.status).toBe(403)
      expect(await sharedCode.json()).toEqual({ error: SHARED_CODE_DISABLED })
      expect(sharedCode.headers.getSetCookie()).toEqual([])

      const jar: CookieJar = new Map()
      const start = await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })
      const startCookies = absorbCookies(start, jar)
      expect(start.status).toBe(302)
      const stateCookie = startCookies.find((cookie) =>
        cookie.startsWith(`${OAUTH_STATE_COOKIE}=`),
      )
      expect(stateCookie).toBeTruthy()
      expect(stateCookie).toContain('HttpOnly')
      expect(stateCookie).toContain('SameSite=Lax')
      expect(stateCookie).toContain(`Max-Age=${OAUTH_STATE_MAX_AGE_SECONDS}`)
      const authorizeLocation = start.headers.get('location')
      expect(authorizeLocation).toBeTruthy()
      const authorizeUrl = new URL(authorizeLocation!)
      expect(`${authorizeUrl.origin}${authorizeUrl.pathname}`).toBe(
        `${fake.url}/login/oauth/authorize`,
      )
      expect(authorizeUrl.searchParams.get('client_id')).toBe(fake.clientId)
      expect(authorizeUrl.searchParams.get('redirect_uri')).toBe(
        'https://terminal.example.test/api/auth/github/callback',
      )
      expect(authorizeUrl.searchParams.get('scope')).toContain('user:email')
      const state = authorizeUrl.searchParams.get('state')
      expect(state).toBe(jar.get(OAUTH_STATE_COOKIE) ?? null)

      const authorize = await fetch(authorizeLocation!, { redirect: 'manual' })
      expect(authorize.status).toBe(302)
      const callbackLocation = authorize.headers.get('location')
      expect(callbackLocation).toStartWith(
        'https://terminal.example.test/api/auth/github/callback?',
      )
      const callback = await finishOAuthFlow(base, callbackLocation!, jar)
      expect(callback.status).toBe(303)
      expect(callback.headers.get('location')).toBe('/')
      expect(jar.has('ct_user')).toBe(true)
      expect(jar.has('ct_session')).toBe(true)
      expect(jar.has(OAUTH_STATE_COOKIE)).toBe(false)
      expect(callback.headers.getSetCookie().some((c) => c.startsWith(`${OAUTH_STATE_COOKIE}=;`))).toBe(
        true,
      )

      const me = (await (
        await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookieHeader(jar) } })
      ).json()) as {
        methods: { github: boolean; code: boolean }
        signedIn: boolean
        email: string
      }
      expect(me).toEqual({
        methods: { github: true, code: false },
        signedIn: true,
        email: 'alice@example.test',
      })
      expect(
        (await fetch(`${base}/api/session`, { headers: { Cookie: cookieHeader(jar) } })).status,
      ).toBe(200)

      // The callback state cannot be replayed, and the one-time code stays used.
      const replayJar: CookieJar = new Map()
      const replay = await finishOAuthFlow(base, callbackLocation!, replayJar)
      expect(replay.status).toBe(303)
      expect(replay.headers.get('location')).toBe('/?auth_error=oauth-state')
      expect(replayJar.has('ct_user')).toBe(false)
      expect(
        fake.requests.filter((request) => request === 'POST /login/oauth/access_token'),
      ).toHaveLength(1)

      // A canceled GitHub authorization does not sign in.
      fake.denyAuthorization(true)
      const deniedJar: CookieJar = new Map()
      const deniedFlow = await startOAuthFlow(base, deniedJar, fake.url)
      expect(deniedFlow.authorize.headers.get('location')).toContain('error=access_denied')
      const denied = await finishOAuthFlow(base, deniedFlow.callbackUrl, deniedJar)
      expect(denied.status).toBe(303)
      expect(denied.headers.get('location')).toBe('/?auth_error=oauth-denied')
      expect(deniedJar.has('ct_user')).toBe(false)
      expect(deniedJar.has(OAUTH_STATE_COOKIE)).toBe(false)
      fake.denyAuthorization(false)

      // An unverified GitHub email is rejected.
      fake.setEmails([{ email: 'alice@example.test', primary: true, verified: false }])
      const unverifiedJar: CookieJar = new Map()
      const unverifiedFlow = await startOAuthFlow(base, unverifiedJar, fake.url)
      const unverified = await finishOAuthFlow(base, unverifiedFlow.callbackUrl, unverifiedJar)
      expect(unverified.status).toBe(303)
      expect(unverified.headers.get('location')).toBe('/?auth_error=email-unverified')
      expect(unverifiedJar.has('ct_user')).toBe(false)
      expect(unverifiedJar.has(OAUTH_STATE_COOKIE)).toBe(false)

      // A verified email that is not on the allowlist is rejected.
      fake.setEmails([{ email: 'eve@example.test', primary: true, verified: true }])
      const unlistedJar: CookieJar = new Map()
      const unlistedFlow = await startOAuthFlow(base, unlistedJar, fake.url)
      const unlisted = await finishOAuthFlow(base, unlistedFlow.callbackUrl, unlistedJar)
      expect(unlisted.status).toBe(303)
      expect(unlisted.headers.get('location')).toBe('/?auth_error=not-allowed')
      expect(unlistedJar.has('ct_user')).toBe(false)
      expect(unlistedJar.has(OAUTH_STATE_COOKIE)).toBe(false)

      // An expired OAuth state is refused even when the cookie matches.
      const stateAuth = new AllowlistAuth({
        allowedEmails: 'alice@example.test',
        sessionSecret: TEST_SESSION_SECRET,
        allowSharedCode: false,
      })
      const expiredState = stateAuth.github.createOAuthState(
        Date.now() - OAUTH_STATE_MAX_AGE_SECONDS * 1000 - 1_000,
      )
      const expiredJar: CookieJar = new Map([[OAUTH_STATE_COOKIE, expiredState]])
      const expiredCallback = await finishOAuthFlow(
        base,
        `${base}/api/auth/github/callback?code=expired&state=${encodeURIComponent(expiredState)}`,
        expiredJar,
      )
      expect(expiredCallback.status).toBe(303)
      expect(expiredCallback.headers.get('location')).toBe('/?auth_error=oauth-state')
      expect(expiredJar.has('ct_user')).toBe(false)

      // An expired account cookie is not signed in and cannot use the API.
      const cookieAuth = new AllowlistAuth({
        allowedEmails: 'alice@example.test',
        sessionSecret: TEST_SESSION_SECRET,
      })
      const expiredToken = cookieAuth.createToken(
        'alice@example.test',
        Date.now() - (AUTH_COOKIE_MAX_AGE_SECONDS + 1) * 1000,
      )
      const expiredMe = (await (
        await fetch(`${base}/api/auth/me`, {
          headers: { Cookie: `ct_user=${expiredToken}` },
        })
      ).json()) as { signedIn: boolean }
      expect(expiredMe.signedIn).toBe(false)
      expect(
        (
          await fetch(`${base}/api/session`, {
            headers: { Cookie: `ct_user=${expiredToken}` },
          })
        ).status,
      ).toBe(401)
    } finally {
      await stopTestServer(proc, tempRoot)
    }
  } finally {
    await fake.stop()
  }
})

test('production without GitHub OAuth disables shared code and local open', async () => {
  const { base, proc, tempRoot } = await startTestServer({
    NODE_ENV: 'production',
    TERMINAL_ALLOWED_EMAILS: 'alice@example.test',
    TERMINAL_SIGN_IN_CODE: TEST_SIGN_IN_CODE,
    TERMINAL_LOCAL_OPEN: '1',
    GITHUB_OAUTH_CLIENT_ID: '',
    GITHUB_OAUTH_CLIENT_SECRET: '',
  })
  try {
    const me = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      methods: { github: boolean; code: boolean }
      signedIn: boolean
    }
    expect(me).toEqual({
      methods: { github: false, code: false },
      signedIn: false,
    })
    const ready = await fetch(`${base}/api/ready`)
    expect(ready.status).toBe(503)
    expect(await ready.json()).toMatchObject({
      ready: false,
      authConfigured: false,
      signInRequired: true,
    })
    const shared = await signIn(base, new Map(), 'alice@example.test', TEST_SIGN_IN_CODE)
    expect(shared.status).toBe(503)
    expect(await shared.json()).toEqual({ error: SIGN_IN_NOT_CONFIGURED })
    expect(shared.headers.getSetCookie()).toEqual([])
    const start = await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })
    expect(start.status).toBe(503)
  } finally {
    await stopTestServer(proc, tempRoot)
  }
})

test('GitHub OAuth start and callback enforce existing sign-in rate limits', async () => {
  const fake = await startFakeGitHubOAuthServer({
    clientId: 'rate-limit-github-client-id',
    clientSecret: 'rate-limit-github-client-secret',
    email: 'eve@example.test',
  })
  try {
    const { base, proc, tempRoot } = await startTestServer((baseUrl) => ({
      NODE_ENV: 'test',
      TERMINAL_ALLOWED_EMAILS: 'alice@example.test,bob@example.test',
      GITHUB_OAUTH_CLIENT_ID: fake.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: fake.clientSecret,
      TERMINAL_GITHUB_OAUTH_BASE_URL: fake.url,
      TERMINAL_GITHUB_API_BASE_URL: fake.url,
      TERMINAL_PUBLIC_URL: baseUrl,
    }))
    try {
      // Failures for one email reach the per-email limit first.
      for (let i = 0; i < MAX_SIGN_IN_FAILURES_PER_EMAIL; i++) {
        const jar: CookieJar = new Map()
        const flow = await startOAuthFlow(base, jar, fake.url)
        const callback = await finishOAuthFlow(base, flow.callbackUrl, jar)
        expect(callback.status).toBe(303)
        expect(callback.headers.get('location')).toBe('/?auth_error=not-allowed')
        expect(jar.has('ct_user')).toBe(false)
      }
      const emailBlockedJar: CookieJar = new Map()
      const emailBlockedFlow = await startOAuthFlow(base, emailBlockedJar, fake.url)
      const emailBlocked = await finishOAuthFlow(
        base,
        emailBlockedFlow.callbackUrl,
        emailBlockedJar,
      )
      expect(emailBlocked.status).toBe(303)
      expect(emailBlocked.headers.get('location')).toBe('/?auth_error=rate-limited')
      expect(Number(emailBlocked.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(emailBlockedJar.has('ct_user')).toBe(false)
      expect(
        (await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })).status,
      ).toBe(302)

      // Other unlisted emails then reach the per-IP limit.
      for (let i = 0; i < MAX_SIGN_IN_FAILURES_PER_IP - MAX_SIGN_IN_FAILURES_PER_EMAIL; i++) {
        fake.setEmails([
          { email: `other-${i}@example.test`, primary: true, verified: true },
        ])
        const jar: CookieJar = new Map()
        const flow = await startOAuthFlow(base, jar, fake.url)
        const callback = await finishOAuthFlow(base, flow.callbackUrl, jar)
        expect(callback.status).toBe(303)
        expect(callback.headers.get('location')).toBe('/?auth_error=not-allowed')
      }

      const limitedStart = await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })
      expect(limitedStart.status).toBe(429)
      expect(limitedStart.headers.get('retry-after')).toBeTruthy()
      expect(((await limitedStart.json()) as { error: string }).error).toContain(
        'Too many sign-in attempts',
      )
      const browserLimitedStart = await fetch(`${base}/api/auth/github/start`, {
        redirect: 'manual',
        headers: { Accept: 'text/html' },
      })
      expect(browserLimitedStart.status).toBe(303)
      expect(browserLimitedStart.headers.get('location')).toBe('/?auth_error=rate-limited')
      expect(browserLimitedStart.headers.get('retry-after')).toBeTruthy()

      const providerCalls = fake.requests.length
      const limitedCallback = await fetch(
        `${base}/api/auth/github/callback?code=blocked&state=blocked`,
        {
          redirect: 'manual',
          headers: { Cookie: `${OAUTH_STATE_COOKIE}=blocked` },
        },
      )
      expect(limitedCallback.status).toBe(303)
      expect(limitedCallback.headers.get('location')).toBe('/?auth_error=rate-limited')
      expect(Number(limitedCallback.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(fake.requests.length).toBe(providerCalls)
    } finally {
      await stopTestServer(proc, tempRoot)
    }
  } finally {
    await fake.stop()
  }
})

test('GitHub OAuth failure paths redirect with documented reasons and audit them', async () => {
  const fake = await startFakeGitHubOAuthServer({
    clientId: 'failure-path-client-id',
    clientSecret: 'failure-path-client-secret',
    emails: [{ email: 'alice@example.test', primary: true, verified: true }],
  })
  try {
    const server = await startTestServer(
      (baseUrl) => ({
        NODE_ENV: 'test',
        TERMINAL_ALLOWED_EMAILS: 'alice@example.test',
        GITHUB_OAUTH_CLIENT_ID: fake.clientId,
        GITHUB_OAUTH_CLIENT_SECRET: fake.clientSecret,
        TERMINAL_GITHUB_OAUTH_BASE_URL: fake.url,
        TERMINAL_GITHUB_API_BASE_URL: fake.url,
        TERMINAL_PUBLIC_URL: baseUrl,
      }),
      { auditLog: true },
    )
    try {
      const expectFailure = async (errorCode: string) => {
        const jar: CookieJar = new Map()
        const flow = await startOAuthFlow(server.base, jar, fake.url)
        const callback = await finishOAuthFlow(server.base, flow.callbackUrl, jar)
        expect(callback.status).toBe(303)
        expect(callback.headers.get('location')).toBe(`/?auth_error=${errorCode}`)
        expect(jar.has('ct_user')).toBe(false)
        expect(jar.has('ct_session')).toBe(false)
        expect(jar.has(OAUTH_STATE_COOKIE)).toBe(false)
        expect(
          callback.headers.getSetCookie().some((cookie) =>
            cookie.startsWith(`${OAUTH_STATE_COOKIE}=;`),
          ),
        ).toBe(true)
      }

      // Non-success token exchange HTTP statuses map to unavailable or failed.
      fake.setTokenExchangeResponse({ status: 500 })
      await expectFailure('github-unavailable')
      fake.setTokenExchangeResponse({ status: 400 })
      await expectFailure('oauth-failed')
      fake.setTokenExchangeResponse(null)

      // Malformed, empty, and incomplete email responses each fail closed.
      fake.setEmailsResponse({ body: { message: 'not an array' } })
      await expectFailure('github-unavailable')
      fake.setEmailsResponse({ status: 200, emptyBody: true })
      await expectFailure('github-unavailable')
      fake.setEmailsResponse({ body: [] })
      await expectFailure('email-unverified')
      fake.setEmailsResponse({ body: [{ primary: true, verified: true }] })
      await expectFailure('email-unverified')
      fake.setEmailsResponse({ status: 401, body: { message: 'Bad credentials' } })
      await expectFailure('oauth-failed')

      expect(readSignInAudit(server.auditLog!).map((entry) => entry.reason)).toEqual([
        'oauth-unavailable',
        'oauth-failed',
        'oauth-unavailable',
        'oauth-unavailable',
        'email-unverified',
        'email-unverified',
        'oauth-failed',
      ])
    } finally {
      await stopTestServer(server.proc, server.tempRoot)
    }

    // GitHub reachable for OAuth but unreachable for the emails API call,
    // then GitHub unreachable during the token exchange API call. Hold the
    // closed port while both servers pick their ports, so neither server can
    // bind the port that must stay closed.
    const closedPort = await reserveClosedPort()
    const deadPort = closedPort.port
    try {
      const unreachable = await startTestServer(
        (baseUrl) => ({
          NODE_ENV: 'test',
          TERMINAL_ALLOWED_EMAILS: 'alice@example.test',
          GITHUB_OAUTH_CLIENT_ID: fake.clientId,
          GITHUB_OAUTH_CLIENT_SECRET: fake.clientSecret,
          TERMINAL_GITHUB_OAUTH_BASE_URL: fake.url,
          TERMINAL_GITHUB_API_BASE_URL: `http://127.0.0.1:${deadPort}`,
          TERMINAL_PUBLIC_URL: baseUrl,
        }),
        { auditLog: true },
      )
      try {
        const unreachableOAuth = await startTestServer(
          (baseUrl) => ({
            NODE_ENV: 'test',
            TERMINAL_ALLOWED_EMAILS: 'alice@example.test',
            GITHUB_OAUTH_CLIENT_ID: fake.clientId,
            GITHUB_OAUTH_CLIENT_SECRET: fake.clientSecret,
            TERMINAL_GITHUB_OAUTH_BASE_URL: `http://127.0.0.1:${deadPort}`,
            TERMINAL_GITHUB_API_BASE_URL: fake.url,
            TERMINAL_PUBLIC_URL: baseUrl,
          }),
          { auditLog: true },
        )
        try {
          await closedPort.release()
          fake.setEmailsResponse(null)
          fake.setTokenExchangeResponse(null)
          const jar: CookieJar = new Map()
          const flow = await startOAuthFlow(unreachable.base, jar, fake.url)
          const callback = await finishOAuthFlow(unreachable.base, flow.callbackUrl, jar)
          expect(callback.status).toBe(303)
          expect(callback.headers.get('location')).toBe('/?auth_error=github-unavailable')
          expect(jar.has('ct_user')).toBe(false)
          expect(jar.has(OAUTH_STATE_COOKIE)).toBe(false)
          expect(readSignInAudit(unreachable.auditLog!).map((entry) => entry.reason)).toEqual([
            'oauth-unavailable',
          ])

          const oauthJar: CookieJar = new Map()
          const start = await fetch(`${unreachableOAuth.base}/api/auth/github/start`, {
            redirect: 'manual',
          })
          absorbCookies(start, oauthJar)
          expect(start.status).toBe(302)
          expect(start.headers.get('location')).toStartWith(
            `http://127.0.0.1:${deadPort}/login/oauth/authorize?`,
          )
          const state = oauthJar.get(OAUTH_STATE_COOKIE)
          expect(state).toBeTruthy()
          const oauthCallback = await finishOAuthFlow(
            unreachableOAuth.base,
            `${unreachableOAuth.base}/api/auth/github/callback?code=offline&state=${encodeURIComponent(state!)}`,
            oauthJar,
          )
          expect(oauthCallback.status).toBe(303)
          expect(oauthCallback.headers.get('location')).toBe('/?auth_error=github-unavailable')
          expect(oauthJar.has('ct_user')).toBe(false)
          expect(oauthJar.has(OAUTH_STATE_COOKIE)).toBe(false)
          expect(
            readSignInAudit(unreachableOAuth.auditLog!).map((entry) => entry.reason),
          ).toEqual(['oauth-unavailable'])
        } finally {
          await stopTestServer(unreachableOAuth.proc, unreachableOAuth.tempRoot)
        }
      } finally {
        await stopTestServer(unreachable.proc, unreachable.tempRoot)
      }
    } finally {
      await closedPort.release()
    }
  } finally {
    await fake.stop()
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
