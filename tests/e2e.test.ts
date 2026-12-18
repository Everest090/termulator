import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import { MAX_REQUESTS_PER_USER } from '../src/server/limits'
import { sandboxCgroups } from '../src/server/sandbox-cgroup'
import {
  SANDBOX_MAX_CPU_PERCENT,
  SANDBOX_MAX_CPU_SECONDS,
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

async function runSandboxLimits(disableCgroups: boolean): Promise<void> {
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
      TERMINAL_DISABLE_SANDBOX_CGROUPS: disableCgroups ? '1' : '0',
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
            sandboxMaxCpuSeconds: number
            sandboxMaxCpuPercent: number
            sandboxMaxDiskBytes: number
            sandboxMemoryQuota: 'cgroup' | 'per-process'
            sandboxCpuQuota: 'cgroup' | 'per-process'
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
    expect(health.sandboxMaxCpuSeconds).toBe(SANDBOX_MAX_CPU_SECONDS)
    expect(health.sandboxMaxCpuPercent).toBe(SANDBOX_MAX_CPU_PERCENT)
    expect(health.sandboxMaxDiskBytes).toBe(SANDBOX_MAX_DISK_BYTES)
    if (disableCgroups) {
      expect(health.sandboxMemoryQuota).toBe('per-process')
      expect(health.sandboxCpuQuota).toBe('per-process')
    } else {
      expect(['cgroup', 'per-process']).toContain(health.sandboxMemoryQuota)
      expect(['cgroup', 'per-process']).toContain(health.sandboxCpuQuota)
    }

    const openLive = async (jar: CookieJar): Promise<TerminalSocket> => {
      const socket = await connectSocket(base, port, jar)
      sockets.add(socket)
      const started = await waitForStart(socket)
      if (!started.ok) throw new Error(`Session did not start: ${started.message}`)
      if (disableCgroups) {
        const ready = socket.controls.find((m) => m.type === 'ready')
        expect(ready).toEqual(
          expect.objectContaining({
            type: 'ready',
            sandboxMemoryQuota: 'per-process',
            sandboxCpuQuota: 'per-process',
          }),
        )
      }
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
    const closeAlive = async (socket: TerminalSocket) => {
      socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
      await waitFor(
        'exit message',
        () => socket.controls.find((m) => m.type === 'exit'),
        15_000,
      )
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

    if (!disableCgroups) {
      // Process limit: forks fail inside this sandbox only.
      const aliceProcess = await openLive(aliceJar)
      const processResult = await runCommand(
        aliceProcess,
        "/bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 1 & i=$((i+1)); done; wait; echo CHILD-DONE'; echo \"NPROC-STATUS-$?\"",
      )
      expect(processResult.output).toContain(`NPROC-STATUS-2`)
      await sleep(1_500)
      const afterProcess = await runCommand(aliceProcess, 'echo "STILL-$T-$((1+1))"')
      expect(afterProcess.output).toContain(`STILL-${afterProcess.tag}-2`)
      await closeAlive(aliceProcess)
      const bobAfterProcess = await runCommand(bob, 'echo "BOB-$T-$((4*5))"')
      expect(bobAfterProcess.output).toContain(`BOB-${bobAfterProcess.tag}-20`)
    }

    // Memory limit: the kernel rejects an allocation above 512 MB.
    const aliceMemory = await openLive(aliceJar)
    const memoryResult = await runCommand(
      aliceMemory,
      "python3 -c 'x=bytearray(600*1024*1024); print(len(x))'",
    )
    expect(memoryResult.output).toContain('MemoryError')
    expect(memoryResult.output).not.toContain('629145600')
    const afterMemory = await runCommand(aliceMemory, 'echo "STILL-$T-$((2+2))"')
    expect(afterMemory.output).toContain(`STILL-${afterMemory.tag}-4`)
    const nodeResult = await runCommand(aliceMemory, 'node hello.js')
    expect(nodeResult.output).toContain('hello from Node.js 3')
    // The fallback watchdog kills workers and leaves the shell alive. A cgroup
    // OOM group kill stops the whole sandbox, so the dedicated cgroup e2e test
    // covers that path instead.
    if (health.sandboxMemoryQuota !== 'cgroup') {
      // Four children each stay below the per-process cap but pass the total
      // memory cap together, so at least one is stopped before it reports in.
      // Each worker writes its marker only after a delay, so a killed worker
      // cannot leave a marker behind.
      const aggregate = await runCommand(
        aliceMemory,
        "rm -f /tmp/agg-ok-*; for i in 1 2 3 4; do python3 -c 'import sys,time; x=bytearray(150*1024*1024); x[::4096]=b\"X\"*((len(x)+4095)//4096); time.sleep(2); open(\"/tmp/agg-ok-\"+sys.argv[1],\"w\").write(\"ok\")' $i & done; sleep 3; echo \"AGG-OK-$(ls /tmp/agg-ok-* 2>/dev/null | wc -l)\"; wait",
      )
      expect(aggregate.output).toContain('AGG-OK-')
      const aggregateCount = Number(
        aggregate.output.match(/AGG-OK-(\d+)/)?.[1],
      )
      expect(aggregateCount).toBeLessThan(4)

      // The total cap also counts writable tmpfs memory. A file plus a process
      // below the per-process cap pass the total cap together.
      const tmpfsMemory = await runCommand(
        aliceMemory,
        "rm -f /tmp/memfill* /tmp/tmpmem-done; i=1; while [ $i -le 12 ]; do dd if=/dev/zero of=/tmp/memfill$i bs=1M count=9 2>/dev/null; i=$((i+1)); done; python3 -c 'import time; x=bytearray(430*1024*1024); x[::4096]=b\"X\"*((len(x)+4095)//4096); time.sleep(1); open(\"/tmp/tmpmem-done\",\"w\").write(\"ok\")'; rm -f /tmp/memfill*; echo \"TMP-MEM-$T-$(test -e /tmp/tmpmem-done && echo DONE || echo KILLED)\"",
      )
      expect(tmpfsMemory.output).toContain(`TMP-MEM-${tmpfsMemory.tag}-KILLED`)
    }
    await closeAlive(aliceMemory)
    const bobAfterMemory = await runCommand(bob, 'echo "BOB-$T-$((6*7))"')
    expect(bobAfterMemory.output).toContain(`BOB-${bobAfterMemory.tag}-42`)

    // CPU cap: four one-CPU-second workers cannot run together at four cores.
    // A CPU cgroup shares one core. The fallback kills workers past the cap.
    const aliceCpu = await openLive(aliceJar)
    const cpuResult = await runCommand(
      aliceCpu,
      'start=$(date +%s); for i in 1 2 3 4; do (python3 -c \'import time; s=time.process_time(); exec("while time.process_time()-s<1: pass")\' && echo "CPU-DONE-$i") & done; wait; end=$(date +%s); echo "CPU-WALL-$((end-start))"',
    )
    const cpuWall = Number(cpuResult.output.match(/CPU-WALL-(\d+)/)?.[1])
    if (health.sandboxCpuQuota === 'cgroup') {
      expect(cpuWall).toBeGreaterThanOrEqual(3)
      expect(cpuWall).toBeLessThan(10)
    } else {
      expect(cpuResult.output).toContain('CPU-WALL-')
      expect((cpuResult.output.match(/CPU-DONE-[1-4]/g) ?? []).length).toBeLessThan(4)
    }
    const bobAfterCpu = await runCommand(bob, 'echo "BOB-$T-$((8*9))"')
    expect(bobAfterCpu.output).toContain(`BOB-${bobAfterCpu.tag}-72`)
    await closeAlive(aliceCpu)

    if (!disableCgroups) {
      // Disk limit: tmpfs returns ENOSPC before the sandbox passes 256 MB.
      const aliceDisk = await openLive(aliceJar)
      const diskResult = await runCommand(
        aliceDisk,
        'i=1; while [ $i -le 60 ]; do dd if=/dev/zero of=big$i bs=1M count=9 2>/dev/null || break; i=$((i+1)); done; echo "DISK-FILES-$((i-1))"; dd if=/dev/zero of=too-big bs=1M count=20 2>&1; echo "DISK-WRITE-$?"',
      )
      expect(diskResult.output).toContain('No space left on device')
      expect(diskResult.output).toContain('DISK-WRITE-1')
      const diskFiles = Number(diskResult.output.match(/DISK-FILES-(\d+)/)?.[1])
      expect(diskFiles).toBeGreaterThan(0)
      expect(diskFiles).toBeLessThan(60)
      await closeAlive(aliceDisk)
      const bobAfterDisk = await runCommand(bob, 'echo "BOB-$T-$((7*8))"')
      expect(bobAfterDisk.output).toContain(`BOB-${bobAfterDisk.tag}-56`)
    }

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
}

test('per-sandbox process, memory, CPU and disk limits are caps and leave another live', async () => {
  await runSandboxLimits(false)
})

test('per-sandbox limits use memory and CPU watchdog fallbacks and leave another live', async () => {
  await runSandboxLimits(true)
})

type SharedServer = {
  base: string
  port: number
  proc: ReturnType<typeof Bun.spawn>
  instancesDir: string
}

async function startSharedStoreServer(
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

async function openLiveSession(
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

async function openAliceSession(
  server: SharedServer,
  sockets: TerminalSocket[],
): Promise<TerminalSocket> {
  const jar: CookieJar = new Map()
  expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
  return openLiveSession(server, jar, sockets)
}

async function waitForGenericExit(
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

function readSessionAuditEvents(auditLog: string, sessionId: string) {
  return readFileSync(auditLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.sessionId === sessionId)
}

const FILL_DISK = `i=1; while [ $i -le 30 ]; do dd if=/dev/zero of=/tmp/diskfill$i bs=1M count=9 2>/dev/null || break; i=$((i+1)); done`
const FILL_MEMORY_AND_ALLOCATE = `i=1; while [ $i -le 12 ]; do dd if=/dev/zero of=/tmp/memfill$i bs=1M count=9 2>/dev/null; i=$((i+1)); done; exec python3 -c 'import time; x=bytearray(430*1024*1024); x[::4096]=b"X"*((len(x)+4095)//4096); time.sleep(30)'`

function makeFakeCgroupDir(tempRoot: string): string {
  const dir = join(tempRoot, 'cgroup')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cgroup.controllers'), 'cpu memory\n')
  writeFileSync(join(dir, 'cgroup.subtree_control'), '\n')
  return dir
}

test('quota fallback matches ready and health, then a later sandbox restores cgroups', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-quota-fallback-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'quota-fallback', servers, {
      TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
      TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
      TERMINAL_TEST_SANDBOX_MEMORY_CGROUP_FAIL_ONCE: '1',
    })
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const openAndCheck = async (memoryQuota: string, cpuQuota: string) => {
      const socket = await openAliceSession(server, sockets)
      const ready = socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'ready' }> => m.type === 'ready',
      )
      if (!ready) throw new Error('Ready status message was not sent')
      expect(ready).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxMemoryQuota: memoryQuota,
          sandboxCpuQuota: cpuQuota,
        }),
      )
      expect(await getHealth()).toMatchObject({
        sandboxMemoryQuota: ready.sandboxMemoryQuota,
        sandboxCpuQuota: ready.sandboxCpuQuota,
      })
      return socket
    }

    const fallback = await openAndCheck('per-process', 'cgroup')
    fallback.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitForGenericExit(fallback, 'fallback session', 0)

    await openAndCheck('cgroup', 'cgroup')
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

test('CPU quota fallback matches ready status and health', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cpu-quota-fallback-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      'cpu-quota-fallback',
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        TERMINAL_TEST_SANDBOX_CPU_CGROUP_FAIL_ONCE: '1',
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const openAndCheck = async (memoryQuota: string, cpuQuota: string) => {
      const socket = await openAliceSession(server, sockets)
      const ready = socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'ready' }> => m.type === 'ready',
      )
      if (!ready) throw new Error('Ready status message was not sent')
      expect(ready).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxMemoryQuota: memoryQuota,
          sandboxCpuQuota: cpuQuota,
        }),
      )
      expect(await getHealth()).toMatchObject({
        sandboxMemoryQuota: ready.sandboxMemoryQuota,
        sandboxCpuQuota: ready.sandboxCpuQuota,
      })
      return socket
    }

    const fallback = await openAndCheck('cgroup', 'per-process')
    fallback.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitForGenericExit(fallback, 'CPU fallback session', 0)

    await openAndCheck('cgroup', 'cgroup')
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

async function expectStartClearsQuota(
  name: string,
  testEnv: Record<string, string>,
): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', `e2e-${name}-`))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      name,
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        ...testEnv,
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await connectSocket(server.base, server.port, jar)
    sockets.push(socket)
    expect(await waitForStart(socket)).toEqual({
      ok: false,
      message: 'Could not start a container on the server. Please try again.',
    })
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'per-process',
      sandboxCpuQuota: 'per-process',
    })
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
}

test('failed local sandbox start clears the reported quota mode', () =>
  expectStartClearsQuota('quota-start-failure', {
    TERMINAL_TEST_SANDBOX_FAIL_AFTER_QUOTA: '1',
  }),
)

test('aborted local sandbox start clears the reported quota mode', () =>
  expectStartClearsQuota('quota-start-abort', {
    TERMINAL_TEST_SANDBOX_ABORT_AFTER_QUOTA: '1',
  }),
)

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

test('a sandbox session stops with a clear message at the CPU time cap', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cpu-cap-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'cpu-cap', servers, {
      TERMINAL_TEST_SANDBOX_CPU_SECONDS: '2',
    })
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    const health = (await healthResponse.json()) as { sandboxMaxCpuSeconds?: number }
    expect(health.sandboxMaxCpuSeconds).toBe(2)

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await openLiveSession(server, jar, sockets)
    const marker = `cpu-saved-${Math.random().toString(36).slice(2, 8)}`
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `echo ${marker} > /root/cpu-cap.txt; python3 -c 'while True: pass'\r`,
      }),
    )
    const ended = await waitFor(
      'CPU limit stop message',
      () => socket.controls.find((m) => m.type === 'ended'),
      15_000,
    )
    expect(ended).toEqual({
      type: 'ended',
      message:
        'This session reached its CPU limit and was stopped. Your files in /root are saved.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })

    const nextJar: CookieJar = new Map()
    expect((await signIn(server.base, nextJar, 'alice@example.test')).status).toBe(200)
    const next = await openLiveSession(server, nextJar, sockets)
    next.ws.send(
      JSON.stringify({
        type: 'input',
        data: 'cat /root/cpu-cap.txt; echo CPU-SAVED-OK\r',
      }),
    )
    await waitFor(
      'saved CPU workspace file',
      () => {
        const output = next.output()
        return output.includes(marker) && output.includes('CPU-SAVED-OK')
      },
      15_000,
    )
    next.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'reopened session exit',
      () => next.controls.find((m) => m.type === 'exit'),
      15_000,
    )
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

test('sessions stopped by process, memory and disk limits show clear messages', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-limit-messages-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const auditLog = join(tempRoot, 'audit.log')
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'limit-messages', servers, {
      TERMINAL_AUDIT_LOG: auditLog,
    })
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    const health = (await healthResponse.json()) as {
      sandboxMemoryQuota?: string
    }
    const memorySaved = health.sandboxMemoryQuota !== 'cgroup'
    const cases: {
      kind: 'process' | 'memory' | 'disk'
      command: string
      message: string
      saved: boolean
      quiet?: boolean
    }[] = [
      {
        kind: 'process',
        command:
          "exec /bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 30 & i=$((i+1)); done; wait'\r",
        message:
          'This session reached its process limit and was stopped. Your files in /root are saved.',
        saved: true,
      },
      {
        kind: 'process',
        command:
          "exec /bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 30 & i=$((i+1)); done; wait' 2>/dev/null\r",
        message:
          'This session reached its process limit and was stopped. Your files in /root are saved.',
        saved: true,
        quiet: true,
      },
      {
        kind: 'memory',
        command: `${FILL_MEMORY_AND_ALLOCATE}\r`,
        message: memorySaved
          ? 'This session reached its memory limit and was stopped. Your files in /root are saved.'
          : 'This session reached its memory limit and was stopped. Your files could not be saved.',
        saved: memorySaved,
      },
      {
        kind: 'disk',
        command: `${FILL_DISK}; exec dd if=/dev/zero of=/root/next bs=1M count=9\r`,
        message:
          'This session reached its disk limit and was stopped. Your files in /root are saved.',
        saved: true,
      },
    ]
    for (const item of cases) {
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(JSON.stringify({ type: 'input', data: item.command }))
      const ended = await waitFor(
        `${item.kind} limit stop message`,
        () => socket.controls.find((m) => m.type === 'ended'),
        25_000,
      )
      expect(ended).toEqual({ type: 'ended', message: item.message })
      if (item.quiet) {
        expect(socket.output()).not.toContain("can't fork")
      }
      expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
      const events = readSessionAuditEvents(auditLog, socket.sessionId)
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'limit.stopped',
          limit: item.kind,
          phase: 'running',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'session.ended',
          reason: 'limit',
          limit: item.kind,
          saved: item.saved,
        }),
      )
    }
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

const memoryCgroupMode = sandboxCgroups.mode

test.skipIf(memoryCgroupMode !== 'cgroup')(
  'real-sandbox cgroup memory OOM stops the session with the memory limit message',
  async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cgroup-memory-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const auditLog = join(tempRoot, 'audit.log')
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      'cgroup-memory',
      servers,
      { TERMINAL_AUDIT_LOG: auditLog },
    )
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
    })
    // Save one workspace file in a normal session first.
    const first = await openAliceSession(server, sockets)
    expect(first.controls.find((m) => m.type === 'ready')).toEqual(
      expect.objectContaining({
        type: 'ready',
        sandboxMemoryQuota: 'cgroup',
      }),
    )
    const setupTag = 'cgroup-keep'
    first.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${setupTag}; echo saved-before-oom > /root/keep.txt && echo "SETUP-$T-OK"\r`,
      }),
    )
    await waitFor(
      'cgroup previous workspace file setup',
      () => first.output().includes(`SETUP-${setupTag}-OK`),
      15_000,
    )
    first.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'cgroup previous workspace exit',
      () => first.controls.find((m) => m.type === 'exit'),
      15_000,
    )
    await waitFor(
      'cgroup previous workspace instance removal',
      () => !existsSync(join(server.instancesDir, first.sessionId)),
      15_000,
    )
    first.close()

    const socket = await openAliceSession(server, sockets)
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `echo changed > /root/keep.txt; echo lost > /root/lost.txt; ${FILL_MEMORY_AND_ALLOCATE}\r`,
      }),
    )
    const ended = await waitFor(
      'cgroup memory limit stop message',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'ended' }> =>
            m.type === 'ended',
        ),
      25_000,
    )
    expect(ended).toEqual({
      type: 'ended',
      message:
        'This session reached its memory limit and was stopped. Your files could not be saved.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
    const events = readSessionAuditEvents(auditLog, socket.sessionId)
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'limit.stopped',
        limit: 'memory',
        phase: 'running',
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'session.ended',
        reason: 'limit',
        limit: 'memory',
        saved: false,
      }),
    )

    // The unsaved changes did not replace the earlier saved workspace.
    const reopened = await openAliceSession(server, sockets)
    const checkTag = Math.random().toString(36).slice(2, 8)
    reopened.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${checkTag}; [ "$(cat /root/keep.txt)" = saved-before-oom ] && echo "KEEP-$T-OK" || echo "KEEP-$T-BAD"; [ ! -e /root/lost.txt ] && echo "LOST-$T-ABSENT" || echo "LOST-$T-PRESENT"; echo "CHECK-$T-END"\r`,
      }),
    )
    await waitFor(
      'cgroup saved-file check',
      () => reopened.output().includes(`CHECK-${checkTag}-END`),
      15_000,
    )
    const checkOutput = reopened.output()
    expect(checkOutput).toContain(`KEEP-${checkTag}-OK`)
    expect(checkOutput).not.toContain(`KEEP-${checkTag}-BAD`)
    expect(checkOutput).toContain(`LOST-${checkTag}-ABSENT`)
    expect(checkOutput).not.toContain(`LOST-${checkTag}-PRESENT`)
    reopened.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'cgroup reopened session exit',
      () => reopened.controls.find((m) => m.type === 'exit'),
      15_000,
    )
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

const cpuCgroupCapable =
  sandboxCgroups.cpuMode === 'cgroup' && availableParallelism() >= 2

test.skipIf(!cpuCgroupCapable)(
  'real-sandbox cgroup CPU bandwidth caps parallel workers',
  async () => {
    if (!rootfsReady()) {
      throw new Error(
        'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
      )
    }

    const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cgroup-cpu-'))
    const workspacesDir = join(tempRoot, 'workspaces')
    const servers: SharedServer[] = []
    const sockets: TerminalSocket[] = []
    try {
      const server = await startSharedStoreServer(
        tempRoot,
        workspacesDir,
        'cgroup-cpu',
        servers,
      )
      const healthResponse = await fetch(`${server.base}/api/health`)
      expect(healthResponse.status).toBe(200)
      expect(await healthResponse.json()).toMatchObject({
        sandboxCpuQuota: 'cgroup',
      })
      const socket = await openAliceSession(server, sockets)
      expect(socket.controls.find((m) => m.type === 'ready')).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxCpuQuota: 'cgroup',
        }),
      )
      const tag = `cpu-cgroup-${Math.random().toString(36).slice(2, 8)}`
      socket.ws.send(
        JSON.stringify({
          type: 'input',
          data: `start=$(date +%s); for i in 1 2 3 4; do (python3 -c 'import time; s=time.process_time(); exec("while time.process_time()-s<1: pass")' && echo "CPU-DONE-$i") & done; wait; end=$(date +%s); echo "CPU-WALL-$((end-start))"; echo "${tag}-END"\r`,
        }),
      )
      await waitFor(
        'real cgroup CPU command',
        () => socket.output().includes(`${tag}-END`),
        20_000,
      )
      const output = socket.output()
      const wall = Number(output.match(/CPU-WALL-(\d+)/)?.[1])
      expect(wall).toBeGreaterThanOrEqual(3)
      expect((output.match(/CPU-DONE-[1-4]/g) ?? []).length).toBe(4)
      socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
      await waitForGenericExit(socket, 'real cgroup CPU session', 0)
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
  },
)

test(
  'fallback memory limit stop reports unsaved files when the workspace save fails',
  async () => {
    if (!rootfsReady()) {
      throw new Error(
        'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
      )
    }

    const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-fallback-memory-save-'))
    const workspacesDir = join(tempRoot, 'workspaces')
    const servers: SharedServer[] = []
    const sockets: TerminalSocket[] = []
    try {
      const auditLog = join(tempRoot, 'audit.log')
      const server = await startSharedStoreServer(
        tempRoot,
        workspacesDir,
        'fallback-memory-save',
        servers,
        { TERMINAL_AUDIT_LOG: auditLog, TERMINAL_DISABLE_SANDBOX_CGROUPS: '1' },
      )
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(
        JSON.stringify({
          type: 'input',
          data: `echo locked > /root/locked.txt; chmod 000 /root/locked.txt; ${FILL_MEMORY_AND_ALLOCATE}\r`,
        }),
      )
      const ended = await waitFor(
        'fallback memory limit unsaved message',
        () =>
          socket.controls.find(
            (m): m is Extract<ServerMessage, { type: 'ended' }> => m.type === 'ended',
          ),
        25_000,
      )
      expect(ended).toEqual({
        type: 'ended',
        message:
          'This session reached its memory limit and was stopped. Your files could not be saved.',
      })
      expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
      const events = readSessionAuditEvents(auditLog, socket.sessionId)
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'limit.stopped',
          limit: 'memory',
          phase: 'running',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'session.ended',
          reason: 'limit',
          limit: 'memory',
          saved: false,
        }),
      )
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
  },
)

test('deliberate exit with a full disk or full process table shows the generic exit message', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-explicit-exit-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'explicit-exit', servers)
    const fillDisk = `echo 'exit 1' > /root/stdin-disk.sh; ${FILL_DISK}; echo DISK-FULL\r`
    const fillTable = `echo 'exit 2' > /root/exit-proc.sh; echo 'exit 2' > /root/stdin-proc.sh; python3 -c 'import subprocess,time; p=[]; exec("while True:\\n try: p.append(subprocess.Popen([\\\"sleep\\\",\\\"30\\\"]))\\n except OSError: break"); print("TABLE-FULL", flush=True); time.sleep(30)' &\r`
    const send = (socket: TerminalSocket, data: string) =>
      socket.ws.send(JSON.stringify({ type: 'input', data }))
    const openSetup = async (setup: string, marker: string, label: string) => {
      const socket = await openAliceSession(server, sockets)
      send(socket, setup)
      await waitFor(`${label} setup`, () => socket.output().includes(marker), 25_000)
      return socket
    }
    const runCase = async (
      setup: string,
      marker: string,
      exitCode: number,
      label: string,
      command: string,
    ) => {
      const socket = await openSetup(setup, marker, label)
      send(socket, `${command}\r`)
      await waitForGenericExit(socket, label, exitCode)
    }

    // Interactive shell: exit builtin, a removed alias, and a user kill.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk after unalias and command exit',
      'unalias exit 2>/dev/null; command exit 1',
    )
    await runCase(fillDisk, 'DISK-FULL', 137, 'full disk user kill', 'kill -9 $$')
    await runCase(fillTable, 'TABLE-FULL', 2, 'full process table', 'exit 2')

    // EOF runs the interactive shell's EXIT trap, so a full-disk EOF exit
    // stays generic.
    const eofSocket = await openSetup(fillDisk, 'DISK-FULL', 'full disk EOF')
    const eofTag = Math.random().toString(36).slice(2, 8)
    send(eofSocket, `T=${eofTag}; echo "EOF-READY-$T"; false\r`)
    await waitFor(
      'EOF ready',
      () => eofSocket.output().includes(`EOF-READY-${eofTag}`),
      15_000,
    )
    await sleep(150)
    send(eofSocket, '\x04')
    await waitForGenericExit(eofSocket, 'EOF', 1)

    // Wrapped non-interactive shells keep combined flags and script files.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk combined flags',
      "exec /bin/sh -ec 'exit 1'",
    )
    await runCase(
      fillTable,
      'TABLE-FULL',
      2,
      'full process table script file',
      'exec /bin/sh -e /root/exit-proc.sh',
    )

    // Stdin scripts use the same wrapped exit path.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk stdin -s script',
      'exec /bin/sh -s < /root/stdin-disk.sh',
    )
    await runCase(
      fillTable,
      'TABLE-FULL',
      2,
      'full process table stdin script',
      'exec /bin/sh < /root/stdin-proc.sh',
    )
    await runCase(
      fillDisk,
      'DISK-FULL',
      2,
      'full disk piped stdin script',
      `exec /bin/busybox sh -c "echo 'exit 2' | /bin/sh"`,
    )
    await runCase(
      fillDisk,
      'DISK-FULL',
      2,
      'full disk non-interactive command exit',
      "exec /bin/sh -c 'command exit 2'",
    )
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

test('plain non-zero exits and a user kill show the generic exit message', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-plain-exit-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'plain-exit', servers)
    const cases = [
      { command: 'exit 2', code: 2 },
      { command: 'false; exit', code: 1 },
      { command: 'kill -9 $$', code: 137 },
      // A missing -c operand is a shell error, not a successful empty shell.
      { command: 'exec /bin/sh -c', code: 2 },
    ]
    for (const item of cases) {
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(JSON.stringify({ type: 'input', data: `${item.command}\r` }))
      await waitForGenericExit(socket, item.command, item.code)
    }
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
