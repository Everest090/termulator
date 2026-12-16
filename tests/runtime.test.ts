import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  MAX_LIVE_SESSIONS_PER_IP,
  MAX_LIVE_SESSIONS_PER_USER,
  MAX_STARTS_PER_IP,
  MAX_STARTS_PER_USER,
  normalizeClientIp,
  SessionLimiter,
  START_WINDOW_MS,
} from '../src/server/limits'
import type {
  ContainerRuntime,
  ContainerSession,
  ContainerStartOptions,
  ContainerStopResult,
} from '../src/server/runtime'
import { SessionManager } from '../src/server/session'
import type { ServerMessage } from '../src/shared/types'

setDefaultTimeout(10_000)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 2_000,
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
  written: string[] = []
  resizes: { cols: number; rows: number }[] = []
  stopped = false
  stopResult: ContainerStopResult = { ok: true }
  private readonly onData: (data: Uint8Array) => void
  private readonly onExit: (code: number) => void

  constructor(options: ContainerStartOptions) {
    this.onData = options.onData
    this.onExit = options.onExit
  }

  write(data: string): void {
    this.written.push(data)
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows })
  }

  async stop(): Promise<ContainerStopResult> {
    this.stopped = true
    return this.stopResult
  }

  emitOutput(text: string): void {
    this.onData(new TextEncoder().encode(text))
  }

  emitExit(code: number): void {
    this.onExit(code)
  }
}

class FakeRuntime implements ContainerRuntime {
  readonly name = 'fake'
  readonly notReadyMessage = 'The fake runtime is not ready.'
  readyValue = true
  savedHome: string | null = null
  startCalls = 0
  resetCalls = 0
  failNextStart = false
  containers = new Map<string, FakeContainer>()

  ready(): boolean {
    return this.readyValue
  }

  async reset(): Promise<void> {
    this.resetCalls += 1
  }

  savedHomeDir(): string | null {
    return this.savedHome
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    this.startCalls += 1
    if (this.failNextStart) {
      this.failNextStart = false
      throw new Error('start failed')
    }
    const container = new FakeContainer(options)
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

  controls(): ServerMessage[] {
    return this.sent
      .filter((item): item is string => typeof item === 'string')
      .map((item) => JSON.parse(item) as ServerMessage)
  }

  output(): string {
    return this.sent
      .filter((item): item is Uint8Array => typeof item !== 'string')
      .map((item) => new TextDecoder().decode(item))
      .join('')
  }
}

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const wid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`

test('SessionManager starts, writes to, resizes and stops containers through the interface', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  await manager.reset()
  expect(runtime.resetCalls).toBe(1)

  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.10', ws)
  expect(runtime.startCalls).toBe(1)
  expect(ws.controls()).toContainEqual(
    expect.objectContaining({ type: 'ready' }),
  )
  const container = runtime.containers.get(sid(1))!
  container.homeDir = '/live/home'
  runtime.savedHome = '/saved/home'
  expect(manager.count()).toBe(1)
  expect(manager.homeForSession(sid(1), wid(1))).toBe('/live/home')
  expect(manager.homeForSession(sid(1), wid(2))).toBeNull()
  expect(manager.downloadHome(wid(1))).toBe('/live/home')

  manager.handleMessage(sid(1), JSON.stringify({ type: 'input', data: 'ls\r' }))
  expect(container.written).toEqual(['ls\r'])
  manager.handleMessage(sid(1), JSON.stringify({ type: 'resize', cols: 999, rows: 1 }))
  expect(container.resizes).toEqual([{ cols: 400, rows: 5 }])
  container.emitOutput('hello output')
  expect(ws.output()).toContain('hello output')

  // A normal shell exit stops the container and reports a save error to the page.
  container.stopResult = { ok: false, message: 'Your files were not saved: test.' }
  container.emitExit(7)
  const exitMessage = await waitFor('exit message', () =>
    ws.controls().find((m) => m.type === 'exit'),
  )
  expect(exitMessage).toEqual({
    type: 'exit',
    code: 7,
    workspaceError: 'Your files were not saved: test.',
  })
  expect(container.stopped).toBe(true)
  expect(ws.closed).toEqual({ code: 1000, reason: 'exit' })
  await waitFor('session removal after exit', () => manager.count() === 0)
  expect(manager.downloadHome(wid(1))).toBe('/saved/home')

  // A forced stop goes through the same interface and saves the files.
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.10', ws2)
  const container2 = runtime.containers.get(sid(2))!
  await manager.endSession(sid(2), 'stopped', 'You ended this session.')
  expect(container2.stopped).toBe(true)
  const ended = ws2.controls().find((m) => m.type === 'ended')
  expect(ended?.type).toBe('ended')
  if (ended?.type === 'ended') {
    expect(ended.message).toContain('You ended this session.')
    expect(ended.message).toContain('Your files in /root are saved.')
  }
  expect(ws2.closed).toEqual({ code: 1000, reason: 'stopped' })
  expect(manager.count()).toBe(0)

  // A failing start releases the live slot and does not leave a session.
  runtime.failNextStart = true
  const ws3 = new FakeSocket()
  await manager.attach(sid(3), wid(1), '203.0.113.10', ws3)
  expect(runtime.startCalls).toBe(3)
  expect(ws3.controls()).toContainEqual({
    type: 'error',
    message: 'Could not start a container on the server. Please try again.',
  })
  expect(ws3.closed).toEqual({ code: 1011, reason: 'Start failed' })
  expect(manager.count()).toBe(0)

  const ws4 = new FakeSocket()
  await manager.attach(sid(4), wid(1), '203.0.113.10', ws4)
  expect(runtime.startCalls).toBe(4)
  expect(ws4.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  await manager.shutdown()
  expect(runtime.containers.get(sid(4))!.stopped).toBe(true)
  expect(manager.count()).toBe(0)
})

test('live session limits apply per browser workspace and per IP address', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)

  const ws1 = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.20', ws1)
  expect(runtime.startCalls).toBe(1)

  // Same workspace, different IP: blocked by the per-user limit.
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.21', ws2)
  expect(runtime.startCalls).toBe(1)
  expect(ws2.controls()).toContainEqual({
    type: 'error',
    message: 'This account already has a live session. Close it before you start another.',
  })
  expect(ws2.closed).toEqual({ code: 1013, reason: 'Limit' })

  // Same IP, second user: allowed up to the per-IP live limit.
  const ws3 = new FakeSocket()
  await manager.attach(sid(3), wid(2), '203.0.113.20', ws3)
  expect(runtime.startCalls).toBe(2)
  expect(MAX_LIVE_SESSIONS_PER_IP).toBe(2)

  const ws4 = new FakeSocket()
  await manager.attach(sid(4), wid(3), '203.0.113.20', ws4)
  expect(runtime.startCalls).toBe(2)
  expect(ws4.controls()).toContainEqual({
    type: 'error',
    message:
      'Too many live sessions from this network address. Wait for one to end and try again.',
  })

  // A third user from another IP fits under the global limit and is allowed.
  const ws5 = new FakeSocket()
  await manager.attach(sid(5), wid(3), '203.0.113.22', ws5)
  expect(runtime.startCalls).toBe(3)
  expect(MAX_LIVE_SESSIONS_PER_USER).toBe(1)

  // Ending a session frees its live slots.
  await manager.endSession(sid(1), 'stopped', 'ended')
  const ws6 = new FakeSocket()
  await manager.attach(sid(6), wid(1), '203.0.113.20', ws6)
  expect(runtime.startCalls).toBe(4)
  expect(ws6.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  await manager.shutdown()
  expect(manager.count()).toBe(0)
})

test('account keys apply per signed-in user, not per workspace cookie', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)

  const ws1 = new FakeSocket()
  await manager.attach(
    sid(1),
    wid(1),
    '203.0.113.70',
    ws1,
    'alice@example.test',
  )
  expect(ws1.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))

  // Same account, different workspace and IP: blocked by the per-user limit.
  const ws2 = new FakeSocket()
  await manager.attach(
    sid(2),
    wid(2),
    '203.0.113.71',
    ws2,
    'alice@example.test',
  )
  expect(ws2.controls()).toContainEqual({
    type: 'error',
    message: 'This account already has a live session. Close it before you start another.',
  })

  // Another account from the first IP is allowed.
  const ws3 = new FakeSocket()
  await manager.attach(
    sid(3),
    wid(2),
    '203.0.113.70',
    ws3,
    'bob@example.test',
  )
  expect(ws3.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))

  // A reconnecting socket for another account cannot attach to a live session ID.
  const ws4 = new FakeSocket()
  await manager.attach(
    sid(1),
    wid(1),
    '203.0.113.99',
    ws4,
    'bob@example.test',
  )
  expect(ws4.controls()).toContainEqual({
    type: 'error',
    message: 'This session belongs to another account.',
  })
  expect(ws4.closed).toEqual({ code: 1013, reason: 'Account mismatch' })

  await manager.shutdown()
  expect(manager.count()).toBe(0)
})

test('a not-ready runtime sends its message and does not start a container', async () => {
  const runtime = new FakeRuntime()
  runtime.readyValue = false
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.30', ws)
  expect(runtime.startCalls).toBe(0)
  expect(ws.controls()).toContainEqual({
    type: 'error',
    message: 'The fake runtime is not ready.',
  })
  expect(ws.closed).toEqual({ code: 1011, reason: 'Not ready' })
})

test('SessionLimiter enforces live slots and start windows', () => {
  let now = 1_000_000
  const limiter = new SessionLimiter(() => now)

  const first = limiter.reserve('user-a', '198.51.100.1')
  expect(first.ok).toBe(true)
  if (first.ok) {
    const second = limiter.reserve('user-a', '198.51.100.2')
    expect(second.ok).toBe(false)
    first.release()
    first.release() // repeated release is safe
  }
  const again = limiter.reserve('user-a', '198.51.100.1')
  expect(again.ok).toBe(true)
  if (again.ok) again.release()

  // Live limit per IP.
  const a = limiter.reserve('ip-user-a', '198.51.100.9')
  const b = limiter.reserve('ip-user-b', '198.51.100.9')
  const c = limiter.reserve('ip-user-c', '198.51.100.9')
  expect(a.ok).toBe(true)
  expect(b.ok).toBe(true)
  expect(c.ok).toBe(false)
  if (a.ok) a.release()
  const d = limiter.reserve('ip-user-c', '198.51.100.9')
  expect(d.ok).toBe(true)
  if (b.ok) b.release()
  if (d.ok) d.release()

  // Start rate per user.
  let userLimiter = new SessionLimiter(() => now)
  for (let i = 0; i < MAX_STARTS_PER_USER; i++) {
    const result = userLimiter.reserve('rate-user', `198.51.100.${100 + i}`)
    expect(result.ok).toBe(true)
    if (result.ok) result.release()
  }
  const overUser = userLimiter.reserve('rate-user', '198.51.100.200')
  expect(overUser.ok).toBe(false)
  if (!overUser.ok) expect(overUser.message).toContain('This account started too many sessions')
  now += START_WINDOW_MS
  const afterWindow = userLimiter.reserve('rate-user', '198.51.100.200')
  expect(afterWindow.ok).toBe(true)
  if (afterWindow.ok) afterWindow.release()

  // Start rate per IP across different users.
  userLimiter = new SessionLimiter(() => now)
  for (let i = 0; i < MAX_STARTS_PER_IP; i++) {
    const result = userLimiter.reserve(`many-users-${i}`, '198.51.100.55')
    expect(result.ok).toBe(true)
    if (result.ok) result.release()
  }
  const overIp = userLimiter.reserve('many-users-last', '198.51.100.55')
  expect(overIp.ok).toBe(false)
  if (!overIp.ok) expect(overIp.message).toContain('This network address started too many sessions')
  userLimiter.prune(now + START_WINDOW_MS)
  const afterPrune = userLimiter.reserve('many-users-last', '198.51.100.55')
  expect(afterPrune.ok).toBe(true)
  if (afterPrune.ok) afterPrune.release()
})

test('normalizeClientIp uses the socket address unless proxy trust is enabled', () => {
  const request = new Request('http://localhost/ws', {
    headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' },
  })
  expect(normalizeClientIp(request, '::ffff:127.0.0.1', false)).toBe('127.0.0.1')
  expect(normalizeClientIp(request, '::ffff:127.0.0.1', true)).toBe('198.51.100.7')
  expect(normalizeClientIp(request, null, false)).toBe('unknown')

  const badHeader = new Request('http://localhost/ws', {
    headers: { 'x-forwarded-for': 'not-an-ip, 10.0.0.1' },
  })
  expect(normalizeClientIp(badHeader, '192.0.2.5', true)).toBe('192.0.2.5')
  expect(normalizeClientIp(new Request('http://localhost/ws'), '2001:db8::1', true)).toBe(
    '2001:db8::1',
  )
})
