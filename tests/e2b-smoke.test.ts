import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  E2BSandboxRuntime,
  type ManagedSandbox,
  type ManagedSandboxCreateOptions,
  type ManagedSandboxFactory,
} from '../src/server/e2b-runtime'
import type { ContainerSession } from '../src/server/runtime'

const smokeRequested = process.env.E2B_SMOKE === '1'
const DEFAULT_MAIN_TIMEOUT_MS = 120_000
const DEFAULT_CRASH_TIMEOUT_MS = 60_000
const MIN_TIMEOUT_MS = 10_000
const API_REQUEST_TIMEOUT_MS = 15_000

function envMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < MIN_TIMEOUT_MS) {
    throw new Error(`${name} must be a number of milliseconds, at least ${MIN_TIMEOUT_MS}.`)
  }
  return Math.ceil(parsed)
}

const mainTimeoutMs = smokeRequested
  ? envMs('E2B_SMOKE_SANDBOX_TIMEOUT_MS', DEFAULT_MAIN_TIMEOUT_MS)
  : DEFAULT_MAIN_TIMEOUT_MS
const crashTimeoutMs = smokeRequested
  ? envMs('E2B_SMOKE_CRASH_TIMEOUT_MS', DEFAULT_CRASH_TIMEOUT_MS)
  : DEFAULT_CRASH_TIMEOUT_MS
const crashCleanupTimeoutMs = crashTimeoutMs + 60_000
setDefaultTimeout(
  Math.max(
    240_000,
    mainTimeoutMs * 2 + crashTimeoutMs + crashCleanupTimeoutMs + API_REQUEST_TIMEOUT_MS * 2,
  ),
)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(500)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

type SandboxCallOpts = { requestTimeoutMs?: number }

type SmokeSandbox = Omit<ManagedSandbox, 'kill'> & {
  getInfo(opts?: SandboxCallOpts): Promise<{ state?: unknown }>
  kill(opts?: SandboxCallOpts): Promise<boolean>
}

function isSandboxGoneError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, statusCode } = error as { name?: unknown; statusCode?: unknown }
  return (
    name === 'SandboxNotFoundError' ||
    name === 'SandboxNotRunningError' ||
    name === 'NotFoundError' ||
    statusCode === 404
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type TerminalContext = {
  session: ContainerSession
  output: () => string
}

function uploadRequest(name: string, text: string): Request {
  const form = new FormData()
  form.append('files', new File([text], name))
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

test.skipIf(!smokeRequested)(
  'real E2B managed runtime has no network, upload/download, restore and crash cleanup',
  async () => {
    const apiKey = process.env.E2B_API_KEY?.trim()
    if (!apiKey) throw new Error('E2B_API_KEY is required when E2B_SMOKE=1')
    const template = process.env.E2B_TEMPLATE?.trim() || undefined
    const hostPython = Bun.spawnSync(['python3', '--version'])
    expect(hostPython.exitCode).toBe(0)

    const store = mkdtempSync(join(tmpdir(), 'e2b-smoke-'))
    const zipTemp = mkdtempSync(join(tmpdir(), 'e2b-smoke-zip-'))
    const workspaceId = crypto.randomUUID()
    const runId = Math.random().toString(36).slice(2, 10)
    const created: { sessionId: string; sandbox: SmokeSandbox }[] = []
    const seenOptions: ManagedSandboxCreateOptions[] = []

    const createSandbox: ManagedSandboxFactory = async (options) => {
      const { Sandbox } = await import('e2b')
      const { template: templateName, ...createOptions } = options
      const sandbox = templateName
        ? await Sandbox.create(templateName, createOptions)
        : await Sandbox.create(createOptions)
      seenOptions.push(options)
      created.push({
        sessionId: options.metadata.sessionId,
        sandbox: sandbox as unknown as SmokeSandbox,
      })
      return sandbox as unknown as ManagedSandbox
    }

    const runtime = new E2BSandboxRuntime({
      apiKey,
      template,
      workspacesDir: store,
      createSandbox,
    })
    expect(runtime.ready()).toBe(true)

    const decoder = new TextDecoder()
    const openSession = async (sessionId: string, timeoutMs: number) => {
      let output = ''
      const session = await runtime.start({
        sessionId,
        workspaceId,
        cols: 120,
        rows: 40,
        timeoutMs,
        onData: (data) => {
          output += decoder.decode(data, { stream: true })
        },
        onExit: () => {},
      })
      return { session, output: () => output }
    }

    const runCommand = async (
      context: TerminalContext,
      body: string,
      timeoutMs = 30_000,
    ) => {
      const tag = Math.random().toString(36).slice(2, 8)
      const start = context.output().length
      const outputSince = () => context.output().slice(start)
      context.session.write(`T=${tag}; ${body}; echo "SMOKE-$T-DONE"\r`)
      await waitFor(
        `terminal command ${tag}`,
        () => outputSince().includes(`SMOKE-${tag}-DONE`),
        timeoutMs,
      )
      return { tag, output: outputSince() }
    }

    let didFail = false
    try {
      const firstSessionId = crypto.randomUUID()
      const first = await openSession(firstSessionId, mainTimeoutMs)
      expect(first.session.workspace).toBeDefined()
      expect(seenOptions[0]).toMatchObject({
        apiKey,
        allowInternetAccess: false,
        network: { allowPublicTraffic: false },
        metadata: {
          app: 'coding-terminal',
          sessionId: firstSessionId,
          workspaceId,
        },
      })

      // No network: outbound connections must fail inside the sandbox.
      const network = await runCommand(
        first,
        `if command -v python3 >/dev/null 2>&1; then python3 -c 'import socket; socket.create_connection(("1.1.1.1", 80), 3)' >/dev/null 2>&1 && echo "NET-$T-OPEN" || echo "NET-$T-BLOCKED"; elif command -v curl >/dev/null 2>&1; then curl -sS --max-time 3 http://1.1.1.1 >/dev/null 2>&1 && echo "NET-$T-OPEN" || echo "NET-$T-BLOCKED"; elif command -v wget >/dev/null 2>&1; then wget -T 3 -q -O /dev/null http://1.1.1.1 >/dev/null 2>&1 && echo "NET-$T-OPEN" || echo "NET-$T-BLOCKED"; else echo "NET-$T-NO-TOOL"; fi`,
      )
      expect(network.output).toContain(`NET-${network.tag}-BLOCKED`)
      expect(network.output).not.toContain(`NET-${network.tag}-OPEN`)

      // Upload and download files through the managed workspace API.
      const uploadedText = `smoke upload ${runId}\n`
      const uploaded = await first.session.workspace!.upload(
        uploadRequest('smoke-upload.txt', uploadedText),
      )
      expect(uploaded).toEqual({
        ok: true,
        files: ['smoke-upload.txt'],
        bytes: uploadedText.length,
      })
      const visible = await runCommand(
        first,
        'cat /root/smoke-upload.txt',
      )
      expect(visible.output).toContain(uploadedText.trim())

      const zip = await first.session.workspace!.zip()
      expect(zip.ok).toBe(true)
      if (zip.ok) {
        const entries = zipEntries(zip.data, join(zipTemp, 'live.zip'))
        expect(entries.names).toContain('smoke-upload.txt')
        expect(entries.texts['smoke-upload.txt']).toBe(uploadedText)
      }

      const noteText = `smoke note ${runId}`
      await runCommand(first, `echo "${noteText}" > /root/smoke-note.txt`)
      const visibleNote = await runCommand(first, 'cat /root/smoke-note.txt')
      expect(visibleNote.output).toContain(noteText)

      // Workspace save and restore across two managed sandboxes.
      expect(await first.session.stop()).toEqual({ ok: true })
      const saved = runtime.savedHomeDir(workspaceId)
      expect(saved).not.toBeNull()
      expect(readFileSync(join(saved!, 'smoke-upload.txt'), 'utf8')).toBe(uploadedText)
      expect(readFileSync(join(saved!, 'smoke-note.txt'), 'utf8')).toBe(`${noteText}\n`)

      const second = await openSession(crypto.randomUUID(), mainTimeoutMs)
      const restored = await runCommand(
        second,
        'cat /root/smoke-upload.txt /root/smoke-note.txt',
      )
      expect(restored.output).toContain(uploadedText.trim())
      expect(restored.output).toContain(noteText)
      expect(await second.session.stop()).toEqual({ ok: true })

      // Crash cleanup: abandon a live sandbox without calling stop(). The
      // managed sandbox ends at its short timeout, and the last saved snapshot
      // stays unchanged. A new runtime startup reset() must not lose it.
      const crashSessionId = crypto.randomUUID()
      const crash = await openSession(crashSessionId, crashTimeoutMs)
      await runCommand(crash, "echo 'unsaved crash file' > /root/crash-only.txt", 20_000)
      const crashVisible = await runCommand(crash, 'cat /root/crash-only.txt', 20_000)
      expect(crashVisible.output).toContain('unsaved crash file')
      const crashSandbox = created.find((item) => item.sessionId === crashSessionId)!.sandbox

      const restarted = new E2BSandboxRuntime({
        apiKey,
        template,
        workspacesDir: store,
        createSandbox,
      })
      await restarted.reset()
      expect(restarted.savedHomeDir(workspaceId)).toBe(saved)
      expect(existsSync(join(saved!, 'crash-only.txt'))).toBe(false)

      const cleaned = await waitFor(
        'crashed E2B sandbox timeout cleanup',
        async () => {
          try {
            const info = await crashSandbox.getInfo({
              requestTimeoutMs: API_REQUEST_TIMEOUT_MS,
            })
            return (
              typeof info?.state === 'string' &&
              info.state !== 'running' &&
              info.state !== 'paused'
            )
          } catch (error) {
            return isSandboxGoneError(error)
          }
        },
        crashCleanupTimeoutMs,
      )
      expect(cleaned).toBe(true)
      expect(existsSync(join(saved!, 'smoke-upload.txt'))).toBe(true)
      expect(existsSync(join(saved!, 'smoke-note.txt'))).toBe(true)
      expect(existsSync(join(saved!, 'crash-only.txt'))).toBe(false)
    } catch (error) {
      didFail = true
      throw error
    } finally {
      const cleanup = await Promise.allSettled(
        created.map((item) =>
          item.sandbox.kill({ requestTimeoutMs: API_REQUEST_TIMEOUT_MS }),
        ),
      )
      rmSync(store, { recursive: true, force: true })
      rmSync(zipTemp, { recursive: true, force: true })
      const rejected = cleanup.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (rejected.length > 0) {
        const message = `Could not clean up ${rejected.length} E2B sandbox(es): ${rejected
          .map((result) => errorMessage(result.reason))
          .join('; ')}`
        if (didFail) console.error(message)
        else throw new Error(message)
      }
    }
  },
)
