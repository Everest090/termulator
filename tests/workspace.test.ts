import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot, rootfsReady } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(90_000)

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

function startServer(port: number, tempRoot: string) {
  return Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
      // This hook must only skip managed reclamation, never local crash recovery.
      TERMINAL_TEST_SKIP_E2B_RESET: '1',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
}

async function waitForHealth(base: string): Promise<void> {
  await waitFor(
    'server health',
    async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        const data = (await response.json()) as {
          ok: boolean
          containerImageReady: boolean
        }
        return data.ok && data.containerImageReady
      } catch {
        return false
      }
    },
    10_000,
  )
}

type Terminal = {
  sessionId: string
  controls: ServerMessage[]
  output: () => string
  send: (text: string) => void
  run: (body: string) => Promise<{ output: string; tag: string }>
  close: () => void
}

async function openTerminal(base: string, port: number, jar: CookieJar): Promise<Terminal> {
  const sessionResponse = await fetch(`${base}/api/session`, {
    headers: jar.size ? { Cookie: cookieHeader(jar) } : {},
  })
  expect(sessionResponse.status).toBe(200)
  absorbCookies(sessionResponse, jar)
  const sessionId = jar.get('ct_session')!
  const { token } = (await sessionResponse.json()) as { token: string }

  // Bun adds a headers option to the browser WebSocket constructor.
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket
  const ws = new BunWebSocket(
    `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`,
    { headers: { Cookie: cookieHeader(jar) } },
  )
  ws.binaryType = 'arraybuffer'

  let raw = ''
  const controls: ServerMessage[] = []
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      controls.push(JSON.parse(event.data) as ServerMessage)
    } else if (event.data instanceof ArrayBuffer) {
      raw += new TextDecoder().decode(event.data)
    }
  }
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('WebSocket connection failed'))
  })
  await waitFor('ready message', () => controls.find((m) => m.type === 'ready'))
  const output = () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  await waitFor('shell prompt', () => output().includes('dev@box:'))

  const send = (text: string) => {
    ws.send(JSON.stringify({ type: 'input', data: text }))
  }

  return {
    sessionId,
    controls,
    output,
    send,
    async run(body: string): Promise<{ output: string; tag: string }> {
      const tag = Math.random().toString(36).slice(2, 8)
      send(`T=${tag}; ${body}; echo "DONE-$T-END"\r`)
      await waitFor(
        `command result ${tag}`,
        () => output().includes(`DONE-${tag}-END`),
        10_000,
      )
      return { output: output(), tag }
    },
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
}

async function waitForZeroSessions(base: string): Promise<void> {
  await waitFor('session count to drop to zero', async () => {
    const response = await fetch(`${base}/api/health`)
    const data = (await response.json()) as { sessions: number }
    return data.sessions === 0
  })
}

async function exitShell(
  terminal: Terminal,
  base: string,
  instancesDir: string,
): Promise<Extract<ServerMessage, { type: 'exit' }>> {
  terminal.send('exit 0\r')
  const message = await waitFor('exit message', () =>
    terminal.controls.find(
      (m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit',
    ),
  )
  await waitFor('instance folder removal', () =>
    !existsSync(join(instancesDir, terminal.sessionId)),
  )
  await waitForZeroSessions(base)
  terminal.close()
  return message
}

test('files in /root are saved per account, restored, and kept within limits', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-ws-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const serverProc = startServer(port, tempRoot)

  const open: Terminal[] = []
  const connect = async (jar: CookieJar) => {
    const terminal = await openTerminal(base, port, jar)
    open.push(terminal)
    return terminal
  }

  try {
    await waitForHealth(base)

    // Check the sign-in and session cookie flags.
    const freshJar: CookieJar = new Map()
    const freshResponse = await signIn(base, freshJar, 'alice@example.test')
    expect(freshResponse.status).toBe(200)
    const freshCookies = freshResponse.headers.getSetCookie()
    expect(freshCookies.some((item) => item.startsWith('ct_session='))).toBe(true)
    const freshAuthCookie = freshCookies.find((item) => item.startsWith('ct_user='))
    expect(freshAuthCookie).toBeTruthy()
    expect(freshAuthCookie).toContain('Path=/')
    expect(freshAuthCookie).toContain('HttpOnly')
    expect(freshAuthCookie).toContain('SameSite=Lax')
    expect(freshCookies.some((item) => item.startsWith('ct_workspace='))).toBe(false)

    const jarA: CookieJar = new Map()
    const jarB: CookieJar = new Map()
    expect((await signIn(base, jarA, 'alice@example.test')).status).toBe(200)
    expect((await signIn(base, jarB, 'bob@example.test')).status).toBe(200)
    const workspaceIdA = workspaceIdForEmail('alice@example.test')
    const workspaceIdB = workspaceIdForEmail('bob@example.test')
    expect(workspaceIdA).not.toBe(workspaceIdB)

    // Browser A, session 1: start fresh, then create, edit, delete and chmod files.
    const a1 = await connect(jarA)
    const start = await a1.run(
      'test -f hello.py && p=YES || p=NO; test -f hello.js && j=YES || j=NO; ' +
        'echo "SAMPLE-$T-$p-$j"',
    )
    expect(start.output).toContain(`SAMPLE-${start.tag}-YES-YES`)

    const a1Tag = 'a1setup'
    a1.send(
      `T=${a1Tag}; mkdir -p notes; echo 'my note' > notes/todo.txt; ` +
        `echo 'hidden' > .secret; echo 'print("edited")' > hello.py; rm -f hello.js; ` +
        `printf '#!/bin/sh\\necho hi\\n' > run.sh; chmod +x run.sh; echo "SETUP-$T-OK"\r`,
    )
    await waitFor('setup command', () => a1.output().includes(`SETUP-${a1Tag}-OK`), 10_000)
    const a1Exit = await exitShell(a1, base, instancesDir)
    expect(a1Exit.code).toBe(0)
    expect(a1Exit.workspaceError).toBeUndefined()

    // The saved copy on disk has the new files, the deleted file is gone and modes are kept.
    const savedRoot = join(workspacesDir, workspaceIdA, 'root')
    expect(existsSync(savedRoot)).toBe(true)
    expect(readFileSync(join(savedRoot, 'notes', 'todo.txt'), 'utf8')).toBe('my note\n')
    expect(readFileSync(join(savedRoot, '.secret'), 'utf8')).toBe('hidden\n')
    expect(readFileSync(join(savedRoot, 'hello.py'), 'utf8')).toBe('print("edited")\n')
    expect(existsSync(join(savedRoot, 'hello.js'))).toBe(false)
    expect(statSync(join(savedRoot, 'run.sh')).mode & 0o111).not.toBe(0)

    // Browser A, session 2: the files come back, including deletion and exec bit.
    const a2 = await connect(jarA)
    const restored = await a2.run(
      'test -f hello.js && js=STILL || js=GONE; test -x run.sh && x=YES || x=NO; ' +
        'echo "JS-$T-$js"; echo "EXEC-$T-$x"; echo "TODO-$T-$(cat notes/todo.txt)"; ' +
        'echo "SECRET-$T-$(cat .secret)"; echo "PY-$T-$(cat hello.py)"',
    )
    expect(restored.output).toContain(`JS-${restored.tag}-GONE`)
    expect(restored.output).toContain(`EXEC-${restored.tag}-YES`)
    expect(restored.output).toContain(`TODO-${restored.tag}-my note`)
    expect(restored.output).toContain(`SECRET-${restored.tag}-hidden`)
    expect(restored.output).toContain(`PY-${restored.tag}-print("edited")`)

    // Make /root bigger than 32 MB (four 9 MB files). The save must be refused.
    const big = await a2.run(
      'for i in 1 2 3 4; do dd if=/dev/zero of=big$i bs=1M count=9 2>/dev/null; done; ' +
        'set -- big*; echo "BIG-$T-$#"',
    )
    expect(big.output).toContain(`BIG-${big.tag}-4`)

    const a2Exit = await exitShell(a2, base, instancesDir)
    expect(a2Exit.code).toBe(0)
    expect(a2Exit.workspaceError).toBeTruthy()
    expect(a2Exit.workspaceError).toContain('32 MB')
    // The earlier saved copy stays complete and does not contain the large files.
    expect(readFileSync(join(savedRoot, 'notes', 'todo.txt'), 'utf8')).toBe('my note\n')
    expect(existsSync(join(savedRoot, 'big1'))).toBe(false)

    // Browser A, session 3: the earlier saved copy is restored, without the big files.
    const a3 = await connect(jarA)
    const afterLimit = await a3.run(
      'test -f big1 && b=STILL || b=NONE; echo "BIG-$T-$b"; ' +
        'echo "TODO-$T-$(cat notes/todo.txt)"',
    )
    expect(afterLimit.output).toContain(`BIG-${afterLimit.tag}-NONE`)
    expect(afterLimit.output).toContain(`TODO-${afterLimit.tag}-my note`)

    // The "New session" flow ends the session, keeps the workspace ID and keeps files.
    await a3.run("echo 'saved on stop' > stop.txt; echo SAVED-OK")
    const oldSessionId = jarA.get('ct_session')!
    const endResponse = await fetch(`${base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jarA) },
    })
    expect(endResponse.status).toBe(200)
    absorbCookies(endResponse, jarA)
    expect(jarA.get('ct_session')).not.toBe(oldSessionId)
    await waitFor('old instance folder removal', () =>
      !existsSync(join(instancesDir, oldSessionId)),
    )
    await waitForZeroSessions(base)
    a3.close()

    // Browser A, session 4: files saved on stop come back.
    const a4 = await connect(jarA)
    const afterStop = await a4.run(
      'echo "STOP-$T-$(cat stop.txt)"; echo "TODO-$T-$(cat notes/todo.txt)"; ' +
        'test -f big1 && b=STILL || b=NONE; echo "BIG-$T-$b"',
    )
    expect(afterStop.output).toContain(`STOP-${afterStop.tag}-saved on stop`)
    expect(afterStop.output).toContain(`TODO-${afterStop.tag}-my note`)
    expect(afterStop.output).toContain(`BIG-${afterStop.tag}-NONE`)
    const a4Exit = await exitShell(a4, base, instancesDir)
    expect(a4Exit.code).toBe(0)
    expect(a4Exit.workspaceError).toBeUndefined()

    // Browser B has its own workspace, with the untouched sample files.
    const b1 = await connect(jarB)
    const freshBrowser = await b1.run(
      'test -f notes/todo.txt && n=YES || n=NO; test -f stop.txt && s=YES || s=NO; ' +
        'test -f hello.js && j=YES || j=NO; test -f hello.py && p=YES || p=NO; ' +
        'echo "LEAK-$T-$n-$s"; echo "SAMPLE-$T-$j-$p"',
    )
    expect(freshBrowser.output).toContain(`LEAK-${freshBrowser.tag}-NO-NO`)
    expect(freshBrowser.output).toContain(`SAMPLE-${freshBrowser.tag}-YES-YES`)

    // More than 1,000 entries in /root: the save must be refused as well.
    const many = await b1.run(
      'i=0; while [ $i -lt 1001 ]; do : > f$i; i=$((i+1)); done; ' +
        'set -- f*; echo "COUNT-$T-$#"',
    )
    expect(many.output).toContain(`COUNT-${many.tag}-1001`)
    const b1Exit = await exitShell(b1, base, instancesDir)
    expect(b1Exit.code).toBe(0)
    expect(b1Exit.workspaceError).toBeTruthy()
    expect(b1Exit.workspaceError).toContain('1,000')
    expect(existsSync(join(workspacesDir, workspaceIdB))).toBe(false)
  } finally {
    for (const terminal of open) terminal.close()
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('files are saved after a server crash and restored on restart', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-crash-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  let serverProc = startServer(port, tempRoot)
  const open: Terminal[] = []

  try {
    await waitForHealth(base)
    const jarA: CookieJar = new Map()
    expect((await signIn(base, jarA, 'alice@example.test')).status).toBe(200)
    const terminal = await openTerminal(base, port, jarA)
    open.push(terminal)
    const setup = await terminal.run("echo 'saved after crash' > crash.txt; echo \"CRASH-$T-OK\"")
    expect(setup.output).toContain(`CRASH-${setup.tag}-OK`)
    const sessionId = terminal.sessionId
    const workspaceId = workspaceIdForEmail('alice@example.test')

    // Kill the server while the shell is still running, without a clean stop.
    serverProc.kill('SIGKILL')
    await serverProc.exited
    expect(existsSync(join(instancesDir, sessionId))).toBe(true)
    expect(existsSync(join(workspacesDir, workspaceId, 'root', 'crash.txt'))).toBe(false)

    // The next server run saves the leftover files and removes the old instance.
    serverProc = startServer(port, tempRoot)
    await waitForHealth(base)
    expect(
      readFileSync(join(workspacesDir, workspaceId, 'root', 'crash.txt'), 'utf8'),
    ).toContain('saved after crash')
    expect(existsSync(join(instancesDir, sessionId))).toBe(false)

    const jarB: CookieJar = new Map()
    expect((await signIn(base, jarB, 'alice@example.test')).status).toBe(200)
    const next = await openTerminal(base, port, jarB)
    open.push(next)
    const restored = await next.run('echo "RESTORED-$T-$(cat crash.txt)"')
    expect(restored.output).toContain(`RESTORED-${restored.tag}-saved after crash`)
    await exitShell(next, base, instancesDir)
  } finally {
    for (const terminal of open) terminal.close()
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
