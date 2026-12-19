import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuditLog, type AuditEvent } from '../src/server/audit'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot, rootfsReady } from '../src/server/container'
import { Metrics } from '../src/server/metrics'
import type {
  ContainerRuntime,
  ContainerSession,
  ContainerStartOptions,
  ContainerStopResult,
} from '../src/server/runtime'
import { SessionLimiter } from '../src/server/limits'
import { SessionManager } from '../src/server/session'
import {
  TEST_SKIP_E2B_RESET_WARNING,
  testSkipE2BReset,
} from '../src/server/test-hooks'
import { pruneWorkspaces } from '../src/server/workspace'
import { workspaceLockPath } from '../src/server/workspace-lock'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  TEST_SIGN_IN_CODE,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(20_000)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

class FakeContainer implements ContainerSession {
  homeDir: string | null = null
  sandboxMemoryQuota = 'cgroup' as const
  sandboxCpuQuota = 'cgroup' as const
  stopped = false

  async stop(): Promise<ContainerStopResult> {
    this.stopped = true
    return { ok: true }
  }

  write(): void {}
  resize(): void {}
}

class FakeRuntime implements ContainerRuntime {
  readonly name = 'fake'
  readonly savesWorkspace = true
  readonly notReadyMessage = 'The fake runtime is not ready.'
  startGate: Promise<void> | null = null
  lastStartOptions: ContainerStartOptions | null = null
  containers = new Map<string, FakeContainer>()

  ready(): boolean {
    return true
  }

  async reset(): Promise<void> {}

  savedHomeDir(): string | null {
    return null
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    this.lastStartOptions = options
    if (this.startGate) await this.startGate
    const container = new FakeContainer()
    this.containers.set(options.sessionId, container)
    return container
  }
}

class FakeSocket {
  sent: (string | Uint8Array)[] = []
  closed: { code?: number; reason?: string } | null = null

  send(data: string | Uint8Array): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason }
  }
}

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const wid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function collectAudit(): { audit: AuditLog; events: AuditEvent[] } {
  const events: AuditEvent[] = []
  const audit = new AuditLog((line) => {
    events.push(JSON.parse(line) as AuditEvent)
  })
  return { audit, events }
}

test('session logs and counters cover starts, ends, limit stops and rejections', async () => {
  const runtime = new FakeRuntime()
  const { audit, events } = collectAudit()
  const metrics = new Metrics()
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, {
    audit,
    metrics,
  })

  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.10', ws, 'alice@example.test')
  expect(manager.count()).toBe(1)
  expect(manager.startingCount()).toBe(0)

  // The same account cannot start a second live session.
  const blocked = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.11', blocked, 'alice@example.test')
  expect(manager.count()).toBe(1)

  // A resource limit stops the running session and records both events.
  runtime.lastStartOptions!.onLimit!('memory')
  await waitFor('memory limit session end', () => manager.count() === 0)

  const snapshot = metrics.snapshot({
    activeSessions: manager.count(),
    startingSessions: manager.startingCount(),
    maxSessions: 10,
  })
  expect(snapshot.sessions).toMatchObject({
    active: 0,
    starting: 0,
    max: 10,
    started: 1,
    ended: 1,
    startRejected: 1,
  })
  expect(snapshot.sessions.endedByReason.limit).toBe(1)
  expect(snapshot.sessions.startRejectedByReason['user-live']).toBe(1)
  expect(snapshot.limitStops).toEqual({
    total: 1,
    byKind: {
      process: 0,
      memory: 1,
      cpu: 0,
      disk: 0,
      output: 0,
      'pending-output': 0,
      'start-timeout': 0,
      'session-time': 0,
    },
  })

  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'session.started',
      sessionId: sid(1),
      workspaceId: wid(1),
      account: 'alice@example.test',
      ip: '203.0.113.10',
      runtime: 'fake',
    }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'session.start_rejected',
      sessionId: sid(2),
      reason: 'user-live',
    }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'session.ended',
      sessionId: sid(1),
      reason: 'limit',
      limit: 'memory',
      saved: true,
    }),
  )
  expect(events).toContainEqual(
    expect.objectContaining({
      event: 'limit.stopped',
      sessionId: sid(1),
      limit: 'memory',
      phase: 'running',
    }),
  )
  await manager.shutdown()

  // A start timeout is a pending limit stop and does not count as a session.
  const slowRuntime = new FakeRuntime()
  let releaseStart!: () => void
  slowRuntime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const timeoutCollector = collectAudit()
  const timeoutMetrics = new Metrics()
  const timeoutManager = new SessionManager(slowRuntime, new SessionLimiter(), 10, {
    startTimeoutMs: 20,
    audit: timeoutCollector.audit,
    metrics: timeoutMetrics,
  })
  const pendingWs = new FakeSocket()
  const attaching = timeoutManager.attach(
    sid(3),
    wid(2),
    '203.0.113.12',
    pendingWs,
    'bob@example.test',
  )
  await waitFor('pending limit stop event', () =>
    timeoutCollector.events.find((event) => event.event === 'limit.stopped'),
  )
  releaseStart()
  await attaching
  expect(timeoutManager.count()).toBe(0)
  expect(timeoutCollector.events).toContainEqual(
    expect.objectContaining({
      event: 'limit.stopped',
      sessionId: sid(3),
      limit: 'start-timeout',
      phase: 'pending',
    }),
  )
  expect(timeoutCollector.events.some((event) => event.event === 'session.started')).toBe(
    false,
  )
  const timeoutSnapshot = timeoutMetrics.snapshot()
  expect(timeoutSnapshot.sessions.started).toBe(0)
  expect(timeoutSnapshot.limitStops.byKind['start-timeout']).toBe(1)
  await timeoutManager.shutdown()
})

test('prune removals write audit events and add metrics by reason', async () => {
  const store = mkdtempSync(join(tmpdir(), 'terminal-observability-prune-'))
  const expiredId = '11111111-1111-4111-a111-111111111111'
  const tempId = '22222222-2222-4222-a222-222222222222'
  const backupId = '33333333-3333-4333-a333-333333333333'
  const keptId = '44444444-4444-4444-a444-444444444444'
  try {
    mkdirSync(store, { recursive: true })
    const now = Date.now()
    const expired = join(store, expiredId)
    mkdirSync(join(expired, 'root'), { recursive: true })
    writeFileSync(join(expired, 'size'), '1234')
    const old = new Date(now - 31 * 24 * 60 * 60 * 1000)
    utimesSync(expired, old, old)

    const oldTemp = join(store, `.tmp-${tempId}`)
    mkdirSync(join(oldTemp, 'root'), { recursive: true })
    const oldTempTime = new Date(now - 2 * 60 * 60 * 1000)
    utimesSync(oldTemp, oldTempTime, oldTempTime)

    const kept = join(store, keptId)
    mkdirSync(join(kept, 'root'), { recursive: true })
    writeFileSync(join(kept, 'size'), '10')
    const backup = join(store, `.old-${backupId}-${crypto.randomUUID()}`)
    mkdirSync(join(backup, 'root'), { recursive: true })
    writeFileSync(join(backup, 'size'), '567')
    const target = join(store, backupId)
    mkdirSync(join(target, 'root'), { recursive: true })
    writeFileSync(join(target, 'size'), '567')

    const { audit, events } = collectAudit()
    const metrics = new Metrics()
    await pruneWorkspaces(store, { audit, metrics })

    expect(existsSync(expired)).toBe(false)
    expect(existsSync(oldTemp)).toBe(false)
    expect(existsSync(backup)).toBe(false)
    expect(existsSync(kept)).toBe(true)

    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'workspace.pruned',
        workspaceId: expiredId,
        reason: 'expired',
        bytes: 1234,
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'workspace.pruned',
        workspaceId: tempId,
        reason: 'temporary',
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'workspace.pruned',
        workspaceId: backupId,
        reason: 'backup',
        bytes: 567,
      }),
    )
    expect(metrics.snapshot().pruneRemovals).toEqual({
      total: 3,
      bytesRemoved: 1801,
      byReason: {
        expired: 1,
        count: 0,
        bytes: 0,
        temporary: 1,
        backup: 1,
      },
    })
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('metrics can require a bearer token', async () => {
  const token = 'metrics-test-token-0123456789'
  const { base, stop } = await startTestServer('observability-metrics-token-', {
    TERMINAL_METRICS_TOKEN: token,
  })
  try {
    const missing = await fetch(`${base}/api/metrics`)
    expect(missing.status).toBe(401)
    expect(missing.headers.get('www-authenticate')).toBe('Bearer')

    const wrong = await fetch(`${base}/api/metrics`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(wrong.status).toBe(401)

    const allowed = await fetch(`${base}/api/metrics`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(allowed.status).toBe(200)
    const body = (await allowed.json()) as { ok: boolean; runtime: string }
    expect(body.ok).toBe(true)
    expect(body.runtime).toBe('local')

    const lowerScheme = await fetch(`${base}/api/metrics`, {
      headers: { Authorization: `bearer ${token}` },
    })
    expect(lowerScheme.status).toBe(200)
  } finally {
    await stop()
  }
})

test('managed runtime health reports a missing E2B key without failing HTTP when the test-only skip is active', async () => {
  const { base, stop } = await startTestServer('observability-managed-health-', {
    CONTAINER_RUNTIME: 'managed',
    E2B_API_KEY: '',
    NODE_ENV: 'test',
    TERMINAL_TEST_SKIP_E2B_RESET: '1',
  })
  try {
    const healthResponse = await fetch(`${base}/api/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      ok: true,
      runtime: 'managed',
      containerImageReady: false,
      workspaceStoreReady: true,
      authConfigured: true,
      signInRequired: true,
      sandboxMemoryQuota: 'managed',
      sandboxCpuQuota: 'managed',
    })
    const readyResponse = await fetch(`${base}/api/ready`)
    expect(readyResponse.status).toBe(503)
    expect(readyResponse.headers.get('cache-control')).toContain('no-store')
    expect(await readyResponse.json()).toEqual({
      ok: false,
      ready: false,
      containerImageReady: false,
      workspaceStoreReady: true,
      runtime: 'managed',
      authConfigured: true,
      signInRequired: true,
      shuttingDown: false,
    })

    const me = (await (await fetch(`${base}/api/auth/me`)).json()) as {
      configured: boolean
      methods: { github: boolean; code: boolean }
      signedIn: boolean
    }
    expect(me).toEqual({
      configured: true,
      methods: { github: false, code: true },
      signedIn: false,
    })
  } finally {
    await stop()
  }
})

test('an unexpected request error returns safe JSON 500 and logs the error', async () => {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'observability-request-error-'))
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_TEST_THROW_REQUEST_PATH: '/api/test-request-error',
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  let stderr = ''
  const decoder = new TextDecoder()
  const readStderr = (async () => {
    const reader = proc.stderr.getReader()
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

    const response = await fetch(`${base}/api/test-request-error`)
    expect(response.status).toBe(500)
    expect(response.headers.get('content-type')).toContain('application/json')
    const text = await response.text()
    expect(text.trimStart().startsWith('<')).toBe(false)
    expect(JSON.parse(text)).toEqual({
      error: 'The server could not complete this request. Please try again.',
    })
    expect(text).not.toContain('Test request failure')
    expect(text).not.toContain('src/server')
    expect(text).not.toContain('index.ts')
    expect(text).not.toContain(projectRoot)

    await waitFor('request error log', () =>
      stderr.includes('Request failed: Test request failure'),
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

test('health reports an unwritable workspace store and session limits return JSON 503', async () => {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'observability-readonly-'))
  const store = join(tempRoot, 'workspaces')
  mkdirSync(store, { recursive: true })
  chmodSync(store, 0o500)
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_LOCAL_OPEN: '1',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: store,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor('server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        return response.ok && Boolean(((await response.json()) as { ok?: boolean }).ok)
      } catch {
        return false
      }
    })
    const response = await fetch(`${base}/api/health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      ok: true,
      workspaceStoreReady: false,
      runtime: 'local',
    })
    const readyResponse = await fetch(`${base}/api/ready`)
    expect(readyResponse.status).toBe(503)
    expect(await readyResponse.json()).toMatchObject({
      ok: false,
      ready: false,
      workspaceStoreReady: false,
      runtime: 'local',
      signInRequired: false,
    })

    const session = await fetch(`${base}/api/session`)
    expect(session.status).toBe(503)
    expect(session.headers.get('content-type')).toContain('application/json')
    const sessionText = await session.text()
    expect(sessionText.trimStart().startsWith('<')).toBe(false)
    expect(JSON.parse(sessionText)).toEqual({
      error: 'Could not check request limits. Please try again.',
    })
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    chmodSync(store, 0o700)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('test-only E2B skip requires both NODE_ENV=test and the skip flag', () => {
  const savedNodeEnv = process.env.NODE_ENV
  const savedSkip = process.env.TERMINAL_TEST_SKIP_E2B_RESET
  const setEnv = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  try {
    setEnv('NODE_ENV', 'test')
    setEnv('TERMINAL_TEST_SKIP_E2B_RESET', '1')
    expect(testSkipE2BReset()).toBe(true)
    for (const [nodeEnv, skip] of [
      ['production', '1'],
      [undefined, '1'],
      ['Test', '1'],
      ['test', undefined],
      ['test', '0'],
      ['test', 'true'],
    ] as const) {
      setEnv('NODE_ENV', nodeEnv)
      setEnv('TERMINAL_TEST_SKIP_E2B_RESET', skip)
      expect(testSkipE2BReset()).toBe(false)
    }
  } finally {
    setEnv('NODE_ENV', savedNodeEnv)
    setEnv('TERMINAL_TEST_SKIP_E2B_RESET', savedSkip)
  }
})

test('managed startup skips E2B checks only in a test context and logs a warning', async () => {
  const server = await startTestServer('managed-smoke-', {
    CONTAINER_RUNTIME: 'managed',
    E2B_API_KEY: 'ci-test-key',
    E2B_API_URL: 'http://127.0.0.1:9',
    NODE_ENV: 'test',
    TERMINAL_TEST_SKIP_E2B_RESET: '1',
  })
  try {
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      ok: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'managed',
      authConfigured: true,
      signInRequired: true,
    })
    const readyResponse = await fetch(`${server.base}/api/ready`)
    expect(readyResponse.status).toBe(200)
    expect(await readyResponse.json()).toEqual({
      ok: true,
      ready: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'managed',
      authConfigured: true,
      signInRequired: true,
      shuttingDown: false,
    })
    const meResponse = await fetch(`${server.base}/api/auth/me`)
    expect(meResponse.status).toBe(200)
    expect(await meResponse.json()).toEqual({
      configured: true,
      methods: { github: false, code: true },
      signedIn: false,
    })
  } finally {
    await server.stop()
  }
  expect(await server.stderr).toContain(TEST_SKIP_E2B_RESET_WARNING)
})

test('readiness passes in open local development without sign-in settings and rejects other methods', async () => {
  const server = await startTestServer('observability-ready-open-', {
    TERMINAL_ALLOWED_EMAILS: '',
    TERMINAL_SIGN_IN_CODE: '',
    TERMINAL_LOCAL_OPEN: '1',
  })
  try {
    const readyResponse = await fetch(`${server.base}/api/ready`)
    expect(readyResponse.status).toBe(200)
    expect(await readyResponse.json()).toEqual({
      ok: true,
      ready: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'local',
      authConfigured: false,
      signInRequired: false,
      shuttingDown: false,
    })
    const head = await fetch(`${server.base}/api/ready`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    const post = await fetch(`${server.base}/api/ready`, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(await post.json()).toEqual({ error: 'Method not allowed.' })
  } finally {
    await server.stop()
  }
})

test('readiness fails in managed mode when sign-in is not configured', async () => {
  const server = await startTestServer('observability-ready-auth-', {
    CONTAINER_RUNTIME: 'managed',
    E2B_API_KEY: 'ci-test-key',
    E2B_API_URL: 'http://127.0.0.1:9',
    NODE_ENV: 'test',
    TERMINAL_TEST_SKIP_E2B_RESET: '1',
    TERMINAL_ALLOWED_EMAILS: '',
    TERMINAL_SIGN_IN_CODE: '',
  })
  try {
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      ok: true,
      runtime: 'managed',
      containerImageReady: true,
      workspaceStoreReady: true,
      authConfigured: false,
      signInRequired: true,
    })
    const readyResponse = await fetch(`${server.base}/api/ready`)
    expect(readyResponse.status).toBe(503)
    expect(await readyResponse.json()).toEqual({
      ok: false,
      ready: false,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'managed',
      authConfigured: false,
      signInRequired: true,
      shuttingDown: false,
    })
  } finally {
    await server.stop()
  }
  expect(await server.stderr).toContain(TEST_SKIP_E2B_RESET_WARNING)
})

type ShutdownReadinessOptions = {
  failBeforeUploadAwait?: boolean
  forceUploadRejectionOnCleanup?: boolean
  onUploadSettled?: (outcome: 'fulfilled' | 'rejected') => void
}

async function runShutdownReadinessScenario(
  options: ShutdownReadinessOptions = {},
): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  const server = await startTestServer('observability-ready-shutdown-', {
    CONTAINER_RUNTIME: 'local',
  })
  let socket: WebSocket | null = null
  let releaseUpload: () => void = () => {}
  let upload: Promise<Response> | null = null
  try {
    const before = await fetch(`${server.base}/api/ready`)
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({ ready: true, shuttingDown: false })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const session = await fetch(`${server.base}/api/session`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(session.status).toBe(200)
    absorbCookies(session, jar)
    const { token } = (await session.json()) as { token: string }

    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket
    socket = new BunWebSocket(
      `${server.base.replace('http://', 'ws://')}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Cookie: cookieHeader(jar) } },
    )
    socket.binaryType = 'arraybuffer'
    const controls: { type?: string; message?: string }[] = []
    let raw = ''
    let output = ''
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        controls.push(JSON.parse(event.data) as { type?: string; message?: string })
      } else if (event.data instanceof ArrayBuffer) {
        raw += new TextDecoder().decode(event.data)
        output = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
      }
    }
    await new Promise<void>((resolve, reject) => {
      socket!.onopen = () => resolve()
      socket!.onerror = () => reject(new Error('WebSocket connection failed'))
    })
    await waitFor(
      'live session ready',
      () => {
        const error = controls.find((message) => message.type === 'error')
        if (error) throw new Error(`Session did not start: ${error.message}`)
        return controls.some((message) => message.type === 'ready')
      },
      15_000,
    )
    await waitFor('shell prompt', () => output.includes('dev@box:'), 15_000)

    // Hold a real upload open. The upload holds the workspace lock, so graceful
    // shutdown stays in its drain state until the upload finishes.
    const uploadHeaders = {
      Cookie: cookieHeader(jar),
      'X-Terminal-Token': token,
    }
    const boundary = '----shutdown-lock'
    const encoder = new TextEncoder()
    const head = encoder.encode(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="files"; filename="hold.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\n',
    )
    const bytes = encoder.encode('shutdown lock\n')
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    releaseUpload = release
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(head)
        controller.enqueue(bytes.subarray(0, 4))
        await gate
        try {
          controller.enqueue(bytes.subarray(4))
          controller.enqueue(tail)
          controller.close()
        } catch {
          // Cleanup can cancel the stream if an assertion fails first.
        }
      },
    })
    upload = fetch(`${server.base}/api/workspace/upload`, {
      method: 'POST',
      headers: {
        ...uploadHeaders,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(head.length + bytes.length + tail.length),
      },
      body,
      duplex: 'half',
    } as RequestInit)
    let uploadSettled = false
    const trackedUpload = upload.finally(() => {
      uploadSettled = true
    })
    // Attach a rejection handler now so cleanup cannot report an unhandled
    // rejection when an assertion fails before the upload is awaited.
    void trackedUpload.then(
      () => options.onUploadSettled?.('fulfilled'),
      () => options.onUploadSettled?.('rejected'),
    )

    await waitFor(
      'upload to hold the workspace lock',
      () =>
        existsSync(
          workspaceLockPath(
            workspaceIdForEmail('alice@example.test'),
            server.workspacesDir,
          ),
        ),
      10_000,
    )
    // The lock is a server-side signal that the upload handler is inside the
    // workspace lock and waiting on the gated body. The request must still be
    // pending when shutdown starts.
    expect(uploadSettled).toBe(false)
    if (options.failBeforeUploadAwait) {
      let assertionError: unknown
      try {
        // Deliberately fail before the upload request is awaited, then let the
        // finally block run the same cleanup path a real failure would run.
        expect(uploadSettled).toBe(true)
      } catch (error) {
        assertionError = error
      }
      if (!assertionError) throw new Error('Expected the forced assertion to fail.')
      throw new Error('Forced assertion failure before upload await', {
        cause: assertionError,
      })
    }

    server.proc.kill('SIGTERM')
    const during = await waitFor(
      'readiness to fail during shutdown',
      async () => {
        try {
          const response = await fetch(`${server.base}/api/ready`)
          if (response.status !== 503) return false
          return response
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(await during.json()).toMatchObject({
      ok: false,
      ready: false,
      shuttingDown: true,
    })

    const health = await fetch(`${server.base}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })

    releaseUpload()
    const uploadResponse = await upload
    expect(uploadResponse.status).toBe(200)
    await uploadResponse.arrayBuffer()

    const exited = await Promise.race([
      server.proc.exited.then(() => true),
      sleep(10_000).then(() => false),
    ])
    expect(exited).toBe(true)
    expect(server.proc.exitCode).toBe(0)
  } finally {
    if (options.forceUploadRejectionOnCleanup) {
      // Drop the server before the gated body finishes so the pending upload
      // rejects during cleanup and exercises the attached rejection handler.
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    releaseUpload()
    try {
      socket?.close()
    } catch {}
    await server.stop()
    if (upload) await upload.catch(() => {})
  }
}

test('readiness returns 503 during graceful shutdown while liveness stays 200', async () => {
  await runShutdownReadinessScenario()
})

test('cleanup after an assertion failure before the upload await leaves no unhandled rejection', async () => {
  const uploadOutcomes: ('fulfilled' | 'rejected')[] = []
  await expect(
    runShutdownReadinessScenario({
      failBeforeUploadAwait: true,
      forceUploadRejectionOnCleanup: true,
      onUploadSettled: (outcome) => {
        uploadOutcomes.push(outcome)
      },
    }),
  ).rejects.toThrow('Forced assertion failure before upload await')
  // Bun's test runner fails the run if any process-level unhandled rejection
  // is emitted. Give it a turn to report any rejection from cleanup.
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(uploadOutcomes).toEqual(['rejected'])
})

async function expectMissingTemplateStartupFailure(
  envOverrides: Record<string, string> = {},
): Promise<string> {
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'observability-preflight-'))
  const port = await freePort()
  const requests: { method: string; path: string; body?: unknown }[] = []
  const fakeE2b = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const record: { method: string; path: string; body?: unknown } = {
        method: req.method,
        path: url.pathname,
      }
      if (req.method === 'POST' && url.pathname === '/v2/sandboxes') {
        record.body = await req.json()
      }
      requests.push(record)
      if (req.method === 'GET' && url.pathname === '/v2/sandboxes') {
        return Response.json([])
      }
      if (req.method === 'POST' && url.pathname === '/v2/sandboxes') {
        return Response.json(
          { code: 404, message: 'template "missing-template" not found' },
          { status: 404 },
        )
      }
      return Response.json({ code: 500, message: 'unexpected E2B request' }, { status: 500 })
    },
  })
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      CONTAINER_RUNTIME: 'managed',
      E2B_API_KEY: 'e2b_test_key',
      E2B_TEMPLATE: 'missing-template',
      E2B_API_URL: `http://127.0.0.1:${fakeE2b.port}`,
      TERMINAL_TEST_SKIP_E2B_RESET: '',
      ...envOverrides,
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  try {
    const result = await Promise.race([
      proc.exited.then((code) => ({ kind: 'exit' as const, code })),
      sleep(10_000).then(() => ({ kind: 'timeout' as const })),
    ])
    if (result.kind === 'timeout') {
      proc.kill('SIGKILL')
      await proc.exited
      throw new Error('Managed server did not stop after the template check failed')
    }
    expect(result.code).toBe(1)
    const stderr =
      proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : ''
    expect(stderr).toContain(
      'E2B template check failed for E2B_TEMPLATE "missing-template"',
    )
    expect(stderr).not.toContain('Coding terminal server listening')
    expect(requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      'GET /v2/sandboxes',
      'POST /v2/sandboxes',
      'GET /v2/sandboxes',
    ])
    expect(requests[1]?.body).toMatchObject({ templateID: 'missing-template' })
    expect(
      existsSync(join(tempRoot, 'workspaces', '.locks', 'server-instance.lock')),
    ).toBe(false)
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow()
    return stderr
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    await fakeE2b.stop(true)
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function runManagedStartupFailure(
  prefix: string,
  envOverrides: Record<string, string>,
  e2bFetch?: (req: Request) => Response | Promise<Response>,
): Promise<{ stderr: string; requests: string[] }> {
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', prefix))
  const port = await freePort()
  const requests: string[] = []
  let fakeE2b: ReturnType<typeof Bun.serve> | null = null
  if (e2bFetch) {
    fakeE2b = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        requests.push(`${req.method} ${new URL(req.url).pathname}`)
        return e2bFetch(req)
      },
    })
  }
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      CONTAINER_RUNTIME: 'managed',
      ...(fakeE2b
        ? { E2B_API_URL: `http://127.0.0.1:${fakeE2b.port}` }
        : {}),
      ...envOverrides,
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  try {
    const result = await Promise.race([
      proc.exited.then((code) => ({ kind: 'exit' as const, code })),
      sleep(10_000).then(() => ({ kind: 'timeout' as const })),
    ])
    if (result.kind === 'timeout') {
      proc.kill('SIGKILL')
      await proc.exited
      throw new Error(`Managed server did not stop after startup failure (${prefix})`)
    }
    expect(result.code).toBe(1)
    const stderr =
      proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : ''
    expect(stderr).not.toContain('Coding terminal server listening')
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow()
    return { stderr, requests }
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    if (fakeE2b) await fakeE2b.stop(true)
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('managed startup fails before listening when E2B_API_KEY is missing in production', async () => {
  const { stderr, requests } = await runManagedStartupFailure(
    'observability-missing-key-',
    {
      NODE_ENV: 'production',
      E2B_API_KEY: '',
      // Production ignores the test-only skip flag.
      TERMINAL_TEST_SKIP_E2B_RESET: '1',
    },
  )
  expect(requests).toEqual([])
  expect(stderr).toContain(
    'Managed E2B startup check failed: E2B_API_KEY is not set.',
  )
  expect(stderr).not.toContain(TEST_SKIP_E2B_RESET_WARNING)
})

test('managed startup fails before listening with a bad E2B key in production', async () => {
  const { stderr, requests } = await runManagedStartupFailure(
    'observability-bad-key-',
    {
      NODE_ENV: 'production',
      E2B_API_KEY: `e2b_${'0'.repeat(40)}`,
      E2B_TEMPLATE: '',
      TERMINAL_TEST_SKIP_E2B_RESET: '1',
    },
    () => Response.json({ code: 401, message: 'Invalid API key' }, { status: 401 }),
  )
  expect(requests).toEqual(['GET /v2/sandboxes'])
  expect(stderr).toContain('Managed E2B startup check failed:')
  expect(stderr).toMatch(/Invalid API key|Unauthorized|401/)
  expect(stderr).not.toContain(TEST_SKIP_E2B_RESET_WARNING)
})

test('managed startup fails before listening when the template check fails', async () => {
  const stderr = await expectMissingTemplateStartupFailure()
  expect(stderr).not.toContain(TEST_SKIP_E2B_RESET_WARNING)
})

test('managed startup runs the template check in production even with the skip flag set', async () => {
  const stderr = await expectMissingTemplateStartupFailure({
    NODE_ENV: 'production',
    TERMINAL_TEST_SKIP_E2B_RESET: '1',
  })
  expect(stderr).not.toContain(TEST_SKIP_E2B_RESET_WARNING)
})

async function startTestServer(
  prefix: string,
  envOverrides: Record<string, string> = {},
): Promise<{
  base: string
  proc: ReturnType<typeof Bun.spawn>
  tempRoot: string
  workspacesDir: string
  stop: () => Promise<void>
  stderr: Promise<string>
}> {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', prefix))
  const base = `http://127.0.0.1:${port}`
  const workspacesDir = join(tempRoot, 'workspaces')
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      ...envOverrides,
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  const stderr =
    proc.stderr instanceof ReadableStream
      ? new Response(proc.stderr).text()
      : Promise.resolve('')
  const stop = async () => {
    try {
      proc.kill()
    } catch {}
    await proc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
  try {
    await waitFor('server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        return Boolean(((await response.json()) as { ok?: boolean }).ok)
      } catch {
        return false
      }
    })
  } catch (error) {
    await stop()
    throw error
  }
  return { base, proc, tempRoot, workspacesDir, stop, stderr }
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

test('sign-in failures use audit logs and the metrics endpoint', async () => {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'observability-auth-'))
  const auditFile = join(tempRoot, 'audit.jsonl')
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_AUDIT_LOG: auditFile,
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor('server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        return Boolean(((await response.json()) as { ok?: boolean }).ok)
      } catch {
        return false
      }
    })

    const badJson = await fetch(`${base}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{',
    })
    expect(badJson.status).toBe(400)

    for (let i = 0; i < 5; i++) {
      const failed = await signIn(base, new Map(), 'alice@example.test', `wrong-${i}`)
      expect(failed.status).toBe(401)
    }
    const blocked = await signIn(
      base,
      new Map<string, string>(),
      'alice@example.test',
      TEST_SIGN_IN_CODE,
    )
    expect(blocked.status).toBe(429)
    const blockedAgain = await signIn(
      base,
      new Map<string, string>(),
      'alice@example.test',
      TEST_SIGN_IN_CODE,
    )
    expect(blockedAgain.status).toBe(429)

    const metricsResponse = await fetch(`${base}/api/metrics`)
    expect(metricsResponse.status).toBe(200)
    const metrics = (await metricsResponse.json()) as {
      ok: boolean
      signInFailures: { total: number; byReason: Record<string, number> }
      sessions: { active: number; max: number }
    }
    expect(metrics.ok).toBe(true)
    expect(metrics.signInFailures.total).toBe(7)
    expect(metrics.signInFailures.byReason).toMatchObject({
      'wrong-credentials': 5,
      'rate-limited': 1,
      'bad-request': 1,
      'body-too-large': 0,
      'not-configured': 0,
    })
    expect(metrics.sessions).toMatchObject({ active: 0 })

    const rawAudit = readFileSync(auditFile, 'utf8')
    expect(rawAudit).not.toContain(TEST_SIGN_IN_CODE)
    expect(rawAudit).not.toContain('wrong-0')
    const events = rawAudit
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AuditEvent)
    const failures = events.filter(
      (event): event is Extract<AuditEvent, { event: 'sign_in.failed' }> =>
        event.event === 'sign_in.failed',
    )
    expect(failures).toHaveLength(7)
    expect(failures.filter((event) => event.reason === 'wrong-credentials')).toHaveLength(5)
    expect(
      failures.find((event) => event.reason === 'wrong-credentials'),
    ).toMatchObject({ email: 'alice@example.test' })
    expect(failures.find((event) => event.reason === 'rate-limited')).toMatchObject({
      email: 'alice@example.test',
      retryAfterSeconds: expect.any(Number),
    })
    expect(failures.find((event) => event.reason === 'bad-request')).toMatchObject({
      email: null,
    })
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
