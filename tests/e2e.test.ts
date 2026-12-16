import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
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
          return (await response.json()) as { ok: boolean; containerImageReady: boolean }
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(health.ok).toBe(true)
    expect(health.containerImageReady).toBe(true)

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
    // Host files and the host server process are not visible.
    expect(plain).toContain(`HID-${tag}-N`)
    expect(plain).toContain(`PID-${tag}-N`)
    expect(plain).not.toContain(`HID-${tag}-Y`)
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
