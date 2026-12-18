import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot, rootfsReady } from '../src/server/container'
import { pruneWorkspaces } from '../src/server/workspace'
import { withWorkspaceLock } from '../src/server/workspace-lock'
import type { ServerMessage } from '../src/shared/types'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  TEST_SIGN_IN_CODE,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(60_000)

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function settled(promise: Promise<unknown>): () => boolean {
  let done = false
  void promise.then(
    () => {
      done = true
    },
    () => {
      done = true
    },
  )
  return () => done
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

type ServerHandle = {
  base: string
  port: number
  proc: ReturnType<typeof Bun.spawn>
  tempRoot: string
  instancesDir: string
  workspacesDir: string
}

async function startServer(): Promise<ServerHandle> {
  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'races-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const server = { base, port, proc, tempRoot, instancesDir, workspacesDir }
  try {
    await waitFor(
      'server health',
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
  } catch (error) {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    rmSync(tempRoot, { recursive: true, force: true })
    throw error
  }
  return server
}

async function stopServer(server: ServerHandle): Promise<void> {
  try {
    server.proc.kill('SIGKILL')
  } catch {}
  await server.proc.exited
  rmSync(server.tempRoot, { recursive: true, force: true })
}

async function waitForZeroSessions(base: string): Promise<void> {
  await waitFor('session count to drop to zero', async () => {
    try {
      const response = await fetch(`${base}/api/health`)
      if (!response.ok) return false
      const data = (await response.json()) as { sessions: number }
      return data.sessions === 0
    } catch {
      return false
    }
  })
}

function requireRootfs(): void {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
}

function holdWorkspaceLock(workspaceId: string, store: string) {
  let releaseGate!: () => void
  let markStarted!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  const started = new Promise<void>((resolve) => {
    markStarted = resolve
  })
  const done = withWorkspaceLock(
    workspaceId,
    async () => {
      markStarted()
      await gate
    },
    store,
  )
  let released = false
  return {
    started,
    release() {
      if (released) return
      released = true
      releaseGate()
    },
    done,
  }
}

type TestSocket = {
  ws: WebSocket
  controls: ServerMessage[]
  output: () => string
  closed: Promise<{ code: number; reason: string }>
  sessionId: string
  token: string
  jar: CookieJar
  close: () => void
}

async function openSocket(
  server: ServerHandle,
  jar: CookieJar,
  waitReady: boolean,
): Promise<TestSocket> {
  const sessionResponse = await fetch(`${server.base}/api/session`, {
    headers: jar.size ? { Cookie: cookieHeader(jar) } : {},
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
    `ws://127.0.0.1:${server.port}/ws?token=${encodeURIComponent(token)}`,
    { headers: { Cookie: cookieHeader(jar) } },
  )
  ws.binaryType = 'arraybuffer'

  const controls: ServerMessage[] = []
  let raw = ''
  let resolveClosed!: (value: { code: number; reason: string }) => void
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

  const output = () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  if (waitReady) {
    await waitFor('ready message', () => controls.find((m) => m.type === 'ready'))
    await waitFor('shell prompt', () => output().includes('dev@box:'))
  }

  return {
    ws,
    controls,
    output,
    closed,
    sessionId,
    token,
    jar,
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
}

async function waitForEndedMessage(socket: TestSocket) {
  return waitFor(
    'ended message',
    () =>
      socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'ended' }> => m.type === 'ended',
      ),
  )
}

function authHeaders(socket: TestSocket): Record<string, string> {
  return {
    Cookie: cookieHeader(socket.jar),
    'X-Terminal-Token': socket.token,
  }
}

function uploadForm(
  server: ServerHandle,
  headers: Record<string, string>,
  name: string,
  data: string,
): Promise<Response> {
  const form = new FormData()
  form.append('files', new File([data], name))
  return fetch(`${server.base}/api/workspace/upload`, {
    method: 'POST',
    headers,
    body: form,
  })
}

function startGatedUpload(
  server: ServerHandle,
  headers: Record<string, string>,
  filename: string,
  data: string,
) {
  const boundary = `----gate${Math.random().toString(36).slice(2)}`
  const encoder = new TextEncoder()
  const head = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
  )
  const bytes = encoder.encode(data)
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(head)
      controller.enqueue(bytes.subarray(0, Math.min(4, bytes.length)))
      await gate
      controller.enqueue(bytes.subarray(4))
      controller.enqueue(tail)
      controller.close()
    },
  })
  const response = fetch(`${server.base}/api/workspace/upload`, {
    method: 'POST',
    headers: {
      ...headers,
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(head.length + bytes.length + tail.length),
    },
    body,
    duplex: 'half',
  } as RequestInit)
  return { response, release }
}

function savedHome(server: ServerHandle, email: string): string {
  return join(server.workspacesDir, workspaceIdForEmail(email), 'root')
}

test('HTTP sign-out, sign-in and session end cancel pending starts', async () => {
  requireRootfs()
  const server = await startServer()
  const locks: ReturnType<typeof holdWorkspaceLock>[] = []
  const sockets: TestSocket[] = []
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const startPending = async () => {
      const jar: CookieJar = new Map()
      expect((await signIn(server.base, jar)).status).toBe(200)
      const lock = holdWorkspaceLock(workspaceId, server.workspacesDir)
      locks.push(lock)
      await lock.started
      const socket = await openSocket(server, jar, false)
      sockets.push(socket)
      await waitFor('pending instance folder', () =>
        existsSync(join(server.instancesDir, socket.sessionId)),
      )
      return { jar, socket, held: lock }
    }
    const finishPending = async (
      socket: TestSocket,
      lock: ReturnType<typeof holdWorkspaceLock>,
      expectedMessage: string,
    ) => {
      expect(socket.controls.some((m) => m.type === 'ready')).toBe(false)
      const ended = await waitForEndedMessage(socket)
      expect(ended.message).toBe(expectedMessage)
      expect(await socket.closed).toEqual({ code: 1000, reason: 'stopped' })
      await waitFor('pending instance cleanup', () =>
        !existsSync(join(server.instancesDir, socket.sessionId)),
      )
      expect(readdirSync(join(server.workspacesDir, '.locks'))).toEqual([
        `${workspaceId}.lock`,
      ])
      await waitForZeroSessions(server.base)
      lock.release()
      await lock.done
      socket.close()
    }

    // Signing out cancels the pending start and returns before the start ends.
    const first = await startPending()
    const signOut = await fetch(`${server.base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(first.jar) },
    })
    expect(signOut.status).toBe(200)
    await signOut.arrayBuffer()
    await finishPending(
      first.socket,
      first.held,
      'You signed out. Start a new session after you sign in.',
    )

    // Ending the session cancels the pending start and returns at once.
    const second = await startPending()
    const end = await fetch(`${server.base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(second.jar) },
    })
    expect(end.status).toBe(200)
    await end.arrayBuffer()
    await finishPending(
      second.socket,
      second.held,
      'You ended this session. Start a new session to continue.',
    )

    // Signing in again cancels the old pending start before issuing a new cookie.
    const third = await startPending()
    const signInAgain = await fetch(`${server.base}/api/auth/sign-in`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader(third.jar),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: 'alice@example.test',
        code: TEST_SIGN_IN_CODE,
      }),
    })
    expect(signInAgain.status).toBe(200)
    absorbCookies(signInAgain, third.jar)
    await signInAgain.arrayBuffer()
    await finishPending(
      third.socket,
      third.held,
      'You signed in again. Start a new session to continue.',
    )
  } finally {
    for (const lock of locks) {
      lock.release()
      await lock.done.catch(() => {})
    }
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('HTTP reconnect cancels a pending start and replaces a live socket', async () => {
  requireRootfs()
  const server = await startServer()
  const sockets: TestSocket[] = []
  let held: ReturnType<typeof holdWorkspaceLock> | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)

    // A socket close while the start is pending cancels that start.
    held = holdWorkspaceLock(workspaceId, server.workspacesDir)
    await held.started
    const pendingSocket = await openSocket(server, jar, false)
    sockets.push(pendingSocket)
    await waitFor('pending instance folder', () =>
      existsSync(join(server.instancesDir, pendingSocket.sessionId)),
    )
    pendingSocket.close()
    await pendingSocket.closed

    // Cancellation aborts the lock wait, so a reconnect can start a new
    // pending session while the workspace lock is still held.
    await waitFor('pending instance cleanup while lock is held', () =>
      !existsSync(join(server.instancesDir, pendingSocket.sessionId)),
    )
    const live = await openSocket(server, jar, false)
    sockets.push(live)
    await waitFor('reconnected pending instance folder', () =>
      existsSync(join(server.instancesDir, live.sessionId)),
    )
    expect(live.controls.some((m) => m.type === 'ready')).toBe(false)

    held.release()
    await held.done
    held = null
    await waitFor('reconnected ready message', () =>
      live.controls.find((m) => m.type === 'ready'),
    )
    await waitFor('reconnected shell prompt', () =>
      live.output().includes('dev@box:'),
    )
    const tag = Math.random().toString(36).slice(2, 8)
    live.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag}; echo "LIVE-$T-$((3+4))"; echo "DONE-$T"\r`,
      }),
    )
    await waitFor('live command', () => live.output().includes(`DONE-${tag}`))
    expect(live.output()).toContain(`LIVE-${tag}-7`)

    // A newer connection for the same session replaces the old socket.
    const replacement = await openSocket(server, jar, false)
    sockets.push(replacement)
    await waitFor('replacement ready', () =>
      replacement.controls.find((m) => m.type === 'ready'),
    )
    expect(await live.closed).toEqual({
      code: 4001,
      reason: 'Replaced by a newer connection',
    })
    const tag2 = Math.random().toString(36).slice(2, 8)
    replacement.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag2}; echo "SAME-$T-$((5+6))"; echo "DONE-$T"\r`,
      }),
    )
    await waitFor('replacement command', () => replacement.output().includes(`DONE-${tag2}`))
    expect(replacement.output()).toContain(`SAME-${tag2}-11`)
    await sleep(100)
    const tag3 = Math.random().toString(36).slice(2, 8)
    replacement.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag3}; echo "STILL-$T-$((7+8))"; echo "DONE-$T"\r`,
      }),
    )
    await waitFor('replacement still live', () =>
      replacement.output().includes(`STILL-${tag3}-15`),
    )
    await waitFor('one live session', async () => {
      try {
        const response = await fetch(`${server.base}/api/health`)
        if (!response.ok) return false
        const data = (await response.json()) as { sessions: number }
        return data.sessions === 1
      } catch {
        return false
      }
    })
    replacement.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('replacement exit', () =>
      replacement.controls.find((m) => m.type === 'exit'),
    )
    await waitFor('instance folder removal', () =>
      !existsSync(join(server.instancesDir, live.sessionId)),
    )
  } finally {
    if (held) {
      held.release()
      await held.done.catch(() => {})
    }
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('HTTP cancelled pending start aborts its workspace lock wait and frees its slot promptly', async () => {
  requireRootfs()
  const server = await startServer()
  const sockets: TestSocket[] = []
  let held: ReturnType<typeof holdWorkspaceLock> | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const firstJar: CookieJar = new Map()
    expect((await signIn(server.base, firstJar)).status).toBe(200)
    held = holdWorkspaceLock(workspaceId, server.workspacesDir)
    await held.started
    const oldSocket = await openSocket(server, firstJar, false)
    sockets.push(oldSocket)
    await waitFor('old pending instance folder', () =>
      existsSync(join(server.instancesDir, oldSocket.sessionId)),
    )

    // Sign-out cancels the pending start and ends its socket at once.
    const signOut = await fetch(`${server.base}/api/auth/sign-out`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(firstJar) },
    })
    expect(signOut.status).toBe(200)
    await signOut.arrayBuffer()
    const ended = await waitForEndedMessage(oldSocket)
    expect(ended.message).toBe('You signed out. Start a new session after you sign in.')
    expect(await oldSocket.closed).toEqual({ code: 1000, reason: 'stopped' })

    // Cancellation aborts the lock wait, so the pending instance is removed
    // while another process still holds the workspace lock.
    await waitFor('old start cleanup while lock is held', () =>
      !existsSync(join(server.instancesDir, oldSocket.sessionId)),
    )
    expect(readdirSync(join(server.workspacesDir, '.locks'))).toEqual([
      `${workspaceId}.lock`,
    ])
    const nextJar: CookieJar = new Map()
    expect((await signIn(server.base, nextJar)).status).toBe(200)
    const nextSocket = await openSocket(server, nextJar, false)
    sockets.push(nextSocket)
    expect(nextSocket.sessionId).not.toBe(oldSocket.sessionId)
    await waitFor('new pending instance folder', () =>
      existsSync(join(server.instancesDir, nextSocket.sessionId)),
    )
    expect(nextSocket.controls.some((m) => m.type === 'ready')).toBe(false)

    // The new start waits for the released lock, then runs.
    held.release()
    await held.done
    held = null
    await waitFor('new ready message', () =>
      nextSocket.controls.find((m) => m.type === 'ready'),
    )
    await waitFor('new shell prompt', () => nextSocket.output().includes('dev@box:'))
    const tag = Math.random().toString(36).slice(2, 8)
    nextSocket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag}; echo "NEXT-$T-$((8+9))"; echo "DONE-$T"\r`,
      }),
    )
    await waitFor('new command', () => nextSocket.output().includes(`DONE-${tag}`))
    expect(nextSocket.output()).toContain(`NEXT-${tag}-17`)
    nextSocket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('new exit', () => nextSocket.controls.find((m) => m.type === 'exit'))
    await waitFor('new instance cleanup', () =>
      !existsSync(join(server.instancesDir, nextSocket.sessionId)),
    )
  } finally {
    if (held) {
      held.release()
      await held.done.catch(() => {})
    }
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('HTTP upload, download, usage, save and prune wait on workspace locks', async () => {
  requireRootfs()
  const server = await startServer()
  const sockets: TestSocket[] = []
  let releaseGated: (() => void) | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    // An old saved workspace would be removed by prune if prune did not wait.
    const savedDir = join(server.workspacesDir, workspaceId)
    mkdirSync(join(savedDir, 'root'), { recursive: true })
    writeFileSync(join(savedDir, 'root', 'old.txt'), 'old\n')
    writeFileSync(join(savedDir, 'size'), String(Buffer.byteLength('old\n')))
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    utimesSync(savedDir, old, old)

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const socket = await openSocket(server, jar, true)
    sockets.push(socket)
    const headers = () => authHeaders(socket)

    // Another process holds the workspace lock. Upload, download and usage wait.
    const held = holdWorkspaceLock(workspaceId, server.workspacesDir)
    await held.started
    const uploadPromise = uploadForm(
      server,
      headers(),
      'locked.txt',
      'from locked upload\n',
    )
    const downloadPromise = fetch(`${server.base}/api/workspace/download`, {
      headers: headers(),
    })
    const usagePromise = fetch(`${server.base}/api/workspace/usage`, {
      headers: headers(),
    })
    const uploadDone = settled(uploadPromise)
    const downloadDone = settled(downloadPromise)
    const usageDone = settled(usagePromise)
    try {
      await sleep(120)
      expect(uploadDone()).toBe(false)
      expect(downloadDone()).toBe(false)
      expect(usageDone()).toBe(false)
    } finally {
      held.release()
      await held.done
    }
    const uploadResponse = await uploadPromise
    expect(uploadResponse.status).toBe(200)
    await uploadResponse.arrayBuffer()
    const downloadResponse = await downloadPromise
    expect(downloadResponse.status).toBe(200)
    const zip = Buffer.from(await downloadResponse.arrayBuffer())
    // The waiting download may get the lock before the waiting upload.
    expect(zip.includes(Buffer.from('old.txt'))).toBe(true)
    const zipAfterUploadResponse = await fetch(`${server.base}/api/workspace/download`, {
      headers: headers(),
    })
    expect(zipAfterUploadResponse.status).toBe(200)
    const zipAfterUpload = Buffer.from(await zipAfterUploadResponse.arrayBuffer())
    expect(zipAfterUpload.includes(Buffer.from('locked.txt'))).toBe(true)
    expect(zipAfterUpload.includes(Buffer.from('old.txt'))).toBe(true)
    const usageResponse = await usagePromise
    expect(usageResponse.status).toBe(200)
    const usage = (await usageResponse.json()) as { ok: boolean; bytes: number }
    expect(usage.ok).toBe(true)
    expect(usage.bytes).toBeGreaterThanOrEqual(Buffer.byteLength('old.txt\n'))
    // The first usage request may run before the upload after the lock frees.
    const usageAfterUploadResponse = await fetch(`${server.base}/api/workspace/usage`, {
      headers: headers(),
    })
    expect(usageAfterUploadResponse.status).toBe(200)
    const usageAfterUpload = (await usageAfterUploadResponse.json()) as { bytes: number }
    expect(usageAfterUpload.bytes).toBeGreaterThanOrEqual(
      Buffer.byteLength('from locked upload\n'),
    )

    // An upload holds the lock in the server process. Save and prune both wait.
    const lockFile = join(server.workspacesDir, '.locks', `${workspaceId}.lock`)
    await waitFor('previous lock release', () => !existsSync(lockFile))
    const gated = startGatedUpload(
      server,
      headers(),
      'during-save.txt',
      'saved after upload\n',
    )
    releaseGated = gated.release
    await waitFor('server upload lock file', () => existsSync(lockFile))
    const prunePromise = pruneWorkspaces(server.workspacesDir)
    const pruneDone = settled(prunePromise)
    const endPromise = fetch(`${server.base}/api/session/end`, {
      method: 'POST',
      headers: headers(),
    })
    const endDone = settled(endPromise)
    try {
      await sleep(120)
      expect(pruneDone()).toBe(false)
      expect(endDone()).toBe(false)
      expect(existsSync(savedDir)).toBe(true)
    } finally {
      gated.release()
      releaseGated = null
    }
    const gatedResponse = await gated.response
    expect(gatedResponse.status).toBe(200)
    await gatedResponse.arrayBuffer()
    const endResponse = await endPromise
    expect(endResponse.status).toBe(200)
    await endResponse.arrayBuffer()
    await prunePromise
    await waitFor('instance folder removal', () =>
      !existsSync(join(server.instancesDir, socket.sessionId)),
    )
    await waitForZeroSessions(server.base)
    socket.close()

    const root = savedHome(server, 'alice@example.test')
    expect(readFileSync(join(root, 'old.txt'), 'utf8')).toBe('old\n')
    expect(readFileSync(join(root, 'locked.txt'), 'utf8')).toBe('from locked upload\n')
    expect(readFileSync(join(root, 'during-save.txt'), 'utf8')).toBe('saved after upload\n')
  } finally {
    releaseGated?.()
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('normal exit keeps the old workspace when copy-out fails', async () => {
  requireRootfs()
  const server = await startServer()
  let socket: TestSocket | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const savedRoot = join(server.workspacesDir, workspaceId, 'root')
    mkdirSync(savedRoot, { recursive: true })
    writeFileSync(join(savedRoot, 'keep.txt'), 'old\n')
    writeFileSync(join(server.workspacesDir, workspaceId, 'size'), String(Buffer.byteLength('old\n')))

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    socket = await openSocket(server, jar, true)
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: 'cd / && rm -rf /root && echo GONE-$((40+2))\r',
      }),
    )
    await waitFor('root removal', () => socket!.output().includes('GONE-42'), 5_000)

    socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    const exit = await waitFor(
      'exit message',
      () =>
        socket!.controls.find(
          (m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit',
        ),
    )
    expect(exit.code).toBe(0)
    expect(exit.workspaceError).toBe('Your files could not be saved.')
    expect(readFileSync(join(savedRoot, 'keep.txt'), 'utf8')).toBe('old\n')
    expect(readdirSync(savedRoot)).toEqual(['keep.txt'])
  } finally {
    socket?.close()
    await stopServer(server)
  }
})

test('normal shell exit waits for an upload before saving the workspace', async () => {
  requireRootfs()
  const server = await startServer()
  const sockets: TestSocket[] = []
  let releaseGated: (() => void) | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const socket = await openSocket(server, jar, true)
    sockets.push(socket)
    const gated = startGatedUpload(
      server,
      authHeaders(socket),
      'exit-upload.txt',
      'saved on shell exit\n',
    )
    releaseGated = gated.release
    const lockFile = join(server.workspacesDir, '.locks', `${workspaceId}.lock`)
    const instanceDir = join(server.instancesDir, socket.sessionId)
    await waitFor('upload lock file', () => existsSync(lockFile))
    await waitFor('upload guard', () => existsSync(join(instanceDir, 'upload-lock')))

    socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('exit marker', () => existsSync(join(instanceDir, 'exiting')), 5_000)
    await sleep(150)
    expect(socket.controls.find((m) => m.type === 'exit')).toBeUndefined()

    gated.release()
    releaseGated = null
    const response = await gated.response
    expect(response.status).toBe(200)
    await response.arrayBuffer()
    const exit = await waitFor(
      'exit message',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit',
        ),
      10_000,
    )
    expect(exit.code).toBe(0)
    await waitFor('saved upload', () =>
      existsSync(join(savedHome(server, 'alice@example.test'), 'exit-upload.txt')),
    )
    expect(readFileSync(join(savedHome(server, 'alice@example.test'), 'exit-upload.txt'), 'utf8')).toBe(
      'saved on shell exit\n',
    )
  } finally {
    releaseGated?.()
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('shutdown waits for an upload and saves the uploaded file', async () => {
  requireRootfs()
  const server = await startServer()
  const sockets: TestSocket[] = []
  let releaseGated: (() => void) | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const socket = await openSocket(server, jar, true)
    sockets.push(socket)
    const gated = startGatedUpload(
      server,
      authHeaders(socket),
      'shutdown-upload.txt',
      'saved on shutdown\n',
    )
    releaseGated = gated.release
    const lockFile = join(server.workspacesDir, '.locks', `${workspaceId}.lock`)
    await waitFor('upload lock file', () => existsSync(lockFile))

    const exitResult = server.proc.exited
    server.proc.kill('SIGTERM')
    const beforeRelease = await Promise.race([
      exitResult.then((code) => ({ kind: 'exited' as const, code })),
      sleep(150).then(() => ({ kind: 'running' as const })),
    ])
    expect(beforeRelease.kind).toBe('running')

    gated.release()
    releaseGated = null
    try {
      const response = await gated.response
      await response.arrayBuffer()
    } catch {}
    const result = await Promise.race([
      exitResult,
      sleep(5_000).then(() => 'timeout' as const),
    ])
    expect(result).toBe(0)
    socket.close()
    expect(existsSync(join(server.instancesDir, socket.sessionId))).toBe(false)
    const root = savedHome(server, 'alice@example.test')
    expect(readFileSync(join(root, 'shutdown-upload.txt'), 'utf8')).toBe(
      'saved on shutdown\n',
    )
  } finally {
    releaseGated?.()
    for (const socket of sockets) socket.close()
    await stopServer(server)
  }
})

test('shutdown cancels a pending start and aborts its workspace lock wait', async () => {
  requireRootfs()
  const server = await startServer()
  let held: ReturnType<typeof holdWorkspaceLock> | null = null
  let socket: TestSocket | null = null
  try {
    const workspaceId = workspaceIdForEmail('alice@example.test')
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    held = holdWorkspaceLock(workspaceId, server.workspacesDir)
    await held.started
    socket = await openSocket(server, jar, false)
    await waitFor('pending instance folder', () =>
      existsSync(join(server.instancesDir, socket!.sessionId)),
    )

    const exitResult = server.proc.exited
    const startedAt = Date.now()
    server.proc.kill('SIGTERM')
    const result = await Promise.race([
      exitResult,
      sleep(3_000).then(() => 'timeout' as const),
    ])
    expect(result).toBe(0)
    expect(Date.now() - startedAt).toBeLessThan(3_000)
    expect(existsSync(join(server.instancesDir, socket.sessionId))).toBe(false)
    expect(readdirSync(join(server.workspacesDir, '.locks'))).toEqual([
      `${workspaceId}.lock`,
    ])
  } finally {
    if (held) {
      held.release()
      await held.done.catch(() => {})
    }
    socket?.close()
    await stopServer(server)
  }
})
