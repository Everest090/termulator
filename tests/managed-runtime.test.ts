import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  E2BSandboxRuntime,
  type ManagedSandbox,
  type ManagedSandboxCreateOptions,
  type ManagedSandboxPtyHandle,
} from '../src/server/e2b-runtime'
import { createContainerRuntime, type ContainerStartOptions } from '../src/server/runtime'
import { SessionManager } from '../src/server/session'
import type { ServerMessage } from '../src/shared/types'

setDefaultTimeout(10_000)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const encode = (text: string) => new TextEncoder().encode(text)
const decode = (data: Uint8Array) => new TextDecoder().decode(data)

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

type PtyCreateOptions = Parameters<ManagedSandbox['pty']['create']>[0]

class FakeManagedSandbox implements ManagedSandbox {
  readonly sandboxId = 'sbx_test'
  created: PtyCreateOptions | null = null
  inputs: Uint8Array[] = []
  sizes: { cols: number; rows: number }[] = []
  ptyKills: number[] = []
  sandboxKills = 0
  failPtyCreate = false
  private resolveExit!: (result: { exitCode?: number }) => void
  private rejectExit!: (error: unknown) => void

  readonly pty = {
    create: async (opts: PtyCreateOptions): Promise<ManagedSandboxPtyHandle> => {
      this.created = opts
      if (this.failPtyCreate) throw new Error('PTY start failed')
      const wait = new Promise<{ exitCode?: number }>((resolve, reject) => {
        this.resolveExit = resolve
        this.rejectExit = reject
      })
      return { pid: 77, wait: () => wait }
    },
    sendInput: async (_pid: number, data: Uint8Array): Promise<void> => {
      this.inputs.push(data)
    },
    resize: async (
      _pid: number,
      size: { cols: number; rows: number },
    ): Promise<void> => {
      this.sizes.push(size)
    },
    kill: async (pid: number): Promise<boolean> => {
      this.ptyKills.push(pid)
      return true
    },
  }

  async kill(): Promise<boolean> {
    this.sandboxKills += 1
    return true
  }

  emitOutput(text: string): void {
    if (!this.created) throw new Error('PTY has not started')
    this.created.onData(encode(text))
  }

  finish(code: number): void {
    this.resolveExit({ exitCode: code })
  }

  crash(code: number): void {
    this.rejectExit({ exitCode: code })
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
      .map((item) => decode(item))
      .join('')
  }
}

const sid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const wid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const startOptions = (
  overrides: Partial<ContainerStartOptions> = {},
): ContainerStartOptions => ({
  sessionId: sid(1),
  workspaceId: wid(1),
  cols: 80,
  rows: 24,
  onData: () => {},
  onExit: () => {},
  ...overrides,
})

test('managed runtime requires sign-in and runs a sandbox with no network', async () => {
  const apiCalls: ManagedSandboxCreateOptions[] = []
  const sandbox = new FakeManagedSandbox()
  const runtime = new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    template: 'coding-template',
    createSandbox: async (options) => {
      apiCalls.push(options)
      return sandbox
    },
  })
  expect(runtime.name).toBe('managed')
  expect(runtime.savesWorkspace).toBe(false)
  expect(runtime.ready()).toBe(true)
  expect(runtime.savedHomeDir(wid(1))).toBeNull()
  await runtime.reset()

  const missingKey = new E2BSandboxRuntime({ apiKey: '' })
  expect(missingKey.ready()).toBe(false)
  expect(missingKey.notReadyMessage).toContain('E2B_API_KEY')
  await expect(missingKey.start(startOptions())).rejects.toThrow('E2B_API_KEY')
  expect(apiCalls).toHaveLength(0)

  const output: string[] = []
  const exits: number[] = []
  const session = await runtime.start(
    startOptions({
      cols: 120,
      rows: 40,
      timeoutMs: 900_000,
      onData: (data) => output.push(decode(data)),
      onExit: (code) => exits.push(code),
    }),
  )

  expect(apiCalls).toEqual([
    {
      apiKey: 'e2b_test_key',
      template: 'coding-template',
      timeoutMs: 900_000,
      allowInternetAccess: false,
      network: { allowPublicTraffic: false },
      metadata: {
        app: 'coding-terminal',
        sessionId: sid(1),
        workspaceId: wid(1),
      },
    },
  ])
  expect(sandbox.created).toMatchObject({
    cols: 120,
    rows: 40,
    cwd: '/root',
    user: 'root',
    timeoutMs: 0,
  })
  expect(session.homeDir).toBeNull()

  session.write('echo one\r')
  session.write('two\r')
  await waitFor('ordered input', () => sandbox.inputs.length === 2)
  expect(sandbox.inputs.map(decode)).toEqual(['echo one\r', 'two\r'])

  session.resize(132, 43)
  await waitFor('PTY resize', () => sandbox.sizes.length === 1)
  expect(sandbox.sizes).toEqual([{ cols: 132, rows: 43 }])

  sandbox.emitOutput('hello managed')
  expect(output.join('')).toBe('hello managed')

  // A non-zero shell exit arrives as an error with an exit code.
  sandbox.crash(3)
  await waitFor('exit callback', () => exits.length === 1)
  expect(exits).toEqual([3])

  expect(await session.stop()).toEqual({ ok: true })
  expect(await session.stop()).toEqual({ ok: true })
  expect(sandbox.ptyKills).toEqual([77])
  expect(sandbox.sandboxKills).toBe(1)

  session.write('ignored\r')
  session.resize(100, 30)
  await sleep(20)
  expect(sandbox.inputs).toHaveLength(2)
  expect(sandbox.sizes).toEqual([{ cols: 132, rows: 43 }])
})

test('managed runtime kills the sandbox when PTY start fails', async () => {
  const sandbox = new FakeManagedSandbox()
  sandbox.failPtyCreate = true
  const runtime = new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    createSandbox: async () => sandbox,
  })
  await expect(runtime.start(startOptions())).rejects.toThrow('PTY start failed')
  expect(sandbox.sandboxKills).toBe(1)
  expect(sandbox.ptyKills).toEqual([])
})

test('SessionManager runs managed sessions through the same interface', async () => {
  const sandboxes: FakeManagedSandbox[] = []
  const runtime = new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    template: 'coding-template',
    createSandbox: async () => {
      const sandbox = new FakeManagedSandbox()
      sandboxes.push(sandbox)
      return sandbox
    },
  })
  const manager = new SessionManager(runtime)

  const ws = new FakeSocket()
  await manager.attach(sid(1), wid(1), '203.0.113.50', ws)
  const first = sandboxes[0]!
  expect(ws.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
  expect(manager.hasLiveSession(sid(1), wid(1))).toBe(true)
  expect(manager.homeForSession(sid(1), wid(1))).toBeNull()

  manager.handleMessage(sid(1), JSON.stringify({ type: 'input', data: 'ls\r' }))
  await waitFor('managed input', () => first.inputs.length === 1)
  expect(decode(first.inputs[0]!)).toBe('ls\r')
  first.emitOutput('managed output')
  expect(ws.output()).toContain('managed output')

  await manager.endSession(sid(1), 'stopped', 'You ended this session.')
  const ended = ws.controls().find((message) => message.type === 'ended')
  expect(ended?.type).toBe('ended')
  if (ended?.type === 'ended') {
    expect(ended.message).toContain('You ended this session.')
    expect(ended.message).toContain('Files in this sandbox are not saved.')
    expect(ended.message).not.toContain('Your files in /root are saved.')
  }
  expect(first.ptyKills).toEqual([77])
  expect(first.sandboxKills).toBe(1)
  expect(manager.count()).toBe(0)
  expect(manager.hasLiveSession(sid(1), wid(1))).toBe(false)
  expect(manager.downloadHome(wid(1))).toBeNull()

  // A normal shell exit stops the managed sandbox and reports no save error.
  const ws2 = new FakeSocket()
  await manager.attach(sid(2), wid(1), '203.0.113.51', ws2)
  const second = sandboxes[1]!
  second.finish(0)
  const exitMessage = await waitFor('managed exit', () =>
    ws2.controls().find((message) => message.type === 'exit'),
  )
  expect(exitMessage).toEqual({ type: 'exit', code: 0 })
  await waitFor('managed session removal', () => manager.count() === 0)
  expect(second.sandboxKills).toBe(1)
  await manager.shutdown()
})

test('createContainerRuntime selects local or managed and rejects unknown names', () => {
  expect(createContainerRuntime('local').name).toBe('local')
  const savedKey = process.env.E2B_API_KEY
  try {
    delete process.env.E2B_API_KEY
    const managed = createContainerRuntime('managed')
    expect(managed.name).toBe('managed')
    expect(managed.ready()).toBe(false)
    expect(managed.notReadyMessage).toContain('E2B_API_KEY')
    expect(createContainerRuntime('e2b').name).toBe('managed')
    expect(() => createContainerRuntime('docker')).toThrow(
      'Use "local" or "managed"',
    )
  } finally {
    if (savedKey === undefined) delete process.env.E2B_API_KEY
    else process.env.E2B_API_KEY = savedKey
  }
})
