import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkspaceZip } from '../src/server/archive'
import {
  E2BSandboxRuntime,
  type ManagedSandbox,
  type ManagedSandboxCommands,
  type ManagedSandboxCreateOptions,
  type ManagedSandboxEntry,
  type ManagedSandboxFiles,
  type ManagedSandboxPtyHandle,
} from '../src/server/e2b-runtime'
import { readRemoteFile } from '../src/server/managed-workspace'
import { createContainerRuntime, type ContainerStartOptions } from '../src/server/runtime'
import { SessionManager } from '../src/server/session'
import { withWorkspaceLock } from '../src/server/workspace-lock'
import type { ServerMessage } from '../src/shared/types'

setDefaultTimeout(15_000)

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

type FakeFile = { type: 'file'; data: Uint8Array; mode: number }
type FakeDir = { type: 'dir'; children: Map<string, FakeNode>; mode: number }
type FakeSymlink = { type: 'symlink'; target: string; mode: number }
type FakeNode = FakeFile | FakeDir | FakeSymlink

class FakeFilesystem implements ManagedSandboxFiles {
  private readonly root: FakeDir = {
    type: 'dir',
    mode: 0o755,
    children: new Map<string, FakeNode>(),
  }

  constructor() {
    const home: FakeDir = {
      type: 'dir',
      mode: 0o755,
      children: new Map<string, FakeNode>([
        [
          'hello.py',
          {
            type: 'file',
            mode: 0o644,
            data: encode("print('hello from Python')\n"),
          },
        ],
        [
          'hello.js',
          {
            type: 'file',
            mode: 0o644,
            data: encode("console.log('hello from JS')\n"),
          },
        ],
      ]),
    }
    this.root.children.set('root', home)
  }

  private parts(path: string): string[] {
    if (!path.startsWith('/')) throw new Error('Expected an absolute path')
    const parts = path.split('/').filter(Boolean)
    if (parts.some((part) => part === '.' || part === '..')) {
      throw new Error('Bad path')
    }
    return parts
  }

  private find(path: string): FakeNode | null {
    let node: FakeNode = this.root
    for (const part of this.parts(path)) {
      if (node.type !== 'dir') return null
      const child = node.children.get(part)
      if (!child) return null
      node = child
    }
    return node
  }

  private parent(path: string): { dir: FakeDir; name: string } {
    const parts = this.parts(path)
    const name = parts.pop()
    if (!name) throw new Error('Path has no name')
    let node: FakeNode = this.root
    for (const part of parts) {
      if (node.type !== 'dir') throw new Error('Not a directory')
      let child = node.children.get(part)
      if (!child) {
        child = { type: 'dir', mode: 0o755, children: new Map() }
        node.children.set(part, child)
      }
      node = child
    }
    if (node.type !== 'dir') throw new Error('Not a directory')
    return { dir: node, name }
  }

  private entry(path: string, name: string, node: FakeNode): ManagedSandboxEntry {
    return {
      name,
      path,
      type: node.type,
      size: node.type === 'file' ? node.data.byteLength : 0,
      mode: node.mode,
      ...(node.type === 'symlink' ? { symlinkTarget: node.target } : {}),
    }
  }

  seedFile(path: string, data: string | Uint8Array): void {
    const { dir, name } = this.parent(path)
    const bytes = typeof data === 'string' ? encode(data) : new Uint8Array(data)
    dir.children.set(name, { type: 'file', data: bytes, mode: 0o644 })
  }

  seedSymlink(path: string, target: string): void {
    const { dir, name } = this.parent(path)
    dir.children.set(name, { type: 'symlink', target, mode: 0o777 })
  }

  fileText(path: string): string {
    const node = this.find(path)
    if (!node || node.type !== 'file') throw new Error(`No file at ${path}`)
    return decode(node.data)
  }

  hasPath(path: string): boolean {
    return this.find(path) !== null
  }

  nodeType(path: string): string | null {
    return this.find(path)?.type ?? null
  }

  async list(path: string): Promise<ManagedSandboxEntry[]> {
    const node = this.find(path)
    if (!node || node.type !== 'dir') throw new Error(`No folder at ${path}`)
    const base = path.endsWith('/') ? path.slice(0, -1) : path
    return [...node.children.entries()].map(([name, child]) =>
      this.entry(`${base}/${name}`, name, child),
    )
  }

  async read(path: string): Promise<Uint8Array> {
    const node = this.find(path)
    if (!node || node.type !== 'file') throw new Error(`No file at ${path}`)
    return new Uint8Array(node.data)
  }

  async write(path: string, data: Uint8Array | string): Promise<ManagedSandboxEntry> {
    const { dir, name } = this.parent(path)
    const existing = dir.children.get(name)
    if (existing?.type === 'dir') throw new Error('Cannot write over a folder')
    const bytes = typeof data === 'string' ? encode(data) : new Uint8Array(data)
    const node: FakeFile = {
      type: 'file',
      data: bytes,
      mode: existing?.type === 'file' ? existing.mode : 0o644,
    }
    dir.children.set(name, node)
    return this.entry(path, name, node)
  }

  async makeDir(path: string): Promise<boolean> {
    const existing = this.find(path)
    if (existing) {
      if (existing.type !== 'dir') throw new Error('Not a folder')
      return false
    }
    this.parent(path)
    const parts = this.parts(path)
    let node = this.root
    for (const part of parts) {
      const child = node.children.get(part)
      if (child) {
        if (child.type !== 'dir') throw new Error('Not a folder')
        node = child
      } else {
        const created: FakeDir = { type: 'dir', mode: 0o755, children: new Map() }
        node.children.set(part, created)
        node = created
      }
    }
    return true
  }

  async rename(oldPath: string, newPath: string): Promise<ManagedSandboxEntry> {
    const oldParts = this.parts(oldPath)
    const oldName = oldParts.pop()
    if (!oldName) throw new Error('Bad source path')
    const oldParent = this.find(`/${oldParts.join('/')}`)
    if (!oldParent || oldParent.type !== 'dir') throw new Error('Bad source folder')
    const node = oldParent.children.get(oldName)
    if (!node) throw new Error('Missing source')
    const { dir: newParent, name: newName } = this.parent(newPath)
    const existing = newParent.children.get(newName)
    if (existing?.type === 'dir') throw new Error('Destination is a folder')
    oldParent.children.delete(oldName)
    newParent.children.set(newName, node)
    return this.entry(newPath, newName, node)
  }

  async remove(path: string): Promise<void> {
    const { dir, name } = this.parent(path)
    dir.children.delete(name)
  }

  async getInfo(path: string): Promise<ManagedSandboxEntry> {
    const node = this.find(path)
    if (!node) throw new Error(`No entry at ${path}`)
    const parts = this.parts(path)
    return this.entry(path, parts[parts.length - 1] ?? '', node)
  }
}

function makeFakeCommands(files: FakeFilesystem): ManagedSandboxCommands {
  return {
    async run(cmd: string): Promise<{ exitCode: number; stdout: string }> {
      for (const line of cmd.split('\n')) {
        if (!line.trim()) continue
        const link = /^ln -s -- '([^']*)' '([^']*)'$/.exec(line)
        if (link) {
          files.seedSymlink(link[2], link[1])
          continue
        }
        const chmod = /^chmod ([0-7]+) '([^']*)'$/.exec(line)
        if (chmod) {
          const node = (files as unknown as { find(path: string): FakeNode | null }).find(
            chmod[2],
          )
          if (!node) return { exitCode: 1, stdout: '' }
          node.mode = Number.parseInt(chmod[1], 8)
          continue
        }
        return { exitCode: 1, stdout: '' }
      }
      return { exitCode: 0, stdout: '' }
    },
  }
}

type PtyCreateOptions = Parameters<ManagedSandbox['pty']['create']>[0]

class FakeManagedSandbox implements ManagedSandbox {
  created: PtyCreateOptions | null = null
  inputs: Uint8Array[] = []
  sizes: { cols: number; rows: number }[] = []
  ptyKills: number[] = []
  activeSends = 0
  maxConcurrentSends = 0
  sandboxKills = 0
  killResult = true
  failPtyCreate = false
  readonly files = new FakeFilesystem()
  readonly commands = makeFakeCommands(this.files)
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
      this.activeSends += 1
      this.maxConcurrentSends = Math.max(this.maxConcurrentSends, this.activeSends)
      await sleep(5)
      this.inputs.push(new Uint8Array(data))
      this.activeSends -= 1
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
    return this.killResult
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
  timeoutMs: 900_000,
  onData: () => {},
  onExit: () => {},
  ...overrides,
})

function uploadRequest(
  files: { name: string; data: string | Uint8Array<ArrayBuffer> }[],
): Request {
  const form = new FormData()
  for (const file of files) form.append('files', new File([file.data], file.name))
  return new Request('http://upload.test/', { method: 'POST', body: form })
}

function zipEntries(
  data: Uint8Array,
  tempFile: string,
): { names: string[]; texts: Record<string, string> } {
  writeFileSync(tempFile, data)
  const script = [
    'import json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    names = z.namelist()',
    '    texts = {n: z.read(n).decode("utf-8", "replace") for n in names if not n.endswith("/") and z.getinfo(n).file_size < 10000}',
    '    print(json.dumps({"names": names, "texts": texts}))',
  ].join('\n')
  const result = Bun.spawnSync(['python3', '-c', script, tempFile])
  expect(result.exitCode).toBe(0)
  return JSON.parse(result.stdout.toString()) as {
    names: string[]
    texts: Record<string, string>
  }
}

function tempStore(): string {
  return mkdtempSync(join(tmpdir(), 'managed-workspace-test-'))
}

test('managed runtime requires sign-in and runs a sandbox with no network', async () => {
  const store = tempStore()
  try {
    const apiCalls: ManagedSandboxCreateOptions[] = []
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      template: 'coding-template',
      workspacesDir: store,
      createSandbox: async (options) => {
        apiCalls.push(options)
        return sandbox
      },
    })
    expect(runtime.name).toBe('managed')
    expect(runtime.savesWorkspace).toBe(true)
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
    expect(session.sandboxMemoryQuota).toBe('managed')
    expect(session.sandboxCpuQuota).toBe('managed')
    expect(session.workspace).toBeDefined()

    session.write('echo one\r')
    session.write('two\r')
    await waitFor('ordered input', () => sandbox.inputs.length === 2)
    expect(sandbox.inputs.map((data) => decode(data))).toEqual(['echo one\r', 'two\r'])
    expect(sandbox.maxConcurrentSends).toBe(1)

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
    const saved = runtime.savedHomeDir(wid(1))
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'hello.py'), 'utf8')).toContain('hello from Python')

    session.write('ignored\r')
    session.resize(100, 30)
    await sleep(20)
    expect(sandbox.inputs.map((data) => decode(data))).toEqual(['echo one\r', 'two\r'])
    expect(sandbox.sizes).toEqual([{ cols: 132, rows: 43 }])
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed runtime aborts a pending sandbox create and kills the late sandbox', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    let releaseCreate!: (value: ManagedSandbox) => void
    const createGate = new Promise<ManagedSandbox>((resolve) => {
      releaseCreate = resolve
    })
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: () => createGate,
    })
    const controller = new AbortController()
    const starting = runtime.start(startOptions({ signal: controller.signal }))
    controller.abort()
    await expect(starting).rejects.toThrow('aborted')
    releaseCreate(sandbox)
    await waitFor('late sandbox cleanup', () => sandbox.sandboxKills === 1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

type RestoreHangCase = {
  name: string
  install: (sandbox: FakeManagedSandbox, asked: () => void) => void
}

const restoreHangCases: RestoreHangCase[] = [
  {
    name: 'files.getInfo',
    install(sandbox, asked) {
      sandbox.files.getInfo = () => {
        asked()
        return new Promise<ManagedSandboxEntry>(() => {})
      }
    },
  },
  {
    name: 'files.list (getInfo fallback)',
    install(sandbox, asked) {
      // Shadow the prototype method to force rootIsDirectory's files.list fallback.
      Reflect.set(sandbox.files, 'getInfo', undefined)
      sandbox.files.list = () => {
        asked()
        return new Promise<ManagedSandboxEntry[]>(() => {})
      }
    },
  },
  {
    name: 'files.list',
    install(sandbox, asked) {
      sandbox.files.list = () => {
        asked()
        return new Promise<ManagedSandboxEntry[]>(() => {})
      }
    },
  },
  {
    name: 'files.remove',
    install(sandbox, asked) {
      sandbox.files.remove = () => {
        asked()
        return new Promise<void>(() => {})
      }
    },
  },
  {
    name: 'files.makeDir',
    install(sandbox, asked) {
      sandbox.files.makeDir = () => {
        asked()
        return new Promise<boolean>(() => {})
      }
    },
  },
  {
    name: 'files.write',
    install(sandbox, asked) {
      sandbox.files.write = () => {
        asked()
        return new Promise<ManagedSandboxEntry>(() => {})
      }
    },
  },
  {
    name: 'commands.run',
    install(sandbox, asked) {
      sandbox.commands.run = () => {
        asked()
        return new Promise<{ exitCode?: number; stdout?: string }>(() => {})
      }
    },
  },
]

async function runRestoreAbortCase(install: RestoreHangCase['install']): Promise<void> {
  const store = tempStore()
  try {
    const first = new FakeManagedSandbox()
    const hanging = new FakeManagedSandbox()
    let next = first
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => next,
    })
    const workspaceId = wid(30)
    const seed = await runtime.start(startOptions({ sessionId: sid(30), workspaceId }))
    first.files.seedFile('/root/saved.txt', 'saved\n')
    first.files.seedFile('/root/notes/a.txt', 'nested\n')
    first.files.seedSymlink('/root/link', 'saved.txt')
    expect(await seed.stop()).toEqual({ ok: true })

    let asked = false
    install(hanging, () => {
      asked = true
    })
    next = hanging
    const controller = new AbortController()
    const starting = runtime.start(
      startOptions({ sessionId: sid(31), workspaceId, signal: controller.signal }),
    )
    await waitFor('hung restore call', () => asked)
    controller.abort()
    const result = await Promise.race([
      starting.then(
        () => 'resolved',
        (error: Error) => `rejected:${error.message}`,
      ),
      sleep(1000).then(() => 'pending'),
    ])
    expect(result).toContain('aborted')
    expect(hanging.sandboxKills).toBe(1)
    const free = await Promise.race([
      withWorkspaceLock(workspaceId, () => 'free', store),
      sleep(500).then(() => 'blocked'),
    ])
    expect(free).toBe('free')
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
}

for (const hangCase of restoreHangCases) {
  test(`managed restore aborts a hung ${hangCase.name} call`, () =>
    runRestoreAbortCase(hangCase.install),
  )
}

test('managed workspace file read aborts when files.read hangs', async () => {
  const sandbox = new FakeManagedSandbox()
  let asked = false
  sandbox.files.read = () => {
    asked = true
    return new Promise<Uint8Array>(() => {})
  }
  const controller = new AbortController()
  const reading = readRemoteFile(sandbox, '/root/saved.txt', controller.signal)
  await waitFor('hung files.read', () => asked)
  controller.abort()
  const result = await Promise.race([
    reading.then(
      () => 'resolved',
      (error: Error) => `rejected:${error.message}`,
    ),
    sleep(500).then(() => 'pending'),
  ])
  expect(result).toContain('aborted')
})

async function runManagerRestoreAbortCase(trigger: 'timeout' | 'shutdown'): Promise<void> {
  const store = tempStore()
  try {
    const first = new FakeManagedSandbox()
    const hanging = new FakeManagedSandbox()
    let next = first
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => next,
    })
    const workspaceId = wid(31)
    const seed = await runtime.start(startOptions({ sessionId: sid(32), workspaceId }))
    first.files.seedFile('/root/saved.txt', 'saved\n')
    first.files.seedSymlink('/root/link', 'saved.txt')
    expect(await seed.stop()).toEqual({ ok: true })

    let commandsAsked = false
    hanging.commands.run = () => {
      commandsAsked = true
      return new Promise<{ exitCode?: number; stdout?: string }>(() => {})
    }
    next = hanging
    const manager = new SessionManager(runtime, undefined, undefined, {
      startTimeoutMs: trigger === 'timeout' ? 500 : 5000,
      shutdownTimeoutMs: 1000,
    })
    const ws = new FakeSocket()
    const startedAt = Date.now()
    const attaching = manager.attach(sid(33), workspaceId, '203.0.113.61', ws, workspaceId)
    await waitFor('hung restore command', () => commandsAsked)
    const triggeredAt = Date.now()
    const shuttingDown = trigger === 'shutdown' ? manager.shutdown() : Promise.resolve()
    const result = await Promise.race([
      Promise.all([attaching, shuttingDown]).then(() => 'done'),
      sleep(1500).then(() => 'pending'),
    ])
    expect(result).toBe('done')
    if (trigger === 'shutdown') expect(Date.now() - triggeredAt).toBeLessThan(500)
    else expect(Date.now() - startedAt).toBeLessThan(1500)
    await waitFor('hung restore sandbox kill', () => hanging.sandboxKills === 1, 500)
    const ended = ws.controls().find((message) => message.type === 'ended')
    expect(ended).toBeDefined()
    if (ended?.type === 'ended') {
      expect(ended.message).toContain(trigger === 'timeout' ? 'took too long' : 'shutting down')
    }
    expect(manager.count()).toBe(0)
    expect(manager.startingCount()).toBe(0)
    const internals = manager as unknown as {
      pendingCleanup: Set<Promise<void>>
      cleaning: Set<string>
    }
    await waitFor(
      'cleanup state to clear',
      () => internals.pendingCleanup.size === 0 && internals.cleaning.size === 0,
    )
    const free = await Promise.race([
      withWorkspaceLock(workspaceId, () => 'free', store),
      sleep(500).then(() => 'blocked'),
    ])
    expect(free).toBe('free')
    await manager.shutdown()
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
}

for (const trigger of ['timeout', 'shutdown'] as const) {
  test(`SessionManager ${trigger === 'timeout' ? 'times out' : 'shuts down'} a hung managed restore and clears cleanup state`, () =>
    runManagerRestoreAbortCase(trigger),
  )
}

test('managed runtime bounds a hung sandbox kill after PTY start failure', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.failPtyCreate = true
    sandbox.kill = () => {
      sandbox.sandboxKills += 1
      return new Promise<boolean>(() => {})
    }
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const result = await Promise.race([
      runtime.start(startOptions()).then(
        () => 'resolved',
        (error: Error) => `rejected:${error.message}`,
      ),
      sleep(2500).then(() => 'pending'),
    ])
    expect(result).toBe('rejected:PTY start failed')
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed runtime kills the sandbox when PTY start fails', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.failPtyCreate = true
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    await expect(runtime.start(startOptions())).rejects.toThrow('PTY start failed')
    expect(sandbox.sandboxKills).toBe(1)
    expect(sandbox.ptyKills).toEqual([])
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed runtime rejects a sandbox without file access', async () => {
  const store = tempStore()
  try {
    const fake = new FakeManagedSandbox()
    const withoutFiles = {
      pty: fake.pty,
      kill: () => fake.kill(),
    } as unknown as ManagedSandbox
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => withoutFiles,
    })
    await expect(runtime.start(startOptions())).rejects.toThrow('file access')
    expect(fake.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed input queue drops writes above the queued byte limit', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(startOptions())
    const first = 'a'.repeat(40 * 1024)
    const second = 'b'.repeat(40 * 1024)
    const third = 'c'.repeat(10 * 1024)
    session.write(first)
    session.write(second)
    session.write(third)
    await waitFor('bounded input', () => sandbox.inputs.length === 2)
    expect(sandbox.inputs.map((data) => data.byteLength)).toEqual([first.length, third.length])
    expect(await session.stop()).toEqual({ ok: true })
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed runtime reports a failed sandbox stop', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.killResult = false
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(startOptions())
    const stopped = await session.stop()
    expect(stopped.ok).toBe(false)
    if (!stopped.ok) expect(stopped.message).toContain('could not be stopped cleanly')
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop kills the sandbox when the workspace lock is unavailable', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(startOptions({ sessionId: sid(40), workspaceId: wid(40) }))
    rmSync(store, { recursive: true, force: true })
    writeFileSync(store, 'not a directory')

    const stopped = await Promise.race([
      session.stop(),
      sleep(1000).then(() => 'pending'),
    ])
    if (typeof stopped === 'string') throw new Error('managed stop timed out')
    expect(stopped).toEqual({ ok: false, message: 'Your files could not be saved.' })
    expect(await session.stop()).toEqual(stopped)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop reports a failed kill after a workspace lock failure', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.killResult = false
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(startOptions({ sessionId: sid(42), workspaceId: wid(42) }))
    rmSync(store, { recursive: true, force: true })
    writeFileSync(store, 'not a directory')

    const stopped = await session.stop()
    expect(stopped.ok).toBe(false)
    if (!stopped.ok) expect(stopped.message).toContain('could not be stopped cleanly')
    expect(await session.stop()).toEqual(stopped)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop bounds a hung sandbox kill', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.kill = () => {
      sandbox.sandboxKills += 1
      return new Promise<boolean>(() => {})
    }
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(startOptions({ sessionId: sid(43), workspaceId: wid(43) }))
    const startedAt = Date.now()
    const result = await Promise.race([
      session.stop().then((value) => ({ done: true as const, value })),
      sleep(2200).then(() => ({ done: false as const })),
    ])
    expect(result.done).toBe(true)
    if (result.done) {
      expect(result.value.ok).toBe(false)
      if (!result.value.ok) expect(result.value.message).toContain('could not be stopped cleanly')
    }
    expect(Date.now() - startedAt).toBeLessThan(2200)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop bounds a hung workspace save', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
      stopSaveTimeoutMs: 50,
    })
    const session = await runtime.start(startOptions({ sessionId: sid(44), workspaceId: wid(44) }))
    let listAsked = false
    sandbox.files.list = () => {
      listAsked = true
      return new Promise<ManagedSandboxEntry[]>(() => {})
    }
    const startedAt = Date.now()
    const stopped = await Promise.race([
      session.stop(),
      sleep(1000).then(() => 'pending'),
    ])
    if (typeof stopped === 'string') throw new Error('managed stop timed out')
    expect(stopped).toEqual({ ok: false, message: 'Your files could not be saved.' })
    expect(await session.stop()).toEqual(stopped)
    expect(listAsked).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(1000)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop kills the sandbox when the temporary save folder cannot be created', async () => {
  const store = tempStore()
  const previousTmpdir = process.env.TMPDIR
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const workspaceId = wid(41)
    const session = await runtime.start(
      startOptions({ sessionId: sid(41), workspaceId }),
    )
    process.env.TMPDIR = join(store, 'missing-temp-folder')

    const stopped = await session.stop()
    expect(stopped).toEqual({ ok: false, message: 'Your files could not be saved.' })
    expect(await session.stop()).toEqual(stopped)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
    const free = await Promise.race([
      withWorkspaceLock(workspaceId, () => 'free', store),
      sleep(500).then(() => 'blocked'),
    ])
    expect(free).toBe('free')
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmpdir
    rmSync(store, { recursive: true, force: true })
  }
})

test('SessionManager runs managed sessions through the same interface', async () => {
  const store = tempStore()
  try {
    const sandboxes: FakeManagedSandbox[] = []
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      template: 'coding-template',
      workspacesDir: store,
      createSandbox: async () => {
        const sandbox = new FakeManagedSandbox()
        sandboxes.push(sandbox)
        return sandbox
      },
    })
    const manager = new SessionManager(runtime)

    const ws = new FakeSocket()
    await manager.attach(sid(1), wid(1), '203.0.113.50', ws, wid(1))
    const first = sandboxes[0]!
    expect(ws.controls()).toContainEqual(expect.objectContaining({ type: 'ready' }))
    expect(manager.hasLiveSession(sid(1), wid(1))).toBe(true)
    expect(manager.workspaceForSession(sid(1), wid(1))?.homeDir).toBeNull()
    expect(manager.activeWorkspaceForWorkspace(wid(1))?.workspace).toBeDefined()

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
      expect(ended.message).toContain('Your files in /root are saved.')
      expect(ended.message).not.toContain('Files in this sandbox are not saved.')
    }
    expect(first.ptyKills).toEqual([77])
    expect(first.sandboxKills).toBe(1)
    expect(manager.count()).toBe(0)
    expect(manager.hasLiveSession(sid(1), wid(1))).toBe(false)
    expect(manager.activeWorkspaceForWorkspace(wid(1))).toBeNull()
    expect(runtime.savedHomeDir(wid(1))).not.toBeNull()

    // A normal shell exit stops the managed sandbox and reports no save error.
    const ws2 = new FakeSocket()
    await manager.attach(sid(2), wid(1), '203.0.113.51', ws2, wid(1))
    const second = sandboxes[1]!
    second.finish(0)
    const exitMessage = await waitFor('managed exit', () =>
      ws2.controls().find((message) => message.type === 'exit'),
    )
    expect(exitMessage).toEqual({ type: 'exit', code: 0 })
    await waitFor('managed session removal', () => manager.count() === 0)
    expect(second.sandboxKills).toBe(1)
    await manager.shutdown()
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed workspace uploads, downloads, usage and saved files use the local checks', async () => {
  const store = tempStore()
  const zipTemp = mkdtempSync(join(tmpdir(), 'managed-zip-test-'))
  try {
    const sandboxes: FakeManagedSandbox[] = []
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => {
        const sandbox = new FakeManagedSandbox()
        sandbox.files.seedFile('/root/note.txt', 'first file\n')
        sandbox.files.seedFile('/root/notes/a.txt', 'nested file\n')
        sandbox.files.seedSymlink('/root/link', '/escaped.txt')
        sandboxes.push(sandbox)
        return sandbox
      },
    })
    const workspaceId = wid(10)
    const session = await runtime.start(
      startOptions({ sessionId: sid(10), workspaceId }),
    )
    const sandbox = sandboxes[0]!
    const workspace = session.workspace!
    expect(workspace).toBeDefined()

    const usage = await workspace.usage()
    expect(usage).toMatchObject({
      overBytes: false,
      overEntries: false,
      overFileSize: false,
    })
    expect(usage!.entries).toBeGreaterThanOrEqual(5)
    expect(usage!.bytes).toBeGreaterThan(0)

    const uploaded = await workspace.upload(
      uploadRequest([{ name: 'upload.txt', data: 'managed upload\n' }]),
    )
    expect(uploaded).toEqual({ ok: true, files: ['upload.txt'], bytes: 15 })
    expect(sandbox.files.fileText('/root/upload.txt')).toBe('managed upload\n')

    const badName = await workspace.upload(
      uploadRequest([{ name: '../escape.txt', data: 'x' }]),
    )
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.status).toBe(400)
    expect(sandbox.files.hasPath('/escape.txt')).toBe(false)
    expect(sandbox.files.hasPath('/root/escape.txt')).toBe(false)

    const overFolder = await workspace.upload(
      uploadRequest([{ name: 'notes', data: 'x' }]),
    )
    expect(overFolder.ok).toBe(false)
    if (!overFolder.ok) expect(overFolder.status).toBe(409)
    const overLink = await workspace.upload(
      uploadRequest([{ name: 'link', data: 'x' }]),
    )
    expect(overLink.ok).toBe(false)
    if (!overLink.ok) expect(overLink.status).toBe(409)
    expect(sandbox.files.nodeType('/root/link')).toBe('symlink')

    const tooBig = await workspace.upload(
      uploadRequest([
        { name: 'too-big.bin', data: new Uint8Array(10 * 1024 * 1024 + 1) },
      ]),
    )
    expect(tooBig.ok).toBe(false)
    if (!tooBig.ok) {
      expect(tooBig.status).toBe(413)
      expect(tooBig.error).toContain('10 MB')
    }
    expect(sandbox.files.hasPath('/root/too-big.bin')).toBe(false)

    const zip = await workspace.zip()
    expect(zip.ok).toBe(true)
    if (zip.ok) {
      const entries = zipEntries(zip.data, join(zipTemp, 'live.zip'))
      expect(entries.names).toContain('note.txt')
      expect(entries.names).toContain('notes/')
      expect(entries.names).toContain('notes/a.txt')
      expect(entries.names).toContain('upload.txt')
      expect(entries.names).not.toContain('link')
      expect(entries.texts['note.txt']).toBe('first file\n')
      expect(entries.texts['notes/a.txt']).toBe('nested file\n')
      expect(entries.texts['upload.txt']).toBe('managed upload\n')
    }

    // Delete a base file before stop so the next start proves restore replaces /root.
    await sandbox.files.remove('/root/hello.py')
    expect(await session.stop()).toEqual({ ok: true })
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(workspaceId)
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'upload.txt'), 'utf8')).toBe('managed upload\n')
    expect(readFileSync(join(saved!, 'notes', 'a.txt'), 'utf8')).toBe('nested file\n')
    expect(sandbox.files.hasPath('/root/link')).toBe(true)

    const savedZip = buildWorkspaceZip(saved!)
    expect(savedZip.ok).toBe(true)
    if (savedZip.ok) {
      const entries = zipEntries(savedZip.data, join(zipTemp, 'saved.zip'))
      expect(entries.names).toContain('upload.txt')
      expect(entries.names).not.toContain('link')
    }

    // Starting the same account again clears the base files and restores the snapshot.
    const second = await runtime.start(
      startOptions({ sessionId: sid(11), workspaceId }),
    )
    const secondSandbox = sandboxes[1]!
    expect(secondSandbox.files.hasPath('/root/hello.py')).toBe(false)
    expect(secondSandbox.files.fileText('/root/upload.txt')).toBe('managed upload\n')
    expect(secondSandbox.files.fileText('/root/notes/a.txt')).toBe('nested file\n')
    expect(secondSandbox.files.nodeType('/root/link')).toBe('symlink')
    expect(secondSandbox.files.fileText('/root/hello.js')).toBe(
      "console.log('hello from JS')\n",
    )
    expect(await second.stop()).toEqual({ ok: true })
  } finally {
    rmSync(store, { recursive: true, force: true })
    rmSync(zipTemp, { recursive: true, force: true })
  }
})

test('managed workspace rejects over-limit downloads and saves and keeps the old snapshot', async () => {
  const store = tempStore()
  const zipTemp = mkdtempSync(join(tmpdir(), 'managed-zip-test-'))
  try {
    let sandboxes: FakeManagedSandbox[] = []
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => {
        const sandbox = new FakeManagedSandbox()
        sandboxes.push(sandbox)
        return sandbox
      },
    })
    const workspaceId = wid(20)
    const first = await runtime.start(
      startOptions({ sessionId: sid(20), workspaceId }),
    )
    const firstSandbox = sandboxes[0]!
    firstSandbox.files.seedFile('/root/keep.txt', 'old saved copy\n')
    expect(await first.stop()).toEqual({ ok: true })
    const savedBefore = runtime.savedHomeDir(workspaceId)
    expect(savedBefore).not.toBeNull()

    const second = await runtime.start(
      startOptions({ sessionId: sid(21), workspaceId }),
    )
    const secondSandbox = sandboxes[1]!
    expect(secondSandbox.files.fileText('/root/keep.txt')).toBe('old saved copy\n')
    secondSandbox.files.seedFile('/root/big.bin', new Uint8Array(10 * 1024 * 1024 + 1))
    const workspace = second.workspace!
    const usage = await workspace.usage()
    expect(usage?.overFileSize).toBe(true)

    const zip = await workspace.zip()
    expect(zip.ok).toBe(false)
    if (!zip.ok) {
      expect(zip.status).toBe(413)
      expect(zip.message).toContain('10 MB')
    }

    const stopped = await second.stop()
    expect(stopped.ok).toBe(false)
    if (!stopped.ok) expect(stopped.message).toContain('10 MB file limit')
    expect(secondSandbox.sandboxKills).toBe(1)
    const savedAfter = runtime.savedHomeDir(workspaceId)
    expect(savedAfter).toBe(savedBefore!)
    expect(readFileSync(join(savedAfter!, 'keep.txt'), 'utf8')).toBe('old saved copy\n')
    const savedZip = buildWorkspaceZip(savedAfter!)
    expect(savedZip.ok).toBe(true)
    if (savedZip.ok) {
      const entries = zipEntries(savedZip.data, join(zipTemp, 'saved.zip'))
      expect(entries.names).not.toContain('big.bin')
    }
    sandboxes = []
  } finally {
    rmSync(store, { recursive: true, force: true })
    rmSync(zipTemp, { recursive: true, force: true })
  }
})

test('managed stop waits for a running workspace operation and saves its files', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const workspaceId = wid(30)
    const session = await runtime.start(
      startOptions({ sessionId: sid(30), workspaceId }),
    )
    const workspace = session.workspace!
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let blocked = false
    const originalList = sandbox.files.list.bind(sandbox.files)
    sandbox.files.list = async (path: string) => {
      if (path === '/root' && !blocked) {
        blocked = true
        await gate
      }
      return originalList(path)
    }

    const usagePromise = workspace.usage()
    await waitFor('usage to wait on the gate', () => blocked)
    const stopPromise = session.stop()
    await sleep(20)
    expect(sandbox.ptyKills).toEqual([])
    expect(sandbox.sandboxKills).toBe(0)
    release()

    expect((await usagePromise)?.overBytes).toBe(false)
    expect(await stopPromise).toEqual({ ok: true })
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(workspaceId)
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'hello.py'), 'utf8')).toContain('hello from Python')
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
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
