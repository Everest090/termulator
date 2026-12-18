import { expect } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  type CookieJar,
} from './test-helpers'

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

export async function freePort(): Promise<number> {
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

export type TerminalSocket = {
  ws: WebSocket
  controls: ServerMessage[]
  output: () => string
  sessionId: string
  closed: Promise<{ code: number; reason: string }>
  close: () => void
}

export async function connectSocket(base: string, port: number, jar: CookieJar): Promise<TerminalSocket> {
  const sessionResponse = await fetch(`${base}/api/session`, {
    headers: { Cookie: cookieHeader(jar) },
  })
  expect(sessionResponse.status).toBe(200)
  absorbCookies(sessionResponse, jar)
  const sessionId = jar.get('ct_session')!
  const { token } = (await sessionResponse.json()) as { token: string }

  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket
  const ws = new BunWebSocket(
    `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`,
    { headers: { Cookie: cookieHeader(jar) } },
  )
  ws.binaryType = 'arraybuffer'

  const controls: ServerMessage[] = []
  let raw = ''
  let resolveClosed: (value: { code: number; reason: string }) => void = () => {}
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve
  })
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      controls.push(JSON.parse(event.data) as ServerMessage)
    } else if (event.data instanceof ArrayBuffer) {
      raw += new TextDecoder().decode(event.data)
    }
  }
  ws.onclose = (event) => resolveClosed({ code: event.code, reason: event.reason })
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('WebSocket connection failed'))
  })

  return {
    ws,
    controls,
    output: () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ''),
    sessionId,
    closed,
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
}

export async function waitForStart(
  socket: TerminalSocket,
): Promise<{ ok: true } | { ok: false; message: string }> {
  return waitFor(
    'session start result',
    () => {
      const error = socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'error' }> => m.type === 'error',
      )
      if (error) return { ok: false as const, message: error.message }
      if (socket.controls.some((m) => m.type === 'ready')) return { ok: true as const }
      return false
    },
    15_000,
  )
}

export type SharedServer = {
  base: string
  port: number
  proc: ReturnType<typeof Bun.spawn>
  instancesDir: string
}

export async function startSharedStoreServer(
  tempRoot: string,
  workspacesDir: string,
  name: string,
  servers: SharedServer[],
  envOverrides: Record<string, string> = {},
): Promise<SharedServer> {
  const port = await freePort()
  const instancesDir = join(tempRoot, `instances-${name}`)
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      ...envOverrides,
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await waitFor(
    `${name} server health`,
    async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        const data = (await response.json()) as {
          ok?: boolean
          containerImageReady?: boolean
        }
        return Boolean(data.ok && data.containerImageReady)
      } catch {
        return false
      }
    },
    10_000,
  )
  const server = { base, port, proc, instancesDir }
  servers.push(server)
  return server
}

export async function openLiveSession(
  server: SharedServer,
  jar: CookieJar,
  sockets: TerminalSocket[],
): Promise<TerminalSocket> {
  const socket = await connectSocket(server.base, server.port, jar)
  sockets.push(socket)
  const started = await waitForStart(socket)
  if (!started.ok) throw new Error(`Session did not start: ${started.message}`)
  await waitFor('shell prompt', () => socket.output().includes('dev@box:'), 15_000)
  return socket
}

export async function openAliceSession(
  server: SharedServer,
  sockets: TerminalSocket[],
): Promise<TerminalSocket> {
  const jar: CookieJar = new Map()
  expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
  return openLiveSession(server, jar, sockets)
}

export async function waitForGenericExit(
  socket: TerminalSocket,
  label: string,
  exitCode: number,
): Promise<void> {
  const exit = await waitFor(
    `${label} generic exit`,
    () =>
      socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit',
      ),
    15_000,
  )
  expect(exit).toEqual({ type: 'exit', code: exitCode })
  expect(socket.controls.find((m) => m.type === 'ended')).toBeUndefined()
  expect(await socket.closed).toEqual({ code: 1000, reason: 'exit' })
}

export function readSessionAuditEvents(auditLog: string, sessionId: string) {
  return readFileSync(auditLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.sessionId === sessionId)
}

export const FILL_DISK = `i=1; while [ $i -le 30 ]; do dd if=/dev/zero of=/tmp/diskfill$i bs=1M count=9 2>/dev/null || break; i=$((i+1)); done`
export const FILL_MEMORY_AND_ALLOCATE = `i=1; while [ $i -le 12 ]; do dd if=/dev/zero of=/tmp/memfill$i bs=1M count=9 2>/dev/null; i=$((i+1)); done; exec python3 -c 'import time; x=bytearray(430*1024*1024); x[::4096]=b"X"*((len(x)+4095)//4096); time.sleep(30)'`

export function makeFakeCgroupDir(tempRoot: string): string {
  const dir = join(tempRoot, 'cgroup')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cgroup.controllers'), 'cpu memory\n')
  writeFileSync(join(dir, 'cgroup.subtree_control'), '\n')
  return dir
}
