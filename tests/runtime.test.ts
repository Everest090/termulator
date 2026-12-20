import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectRoot } from '../src/server/container'
import {
  MAX_LIVE_SESSIONS_PER_IP,
  MAX_LIVE_SESSIONS_PER_USER,
  MAX_STARTS_PER_IP,
  MAX_STARTS_PER_USER,
  normalizeClientIp,
  SessionLimiter,
  SharedLimitStore,
  START_WINDOW_MS,
  type LimitResult,
} from '../src/server/limits'
import type {
  ContainerRuntime,
  ContainerSession,
  ContainerStartOptions,
  ContainerStopResult,
} from '../src/server/runtime'
import {
  DEFAULT_MAX_SESSIONS,
  parseMaxSessions,
  SessionManager,
} from '../src/server/session'
import type { SandboxQuotaMode, ServerMessage } from '../src/shared/types'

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
  sandboxMemoryQuota: SandboxQuotaMode
  sandboxCpuQuota: SandboxQuotaMode
  written: string[] = []
  resizes: { cols: number; rows: number }[] = []
  stopped = false
  stopResult: ContainerStopResult = { ok: true }
  private readonly onData: (data: Uint8Array) => void
  private readonly onExit: (code: number) => void

  constructor(
    options: ContainerStartOptions,
    quotaModes: { memory: SandboxQuotaMode; cpu: SandboxQuotaMode } = {
      memory: 'cgroup',
      cpu: 'cgroup',
    },
  ) {
    this.onData = options.onData
    this.onExit = options.onExit
    this.sandboxMemoryQuota = quotaModes.memory
    this.sandboxCpuQuota = quotaModes.cpu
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
  readonly savesWorkspace = true
  readonly notReadyMessage = 'The fake runtime is not ready.'
  readyValue = true
  savedHome: string | null = null
  startCalls = 0
  resetCalls = 0
  failNextStart = false
  nextStopResult: ContainerStopResult | null = null
  nextQuotaModes: { memory: SandboxQuotaMode; cpu: SandboxQuotaMode } | null = null
  startGate: Promise<void> | null = null
  lastStartOptions: ContainerStartOptions | null = null
  containers = new Map<string, FakeContainer>()

  ready(): boolean {
    return this.readyValue
  }

  async reset(): Promise<void> {
    this.resetCalls += 1
  }

  savedHomeDir(_workspaceId: string): string | null {
    return this.savedHome
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    this.startCalls += 1
    this.lastStartOptions = options
    if (this.failNextStart) {
      this.failNextStart = false
      throw new Error('start failed')
    }
    if (this.startGate) await this.startGate
    const quotaModes = this.nextQuotaModes ?? undefined
    this.nextQuotaModes = null
    const container = new FakeContainer(options, quotaModes)
    if (this.nextStopResult) {
      container.stopResult = this.nextStopResult
      this.nextStopResult = null
    }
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
  await manager.attach(sid(1), wid(1), '203.0.113.10', ws, 'alice@example.test')
  expect(runtime.startCalls).toBe(1)
  expect(ws.controls()).toContainEqual(
    expect.objectContaining({ type: 'ready' }),
  )
  const container = runtime.containers.get(sid(1))!
  container.homeDir = '/live/home'
  runtime.savedHome = '/saved/home'
  expect(manager.count()).toBe(1)
  expect(manager.workspaceForSession(sid(1), wid(1))?.homeDir).toBe('/live/home')
  expect(manager.workspaceForSession(sid(1), wid(2))).toBeNull()
  expect(manager.activeWorkspaceForWorkspace(wid(1))?.homeDir).toBe('/live/home')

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
  expect(manager.activeWorkspaceForWorkspace(wid(1))).toBeNull()
  expect(runtime.savedHomeDir(wid(1))).toBe('/saved/home')

  // A forced stop goes through the same interface and saves the files.
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.10', ws2, 'alice@example.test')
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
  await manager.attach(sid(3), wid(1), '203.0.113.10', ws3, 'alice@example.test')
  expect(runtime.startCalls).toBe(3)
  expect(ws3.controls()).toContainEqual({
    type: 'error',
    message: 'Could not start a sandbox on the server. Please try again.',
  })
  expect(ws3.closed).toEqual({ code: 1011, reason: 'Start failed' })
  expect(manager.count()).toBe(0)

  const ws4 = new FakeSocket()
  await manager.attach(sid(4), wid(1), '203.0.113.10', ws4, 'alice@example.test')
  expect(runtime.startCalls).toBe(4)
  expect(ws4.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  await manager.shutdown()
  expect(runtime.containers.get(sid(4))!.stopped).toBe(true)
  expect(manager.count()).toBe(0)
})

test('SessionManager reports workspace activity and force end can omit the saved note', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(20), wid(20), '203.0.113.20', ws, 'alice@example.test')
  await waitFor('start to begin', () => runtime.startCalls === 1)
  expect(manager.getWorkspaceActivity(wid(20))).toEqual({
    live: [],
    starting: true,
    ending: false,
  })
  expect(manager.getWorkspaceActivity(wid(21))).toEqual({
    live: [],
    starting: false,
    ending: false,
  })

  // Force ending a starting session closes its socket and releases the slot.
  expect(
    await manager.endWorkspaceSessions(wid(20), 'An operator deleted this workspace.', {
      omitSavedNote: true,
    }),
  ).toBe(1)
  releaseStart()
  await attaching
  await waitFor('late container stop', () => runtime.containers.get(sid(20))?.stopped === true)
  expect(manager.getWorkspaceActivity(wid(20))).toEqual({
    live: [],
    starting: false,
    ending: false,
  })

  runtime.startGate = null
  const liveWs = new FakeSocket()
  await manager.attach(sid(21), wid(20), '203.0.113.20', liveWs, 'alice@example.test')
  const live = manager.getWorkspaceActivity(wid(20))
  expect(live.starting).toBe(false)
  expect(live.ending).toBe(false)
  expect(live.live).toHaveLength(1)
  expect(live.live[0]?.homeDir).toBeNull()

  const ending = manager.endWorkspaceSessions(
    wid(20),
    'An operator deleted this workspace. Start a new session to continue.',
    { omitSavedNote: true },
  )
  expect(manager.getWorkspaceActivity(wid(20))).toEqual({
    live: [],
    starting: false,
    ending: true,
  })
  expect(await ending).toBe(1)
  expect(manager.getWorkspaceActivity(wid(20))).toEqual({
    live: [],
    starting: false,
    ending: false,
  })
  const ended = liveWs.controls().find((message) => message.type === 'ended')
  expect(ended?.type).toBe('ended')
  if (ended?.type === 'ended') {
    expect(ended.message).toContain('An operator deleted this workspace.')
    expect(ended.message).not.toContain('files in /root are saved')
  }
  expect(runtime.containers.get(sid(21))?.stopped).toBe(true)
  expect(manager.count()).toBe(0)
})

test('ready status reports the actual memory and CPU quota modes for the sandbox', async () => {
  const runtime = new FakeRuntime()
  runtime.nextQuotaModes = { memory: 'per-process', cpu: 'cgroup' }
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.12', ws, 'alice@example.test')
  const ready = ws.controls().find((m) => m.type === 'ready')
  expect(ready).toEqual({
    type: 'ready',
    expiresAt: expect.any(Number),
    sandboxMemoryQuota: 'per-process',
    sandboxCpuQuota: 'cgroup',
  })

  const reconnected = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.12', reconnected, 'alice@example.test')
  expect(reconnected.controls().find((m) => m.type === 'ready')).toEqual(ready)
  await manager.shutdown()
})

test('a sandbox CPU limit stop sends a clear message and ends the session', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.10', ws, 'alice@example.test')
  expect(ws.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))

  runtime.lastStartOptions!.onLimit!('cpu')
  const ended = await waitFor('CPU limit ended message', () =>
    ws.controls().find((m) => m.type === 'ended'),
  )
  expect(ended).toEqual({
    type: 'ended',
    message:
      'This session reached its CPU limit and was stopped. Your files in /root are saved.',
  })
  expect(ws.closed).toEqual({ code: 1000, reason: 'limit' })
  await waitFor('session removal after CPU limit', () => manager.count() === 0)
  await manager.shutdown()
})

test('live session limits apply per browser workspace and per IP address', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)

  const ws1 = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.20', ws1, wid(1))
  expect(runtime.startCalls).toBe(1)

  // Same user key, different IP: blocked by the per-user limit.
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.21', ws2, wid(1))
  expect(runtime.startCalls).toBe(1)
  expect(ws2.controls()).toContainEqual({
    type: 'error',
    message: 'This account already has a live session. Close it before you start another.',
  })
  expect(ws2.closed).toEqual({ code: 1013, reason: 'Limit' })

  // Same IP, second user: allowed up to the per-IP live limit.
  const ws3 = new FakeSocket()
  await manager.attach(sid(3), wid(2), '203.0.113.20', ws3, wid(2))
  expect(runtime.startCalls).toBe(2)
  expect(MAX_LIVE_SESSIONS_PER_IP).toBe(2)

  const ws4 = new FakeSocket()
  await manager.attach(sid(4), wid(3), '203.0.113.20', ws4, wid(3))
  expect(runtime.startCalls).toBe(2)
  expect(ws4.controls()).toContainEqual({
    type: 'error',
    message:
      'Too many live sessions from this network address. Wait for one to end and try again.',
  })

  // A third user from another IP fits under the global limit and is allowed.
  const ws5 = new FakeSocket()
  await manager.attach(sid(5), wid(3), '203.0.113.22', ws5, wid(3))
  expect(runtime.startCalls).toBe(3)
  expect(MAX_LIVE_SESSIONS_PER_USER).toBe(1)

  // Ending a session frees its live slots.
  await manager.endSession(sid(1), 'stopped', 'ended')
  const ws6 = new FakeSocket()
  await manager.attach(sid(6), wid(1), '203.0.113.20', ws6, wid(1))
  expect(runtime.startCalls).toBe(4)
  expect(ws6.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  await manager.shutdown()
  expect(manager.count()).toBe(0)
})

test('global live session limit defaults to 10 and can be configured', async () => {
  expect(DEFAULT_MAX_SESSIONS).toBe(10)
  expect(parseMaxSessions(undefined)).toBe(10)
  expect(parseMaxSessions('')).toBe(10)
  expect(parseMaxSessions('15')).toBe(15)
  for (const bad of ['0', '-1', '1.5', 'ten']) {
    expect(() => parseMaxSessions(bad)).toThrow('TERMINAL_MAX_SESSIONS')
  }

  // Ten different accounts from ten IP addresses fit by default; the eleventh is blocked.
  const defaultRuntime = new FakeRuntime()
  const defaultManager = new SessionManager(defaultRuntime)
  for (let i = 1; i <= 10; i++) {
    const ws = new FakeSocket()
    await defaultManager.attach(
      sid(i),
      wid(i),
      `203.0.113.${i}`,
      ws,
      `user-${i}@example.test`,
    )
    expect(ws.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  }
  expect(defaultManager.count()).toBe(10)
  const extra = new FakeSocket()
  await defaultManager.attach(
    sid(11),
    wid(11),
    '203.0.113.11',
    extra,
    'user-11@example.test',
  )
  expect(defaultRuntime.startCalls).toBe(10)
  expect(extra.controls()).toContainEqual({
    type: 'error',
    message: 'All terminal slots are busy. Close another session or try again in a few minutes.',
  })
  expect(extra.closed).toEqual({ code: 1013, reason: 'Busy' })
  await defaultManager.shutdown()

  // A smaller configured limit still keeps per-user limits active below the global cap.
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime, new SessionLimiter(), 3)
  for (let i = 1; i <= 3; i++) {
    const ws = new FakeSocket()
    await manager.attach(
      sid(i),
      wid(i),
      `203.0.113.${20 + i}`,
      ws,
      `limited-${i}@example.test`,
    )
    expect(ws.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  }
  const blocked = new FakeSocket()
  await manager.attach(sid(4), wid(4), '203.0.113.24', blocked, 'limited-4@example.test')
  expect(runtime.startCalls).toBe(3)
  expect(blocked.closed).toEqual({ code: 1013, reason: 'Busy' })

  await manager.endSession(sid(1), 'stopped', 'ended')
  const duplicateUser = new FakeSocket()
  await manager.attach(
    sid(5),
    wid(5),
    '203.0.113.25',
    duplicateUser,
    'limited-2@example.test',
  )
  expect(duplicateUser.controls()).toContainEqual({
    type: 'error',
    message: 'This account already has a live session. Close it before you start another.',
  })
  const allowed = new FakeSocket()
  await manager.attach(
    sid(6),
    wid(6),
    '203.0.113.26',
    allowed,
    'limited-4@example.test',
  )
  expect(runtime.startCalls).toBe(4)
  expect(allowed.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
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

test('endSession ignores a workspace that does not own the session', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.80', ws, wid(1))

  await manager.endSession(sid(1), 'stopped', 'ended', wid(2))
  expect(manager.count()).toBe(1)
  expect(ws.closed).toBeNull()

  await manager.endSession(sid(1), 'stopped', 'ended', wid(1))
  expect(manager.count()).toBe(0)
})

test('a not-ready runtime sends its message and does not start a container', async () => {
  const runtime = new FakeRuntime()
  runtime.readyValue = false
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.30', ws, wid(1))
  expect(runtime.startCalls).toBe(0)
  expect(ws.controls()).toContainEqual({
    type: 'error',
    message: 'The fake runtime is not ready.',
  })
  expect(ws.closed).toEqual({ code: 1011, reason: 'Not ready' })
})

test('a socket closed during start stops the container and releases its slot', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.31', ws, 'alice@example.test')
  manager.detach(sid(1), ws)
  await attaching
  expect(manager.count()).toBe(0)
  releaseStart()
  await waitFor('late container stop', () => runtime.containers.get(sid(1))?.stopped === true)

  expect(runtime.startCalls).toBe(1)
  expect(manager.count()).toBe(0)

  // The same account can start again after the pending container is stopped.
  runtime.startGate = null
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.31', ws2, 'alice@example.test')
  expect(ws2.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  await manager.shutdown()
  expect(manager.count()).toBe(0)
})

test('endSession cancels a pending start for its workspace and frees the slot', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime)

  // A different workspace cannot cancel the pending start.
  const otherWs = new FakeSocket()
  const otherAttach = manager.attach(
    sid(1),
    wid(1),
    '203.0.113.32',
    otherWs,
    'alice@example.test',
  )
  await manager.endSession(sid(1), 'stopped', 'You signed out.', wid(2))
  releaseStart()
  await otherAttach
  expect(manager.count()).toBe(1)
  await manager.endSession(sid(1), 'stopped', 'ended', wid(1))
  expect(manager.count()).toBe(0)

  // Signing in again cancels the start, stops its container and frees the slot.
  let releaseCancel!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseCancel = resolve
  })
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(2), wid(1), '203.0.113.33', ws, 'alice@example.test')
  await manager.endSession(
    sid(2),
    'stopped',
    'You signed in again. Start a new session to continue.',
    wid(1),
  )
  await attaching

  expect(manager.count()).toBe(0)
  expect(ws.controls()).toContainEqual({
    type: 'ended',
    message: 'You signed in again. Start a new session to continue.',
  })
  expect(ws.closed).toEqual({ code: 1000, reason: 'stopped' })
  releaseCancel()
  await waitFor('late container stop', () => runtime.containers.get(sid(2))?.stopped === true)

  // A failed late stop does not claim that the files were saved.
  let releaseFailed!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseFailed = resolve
  })
  runtime.nextStopResult = { ok: false, message: 'Your files could not be saved.' }
  const failedWs = new FakeSocket()
  const failedAttach = manager.attach(sid(3), wid(1), '203.0.113.34', failedWs, 'alice@example.test')
  await manager.endSession(sid(3), 'stopped', 'You signed out.', wid(1))
  await failedAttach
  expect(failedWs.controls()).toContainEqual({
    type: 'ended',
    message: 'You signed out.',
  })
  releaseFailed()
  await waitFor('late failed container stop', () => runtime.containers.get(sid(3))?.stopped === true)
  await manager.shutdown()
})

test('a pending start times out, aborts and stops its container', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, {
    startTimeoutMs: 20,
  })
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.37', ws, 'alice@example.test')

  await waitFor('start timeout abort', () => runtime.lastStartOptions?.signal?.aborted)
  // The pending start ends and frees its slot even while the runtime is stuck.
  await attaching

  expect(manager.count()).toBe(0)
  expect(ws.controls()).toContainEqual({
    type: 'ended',
    message: expect.stringContaining('took too long'),
  })
  expect(ws.closed).toEqual({ code: 1000, reason: 'stopped' })

  // The timed-out start frees its slot for a new session.
  runtime.startGate = null
  const next = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.38', next, 'alice@example.test')
  expect(next.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))

  // A late container from the timed-out start is stopped.
  releaseStart()
  await waitFor('late container stop', () => runtime.containers.get(sid(1))?.stopped === true)
  await manager.shutdown()
})

test('cancelling a start while a shared limit check waits releases its slot', async () => {
  const runtime = new FakeRuntime()
  let resolveReserve!: (result: LimitResult) => void
  let released = 0
  const limiter = {
    reserve: () =>
      new Promise<LimitResult>((resolve) => {
        resolveReserve = resolve
      }),
    prune: () => {},
  } as unknown as SessionLimiter
  const manager = new SessionManager(runtime, limiter)
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.41', ws, 'alice@example.test')

  await manager.endSession(sid(1), 'stopped', 'You signed out.', wid(1))
  resolveReserve({ ok: true, release: () => { released++ } })
  await attaching

  expect(released).toBe(1)
  expect(runtime.startCalls).toBe(0)
  expect(ws.controls()).toContainEqual({ type: 'ended', message: 'You signed out.' })
  expect(ws.closed).toEqual({ code: 1000, reason: 'stopped' })
  await manager.shutdown()
})

test('pending output is capped before the session is ready', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, {
    maxPendingOutputBytes: 8,
  })
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.39', ws, 'alice@example.test')

  const options = runtime.lastStartOptions!
  options.onData(new Uint8Array(5))
  options.onData(new Uint8Array(5))
  expect(options.signal?.aborted).toBe(true)
  await attaching

  expect(ws.output()).toBe('')
  expect(ws.controls()).toContainEqual({
    type: 'ended',
    message: expect.stringContaining('too much output'),
  })
  expect(manager.count()).toBe(0)
  releaseStart()
  await waitFor('late container stop', () => runtime.containers.get(sid(1))?.stopped === true)
  await manager.shutdown()
})

test('terminal output made while the browser is disconnected is replayed on reconnect', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  const first = new FakeSocket()
  await manager.attach(sid(70), wid(70), '203.0.113.70', first, 'alice@example.test')
  const container = runtime.containers.get(sid(70))!
  container.emitOutput('before disconnect\r\n')
  expect(first.output()).toBe('before disconnect\r\n')

  manager.detach(sid(70), first)
  container.emitOutput('missed one\r\n')
  container.emitOutput('missed two\r\n')

  const second = new FakeSocket()
  await manager.attach(sid(70), wid(70), '203.0.113.70', second, 'alice@example.test')
  expect(runtime.startCalls).toBe(1)
  expect(second.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(second.output()).toBe('missed one\r\nmissed two\r\n')
  expect(second.output()).not.toContain('before disconnect')

  container.emitOutput('after reconnect\r\n')
  expect(second.output()).toBe('missed one\r\nmissed two\r\nafter reconnect\r\n')

  const third = new FakeSocket()
  await manager.attach(sid(70), wid(70), '203.0.113.70', third, 'alice@example.test')
  expect(second.closed).toEqual({ code: 4001, reason: 'Replaced by a newer connection' })
  expect(third.output()).toBe('')
  await manager.shutdown()
})

test('a failed reconnect replay keeps unsent output for the next reconnect', async () => {
  class FailingSocket extends FakeSocket {
    failNextOutput = true
    send(data: string | Uint8Array): void {
      if (typeof data !== 'string' && this.failNextOutput) {
        this.failNextOutput = false
        throw new Error('send failed')
      }
      super.send(data)
    }
  }

  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime)
  const first = new FakeSocket()
  await manager.attach(sid(72), wid(72), '203.0.113.72', first, 'alice@example.test')
  const container = runtime.containers.get(sid(72))!
  manager.detach(sid(72), first)
  container.emitOutput('missed output')

  const failing = new FailingSocket()
  await manager.attach(sid(72), wid(72), '203.0.113.72', failing, 'alice@example.test')
  expect(failing.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(failing.output()).toBe('')

  const next = new FakeSocket()
  await manager.attach(sid(72), wid(72), '203.0.113.72', next, 'alice@example.test')
  expect(failing.closed).toEqual({ code: 4001, reason: 'Replaced by a newer connection' })
  expect(next.output()).toBe('missed output')
  await manager.shutdown()
})

test('reconnect output keeps only the newest bytes and shows a drop notice', async () => {
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, {
    maxReconnectOutputBytes: 8,
  })
  const first = new FakeSocket()
  await manager.attach(sid(71), wid(71), '203.0.113.71', first, 'alice@example.test')
  const container = runtime.containers.get(sid(71))!
  manager.detach(sid(71), first)
  container.emitOutput('old')
  container.emitOutput('0123456789')

  const second = new FakeSocket()
  await manager.attach(sid(71), wid(71), '203.0.113.71', second, 'alice@example.test')
  expect(second.output()).toContain('Some output while reconnecting was dropped.')
  expect(second.output()).toContain('23456789')
  expect(second.output()).not.toContain('old')
  expect(second.output()).not.toContain('01234567')
  await manager.shutdown()
})

test('reconnect within the 60 second window keeps the sandbox and replays missed output', async () => {
  let now = 1_700_000_000_000
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, { now: () => now })
  const first = new FakeSocket()
  await manager.attach(sid(80), wid(80), '203.0.113.80', first, 'alice@example.test')
  const container = runtime.containers.get(sid(80))!
  manager.detach(sid(80), first)

  now += 59_999
  container.emitOutput('missed inside the window\r\n')
  const second = new FakeSocket()
  await manager.attach(sid(80), wid(80), '203.0.113.80', second, 'alice@example.test')

  expect(runtime.startCalls).toBe(1)
  expect(container.stopped).toBe(false)
  expect(second.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(second.output()).toBe('missed inside the window\r\n')
  expect(second.controls().some((message) => message.type === 'error')).toBe(false)
  await manager.shutdown()
})

test('reconnect at the 60 second timeout is refused and drops missed output', async () => {
  let now = 1_700_000_000_000
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, { now: () => now })
  const first = new FakeSocket()
  await manager.attach(sid(81), wid(81), '203.0.113.81', first, 'alice@example.test')
  const container = runtime.containers.get(sid(81))!
  manager.detach(sid(81), first)

  container.emitOutput('missed after the timeout\r\n')
  now += 60_000
  const late = new FakeSocket()
  await manager.attach(sid(81), wid(81), '203.0.113.81', late, 'alice@example.test')

  expect(runtime.startCalls).toBe(1)
  expect(late.output()).toBe('')
  expect(late.controls()).toContainEqual({
    type: 'error',
    message:
      'This session closed after the browser disconnected. Reload the page to start a new session.',
  })
  expect(late.closed).toEqual({ code: 1013, reason: 'Closed' })
  await waitFor('timed out session cleanup', () => container.stopped && manager.count() === 0)
  expect(manager.reconnectTimedOut(sid(81))).toBe(true)

  // A second attempt with the same old token is still refused.
  const stale = new FakeSocket()
  await manager.attach(sid(81), wid(81), '203.0.113.81', stale, 'alice@example.test')
  expect(runtime.startCalls).toBe(1)
  expect(stale.output()).toBe('')
  expect(stale.controls()).toContainEqual({
    type: 'error',
    message:
      'This session closed after the browser disconnected. Reload the page to start a new session.',
  })
  expect(stale.closed).toEqual({ code: 1013, reason: 'Closed' })
  await manager.shutdown()
})

test('the sweeper stops a disconnected session after the 60 second window', async () => {
  let now = 1_700_000_000_000
  const runtime = new FakeRuntime()
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, { now: () => now })
  const first = new FakeSocket()
  await manager.attach(sid(82), wid(82), '203.0.113.82', first, 'alice@example.test')
  const container = runtime.containers.get(sid(82))!
  manager.detach(sid(82), first)
  container.emitOutput('buffered while disconnected\r\n')

  now += 59_999
  manager.sweep()
  expect(manager.count()).toBe(1)
  expect(container.stopped).toBe(false)

  now += 1
  manager.sweep()
  await waitFor('sweeper stop after the disconnect timeout', () =>
    container.stopped && manager.count() === 0,
  )
  expect(manager.reconnectTimedOut(sid(82))).toBe(true)

  // A stale reconnect with the timed-out session ID is refused even after the
  // sweeper removed the old session, so it cannot start a sandbox by surprise.
  const stale = new FakeSocket()
  await manager.attach(sid(82), wid(82), '203.0.113.82', stale, 'alice@example.test')
  expect(runtime.startCalls).toBe(1)
  expect(stale.output()).toBe('')
  expect(stale.controls()).toContainEqual({
    type: 'error',
    message:
      'This session closed after the browser disconnected. Reload the page to start a new session.',
  })
  expect(stale.closed).toEqual({ code: 1013, reason: 'Closed' })

  // A reload gets a fresh session cookie ID and starts a new sandbox with no
  // old output.
  const next = new FakeSocket()
  await manager.attach(sid(83), wid(82), '203.0.113.82', next, 'alice@example.test')
  expect(runtime.startCalls).toBe(2)
  expect(next.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(next.output()).toBe('')
  await manager.shutdown()
})

test('shutdown returns at its deadline when a start is hung', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime, new SessionLimiter(), 10, {
    shutdownTimeoutMs: 20,
  })
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.40', ws, 'alice@example.test')

  const errors: unknown[][] = []
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args)
  }
  const result = await Promise.race([
    manager.shutdown().then(() => 'done'),
    sleep(500).then(() => 'timeout'),
  ]).finally(() => {
    console.error = originalError
  })
  expect(result).toBe('done')
  expect(manager.shutdownTimedOut).toBe(true)
  expect(String(errors[0]?.[0])).toContain('Shutdown timed out')
  expect(runtime.lastStartOptions?.signal?.aborted).toBe(true)

  // The late start result still stops its container and frees the slot.
  releaseStart()
  await attaching
  await waitFor('late container stop', () => runtime.containers.get(sid(1))?.stopped === true)
  expect(manager.count()).toBe(0)
})

test('shutdown cancels pending starts and waits for their containers to stop', async () => {
  const runtime = new FakeRuntime()
  let releaseStart!: () => void
  runtime.startGate = new Promise<void>((resolve) => {
    releaseStart = resolve
  })
  const manager = new SessionManager(runtime)
  const ws = new FakeSocket()
  const attaching = manager.attach(sid(1), wid(1), '203.0.113.35', ws, 'alice@example.test')

  const shuttingDown = manager.shutdown()
  const again = manager.shutdown()
  expect(again).toBe(shuttingDown)
  releaseStart()
  await shuttingDown

  expect(runtime.containers.get(sid(1))?.stopped).toBe(true)
  expect(manager.count()).toBe(0)
  expect(ws.controls()).toContainEqual({
    type: 'ended',
    message: 'The server is shutting down. Please try again soon.',
  })
  expect(ws.closed).toEqual({ code: 1000, reason: 'stopped' })
  await attaching

  // A late attach during or after shutdown cannot start a new container.
  const late = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.36', late, 'alice@example.test')
  expect(runtime.startCalls).toBe(1)
  expect(late.controls()).toContainEqual({
    type: 'error',
    message: 'The server is shutting down. Please try again soon.',
  })
  expect(late.closed).toEqual({ code: 1013, reason: 'Shutdown' })
})

test('SessionLimiter enforces live slots and start windows', async () => {
  let now = 1_000_000
  const limiter = new SessionLimiter(() => now)

  const first = await limiter.reserve('user-a', '198.51.100.1')
  expect(first.ok).toBe(true)
  if (first.ok) {
    const second = await limiter.reserve('user-a', '198.51.100.2')
    expect(second.ok).toBe(false)
    await first.release()
    await first.release() // repeated release is safe
  }
  const again = await limiter.reserve('user-a', '198.51.100.1')
  expect(again.ok).toBe(true)
  if (again.ok) await again.release()

  // Live limit per IP.
  const a = await limiter.reserve('ip-user-a', '198.51.100.9')
  const b = await limiter.reserve('ip-user-b', '198.51.100.9')
  const c = await limiter.reserve('ip-user-c', '198.51.100.9')
  expect(a.ok).toBe(true)
  expect(b.ok).toBe(true)
  expect(c.ok).toBe(false)
  if (a.ok) await a.release()
  const d = await limiter.reserve('ip-user-c', '198.51.100.9')
  expect(d.ok).toBe(true)
  if (b.ok) await b.release()
  if (d.ok) await d.release()

  // Start rate per user.
  let userLimiter = new SessionLimiter(() => now)
  for (let i = 0; i < MAX_STARTS_PER_USER; i++) {
    const result = await userLimiter.reserve('rate-user', `198.51.100.${100 + i}`)
    expect(result.ok).toBe(true)
    if (result.ok) await result.release()
  }
  const overUser = await userLimiter.reserve('rate-user', '198.51.100.200')
  expect(overUser.ok).toBe(false)
  if (!overUser.ok) expect(overUser.message).toContain('This account started too many sessions')
  now += START_WINDOW_MS
  const afterWindow = await userLimiter.reserve('rate-user', '198.51.100.200')
  expect(afterWindow.ok).toBe(true)
  if (afterWindow.ok) await afterWindow.release()

  // Start rate per IP across different users.
  userLimiter = new SessionLimiter(() => now)
  for (let i = 0; i < MAX_STARTS_PER_IP; i++) {
    const result = await userLimiter.reserve(`many-users-${i}`, '198.51.100.55')
    expect(result.ok).toBe(true)
    if (result.ok) await result.release()
  }
  const overIp = await userLimiter.reserve('many-users-last', '198.51.100.55')
  expect(overIp.ok).toBe(false)
  if (!overIp.ok) expect(overIp.message).toContain('This network address started too many sessions')
  await userLimiter.prune(now + START_WINDOW_MS)
  const afterPrune = await userLimiter.reserve('many-users-last', '198.51.100.55')
  expect(afterPrune.ok).toBe(true)
  if (afterPrune.ok) await afterPrune.release()
})

test('shared SessionLimiter enforces live slots and start windows across stores', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-limits-'))
  try {
    let now = 1_000_000
    const first = new SessionLimiter(() => now, new SharedLimitStore(dir))
    const second = new SessionLimiter(() => now, new SharedLimitStore(dir))

    const live = await first.reserve('shared-user', '198.51.100.1')
    expect(live.ok).toBe(true)
    const sameUser = await second.reserve('shared-user', '198.51.100.2')
    expect(sameUser.ok).toBe(false)
    if (!sameUser.ok) expect(sameUser.reason).toBe('user-live')

    const ipA = await second.reserve('ip-user-a', '198.51.100.9')
    const ipB = await second.reserve('ip-user-b', '198.51.100.9')
    const ipC = await first.reserve('ip-user-c', '198.51.100.9')
    expect(ipA.ok).toBe(true)
    expect(ipB.ok).toBe(true)
    expect(ipC.ok).toBe(false)
    if (!ipC.ok) expect(ipC.reason).toBe('ip-live')

    const global = await first.reserve('global-user', '198.51.100.3', 3)
    expect(global.ok).toBe(false)
    if (!global.ok) expect(global.reason).toBe('global-capacity')

    if (live.ok) await live.release()
    if (ipA.ok) await ipA.release()
    if (ipB.ok) await ipB.release()
    const again = await second.reserve('shared-user', '198.51.100.1')
    expect(again.ok).toBe(true)
    if (again.ok) await again.release()

    for (let i = 0; i < MAX_STARTS_PER_USER; i++) {
      const limiter = i % 2 === 0 ? first : second
      const result = await limiter.reserve('rate-user', `198.51.101.${i}`)
      expect(result.ok).toBe(true)
      if (result.ok) await result.release()
    }
    const overUser = await second.reserve('rate-user', '198.51.102.1')
    expect(overUser.ok).toBe(false)
    if (!overUser.ok) expect(overUser.reason).toBe('user-start-rate')
    now += START_WINDOW_MS
    const afterWindow = await first.reserve('rate-user', '198.51.102.1')
    expect(afterWindow.ok).toBe(true)
    if (afterWindow.ok) await afterWindow.release()

    await Promise.all([first.prune(now), second.prune(now)])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shared SessionLimiter keeps a live lease after a long session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-long-lease-'))
  try {
    let now = 1_000_000
    const first = new SessionLimiter(() => now, new SharedLimitStore(dir))
    const second = new SessionLimiter(() => now, new SharedLimitStore(dir))
    const live = await first.reserve('long-user', '198.51.100.20')
    expect(live.ok).toBe(true)

    now += 24 * 60 * 60 * 1000
    await first.prune(now)
    const blocked = await second.reserve('long-user', '198.51.100.21')
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toBe('user-live')

    if (live.ok) await live.release()
    const next = await second.reserve('long-user', '198.51.100.21')
    expect(next.ok).toBe(true)
    if (next.ok) await next.release()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shared SessionLimiter keeps a lease from another running server process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-process-lease-'))
  const readyFile = join(dir, 'ready')
  const script = join(dir, 'holder.ts')
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs'
import { SessionLimiter, SharedLimitStore } from ${JSON.stringify(pathToFileURL(join(projectRoot, 'src/server/limits.ts')).href)}
const limiter = new SessionLimiter(() => Date.now(), new SharedLimitStore(process.env.LIMITS_DIR))
const result = await limiter.reserve('process-user', '198.51.100.30')
if (!result.ok) process.exit(2)
writeFileSync(process.env.READY_FILE, 'ready')
setInterval(() => {}, 1000)
`,
  )
  const child = Bun.spawn([process.execPath, script], {
    env: { ...process.env, LIMITS_DIR: dir, READY_FILE: readyFile },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor('child server lease', () => existsSync(readyFile), 5_000)
    const now = Date.now() + 60 * 60 * 1000
    const limiter = new SessionLimiter(() => now, new SharedLimitStore(dir))
    const blocked = await limiter.reserve('process-user', '198.51.100.31')
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.reason).toBe('user-live')

    child.kill('SIGKILL')
    await child.exited
    const next = await limiter.reserve('process-user', '198.51.100.31')
    expect(next.ok).toBe(true)
    if (next.ok) await next.release()
  } finally {
    try {
      child.kill('SIGKILL')
    } catch {}
    await child.exited.catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shared SessionLimiter drops a lease whose live PID belongs to another process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-pid-reuse-'))
  const owner = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  try {
    mkdirSync(join(dir, '.limits'), { recursive: true })
    writeFileSync(
      join(dir, '.limits', 'state.json'),
      JSON.stringify({
        live: {
          'stale-token': {
            userKey: 'stale-user',
            ip: '198.51.100.40',
            host: hostname(),
            pid: owner.pid,
            seenAt: Date.now(),
            processStart: '0',
          },
        },
        startsByUser: {},
        startsByIp: {},
        rates: {},
      }),
    )
    const limiter = new SessionLimiter(() => Date.now(), new SharedLimitStore(dir))
    const next = await limiter.reserve('new-user', '198.51.100.41', 1)
    expect(next.ok).toBe(true)
    if (next.ok) await next.release()
  } finally {
    owner.kill()
    await owner.exited
    rmSync(dir, { recursive: true, force: true })
  }
})

test('normalizeClientIp uses the socket address unless proxy trust is enabled', () => {
  const request = new Request('http://localhost/ws', {
    headers: { 'x-forwarded-for': '198.51.100.7, 10.0.0.1' },
  })
  expect(normalizeClientIp(request, '::ffff:127.0.0.1', false)).toBe('127.0.0.1')
  expect(normalizeClientIp(request, '::FFFF:127.0.0.1', false)).toBe('127.0.0.1')
  expect(normalizeClientIp(request, '::ffff:127.0.0.1', true)).toBe('198.51.100.7')
  expect(normalizeClientIp(request, null, false)).toBe('unknown')

  const badHeader = new Request('http://localhost/ws', {
    headers: { 'x-forwarded-for': 'not-an-ip, 10.0.0.1' },
  })
  expect(normalizeClientIp(badHeader, '192.0.2.5', true)).toBe('192.0.2.5')
  expect(normalizeClientIp(badHeader, '999.999.999.999', true)).toBe('unknown')
  expect(normalizeClientIp(new Request('http://localhost/ws'), '2001:db8::1', true)).toBe(
    '2001:db8::1',
  )
})
