import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import {
  SANDBOX_MAX_DISK_BYTES,
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MAX_PROCESSES,
} from '../src/server/sandbox-limits'
import type { ServerMessage } from '../src/shared/types'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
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
    await sleep(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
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

type TerminalSocket = {
  ws: WebSocket
  controls: ServerMessage[]
  output: () => string
  sessionId: string
  closed: Promise<{ code: number; reason: string }>
  close: () => void
}

async function connectSocket(base: string, port: number, jar: CookieJar): Promise<TerminalSocket> {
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

async function waitForStart(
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

test('per-sandbox process, memory and disk limits stop one session and leave another live', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-sandbox-limits-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_ALLOWED_EMAILS: 'alice@example.test,bob@example.test',
      TERMINAL_MAX_SESSIONS: '10',
      TRUST_PROXY: '0',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const sockets = new Set<TerminalSocket>()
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
            sandboxMaxProcesses: number
            sandboxMaxMemoryBytes: number
            sandboxMaxDiskBytes: number
          }
          return data.ok && data.containerImageReady ? data : false
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(health.sandboxMaxProcesses).toBe(SANDBOX_MAX_PROCESSES)
    expect(health.sandboxMaxMemoryBytes).toBe(SANDBOX_MAX_MEMORY_BYTES)
    expect(health.sandboxMaxDiskBytes).toBe(SANDBOX_MAX_DISK_BYTES)

    const openLive = async (jar: CookieJar): Promise<TerminalSocket> => {
      const socket = await connectSocket(base, port, jar)
      sockets.add(socket)
      const started = await waitForStart(socket)
      if (!started.ok) throw new Error(`Session did not start: ${started.message}`)
      await waitFor('shell prompt', () => socket.output().includes('dev@box:'), 15_000)
      return socket
    }
    const runCommand = async (
      socket: TerminalSocket,
      body: string,
    ): Promise<{ tag: string; output: string }> => {
      const tag = Math.random().toString(36).slice(2, 8)
      socket.ws.send(
        JSON.stringify({ type: 'input', data: `T=${tag}; ${body}; echo "DONE-$T-END"\r` }),
      )
      await waitFor(`command ${tag}`, () => socket.output().includes(`DONE-${tag}-END`), 15_000)
      return { tag, output: socket.output() }
    }
    const expectLimitStops = async (socket: TerminalSocket, text: string) => {
      const ended = await waitFor(
        `ended message with "${text}"`,
        () =>
          socket.controls.find(
            (m): m is Extract<ServerMessage, { type: 'ended' }> => m.type === 'ended',
          ),
        20_000,
      )
      expect(ended.message).toContain(text)
      await waitFor('instance folder removal', () =>
        !existsSync(join(instancesDir, socket.sessionId)),
      )
      socket.close()
    }

    const bobJar: CookieJar = new Map()
    expect((await signIn(base, bobJar, 'bob@example.test')).status).toBe(200)
    const bob = await openLive(bobJar)
    const bobBefore = await runCommand(bob, 'echo "BOB-$T-$((2+3))"')
    expect(bobBefore.output).toContain(`BOB-${bobBefore.tag}-5`)

    const aliceJar: CookieJar = new Map()
    expect((await signIn(base, aliceJar, 'alice@example.test')).status).toBe(200)

    // Process limit: one sandbox cannot use the shared process ceiling.
    const aliceProcess = await openLive(aliceJar)
    aliceProcess.ws.send(
      JSON.stringify({
        type: 'input',
        data: 'i=0; while [ $i -lt 90 ]; do sleep 30 & i=$((i+1)); done; wait\r',
      }),
    )
    await expectLimitStops(aliceProcess, 'process limit')
    const bobAfterProcess = await runCommand(bob, 'echo "BOB-$T-$((4*5))"')
    expect(bobAfterProcess.output).toContain(`BOB-${bobAfterProcess.tag}-20`)

    // Memory limit: stop a sandbox whose total resident memory passes 512 MB.
    const aliceMemory = await openLive(aliceJar)
    aliceMemory.ws.send(
      JSON.stringify({
        type: 'input',
        data: "python3 -c 'x=\"A\"*(600*1024*1024); import time; time.sleep(30)'\r",
      }),
    )
    await expectLimitStops(aliceMemory, 'memory limit')
    const bobAfterMemory = await runCommand(bob, 'echo "BOB-$T-$((6*7))"')
    expect(bobAfterMemory.output).toContain(`BOB-${bobAfterMemory.tag}-42`)

    // Disk limit: stop a sandbox that fills its instance folder past 256 MB.
    const aliceDisk = await openLive(aliceJar)
    aliceDisk.ws.send(
      JSON.stringify({
        type: 'input',
        data: 'i=1; while [ $i -le 60 ]; do dd if=/dev/zero of=big$i bs=1M count=9 2>/dev/null; i=$((i+1)); done; echo DISK-DONE\r',
      }),
    )
    await expectLimitStops(aliceDisk, 'disk limit')
    const bobAfterDisk = await runCommand(bob, 'echo "BOB-$T-$((7*8))"')
    expect(bobAfterDisk.output).toContain(`BOB-${bobAfterDisk.tag}-56`)

    bob.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('bob exit', () => bob.controls.find((m) => m.type === 'exit'), 15_000)
  } finally {
    for (const socket of sockets) socket.close()
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
