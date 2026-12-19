import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import { MAX_REQUESTS_PER_USER } from '../src/server/limits'
import type { ServerMessage } from '../src/shared/types'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  type CookieJar,
} from './test-helpers'
import {
  connectSocket,
  freePort,
  openLiveSession,
  startSharedStoreServer,
  waitFor,
  waitForStart,
  type SharedServer,
  type TerminalSocket,
} from './e2e-helpers'

setDefaultTimeout(60_000)

test('a terminal session runs a command in a hidden container and is removed on exit', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  // A separate instances folder lets the check run next to a live dev server.
  const instancesDir = mkdtempSync(join(projectRoot, '.runtime', 'e2e-'))
  const base = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_MAX_SESSIONS: '',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: join(instancesDir, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  let ws: WebSocket | undefined
  try {
    const health = await waitFor(
      'server health',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          return (await response.json()) as {
            ok: boolean
            containerImageReady: boolean
            maxSessions: number
          }
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(health.ok).toBe(true)
    expect(health.containerImageReady).toBe(true)
    expect(health.maxSessions).toBe(10)

    // The API requires sign-in.
    expect((await fetch(`${base}/api/session`)).status).toBe(401)

    // Sign in, then start a session. The server sets cookies and returns a token.
    const jar: CookieJar = new Map()
    expect((await signIn(base, jar)).status).toBe(200)
    const sessionResponse = await fetch(`${base}/api/session`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(sessionResponse.status).toBe(200)
    absorbCookies(sessionResponse, jar)
    const cookie = cookieHeader(jar)
    const sessionId = jar.get('ct_session')!
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/)
    const { token } = (await sessionResponse.json()) as { token: string }

    // Bun adds a headers option to the browser WebSocket constructor.
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket
    ws = new BunWebSocket(
      `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Cookie: cookie } },
    )
    ws.binaryType = 'arraybuffer'
    let output = ''
    const controls: ServerMessage[] = []
    ws.onmessage = (event) => {
      if (typeof event.data === 'string') {
        controls.push(JSON.parse(event.data) as ServerMessage)
      } else if (event.data instanceof ArrayBuffer) {
        output += new TextDecoder().decode(event.data)
      }
    }
    await new Promise<void>((resolve, reject) => {
      ws!.onopen = () => resolve()
      ws!.onerror = () => reject(new Error('WebSocket connection failed'))
    })

    await waitFor('ready message', () => controls.find((m) => m.type === 'ready'))
    await waitFor('shell prompt', () => output.includes('dev@box:'))

    const instanceDir = join(instancesDir, sessionId)
    await waitFor('instance folder', () => existsSync(instanceDir))
    const launcherPid = Number(readFileSync(join(instanceDir, 'pid'), 'utf8'))
    expect(Number.isInteger(launcherPid)).toBe(true)
    const launcherAlive = () => {
      try {
        process.kill(launcherPid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(launcherAlive()).toBe(true)

    // Run one script inside the container and print a result for each check.
    const tag = Math.random().toString(36).slice(2, 8)
    const quotedRoot = `'${projectRoot.replace(/'/g, `'\\''`)}'`
    const hostPid = serverProc.pid
    const command = [
      `T=${tag}`,
      'echo SUM-$T-$((6*7))',
      `test -e ${quotedRoot} && echo HID-$T-Y || echo HID-$T-N`,
      `test -e /proc/1/root${quotedRoot} && echo ROOT-$T-Y || echo ROOT-$T-N`,
      `test -d /proc/${hostPid} && echo PID-$T-Y || echo PID-$T-N`,
      'echo ND-$T-BEGIN',
      'cat /proc/net/dev',
      'echo ND-$T-END',
      'wget -T 2 -q -O /dev/null http://1.1.1.1 && echo NET-$T-OPEN || echo NET-$T-BLOCKED',
      'echo DONE-$T',
    ].join('; ')
    ws.send(JSON.stringify({ type: 'input', data: `${command}\r` }))
    await waitFor('command results', () => output.includes(`DONE-${tag}`), 10_000)

    const plain = output.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    // The command works.
    expect(plain).toContain(`SUM-${tag}-42`)
    // Host files and the host server process are not visible, even through
    // /proc/1/root from inside the container.
    expect(plain).toContain(`HID-${tag}-N`)
    expect(plain).toContain(`ROOT-${tag}-N`)
    expect(plain).toContain(`PID-${tag}-N`)
    expect(plain).not.toContain(`HID-${tag}-Y`)
    expect(plain).not.toContain(`ROOT-${tag}-Y`)
    expect(plain).not.toContain(`PID-${tag}-Y`)
    // External network access is blocked.
    expect(plain).toContain(`NET-${tag}-BLOCKED`)
    expect(plain).not.toContain(`NET-${tag}-OPEN`)
    // Only the loopback interface exists.
    const begin = plain.indexOf(`ND-${tag}-BEGIN`)
    const end = plain.indexOf(`ND-${tag}-END`)
    expect(begin).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(begin)
    const interfaces = plain
      .slice(begin, end)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes(':'))
      .map((line) => line.split(':')[0].trim())
    expect(interfaces).toEqual(['lo'])

    // Exit the shell and check that everything is cleaned up.
    ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    const exitMessage = await waitFor('exit message', () =>
      controls.find((m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit'),
    )
    expect(exitMessage.code).toBe(0)

    await waitFor('instance folder removal', () => !existsSync(instanceDir))
    await waitFor('container launcher stop', () => !launcherAlive())
    const after = await waitFor('session count to drop to zero', async () => {
      const response = await fetch(`${base}/api/health`)
      const data = (await response.json()) as { sessions: number }
      return data.sessions === 0 ? data : false
    })
    expect(after.sessions).toBe(0)
  } finally {
    try {
      ws?.close()
    } catch {}
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(instancesDir, { recursive: true, force: true })
  }
})

test('a reconnecting browser receives output produced while it was disconnected', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-reconnect-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'reconnect', servers)
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const first = await openLiveSession(server, jar, sockets)
    const tag = Math.random().toString(36).slice(2, 8)

    // Start a command whose output arrives after the browser socket closes.
    first.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag}; sleep 1; echo MISSED-$T; echo DONE-$T\r`,
      }),
    )
    await waitFor('command echo', () => first.output().includes('sleep 1'))
    first.close()
    await first.closed
    await new Promise((resolve) => setTimeout(resolve, 1600))

    const second = await connectSocket(server.base, server.port, jar)
    sockets.push(second)
    const started = await waitForStart(second)
    expect(started.ok).toBe(true)
    expect(second.sessionId).toBe(first.sessionId)
    await waitFor('replayed output', () => second.output().includes(`DONE-${tag}`), 10_000)
    expect(second.output()).toContain(`MISSED-${tag}`)
    expect(first.output()).not.toContain(`MISSED-${tag}`)

    second.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('exit', () => second.controls.find((m) => m.type === 'exit'), 15_000)
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('per-user and per-IP limits block extra live sessions and release them when sessions end', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-limits-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_ALLOWED_EMAILS: 'alice@example.test,bob@example.test,carol@example.test',
      TERMINAL_MAX_SESSIONS: '3',
      TRUST_PROXY: '0',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const sockets = new Set<TerminalSocket>()
  const jars: CookieJar[] = []
  try {
    const health = await waitFor(
      'server health',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          const data = (await response.json()) as {
            ok: boolean
            containerImageReady: boolean
            sessions: number
            maxSessions: number
            maxSessionsPerUser: number
            maxSessionsPerIp: number
          }
          return data.ok && data.containerImageReady ? data : false
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(health.maxSessions).toBe(3)
    expect(health.maxSessionsPerUser).toBe(1)
    expect(health.maxSessionsPerIp).toBe(2)

    const connect = async (jar: CookieJar) => {
      const socket = await connectSocket(base, port, jar)
      sockets.add(socket)
      return socket
    }
    const openLive = async (jar: CookieJar) => {
      const socket = await connect(jar)
      const started = await waitForStart(socket)
      if (!started.ok) throw new Error(`Session did not start: ${started.message}`)
      await waitFor('shell prompt', () => socket.output().includes('dev@box:'), 10_000)
      return { jar, socket }
    }
    const start = async (email: string) => {
      const jar: CookieJar = new Map()
      jars.push(jar)
      expect((await signIn(base, jar, email)).status).toBe(200)
      return openLive(jar)
    }
    const expectBlocked = async (jar: CookieJar, text: string) => {
      const socket = await connect(jar)
      const started = await waitForStart(socket)
      if (started.ok) throw new Error('Expected the extra session to be blocked')
      expect(started.message).toContain(text)
      const closed = await socket.closed
      expect(closed.code).toBe(1013)
      expect(existsSync(join(instancesDir, socket.sessionId))).toBe(false)
      return socket
    }
    const sessionCount = async () => {
      const response = await fetch(`${base}/api/health`)
      expect(response.status).toBe(200)
      return ((await response.json()) as { sessions: number }).sessions
    }
    const waitForSessions = async (count: number) => {
      await waitFor(`session count ${count}`, async () => (await sessionCount()) === count, 15_000)
    }
    const exitShell = async (socket: TerminalSocket) => {
      socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
      const exit = await waitFor('exit message', () =>
        socket.controls.find((m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit'),
      )
      expect(exit.code).toBe(0)
      await waitFor('instance folder removal', () => !existsSync(join(instancesDir, socket.sessionId)))
      socket.close()
    }

    // One account has one live session. A second browser for the same account is blocked.
    const alice1 = await start('alice@example.test')
    await waitForSessions(1)
    expect(existsSync(join(instancesDir, alice1.socket.sessionId))).toBe(true)
    const aliceSecondJar: CookieJar = new Map()
    jars.push(aliceSecondJar)
    expect((await signIn(base, aliceSecondJar, 'alice@example.test')).status).toBe(200)
    await expectBlocked(aliceSecondJar, 'already has a live session')
    await waitForSessions(1)

    // When the first session ends, the same account can start a new one.
    await exitShell(alice1.socket)
    await waitForSessions(0)
    const alice2 = await start('alice@example.test')
    await waitForSessions(1)

    // Two live sessions from one IP address use the IP limit.
    const bob1 = await start('bob@example.test')
    await waitForSessions(2)
    const carolJar: CookieJar = new Map()
    jars.push(carolJar)
    expect((await signIn(base, carolJar, 'carol@example.test')).status).toBe(200)
    await expectBlocked(carolJar, 'network address')
    await waitForSessions(2)

    // Ending one session frees the IP slot for the blocked account.
    await exitShell(bob1.socket)
    await waitForSessions(1)
    const carol1 = await openLive(carolJar)
    await waitForSessions(2)

    // The end-session route frees the per-user slot while another account stays live.
    const oldAliceSession = alice2.jar.get('ct_session')
    const endResponse = await fetch(`${base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(alice2.jar) },
    })
    expect(endResponse.status).toBe(200)
    absorbCookies(endResponse, alice2.jar)
    expect(alice2.jar.get('ct_session')).not.toBe(oldAliceSession)
    await waitFor('alice instance folder removal', () =>
      !existsSync(join(instancesDir, alice2.socket.sessionId)),
    )
    await waitForSessions(1)
    alice2.socket.close()

    await exitShell(carol1.socket)
    await waitForSessions(0)
  } finally {
    for (const socket of sockets) socket.close()
    for (const jar of jars) {
      try {
        await fetch(`${base}/api/session/end`, {
          method: 'POST',
          headers: { Cookie: cookieHeader(jar) },
        })
      } catch {}
    }
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('two servers share live session limits and rate limits', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-shared-limits-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const first = await startSharedStoreServer(tempRoot, workspacesDir, 'first', servers)
    const second = await startSharedStoreServer(tempRoot, workspacesDir, 'second', servers)

    const aliceJar: CookieJar = new Map()
    expect((await signIn(first.base, aliceJar, 'alice@example.test')).status).toBe(200)
    const firstSession = await openLiveSession(first, aliceJar, sockets)

    // The same account cannot start a second live session on the other server.
    const rejected = await connectSocket(second.base, second.port, aliceJar)
    sockets.push(rejected)
    const rejectedStart = await waitForStart(rejected)
    expect(rejectedStart.ok).toBe(false)
    if (!rejectedStart.ok) expect(rejectedStart.message).toContain('already has a live session')

    firstSession.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('first exit', () => firstSession.controls.find((m) => m.type === 'exit'), 15_000)
    const onSecond = await openLiveSession(second, aliceJar, sockets)
    onSecond.close()

    // API request limits are shared by both servers.
    const bobJar: CookieJar = new Map()
    expect((await signIn(first.base, bobJar, 'bob@example.test')).status).toBe(200)
    for (let i = 0; i < MAX_REQUESTS_PER_USER; i++) {
      const server = i % 2 === 0 ? first : second
      const response = await fetch(`${server.base}/api/session`, {
        headers: { Cookie: cookieHeader(bobJar) },
      })
      expect(response.status).toBe(200)
      await response.arrayBuffer()
    }
    const limited = await fetch(`${second.base}/api/session`, {
      headers: { Cookie: cookieHeader(bobJar) },
    })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).toBeTruthy()
    await limited.arrayBuffer()

    // Sign-in failure limits are shared by both servers.
    for (let i = 0; i < 3; i++) {
      const failed = await signIn(first.base, new Map(), 'bob@example.test', `wrong-a-${i}`)
      expect(failed.status).toBe(401)
      await failed.arrayBuffer()
    }
    for (let i = 0; i < 2; i++) {
      const failed = await signIn(second.base, new Map(), 'bob@example.test', `wrong-b-${i}`)
      expect(failed.status).toBe(401)
      await failed.arrayBuffer()
    }
    const blocked = await signIn(second.base, new Map(), 'bob@example.test')
    expect(blocked.status).toBe(429)
    await blocked.arrayBuffer()
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('two servers share the global live session limit', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-shared-capacity-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const first = await startSharedStoreServer(tempRoot, workspacesDir, 'first', servers, {
      TERMINAL_MAX_SESSIONS: '1',
    })
    const second = await startSharedStoreServer(tempRoot, workspacesDir, 'second', servers, {
      TERMINAL_MAX_SESSIONS: '1',
    })

    const aliceJar: CookieJar = new Map()
    expect((await signIn(first.base, aliceJar, 'alice@example.test')).status).toBe(200)
    const firstSession = await openLiveSession(first, aliceJar, sockets)

    const bobJar: CookieJar = new Map()
    expect((await signIn(second.base, bobJar, 'bob@example.test')).status).toBe(200)
    const rejected = await connectSocket(second.base, second.port, bobJar)
    sockets.push(rejected)
    const rejectedStart = await waitForStart(rejected)
    expect(rejectedStart.ok).toBe(false)
    if (!rejectedStart.ok) expect(rejectedStart.message).toContain('All terminal slots are busy')

    firstSession.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('first exit', () => firstSession.controls.find((m) => m.type === 'exit'), 15_000)
    const onSecond = await openLiveSession(second, bobJar, sockets)
    onSecond.close()
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('session stop still removes the local sandbox when the workspace lock is unavailable', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-stop-lock-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'stop-lock', servers)
    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await openLiveSession(server, jar, sockets)
    const instanceDir = join(server.instancesDir, socket.sessionId)
    await waitFor('instance folder', () => existsSync(instanceDir))
    const launcherPid = Number(readFileSync(join(instanceDir, 'pid'), 'utf8'))
    expect(launcherPid).toBeGreaterThan(1)
    const launcherAlive = () => {
      try {
        process.kill(launcherPid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(launcherAlive()).toBe(true)

    // Make the workspace store unusable so creating the stop lock fails.
    rmSync(workspacesDir, { recursive: true, force: true })
    writeFileSync(workspacesDir, 'not a directory')
    socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    const exit = await waitFor(
      'exit with a save failure',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit',
        ),
      15_000,
    )
    expect(exit).toEqual({
      type: 'exit',
      code: 0,
      workspaceError: 'Your files could not be saved.',
    })
    await waitFor('instance folder removal', () => !existsSync(instanceDir), 10_000)
    await waitFor('launcher exit', () => !launcherAlive(), 10_000)
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
