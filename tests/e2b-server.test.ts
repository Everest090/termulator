import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import {
  connectSocket,
  freePort,
  readSessionAuditEvents,
  sleep,
  waitFor,
  type TerminalSocket,
} from './e2e-helpers'
import {
  absorbCookies,
  authTestEnv,
  cookieHeader,
  signIn,
  type CookieJar,
} from './test-helpers'

const smokeRequested = process.env.E2B_SMOKE === '1'

setDefaultTimeout(150_000)

test.skipIf(!smokeRequested)(
  'real managed server runs a terminal session over WebSocket and cleans up',
  async () => {
    const apiKey = process.env.E2B_API_KEY?.trim()
    if (!apiKey) throw new Error('E2B_API_KEY is required when E2B_SMOKE=1')
    const template = process.env.E2B_TEMPLATE?.trim() || undefined

    const tempRoot = mkdtempSync(join(tmpdir(), 'e2b-server-'))
    const workspacesDir = join(tempRoot, 'workspaces')
    const auditLog = join(tempRoot, 'audit.jsonl')
    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        ...authTestEnv(),
        CONTAINER_RUNTIME: 'managed',
        E2B_API_KEY: apiKey,
        E2B_TEMPLATE: template ?? '',
        PORT: String(port),
        TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
        TERMINAL_WORKSPACES_DIR: workspacesDir,
        TERMINAL_AUDIT_LOG: auditLog,
        TERMINAL_METRICS_TOKEN: '',
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })

    const jar: CookieJar = new Map()
    let socket: TerminalSocket | undefined
    let ended = false
    try {
      const health = await waitFor(
        'managed server health',
        async () => {
          try {
            const response = await fetch(`${base}/api/health`)
            if (!response.ok) return false
            const data = (await response.json()) as {
              ok?: boolean
              containerImageReady?: boolean
              runtime?: string
              authConfigured?: boolean
              signInRequired?: boolean
              sessions?: number
            }
            if (
              !data.ok ||
              data.runtime !== 'managed' ||
              !data.containerImageReady ||
              !data.authConfigured ||
              !data.signInRequired ||
              data.sessions !== 0
            ) {
              return false
            }
            return data
          } catch {
            return false
          }
        },
        30_000,
      )
      expect(health.runtime).toBe('managed')

      expect((await signIn(base, jar, 'alice@example.test')).status).toBe(200)
      socket = await connectSocket(base, port, jar)
      const ready = await waitFor(
        'managed sandbox ready',
        () => {
          const error = socket!.controls.find(
            (message): message is Extract<ServerMessage, { type: 'error' }> =>
              message.type === 'error',
          )
          if (error) throw new Error(`Server error: ${error.message}`)
          return (
            socket!.controls.find(
              (message): message is Extract<ServerMessage, { type: 'ready' }> =>
                message.type === 'ready',
            ) ?? false
          )
        },
        90_000,
      )
      expect(ready).toMatchObject({
        sandboxMemoryQuota: 'managed',
        sandboxCpuQuota: 'managed',
      })

      // Send one command through the app WebSocket and wait for its output.
      const tag = Math.random().toString(36).slice(2, 8)
      socket.ws.send(
        JSON.stringify({
          type: 'input',
          data: `T=${tag}; echo "APP-$T-$((6*7))"; echo "CWD-$T-$(pwd)"; printf 'app-e2e-%s\\n' "$T" > /root/app-e2e.txt; echo "APP-$T-DONE"\r`,
        }),
      )
      await waitFor(
        'terminal output through WebSocket',
        () => socket!.output().includes(`APP-${tag}-DONE`),
        30_000,
      )
      const output = socket.output()
      expect(output).toContain(`APP-${tag}-42`)
      expect(output).toContain(`CWD-${tag}-/root`)
      expect(socket.controls.find((message) => message.type === 'error')).toBeUndefined()
      expect(socket.controls.find((message) => message.type === 'ended')).toBeUndefined()

      const endResponse = await fetch(`${base}/api/session/end`, {
        method: 'POST',
        headers: { Cookie: cookieHeader(jar) },
      })
      expect(endResponse.status).toBe(200)
      absorbCookies(endResponse, jar)
      ended = true

      const endedMessage = await waitFor(
        'session ended message',
        () =>
          socket!.controls.find(
            (message): message is Extract<ServerMessage, { type: 'ended' }> =>
              message.type === 'ended',
          ) ?? false,
        30_000,
      )
      expect(endedMessage.message).toContain('Your files in /root are saved.')
      expect(await socket.closed).toEqual({ code: 1000, reason: 'stopped' })

      const savedPath = join(
        workspacesDir,
        workspaceIdForEmail('alice@example.test'),
        'root',
        'app-e2e.txt',
      )
      expect(readFileSync(savedPath, 'utf8')).toBe(`app-e2e-${tag}\n`)

      const after = await waitFor(
        'session cleanup',
        async () => {
          const response = await fetch(`${base}/api/health`)
          const data = (await response.json()) as { sessions?: number }
          return data.sessions === 0 ? data : false
        },
        20_000,
      )
      expect(after.sessions).toBe(0)

      const events = readSessionAuditEvents(auditLog, socket.sessionId)
      expect(events).toContainEqual(
        expect.objectContaining({ event: 'session.started', runtime: 'managed' }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'session.ended',
          runtime: 'managed',
          reason: 'stopped',
          saved: true,
        }),
      )
    } finally {
      if (!ended && jar.size > 0 && serverProc.exitCode === null) {
        try {
          await fetch(`${base}/api/session/end`, {
            method: 'POST',
            headers: { Cookie: cookieHeader(jar) },
            signal: AbortSignal.timeout(30_000),
          })
        } catch {}
      }
      try {
        socket?.close()
      } catch {}
      if (serverProc.exitCode === null) {
        try {
          serverProc.kill('SIGTERM')
        } catch {}
        const exited = await Promise.race([
          serverProc.exited.then(() => true),
          sleep(15_000).then(() => false),
        ])
        if (!exited) {
          try {
            serverProc.kill('SIGKILL')
          } catch {}
          await serverProc.exited
        }
      }
      rmSync(tempRoot, { recursive: true, force: true })
    }
  },
)
