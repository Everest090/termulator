import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot, rootfsReady } from '../src/server/container'
import { workspaceLockPath } from '../src/server/workspace-lock'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  freePort,
  runtimeTempDir,
  signIn,
  sleep,
  waitFor,
  type CookieJar,
} from './test-helpers'

setDefaultTimeout(20_000)

async function startTestServer(
  prefix: string,
  envOverrides: Record<string, string> = {},
): Promise<{
  base: string
  proc: ReturnType<typeof Bun.spawn>
  stop: () => Promise<void>
  workspacesDir: string
}> {
  const port = await freePort()
  const tempRoot = runtimeTempDir(prefix)
  const base = `http://127.0.0.1:${port}`
  const workspacesDir = join(tempRoot, 'workspaces')
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      ...envOverrides,
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const stop = async () => {
    try {
      proc.kill()
    } catch {}
    await proc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
  try {
    await waitFor('server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        return Boolean(((await response.json()) as { ok?: boolean }).ok)
      } catch {
        return false
      }
    })
  } catch (error) {
    await stop()
    throw error
  }
  return { base, proc, stop, workspacesDir }
}

type ShutdownReadinessOptions = {
  failBeforeUploadAwait?: boolean
  forceUploadRejectionOnCleanup?: boolean
  onUploadSettled?: (outcome: 'fulfilled' | 'rejected') => void
}

async function runShutdownReadinessScenario(
  options: ShutdownReadinessOptions = {},
): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  const server = await startTestServer('observability-ready-shutdown-', {
    CONTAINER_RUNTIME: 'local',
  })
  let socket: WebSocket | null = null
  let releaseUpload: () => void = () => {}
  let upload: Promise<Response> | null = null
  try {
    const before = await fetch(`${server.base}/api/ready`)
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({ ready: true, shuttingDown: false })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar)).status).toBe(200)
    const session = await fetch(`${server.base}/api/session`, {
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(session.status).toBe(200)
    absorbCookies(session, jar)
    const { token } = (await session.json()) as { token: string }

    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options: { headers: Record<string, string> },
    ) => WebSocket
    socket = new BunWebSocket(
      `${server.base.replace('http://', 'ws://')}/ws?token=${encodeURIComponent(token)}`,
      { headers: { Cookie: cookieHeader(jar) } },
    )
    socket.binaryType = 'arraybuffer'
    const controls: { type?: string; message?: string }[] = []
    let raw = ''
    let output = ''
    socket.onmessage = (event) => {
      if (typeof event.data === 'string') {
        controls.push(JSON.parse(event.data) as { type?: string; message?: string })
      } else if (event.data instanceof ArrayBuffer) {
        raw += new TextDecoder().decode(event.data)
        output = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
      }
    }
    await new Promise<void>((resolve, reject) => {
      socket!.onopen = () => resolve()
      socket!.onerror = () => reject(new Error('WebSocket connection failed'))
    })
    await waitFor(
      'live session ready',
      () => {
        const error = controls.find((message) => message.type === 'error')
        if (error) throw new Error(`Session did not start: ${error.message}`)
        return controls.some((message) => message.type === 'ready')
      },
      15_000,
    )
    await waitFor('shell prompt', () => output.includes('dev@box:'), 15_000)

    // Hold a real upload open. The upload holds the workspace lock, so graceful
    // shutdown stays in its drain state until the upload finishes.
    const uploadHeaders = {
      Cookie: cookieHeader(jar),
      'X-Terminal-Token': token,
    }
    const boundary = '----shutdown-lock'
    const encoder = new TextEncoder()
    const head = encoder.encode(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="files"; filename="hold.txt"\r\n' +
        'Content-Type: text/plain\r\n\r\n',
    )
    const bytes = encoder.encode('shutdown lock\n')
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    releaseUpload = release
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(head)
        controller.enqueue(bytes.subarray(0, 4))
        await gate
        try {
          controller.enqueue(bytes.subarray(4))
          controller.enqueue(tail)
          controller.close()
        } catch {
          // Cleanup can cancel the stream if an assertion fails first.
        }
      },
    })
    upload = fetch(`${server.base}/api/workspace/upload`, {
      method: 'POST',
      headers: {
        ...uploadHeaders,
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': String(head.length + bytes.length + tail.length),
      },
      body,
      duplex: 'half',
    } as RequestInit)
    let uploadSettled = false
    const trackedUpload = upload.finally(() => {
      uploadSettled = true
    })
    // Attach a rejection handler now so cleanup cannot report an unhandled
    // rejection when an assertion fails before the upload is awaited.
    void trackedUpload.then(
      () => options.onUploadSettled?.('fulfilled'),
      () => options.onUploadSettled?.('rejected'),
    )

    await waitFor(
      'upload to hold the workspace lock',
      () =>
        existsSync(
          workspaceLockPath(
            workspaceIdForEmail('alice@example.test'),
            server.workspacesDir,
          ),
        ),
      10_000,
    )
    // The lock is a server-side signal that the upload handler is inside the
    // workspace lock and waiting on the gated body. The request must still be
    // pending when shutdown starts.
    expect(uploadSettled).toBe(false)
    if (options.failBeforeUploadAwait) {
      let assertionError: unknown
      try {
        // Deliberately fail before the upload request is awaited, then let the
        // finally block run the same cleanup path a real failure would run.
        expect(uploadSettled).toBe(true)
      } catch (error) {
        assertionError = error
      }
      if (!assertionError) throw new Error('Expected the forced assertion to fail.')
      throw new Error('Forced assertion failure before upload await', {
        cause: assertionError,
      })
    }

    server.proc.kill('SIGTERM')
    const during = await waitFor(
      'readiness to fail during shutdown',
      async () => {
        try {
          const response = await fetch(`${server.base}/api/ready`)
          if (response.status !== 503) return false
          return response
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(await during.json()).toMatchObject({
      ok: false,
      ready: false,
      shuttingDown: true,
    })

    const health = await fetch(`${server.base}/api/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true })

    releaseUpload()
    const uploadResponse = await upload
    expect(uploadResponse.status).toBe(200)
    await uploadResponse.arrayBuffer()

    const exited = await Promise.race([
      server.proc.exited.then(() => true),
      sleep(10_000).then(() => false),
    ])
    expect(exited).toBe(true)
    expect(server.proc.exitCode).toBe(0)
  } finally {
    if (options.forceUploadRejectionOnCleanup) {
      // Drop the server before the gated body finishes so the pending upload
      // rejects during cleanup and exercises the attached rejection handler.
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    releaseUpload()
    try {
      socket?.close()
    } catch {}
    await server.stop()
    if (upload) await upload.catch(() => {})
  }
}

test('readiness returns 503 during graceful shutdown while liveness stays 200', async () => {
  await runShutdownReadinessScenario()
})

test('cleanup after an assertion failure before the upload await leaves no unhandled rejection', async () => {
  const uploadOutcomes: ('fulfilled' | 'rejected')[] = []
  await expect(
    runShutdownReadinessScenario({
      failBeforeUploadAwait: true,
      forceUploadRejectionOnCleanup: true,
      onUploadSettled: (outcome) => {
        uploadOutcomes.push(outcome)
      },
    }),
  ).rejects.toThrow('Forced assertion failure before upload await')
  // Bun's test runner fails the run if any process-level unhandled rejection
  // is emitted. Give it a turn to report any rejection from cleanup.
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(uploadOutcomes).toEqual(['rejected'])
})

test('readiness passes in open local development without sign-in settings and rejects other methods', async () => {
  const server = await startTestServer('observability-ready-open-', {
    TERMINAL_ALLOWED_EMAILS: '',
    TERMINAL_SIGN_IN_CODE: '',
    TERMINAL_LOCAL_OPEN: '1',
  })
  try {
    const readyResponse = await fetch(`${server.base}/api/ready`)
    expect(readyResponse.status).toBe(200)
    expect(await readyResponse.json()).toEqual({
      ok: true,
      ready: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'local',
      authConfigured: false,
      signInRequired: false,
      shuttingDown: false,
    })
    const head = await fetch(`${server.base}/api/ready`, { method: 'HEAD' })
    expect(head.status).toBe(200)
    const post = await fetch(`${server.base}/api/ready`, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(await post.json()).toEqual({ error: 'Method not allowed.' })
  } finally {
    await server.stop()
  }
})
