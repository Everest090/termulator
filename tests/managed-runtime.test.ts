import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkspaceZip } from '../src/server/archive'
import {
  E2B_APP_TAG,
  E2BSandboxRuntime,
  TEMPLATE_CHECK_COMMANDS,
  TEMPLATE_CHECK_REQUIRED_TOOLS,
  TEMPLATE_CHECK_SHELLS,
  type E2BSandboxRuntimeOptions,
  type ManagedSandbox,
  type ManagedSandboxCommands,
  type ManagedSandboxCreateOptions,
  type ManagedSandboxEntry,
  type ManagedSandboxFiles,
  type ManagedSandboxPtyHandle,
  type ManagedSandboxSummary,
} from '../src/server/e2b-runtime'
import { readRemoteFile } from '../src/server/managed-workspace'
import { createContainerRuntime, type ContainerStartOptions } from '../src/server/runtime'
import {
  E2B_STARTUP_HEADROOM_MS,
  E2B_STOP_HEADROOM_MS,
  E2B_TEMPLATE_CHECK_TIMEOUT_MS,
  SESSION_TTL_MS,
  SHUTDOWN_TIMEOUT_MS,
} from '../src/server/session-config'
import { SessionLimiter } from '../src/server/limits'
import { SessionManager } from '../src/server/session'
import { withWorkspaceLock } from '../src/server/workspace-lock'
import type { ServerMessage } from '../src/shared/types'

setDefaultTimeout(30_000)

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
  setTimeoutCalls: number[] = []
  ptyKillDelayMs = 0
  sandboxKillDelayMs = 0
  activeSends = 0
  maxConcurrentSends = 0
  sandboxKills = 0
  killResult = true
  killError: Error | null = null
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
      if (this.ptyKillDelayMs > 0) await sleep(this.ptyKillDelayMs)
      this.ptyKills.push(pid)
      return true
    },
  }

  async setTimeout(timeoutMs: number): Promise<void> {
    this.setTimeoutCalls.push(timeoutMs)
  }

  async kill(): Promise<boolean> {
    if (this.sandboxKillDelayMs > 0) await sleep(this.sandboxKillDelayMs)
    this.sandboxKills += 1
    if (this.killError) throw this.killError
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
  overwrite: string[] = [],
): Request {
  const form = new FormData()
  for (const file of files) form.append('files', new File([file.data], file.name))
  const query = overwrite
    .map((name) => `overwrite=${encodeURIComponent(name)}`)
    .join('&')
  return new Request(`http://upload.test/${query ? `?${query}` : ''}`, {
    method: 'POST',
    body: form,
  })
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
      listSandboxes: async () => [],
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

    expect(apiCalls).toHaveLength(1)
    const attemptId = apiCalls[0]!.metadata.attemptId
    expect(attemptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )
    expect(apiCalls[0]).toMatchObject({
      apiKey: 'e2b_test_key',
      template: 'coding-template',
      timeoutMs: 900_000 + E2B_STARTUP_HEADROOM_MS + E2B_STOP_HEADROOM_MS,
      allowInternetAccess: false,
      network: { allowPublicTraffic: false },
      metadata: {
        app: E2B_APP_TAG,
        sessionId: sid(1),
        workspaceId: wid(1),
        attemptId,
      },
    })
    expect(apiCalls[0]!.idempotencyKey).toMatch(/^[a-z0-9-]{1,255}$/)
    expect(sandbox.created).toMatchObject({
      cols: 120,
      rows: 40,
      cwd: '/root',
      user: 'root',
      timeoutMs: 0,
    })
    expect(sandbox.setTimeoutCalls).toEqual([900_000 + E2B_STOP_HEADROOM_MS])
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

test('managed aborted create reclaims a late sandbox when direct kill fails', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const killed: string[] = []
    let releaseCreate!: (value: ManagedSandbox) => void
    const createGate = new Promise<ManagedSandbox>((resolve) => {
      releaseCreate = resolve
    })
    const sandbox = new FakeManagedSandbox()
    sandbox.killError = new Error('kill failed')
    const sessionId = sid(5)
    const workspaceId = wid(5)
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      controlTimeoutMs: 50,
      createSandbox: (options) => {
        remote.set('late-1', {
          sandboxId: 'late-1',
          metadata: { ...options.metadata },
        })
        return createGate
      },
      listSandboxes: async () => [...remote.values()],
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
    })
    const controller = new AbortController()
    const starting = runtime.start(
      startOptions({ sessionId, workspaceId, signal: controller.signal }),
    )
    controller.abort()
    await expect(starting).rejects.toThrow('aborted')
    releaseCreate(sandbox)
    await waitFor('late sandbox reclamation', () => remote.size === 0)
    expect(killed).toEqual(['late-1'])
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed late cleanup for an aborted attempt leaves a newer attempt active', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const listCalls: Record<string, string>[] = []
    const killed: string[] = []
    const sessionId = sid(7)
    const workspaceId = wid(7)
    let creates = 0
    let firstAttemptId = ''
    let secondAttemptId = ''
    let releaseFirst!: (value: ManagedSandbox) => void
    const firstGate = new Promise<ManagedSandbox>((resolve) => {
      releaseFirst = resolve
    })
    const newerSandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      controlTimeoutMs: 50,
      createSandbox: (options) => {
        creates += 1
        const sandboxId = creates === 1 ? 'attempt-a' : 'attempt-b'
        remote.set(sandboxId, {
          sandboxId,
          metadata: { ...options.metadata },
        })
        if (creates === 1) {
          firstAttemptId = options.metadata.attemptId ?? ''
          return firstGate
        }
        secondAttemptId = options.metadata.attemptId ?? ''
        return Promise.resolve(newerSandbox)
      },
      listSandboxes: async (_apiKey, metadata) => {
        listCalls.push(metadata)
        return [...remote.values()]
      },
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
    })
    const controller = new AbortController()
    const firstStart = runtime.start(
      startOptions({ sessionId, workspaceId, signal: controller.signal }),
    )
    controller.abort()
    await expect(firstStart).rejects.toThrow('aborted')
    const newer = await runtime.start(startOptions({ sessionId, workspaceId }))
    expect(creates).toBe(2)
    expect(firstAttemptId).not.toBe('')
    expect(secondAttemptId).not.toBe('')
    expect(secondAttemptId).not.toBe(firstAttemptId)
    expect(remote.has('attempt-a')).toBe(true)
    expect(remote.has('attempt-b')).toBe(true)

    const lateSandbox = new FakeManagedSandbox()
    lateSandbox.killError = new Error('kill failed')
    releaseFirst(lateSandbox)
    await waitFor('late attempt reclamation', () => killed.length === 1)
    expect(listCalls).toEqual([{ app: E2B_APP_TAG, attemptId: firstAttemptId }])
    expect(killed).toEqual(['attempt-a'])
    expect(remote.has('attempt-a')).toBe(false)
    expect(remote.has('attempt-b')).toBe(true)
    expect(await newer.stop()).toEqual({ ok: true })
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed aborted create reclaims a sandbox left by a rejected create request', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const killed: string[] = []
    let rejectCreate!: (error: Error) => void
    const createGate = new Promise<ManagedSandbox>((_resolve, reject) => {
      rejectCreate = reject
    })
    const sessionId = sid(6)
    const workspaceId = wid(6)
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      controlTimeoutMs: 50,
      createSandbox: (options) => {
        remote.set('lost-response', {
          sandboxId: 'lost-response',
          metadata: { ...options.metadata },
        })
        return createGate
      },
      listSandboxes: async () => [...remote.values()],
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
    })
    const controller = new AbortController()
    const starting = runtime.start(
      startOptions({ sessionId, workspaceId, signal: controller.signal }),
    )
    controller.abort()
    await expect(starting).rejects.toThrow('aborted')
    rejectCreate(new Error('create response lost'))
    await waitFor('ambiguous create reclamation', () => remote.size === 0)
    expect(killed).toEqual(['lost-response'])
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
    let createCalls = 0
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      controlTimeoutMs: 50,
      createSandbox: async () => {
        createCalls += 1
        return sandbox
      },
      listSandboxes: async () => {
        throw new Error('reclaim list failed')
      },
    })
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      const result = await Promise.race([
        runtime.start(startOptions()).then(
          () => 'resolved',
          (error: Error) => `rejected:${error.message}`,
        ),
        sleep(2500).then(() => 'pending'),
      ])
      expect(result).toBe('rejected:PTY start failed')
      expect(sandbox.sandboxKills).toBe(1)

      // The failed cleanup is recorded, so a retry must not create a duplicate.
      await expect(runtime.start(startOptions())).rejects.toThrow('reclaim list failed')
      expect(createCalls).toBe(1)
    } finally {
      console.warn = originalWarn
    }
    expect(String(warnings[0]?.[0])).toContain('will retry before creating')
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
    sandbox.killError = new Error('kill failed')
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

test('managed stop treats a missing sandbox as already stopped', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.killResult = false
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const workspaceId = wid(39)
    const session = await runtime.start(
      startOptions({ sessionId: sid(39), workspaceId }),
    )
    sandbox.files.seedFile('/root/saved.txt', 'saved before missing kill\n')
    expect(await session.stop()).toEqual({ ok: true })
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(workspaceId)
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'saved.txt'), 'utf8')).toBe(
      'saved before missing kill\n',
    )
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed start reclaims a sandbox left by a failed stop before creating a new one', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const listCalls: Record<string, string>[] = []
    const killed: string[] = []
    let sandboxNumber = 0
    let failedAttemptId = ''
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async (options) => {
        sandboxNumber += 1
        const sandboxId = `sandbox-${sandboxNumber}`
        const sandbox = new FakeManagedSandbox()
        if (sandboxNumber === 1) {
          failedAttemptId = options.metadata.attemptId ?? ''
          sandbox.killError = new Error('kill timed out')
        }
        remote.set(sandboxId, {
          sandboxId,
          metadata: { ...options.metadata },
        })
        return sandbox
      },
      listSandboxes: async (_apiKey, metadata) => {
        listCalls.push(metadata)
        return [...remote.values()]
      },
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
    })
    const workspaceId = wid(85)
    const first = await runtime.start(
      startOptions({ sessionId: sid(85), workspaceId }),
    )
    const failed = await first.stop()
    expect(failed.ok).toBe(false)
    if (!failed.ok) expect(failed.message).toContain('could not be stopped cleanly')
    expect(remote.has('sandbox-1')).toBe(true)

    const second = await runtime.start(
      startOptions({ sessionId: sid(86), workspaceId }),
    )
    expect(failedAttemptId).not.toBe('')
    expect(listCalls).toEqual([{ app: E2B_APP_TAG, attemptId: failedAttemptId }])
    expect(killed).toEqual(['sandbox-1'])
    expect(remote.has('sandbox-1')).toBe(false)
    expect(remote.has('sandbox-2')).toBe(true)
    expect(await second.stop()).toEqual({ ok: true })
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
    sandbox.killError = new Error('kill failed')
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

test('managed start retries a failed kill after a workspace lock failure', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const listCalls: Record<string, string>[] = []
    const killed: string[] = []
    let creates = 0
    let failedAttemptId = ''
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async (options) => {
        creates += 1
        const sandboxId = `lock-fail-${creates}`
        const sandbox = new FakeManagedSandbox()
        if (creates === 1) {
          failedAttemptId = options.metadata.attemptId ?? ''
          sandbox.killError = new Error('kill failed')
        }
        remote.set(sandboxId, { sandboxId, metadata: { ...options.metadata } })
        return sandbox
      },
      listSandboxes: async (_apiKey, metadata) => {
        listCalls.push(metadata)
        return [...remote.values()]
      },
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
    })
    const workspaceId = wid(86)
    const first = await runtime.start(
      startOptions({ sessionId: sid(86), workspaceId }),
    )
    rmSync(store, { recursive: true, force: true })
    writeFileSync(store, 'not a directory')
    const stopped = await first.stop()
    expect(stopped.ok).toBe(false)
    if (!stopped.ok) expect(stopped.message).toContain('could not be stopped cleanly')
    expect(remote.has('lock-fail-1')).toBe(true)

    rmSync(store, { force: true })
    mkdirSync(store)
    const second = await runtime.start(
      startOptions({ sessionId: sid(87), workspaceId }),
    )
    expect(failedAttemptId).not.toBe('')
    expect(listCalls).toEqual([{ app: E2B_APP_TAG, attemptId: failedAttemptId }])
    expect(killed).toEqual(['lock-fail-1'])
    expect(remote.has('lock-fail-1')).toBe(false)
    expect(remote.has('lock-fail-2')).toBe(true)
    expect(await second.stop()).toEqual({ ok: true })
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
      controlTimeoutMs: 50,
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

    const existingUpload = await workspace.upload(
      uploadRequest([{ name: 'upload.txt', data: 'second upload\n' }]),
    )
    expect(existingUpload).toMatchObject({
      ok: false,
      status: 409,
      existing: ['upload.txt'],
    })
    expect(sandbox.files.fileText('/root/upload.txt')).toBe('managed upload\n')
    const wrongNameUpload = await workspace.upload(
      uploadRequest([{ name: 'upload.txt', data: 'second upload\n' }], ['other.txt']),
    )
    expect(wrongNameUpload).toMatchObject({
      ok: false,
      status: 409,
      existing: ['upload.txt'],
    })
    expect(sandbox.files.fileText('/root/upload.txt')).toBe('managed upload\n')
    const replacedUpload = await workspace.upload(
      uploadRequest([{ name: 'upload.txt', data: 'second upload\n' }], ['upload.txt']),
    )
    expect(replacedUpload).toEqual({ ok: true, files: ['upload.txt'], bytes: 14 })
    expect(sandbox.files.fileText('/root/upload.txt')).toBe('second upload\n')
    const restoreOriginalUpload = await workspace.upload(
      uploadRequest([{ name: 'upload.txt', data: 'managed upload\n' }], ['upload.txt']),
    )
    expect(restoreOriginalUpload).toEqual({ ok: true, files: ['upload.txt'], bytes: 15 })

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

test('managed workspace clear removes all files and folders in /root', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.files.seedFile('/root/note.txt', 'note\n')
    sandbox.files.seedFile('/root/notes/a.txt', 'nested\n')
    sandbox.files.seedSymlink('/root/link', '/escaped.txt')
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(
      startOptions({ sessionId: sid(15), workspaceId: wid(15) }),
    )
    const workspace = session.workspace!
    expect(await workspace.clear?.()).toBe(true)
    expect(sandbox.files.hasPath('/root/note.txt')).toBe(false)
    expect(sandbox.files.hasPath('/root/notes')).toBe(false)
    expect(sandbox.files.hasPath('/root/link')).toBe(false)
    expect(sandbox.files.hasPath('/root')).toBe(true)
    const usage = await workspace.usage()
    expect(usage).toMatchObject({ bytes: 0, entries: 0, largestFileBytes: 0 })
    expect(await workspace.clear?.()).toBe(true)
    expect(await session.stop()).toEqual({ ok: true })
  } finally {
    rmSync(store, { recursive: true, force: true })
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

test('managed sandbox lifetime covers slow restore and PTY startup through the full TTL save', async () => {
  const store = tempStore()
  try {
    let now = 1_000_000
    let sandboxDeadline = 0
    let createTimeout = 0
    let starts = 0
    let secondSandbox: FakeManagedSandbox | null = null
    let advancedRestore = false
    const sandboxes: FakeManagedSandbox[] = []
    const workspaceId = wid(50)
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async (options) => {
        starts += 1
        const startNumber = starts
        createTimeout = options.timeoutMs
        sandboxDeadline = now + options.timeoutMs
        const sandbox = new FakeManagedSandbox()
        const assertAlive = () => {
          if (now >= sandboxDeadline) throw new Error('Sandbox expired')
        }
        sandbox.setTimeout = async (timeoutMs: number) => {
          assertAlive()
          sandbox.setTimeoutCalls.push(timeoutMs)
          sandboxDeadline = now + timeoutMs
        }
        const files = sandbox.files
        const getInfo = files.getInfo!.bind(files)
        files.getInfo = async (path: string) => {
          assertAlive()
          return getInfo(path)
        }
        const list = files.list.bind(files)
        files.list = async (path: string) => {
          assertAlive()
          if (startNumber === 2 && !advancedRestore) {
            advancedRestore = true
            now += E2B_STARTUP_HEADROOM_MS - 30_000
          }
          return list(path)
        }
        const read = files.read.bind(files)
        files.read = async (path: string) => {
          assertAlive()
          return read(path)
        }
        const write = files.write.bind(files)
        files.write = async (path: string, data: Uint8Array | string) => {
          assertAlive()
          return write(path, data)
        }
        const makeDir = files.makeDir.bind(files)
        files.makeDir = async (path: string) => {
          assertAlive()
          return makeDir(path)
        }
        const remove = files.remove.bind(files)
        files.remove = async (path: string) => {
          assertAlive()
          return remove(path)
        }
        const ptyCreate = sandbox.pty.create.bind(sandbox.pty)
        sandbox.pty.create = async (opts) => {
          if (startNumber === 2) now += E2B_STARTUP_HEADROOM_MS - 31_000
          return ptyCreate(opts)
        }
        const ptyKill = sandbox.pty.kill.bind(sandbox.pty)
        sandbox.pty.kill = async (pid: number) => {
          assertAlive()
          return ptyKill(pid)
        }
        const kill = sandbox.kill.bind(sandbox)
        sandbox.kill = async () => {
          assertAlive()
          return kill()
        }
        sandboxes.push(sandbox)
        if (startNumber === 2) secondSandbox = sandbox
        return sandbox
      },
    })

    // Seed a saved snapshot so the measured start runs a real restore.
    const seed = await runtime.start(
      startOptions({ sessionId: sid(50), workspaceId, timeoutMs: SESSION_TTL_MS }),
    )
    sandboxes[0]!.files.seedFile('/root/saved.txt', 'from before\n')
    expect(await seed.stop()).toEqual({ ok: true })
    expect(runtime.savedHomeDir(workspaceId)).not.toBeNull()

    const manager = new SessionManager(runtime, new SessionLimiter(() => now), 10, {
      now: () => now,
    })
    const ws = new FakeSocket()
    await manager.attach(sid(51), workspaceId, '203.0.113.51', ws, workspaceId)
    const ready = ws.controls().find(
      (message): message is Extract<ServerMessage, { type: 'ready' }> =>
        message.type === 'ready',
    )
    if (!ready) throw new Error('Expected ready message')
    const sandbox = secondSandbox!
    expect(createTimeout).toBe(
      SESSION_TTL_MS + E2B_STARTUP_HEADROOM_MS + E2B_STOP_HEADROOM_MS,
    )
    expect(ready.expiresAt).toBe(now + SESSION_TTL_MS)
    expect(sandbox.setTimeoutCalls).toEqual([SESSION_TTL_MS + E2B_STOP_HEADROOM_MS])
    expect(sandboxDeadline).toBeGreaterThanOrEqual(
      ready.expiresAt + E2B_STOP_HEADROOM_MS,
    )
    expect(sandbox.files.fileText('/root/saved.txt')).toBe('from before\n')

    sandbox.files.seedFile('/root/final.txt', 'saved at ttl\n')
    now = ready.expiresAt + 5_000
    const sweep = (
      manager as unknown as { sweep(at: number): void }
    ).sweep.bind(manager)
    sweep(now)
    const ended = await waitFor('TTL ended message', () =>
      ws.controls().find((message) => message.type === 'ended'),
    )
    expect(ended).toEqual({
      type: 'ended',
      message: expect.stringContaining('Your files in /root are saved.'),
    })
    await waitFor('TTL session removal', () => manager.count() === 0)
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(workspaceId)
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'final.txt'), 'utf8')).toBe('saved at ttl\n')
    expect(readFileSync(join(saved!, 'saved.txt'), 'utf8')).toBe('from before\n')
    await manager.shutdown()
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed start kills the sandbox when extending its lifetime fails', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.setTimeout = async () => {
      throw new Error('timeout update failed')
    }
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    await expect(runtime.start(startOptions())).rejects.toThrow('timeout update failed')
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('graceful shutdown waits for a managed workspace save longer than the old 10 second limit', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const manager = new SessionManager(runtime)
    const workspaceId = wid(60)
    const ws = new FakeSocket()
    await manager.attach(sid(60), workspaceId, '203.0.113.60', ws, workspaceId)
    expect(SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(60_000)

    sandbox.files.seedFile('/root/final.txt', 'saved on slow shutdown\n')
    let saveStarted = false
    const originalList = sandbox.files.list.bind(sandbox.files)
    sandbox.files.list = async (path: string) => {
      if (path === '/root' && !saveStarted) {
        saveStarted = true
        await sleep(10_500)
      }
      return originalList(path)
    }

    const startedAt = Date.now()
    await manager.shutdown()
    expect(saveStarted).toBe(true)
    expect(Date.now() - startedAt).toBeGreaterThan(10_000)
    expect(manager.shutdownTimedOut).toBe(false)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(workspaceId)
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'final.txt'), 'utf8')).toBe(
      'saved on slow shutdown\n',
    )
    const ended = ws.controls().find((message) => message.type === 'ended')
    expect(ended?.type).toBe('ended')
    if (ended?.type === 'ended') {
      expect(ended.message).toContain('Your files in /root are saved.')
    }
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop waits for a slow PTY kill response', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.ptyKillDelayMs = 1_300
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(
      startOptions({ sessionId: sid(65), workspaceId: wid(65) }),
    )
    const startedAt = Date.now()
    expect(await session.stop()).toEqual({ ok: true })
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_250)
    expect(sandbox.ptyKills).toEqual([77])
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop waits for a slow sandbox kill response', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.sandboxKillDelayMs = 1_300
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(
      startOptions({ sessionId: sid(66), workspaceId: wid(66) }),
    )
    const startedAt = Date.now()
    expect(await session.stop()).toEqual({ ok: true })
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_250)
    expect(sandbox.sandboxKills).toBe(1)
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed stop bounds a hung PTY kill and still saves and kills the sandbox', async () => {
  const store = tempStore()
  try {
    const sandbox = new FakeManagedSandbox()
    sandbox.pty.kill = (pid: number) => {
      sandbox.ptyKills.push(pid)
      return new Promise<boolean>(() => {})
    }
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      controlTimeoutMs: 50,
      createSandbox: async () => sandbox,
    })
    const session = await runtime.start(
      startOptions({ sessionId: sid(67), workspaceId: wid(67) }),
    )
    sandbox.files.seedFile('/root/pty-hung.txt', 'saved after hung pty kill\n')
    const startedAt = Date.now()
    expect(await session.stop()).toEqual({ ok: true })
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(sandbox.ptyKills).toEqual([77])
    expect(sandbox.sandboxKills).toBe(1)
    const saved = runtime.savedHomeDir(wid(67))
    expect(saved).not.toBeNull()
    expect(readFileSync(join(saved!, 'pty-hung.txt'), 'utf8')).toBe(
      'saved after hung pty kill\n',
    )
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed create sends a unique valid idempotency key and tags each sandbox', async () => {
  const store = tempStore()
  try {
    const calls: ManagedSandboxCreateOptions[] = []
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      createSandbox: async (options) => {
        calls.push(options)
        return new FakeManagedSandbox()
      },
    })
    const first = await runtime.start(
      startOptions({ sessionId: sid(80), workspaceId: wid(80) }),
    )
    expect(await first.stop()).toEqual({ ok: true })
    const second = await runtime.start(
      startOptions({ sessionId: sid(81), workspaceId: wid(81) }),
    )
    expect(await second.stop()).toEqual({ ok: true })

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.idempotencyKey).toMatch(/^[a-z0-9-]{1,255}$/)
      expect(call.metadata).toMatchObject({ app: E2B_APP_TAG })
    }
    expect(calls[0]!.idempotencyKey).not.toBe(calls[1]!.idempotencyKey)
    for (const call of calls) {
      expect(call.metadata.attemptId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      )
    }
    expect(calls[0]!.metadata.attemptId).not.toBe(calls[1]!.metadata.attemptId)
    expect(calls[0]!.metadata).toEqual({
      app: E2B_APP_TAG,
      sessionId: sid(80),
      workspaceId: wid(80),
      attemptId: calls[0]!.metadata.attemptId,
    })
    expect(calls[1]!.metadata).toEqual({
      app: E2B_APP_TAG,
      sessionId: sid(81),
      workspaceId: wid(81),
      attemptId: calls[1]!.metadata.attemptId,
    })
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed reset and failed-create cleanup reclaim tagged sandboxes only', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const killed: string[] = []
    const listCalls: { apiKey: string; metadata: Record<string, string> }[] = []
    let failedAttemptId = ''
    remote.set('old-a', {
      sandboxId: 'old-a',
      metadata: { app: E2B_APP_TAG, sessionId: sid(70), workspaceId: wid(70) },
    })
    remote.set('old-b', {
      sandboxId: 'old-b',
      metadata: { app: E2B_APP_TAG, sessionId: sid(71), workspaceId: wid(71) },
    })
    remote.set('newer-attempt', {
      sandboxId: 'newer-attempt',
      metadata: {
        app: E2B_APP_TAG,
        sessionId: sid(72),
        workspaceId: wid(72),
        attemptId: 'newer-attempt-id',
      },
    })
    remote.set('unrelated', {
      sandboxId: 'unrelated',
      metadata: { app: 'other-app', sessionId: 'other-session' },
    })
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      listSandboxes: async (apiKey, metadata) => {
        listCalls.push({ apiKey, metadata })
        // The real list API filters by metadata, but cleanup and reset must
        // ignore any sandbox returned outside the requested query.
        return [...remote.values()]
      },
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
      createSandbox: async (options) => {
        failedAttemptId = options.metadata.attemptId ?? ''
        // Simulate E2B creating a tagged sandbox but losing the create response.
        remote.set('failed-create', {
          sandboxId: 'failed-create',
          metadata: { ...options.metadata },
        })
        throw new Error('create response lost')
      },
    })

    await expect(
      runtime.start(startOptions({ sessionId: sid(72), workspaceId: wid(72) })),
    ).rejects.toThrow('create response lost')
    expect(failedAttemptId).not.toBe('')
    expect(listCalls[0]).toEqual({
      apiKey: 'e2b_test_key',
      metadata: { app: E2B_APP_TAG, attemptId: failedAttemptId },
    })
    expect(killed).toEqual(['failed-create'])
    expect(remote.has('failed-create')).toBe(false)
    expect(remote.has('newer-attempt')).toBe(true)
    expect(remote.has('old-a')).toBe(true)

    await runtime.reset()
    expect(listCalls.at(-1)).toEqual({
      apiKey: 'e2b_test_key',
      metadata: { app: E2B_APP_TAG },
    })
    expect(killed).toEqual(expect.arrayContaining(['old-a', 'old-b', 'newer-attempt']))
    expect(remote.has('old-a')).toBe(false)
    expect(remote.has('old-b')).toBe(false)
    expect(remote.has('newer-attempt')).toBe(false)
    expect(remote.has('unrelated')).toBe(true)
    expect(killed).not.toContain('unrelated')
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed same-session retry reclaims an orphan before creating a replacement', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    const killed: string[] = []
    const listCalls: Record<string, string>[] = []
    let listAttempt = 0
    let createCalls = 0
    let orphanAttemptId = ''
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      listSandboxes: async (_apiKey, metadata) => {
        listCalls.push(metadata)
        listAttempt += 1
        if (listAttempt === 1) throw new Error('list failed')
        return [...remote.values()].filter((item) =>
          Object.entries(metadata).every(
            ([key, value]) => item.metadata?.[key] === value,
          ),
        )
      },
      killSandboxById: async (_apiKey, sandboxId) => {
        killed.push(sandboxId)
        return remote.delete(sandboxId)
      },
      createSandbox: async (options) => {
        createCalls += 1
        if (createCalls === 1) {
          orphanAttemptId = options.metadata.attemptId ?? ''
          remote.set('orphan-1', {
            sandboxId: 'orphan-1',
            metadata: { ...options.metadata },
          })
          throw new Error('create response lost')
        }
        remote.set('fresh-1', {
          sandboxId: 'fresh-1',
          metadata: { ...options.metadata },
        })
        return new FakeManagedSandbox()
      },
    })
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      const options = startOptions({ sessionId: sid(73), workspaceId: wid(73) })
      await expect(runtime.start(options)).rejects.toThrow('create response lost')
      expect(remote.has('orphan-1')).toBe(true)
      expect(killed).toEqual([])
      const session = await runtime.start(options)
      expect(await session.stop()).toEqual({ ok: true })
    } finally {
      console.warn = originalWarn
    }
    expect(createCalls).toBe(2)
    expect(killed).toEqual(['orphan-1'])
    expect([...remote.keys()]).toEqual(['fresh-1'])
    expect(orphanAttemptId).not.toBe('')
    expect(listCalls).toEqual([
      { app: E2B_APP_TAG, attemptId: orphanAttemptId },
      { app: E2B_APP_TAG, attemptId: orphanAttemptId },
    ])
    expect(String(warnings[0]?.[0])).toContain('will retry before creating')
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed start does not create a duplicate when retry reclaim fails', async () => {
  const store = tempStore()
  try {
    const remote = new Map<string, ManagedSandboxSummary>()
    let createCalls = 0
    let listCalls = 0
    const runtime = new E2BSandboxRuntime({
      apiKey: 'e2b_test_key',
      workspacesDir: store,
      listSandboxes: async () => {
        listCalls += 1
        throw new Error('list failed')
      },
      killSandboxById: async () => {
        throw new Error('kill should not run')
      },
      createSandbox: async (options) => {
        createCalls += 1
        remote.set('orphan-2', {
          sandboxId: 'orphan-2',
          metadata: { ...options.metadata },
        })
        throw new Error('create response lost')
      },
    })
    const warnings: unknown[][] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args)
    }
    try {
      const options = startOptions({ sessionId: sid(74), workspaceId: wid(74) })
      await expect(runtime.start(options)).rejects.toThrow('create response lost')
      await expect(runtime.start(options)).rejects.toThrow('list failed')
    } finally {
      console.warn = originalWarn
    }
    expect(createCalls).toBe(1)
    expect(listCalls).toBe(2)
    expect([...remote.keys()]).toEqual(['orphan-2'])
    expect(String(warnings[0]?.[0])).toContain('will retry before creating')
  } finally {
    rmSync(store, { recursive: true, force: true })
  }
})

test('managed reset reports tagged sandboxes it could not reclaim', async () => {
  const runtime = new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    listSandboxes: async () => [
      { sandboxId: 'stuck', metadata: { app: E2B_APP_TAG } },
    ],
    killSandboxById: async () => {
      throw new Error('kill failed')
    },
  })
  await expect(runtime.reset()).rejects.toThrow(
    'Could not reclaim 1 E2B sandbox(es): stuck (kill failed)',
  )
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

type PreflightFakeOptions = {
  omitFiles?: boolean
  filesListError?: Error
  omitCommands?: boolean
  commandResult?: { exitCode?: number; stdout?: string }
  commandError?: Error
  failPtyCreate?: boolean
  ptyExitsEarly?: boolean
  setTimeoutError?: Error
  killError?: Error
}

function preflightFake(options: PreflightFakeOptions = {}) {
  const calls = {
    filesList: [] as { path: string; opts?: { user?: string } }[],
    commandRuns: [] as {
      cmd: string
      opts?: Parameters<ManagedSandboxCommands['run']>[1]
    }[],
    ptyCreates: [] as Parameters<ManagedSandbox['pty']['create']>[0][],
    ptyKills: [] as number[],
    setTimeoutCalls: [] as number[],
    kills: 0,
  }
  const files: ManagedSandboxFiles | undefined = options.omitFiles
    ? undefined
    : {
        list: async (path, opts) => {
          calls.filesList.push({ path, opts })
          if (options.filesListError) throw options.filesListError
          return []
        },
        read: async () => new Uint8Array(),
        write: async () => undefined,
        makeDir: async () => undefined,
        rename: async () => undefined,
        remove: async () => undefined,
      }
  const commands: ManagedSandboxCommands | undefined = options.omitCommands
    ? undefined
    : {
        run: async (cmd, opts) => {
          calls.commandRuns.push({ cmd, opts })
          if (options.commandError) throw options.commandError
          return options.commandResult ?? { exitCode: 0, stdout: '' }
        },
      }
  const sandbox: ManagedSandbox = {
    ...(files ? { files } : {}),
    ...(commands ? { commands } : {}),
    pty: {
      create: async (opts) => {
        calls.ptyCreates.push(opts)
        if (options.failPtyCreate) throw new Error('PTY start failed')
        return {
          pid: 91,
          wait: options.ptyExitsEarly
            ? () => Promise.resolve({ exitCode: 1 })
            : () => new Promise<{ exitCode?: number }>(() => {}),
        }
      },
      sendInput: async () => {},
      resize: async () => {},
      kill: async (pid) => {
        calls.ptyKills.push(pid)
        return true
      },
    },
    setTimeout: async (timeoutMs) => {
      calls.setTimeoutCalls.push(timeoutMs)
      if (options.setTimeoutError) throw options.setTimeoutError
    },
    kill: async () => {
      calls.kills += 1
      if (options.killError) throw options.killError
      return true
    },
  }
  return { sandbox, calls }
}

type PreflightFake = ReturnType<typeof preflightFake>

function preflightRuntime(
  fake: PreflightFake,
  options: Partial<E2BSandboxRuntimeOptions> = {},
): E2BSandboxRuntime {
  return new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    template: 'coding-template',
    createSandbox: async () => fake.sandbox,
    listSandboxes: async () => [],
    ...options,
  })
}

test('managed preflight checks the configured template and removes the probe sandbox', async () => {
  const fake = preflightFake()
  const created: ManagedSandboxCreateOptions[] = []
  const listed: Record<string, string>[] = []
  const runtime = preflightRuntime(fake, {
    listSandboxes: async (_apiKey, metadata) => {
      listed.push(metadata)
      return []
    },
    createSandbox: async (options) => {
      created.push(options)
      return fake.sandbox
    },
  })

  await runtime.preflight()

  expect(created).toHaveLength(1)
  const options = created[0]!
  expect(options).toMatchObject({
    apiKey: 'e2b_test_key',
    template: 'coding-template',
    timeoutMs: E2B_TEMPLATE_CHECK_TIMEOUT_MS,
    allowInternetAccess: false,
    network: { allowPublicTraffic: false },
    metadata: { app: E2B_APP_TAG, preflight: 'template-check' },
  })
  expect(options.metadata.attemptId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
  expect(options.idempotencyKey).toBe(
    `coding-terminal-template-check-${options.metadata.attemptId}`,
  )
  expect(fake.calls.filesList).toEqual([{ path: '/root', opts: { user: 'root' } }])
  expect(fake.calls.commandRuns).toHaveLength(1)
  const toolRun = fake.calls.commandRuns[0]!
  expect(toolRun.opts).toMatchObject({
    user: 'root',
    cwd: '/',
    shell: [TEMPLATE_CHECK_SHELLS[0], '-c'],
  })
  const testedShells = [...toolRun.cmd.matchAll(/^test -x (\S+) \|\|/gm)].map(
    (match) => match[1],
  )
  expect(testedShells).toEqual([...TEMPLATE_CHECK_SHELLS])
  const testedCommands = [
    ...toolRun.cmd.matchAll(/^for tool in ([^;]+); do$/gm),
  ].flatMap((match) => match[1]!.split(/\s+/))
  expect(testedCommands).toEqual([...TEMPLATE_CHECK_COMMANDS])
  expect(TEMPLATE_CHECK_REQUIRED_TOOLS).toEqual([
    ...TEMPLATE_CHECK_SHELLS,
    ...TEMPLATE_CHECK_COMMANDS,
  ])
  expect(fake.calls.ptyCreates).toHaveLength(1)
  expect(fake.calls.ptyCreates[0]).toMatchObject({
    cols: 80,
    rows: 24,
    cwd: '/root',
    user: 'root',
    timeoutMs: 0,
  })
  expect(fake.calls.ptyKills).toEqual([91])
  expect(fake.calls.setTimeoutCalls).toEqual([E2B_TEMPLATE_CHECK_TIMEOUT_MS])
  expect(fake.calls.kills).toBe(1)
  expect(listed).toEqual([])
})

test('managed preflight uses the default template when E2B_TEMPLATE is empty', async () => {
  const fake = preflightFake()
  const created: ManagedSandboxCreateOptions[] = []
  const runtime = preflightRuntime(fake, {
    template: '',
    createSandbox: async (options) => {
      created.push(options)
      return fake.sandbox
    },
  })
  await runtime.preflight()
  expect(created[0]?.template).toBeUndefined()
  expect(fake.calls.kills).toBe(1)
})

test('managed preflight does nothing without an E2B API key', async () => {
  let createCalls = 0
  const runtime = new E2BSandboxRuntime({
    apiKey: '',
    createSandbox: async () => {
      createCalls += 1
      throw new Error('preflight should not run')
    },
  })
  await runtime.preflight()
  expect(createCalls).toBe(0)
})

test('managed preflight reports a template that cannot start', async () => {
  const attempts: ManagedSandboxCreateOptions[] = []
  const listCalls: Record<string, string>[] = []
  const runtime = new E2BSandboxRuntime({
    apiKey: 'e2b_test_key',
    template: 'bad-template',
    listSandboxes: async (_apiKey, metadata) => {
      listCalls.push(metadata)
      return []
    },
    createSandbox: async (options) => {
      attempts.push(options)
      throw new Error('Template "bad-template" not found')
    },
  })
  await expect(runtime.preflight()).rejects.toThrow(
    'E2B template check failed for E2B_TEMPLATE "bad-template": Template "bad-template" not found',
  )
  expect(attempts).toHaveLength(1)
  expect(listCalls).toEqual([
    { app: E2B_APP_TAG, attemptId: attempts[0]!.metadata.attemptId },
  ])

  const defaultRuntime = preflightRuntime(preflightFake(), {
    template: '',
    createSandbox: async () => {
      throw new Error('default template failed')
    },
  })
  await expect(defaultRuntime.preflight()).rejects.toThrow(
    'E2B template check failed for the default template ("base"): default template failed',
  )
})

test('managed preflight rejects incomplete templates and damaged probes', async () => {
  const cases: {
    options: PreflightFakeOptions
    error: string
    noPty?: boolean
    ptyKilled?: boolean
  }[] = [
    {
      options: { omitFiles: true },
      error: 'the sandbox files API is not available',
    },
    {
      options: { filesListError: new Error('list failed') },
      error: 'checking /root through the files API failed: list failed',
    },
    {
      options: { omitCommands: true },
      error: 'the sandbox commands API is not available',
    },
    {
      options: {
        commandResult: { exitCode: 1, stdout: 'missing: /bin/bash chmod ln\n' },
      },
      error: 'missing required tools or files: /bin/bash chmod ln',
      noPty: true,
    },
    {
      options: { failPtyCreate: true },
      error: 'the root PTY could not start: PTY start failed',
    },
    {
      options: { ptyExitsEarly: true },
      error: 'the root PTY shell exited during the check',
      ptyKilled: true,
    },
    {
      options: { setTimeoutError: new Error('cannot extend') },
      error: 'setting the sandbox lifetime failed: cannot extend',
    },
  ]
  for (const item of cases) {
    const fake = preflightFake(item.options)
    await expect(preflightRuntime(fake).preflight()).rejects.toThrow(
      `E2B template check failed for E2B_TEMPLATE "coding-template": ${item.error}`,
    )
    expect(fake.calls.kills).toBe(1)
    if (item.noPty) expect(fake.calls.ptyCreates).toEqual([])
    if (item.ptyKilled) expect(fake.calls.ptyKills).toEqual([91])
  }
})

test('managed preflight falls back to attempt-scoped reclamation when probe kill fails', async () => {
  const fake = preflightFake({ killError: new Error('kill failed') })
  const listed: Record<string, string>[] = []
  const killedById: string[] = []
  const runtime = preflightRuntime(fake, {
    listSandboxes: async (_apiKey, metadata) => {
      listed.push(metadata)
      return [
        {
          sandboxId: 'probe-1',
          metadata: { app: E2B_APP_TAG, attemptId: metadata.attemptId },
        },
      ]
    },
    killSandboxById: async (_apiKey, sandboxId) => {
      killedById.push(sandboxId)
      return true
    },
  })
  await runtime.preflight()
  expect(fake.calls.kills).toBe(1)
  expect(listed).toHaveLength(1)
  expect(listed[0]).toMatchObject({ app: E2B_APP_TAG })
  expect(listed[0]?.attemptId).toMatch(/^[0-9a-f-]{36}$/)
  expect(killedById).toEqual(['probe-1'])
})

test('managed preflight times out a hung sandbox create and stops it late', async () => {
  const fake = preflightFake()
  let resolveCreate!: (sandbox: ManagedSandbox) => void
  const runtime = preflightRuntime(fake, {
    templateCheckTimeoutMs: 30,
    controlTimeoutMs: 30,
    createSandbox: () =>
      new Promise<ManagedSandbox>((resolve) => {
        resolveCreate = resolve
      }),
  })
  await expect(runtime.preflight()).rejects.toThrow(
    'E2B template check failed for E2B_TEMPLATE "coding-template": creating the probe sandbox timed out',
  )
  resolveCreate(fake.sandbox)
  await waitFor('late probe cleanup', () => fake.calls.kills === 1)
  expect(fake.calls.kills).toBe(1)
})

test('managed preflight fails when it cannot remove the probe sandbox', async () => {
  const cases = [
    {
      options: { killError: new Error('kill failed') },
      error: 'could not remove the check sandbox; the next server start will reclaim tagged sandboxes.',
    },
    {
      options: {
        commandResult: { exitCode: 1, stdout: 'missing: chmod\n' },
        killError: new Error('kill failed'),
      },
      error:
        'missing required tools or files: chmod. Also could not remove the check sandbox; the next server start will reclaim tagged sandboxes.',
    },
  ]
  for (const item of cases) {
    const fake = preflightFake(item.options)
    const runtime = preflightRuntime(fake, {
      listSandboxes: async () => {
        throw new Error('list failed')
      },
    })
    await expect(runtime.preflight()).rejects.toThrow(
      `E2B template check failed for E2B_TEMPLATE "coding-template": ${item.error}`,
    )
    expect(fake.calls.kills).toBe(1)
  }
})
