import { workspaceIdForEmail } from '../src/server/auth'
import type { ServerMessage } from '../src/shared/types'
import { startFakeGitHubOAuthServer } from './fake-github-oauth'

/** Image tag built by the scheduled E2B smoke workflow. */
export const E2B_SMOKE_IMAGE = 'coding-terminal:e2b-smoke'
/** Fixed test account used only by the image E2B smoke workflow. */
export const E2B_SMOKE_EMAIL = 'e2b-image-smoke@example.test'
export const E2B_SMOKE_OAUTH_CLIENT_ID = 'e2b-image-smoke-client-id'
export const E2B_SMOKE_OAUTH_CLIENT_SECRET =
  'e2b-image-smoke-oauth-secret-0123456789'
export const E2B_SMOKE_SESSION_SECRET =
  'e2b-image-smoke-session-secret-0123456789abcdef'

const CONTAINER_NAME = 'coding-terminal-e2b-smoke'
const VOLUME_NAME = 'coding-terminal-e2b-smoke-data'
const BASE_URL = 'http://127.0.0.1:3000'
const FAKE_OAUTH_PORT = 18081
const CONTAINER_OAUTH_URL = `http://host.docker.internal:${FAKE_OAUTH_PORT}`
const READY_TIMEOUT_MS = 180_000
const SESSION_READY_TIMEOUT_MS = 150_000
const COMMAND_TIMEOUT_MS = 60_000
const END_TIMEOUT_MS = 60_000

export type DockerRunArgsOptions = {
  image: string
  hasTemplate: boolean
}

/** Container arguments for the production image E2B smoke test. */
export function dockerRunArgs({ image, hasTemplate }: DockerRunArgsOptions): string[] {
  const args = [
    'run',
    '-d',
    '--name',
    CONTAINER_NAME,
    '-p',
    '127.0.0.1:3000:3000',
    '-v',
    `${VOLUME_NAME}:/data/workspaces`,
    // Inherit the E2B secrets from the step environment so they never appear
    // in process arguments. The image sets NODE_ENV=production and
    // CONTAINER_RUNTIME=managed; the test-only skip flag is not passed.
    '--env',
    'E2B_API_KEY',
  ]
  if (hasTemplate) args.push('--env', 'E2B_TEMPLATE')
  args.push(
    '--add-host',
    'host.docker.internal:host-gateway',
    '-e',
    `TERMINAL_ALLOWED_EMAILS=${E2B_SMOKE_EMAIL}`,
    '-e',
    `GITHUB_OAUTH_CLIENT_ID=${E2B_SMOKE_OAUTH_CLIENT_ID}`,
    '-e',
    `GITHUB_OAUTH_CLIENT_SECRET=${E2B_SMOKE_OAUTH_CLIENT_SECRET}`,
    '-e',
    `TERMINAL_GITHUB_OAUTH_BASE_URL=${CONTAINER_OAUTH_URL}`,
    '-e',
    `TERMINAL_GITHUB_API_BASE_URL=${CONTAINER_OAUTH_URL}`,
    '-e',
    `TERMINAL_PUBLIC_URL=${BASE_URL}`,
    '-e',
    `TERMINAL_SESSION_SECRET=${E2B_SMOKE_SESSION_SECRET}`,
    image,
  )
  return args
}

type CommandResult = { exitCode: number; stdout: string; stderr: string }

function docker(args: string[], options: { allowFailure?: boolean } = {}): CommandResult {
  const result = Bun.spawnSync(['docker', ...args], {
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const output = {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  }
  if (!options.allowFailure && result.exitCode !== 0) {
    const detail = (output.stderr || output.stdout).trim().slice(0, 800)
    throw new Error(`docker ${args[0] ?? ''} failed with exit code ${result.exitCode}: ${detail}`)
  }
  return output
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${label}.`)
    }
    await sleep(100)
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${label}.`)),
      timeoutMs,
    )
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

type CookieJar = Map<string, string>

function absorbCookies(headers: Headers, jar: CookieJar): void {
  for (const raw of headers.getSetCookie()) {
    const pair = raw.split(';', 1)[0] ?? ''
    const separator = pair.indexOf('=')
    if (separator <= 0) continue
    const name = pair.slice(0, separator)
    const value = pair.slice(separator + 1)
    if (value) jar.set(name, value)
    else jar.delete(name)
  }
}

function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

/** Best-effort session end used when the smoke flow fails partway through. */
async function requestSessionEnd(
  base: string,
  jar: CookieJar,
  timeoutMs: number,
): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
      signal: controller.signal,
    })
    if (!response.ok) return false
    absorbCookies(response.headers, jar)
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function controlError(controls: ServerMessage[]): string | null {
  const error = controls.find(
    (message): message is Extract<ServerMessage, { type: 'error' }> => message.type === 'error',
  )
  return error ? error.message : null
}

function controlEnded(controls: ServerMessage[]): Extract<ServerMessage, { type: 'ended' }> | undefined {
  return controls.find(
    (message): message is Extract<ServerMessage, { type: 'ended' }> => message.type === 'ended',
  )
}

type LiveSocket = {
  ws: WebSocket
  controls: ServerMessage[]
  output: () => string
  closed: Promise<{ code: number; reason: string }>
  close: () => void
}

async function openSessionSocket(base: string, jar: CookieJar): Promise<LiveSocket> {
  const sessionResponse = await fetch(`${base}/api/session`, {
    headers: { Cookie: cookieHeader(jar) },
  })
  if (sessionResponse.status !== 200) {
    const body = await sessionResponse.text()
    throw new Error(
      `Session token request failed with HTTP ${sessionResponse.status}: ${body.slice(0, 200)}`,
    )
  }
  absorbCookies(sessionResponse.headers, jar)
  const sessionBody = (await sessionResponse.json()) as { token?: unknown }
  if (typeof sessionBody.token !== 'string' || !sessionBody.token) {
    throw new Error('Session token response did not include a token.')
  }
  const url = new URL(base)
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket
  const ws = new BunWebSocket(
    `ws://${url.host}/ws?token=${encodeURIComponent(sessionBody.token)}`,
    { headers: { Cookie: cookieHeader(jar) } },
  )
  ws.binaryType = 'arraybuffer'

  const controls: ServerMessage[] = []
  let raw = ''
  const decoder = new TextDecoder()
  let resolveClosed: (value: { code: number; reason: string }) => void = () => {}
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    resolveClosed = resolve
  })
  let resolveOpen: () => void = () => {}
  let rejectOpen: (error: Error) => void = () => {}
  const opened = new Promise<void>((resolve, reject) => {
    resolveOpen = resolve
    rejectOpen = reject
  })
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      controls.push(JSON.parse(event.data) as ServerMessage)
    } else if (event.data instanceof ArrayBuffer) {
      raw += decoder.decode(event.data, { stream: true })
    }
  }
  ws.onopen = () => resolveOpen()
  ws.onerror = () => rejectOpen(new Error('WebSocket connection failed.'))
  ws.onclose = (event) => {
    resolveClosed({ code: event.code, reason: event.reason })
    rejectOpen(
      new Error(`WebSocket closed before open (${event.code} ${event.reason}).`),
    )
  }
  await withTimeout(opened, 30_000, 'WebSocket open')
  return {
    ws,
    controls,
    output: () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ''),
    closed,
    close() {
      try {
        ws.close()
      } catch {}
    },
  }
}

export type RunTerminalSessionOptions = {
  email?: string
  /** Host URL for the fake OAuth provider when its container URL differs. */
  oauthAuthorizeBaseUrl?: string
  readyTimeoutMs?: number
  expectManagedQuotas?: boolean
  commandTimeoutMs?: number
  endTimeoutMs?: number
  cleanupTimeoutMs?: number
}

export type TerminalSessionResult = {
  tag: string
  email: string
  savedContent: string
}

/**
 * Signs in, opens a terminal session, runs a command, stops the session, and
 * checks that the server reports cleanup. This uses the same browser API as
 * the web page and the real server tests.
 */
async function signInWithGitHub(
  base: string,
  jar: CookieJar,
  options: RunTerminalSessionOptions,
): Promise<void> {
  const start = await fetch(`${base}/api/auth/github/start`, { redirect: 'manual' })
  absorbCookies(start.headers, jar)
  const authorizeLocation = start.headers.get('location')
  if (start.status !== 302 || !authorizeLocation) {
    const body = await start.text()
    throw new Error(
      `GitHub sign-in start failed with HTTP ${start.status}: ${body.slice(0, 200)}`,
    )
  }
  let authorizeUrl = new URL(authorizeLocation)
  if (options.oauthAuthorizeBaseUrl) {
    const replacement = new URL(options.oauthAuthorizeBaseUrl)
    authorizeUrl = new URL(
      `${authorizeUrl.pathname}${authorizeUrl.search}`,
      replacement.origin,
    )
  }
  const authorize = await fetch(authorizeUrl, {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(jar) },
  })
  absorbCookies(authorize.headers, jar)
  const callbackLocation = authorize.headers.get('location')
  if (authorize.status !== 302 || !callbackLocation) {
    const body = await authorize.text()
    throw new Error(
      `Fake GitHub authorize failed with HTTP ${authorize.status}: ${body.slice(0, 200)}`,
    )
  }
  const callback = await fetch(callbackLocation, {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(jar) },
  })
  absorbCookies(callback.headers, jar)
  const finishLocation = callback.headers.get('location')
  if (callback.status !== 303 || finishLocation !== '/' || !jar.has('ct_user')) {
    const body = await callback.text()
    throw new Error(
      `GitHub sign-in callback failed with HTTP ${callback.status} (${finishLocation ?? 'no redirect'}): ${body.slice(0, 200)}`,
    )
  }
}

export async function runTerminalSession(
  base: string,
  options: RunTerminalSessionOptions = {},
): Promise<TerminalSessionResult> {
  const email = options.email ?? E2B_SMOKE_EMAIL
  const jar: CookieJar = new Map()
  await signInWithGitHub(base, jar, options)

  const socket = await openSessionSocket(base, jar)
  let sessionEnded = false
  try {
    const ready = await waitFor(
      'managed sandbox ready',
      () => {
        const message = controlError(socket.controls)
        if (message) throw new Error(`Server error: ${message}`)
        const ended = controlEnded(socket.controls)
        if (ended) throw new Error(`Session ended before it was ready: ${ended.message}`)
        return (
          socket.controls.find(
            (control): control is Extract<ServerMessage, { type: 'ready' }> =>
              control.type === 'ready',
          ) ?? false
        )
      },
      options.readyTimeoutMs ?? SESSION_READY_TIMEOUT_MS,
    )
    if (
      options.expectManagedQuotas !== false &&
      (ready.sandboxMemoryQuota !== 'managed' ||
        ready.sandboxCpuQuota !== 'managed')
    ) {
      throw new Error('The ready message did not report the managed runtime quotas.')
    }

    const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${tag}; echo "IMAGE-$T-$((6*7))"; printf 'image-smoke-%s\\n' "$T" > /root/e2b-image-smoke.txt; echo "IMAGE-$T-DONE"\r`,
      }),
    )
    await waitFor(
      'terminal output',
      () => {
        const message = controlError(socket.controls)
        if (message) throw new Error(`Server error: ${message}`)
        const ended = controlEnded(socket.controls)
        if (ended) throw new Error(`Session ended before command output: ${ended.message}`)
        return socket.output().includes(`IMAGE-${tag}-DONE`)
      },
      options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
    )
    const output = socket.output()
    if (!output.includes(`IMAGE-${tag}-42`)) {
      throw new Error('Terminal output did not include the expected command result.')
    }
    if (controlError(socket.controls) || controlEnded(socket.controls)) {
      throw new Error('Session reported an error or ended during the command.')
    }

    const endResponse = await fetch(`${base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
    })
    if (endResponse.status !== 200) {
      const body = await endResponse.text()
      throw new Error(
        `Session end failed with HTTP ${endResponse.status}: ${body.slice(0, 200)}`,
      )
    }
    absorbCookies(endResponse.headers, jar)
    sessionEnded = true

    const ended = await waitFor(
      'session ended message',
      () => {
        const message = controlEnded(socket.controls)
        if (message) return message
        const error = controlError(socket.controls)
        if (error) throw new Error(`Server error: ${error}`)
        return false
      },
      options.endTimeoutMs ?? END_TIMEOUT_MS,
    )
    if (!ended.message.includes('Your files in /root are saved.')) {
      throw new Error(`Unexpected session ended message: ${ended.message}`)
    }
    const closed = await withTimeout(socket.closed, 30_000, 'WebSocket close after session end')
    if (closed.code !== 1000 || closed.reason !== 'stopped') {
      throw new Error(
        `Unexpected WebSocket close after session end: ${closed.code} ${closed.reason}`,
      )
    }

    await waitFor(
      'session cleanup',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          const data = (await response.json()) as { sessions?: unknown }
          return data.sessions === 0
        } catch {
          return false
        }
      },
      options.cleanupTimeoutMs ?? 20_000,
    )

    return {
      tag,
      email,
      savedContent: `image-smoke-${tag}\n`,
    }
  } finally {
    // End the session on failure too, so a real managed sandbox is stopped
    // instead of waiting for its timeout.
    if (!sessionEnded) await requestSessionEnd(base, jar, 30_000)
    socket.close()
  }
}

async function waitForContainerReady(
  base: string,
): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  let lastProblem = 'no response yet'
  while (Date.now() < deadline) {
    const running = docker(
      ['inspect', '--format', '{{.State.Running}}', CONTAINER_NAME],
      { allowFailure: true },
    )
    if (running.exitCode === 0 && running.stdout.trim() === 'false') {
      const status = docker(
        ['inspect', '--format', '{{.State.Status}}', CONTAINER_NAME],
        { allowFailure: true },
      )
      throw new Error(
        `Container stopped before it became ready (status: ${status.stdout.trim() || 'unknown'}).`,
      )
    }
    if (running.exitCode !== 0) {
      lastProblem = 'container was not found'
    } else {
      try {
        const response = await fetch(`${base}/api/ready`)
        const body = await response.text()
        if (response.ok) {
          const data = JSON.parse(body) as { ready?: unknown }
          if (data.ready === true) return
        }
        lastProblem = `readiness HTTP ${response.status}: ${body.slice(0, 200)}`
      } catch (error) {
        lastProblem = error instanceof Error ? error.message : String(error)
      }
    }
    await sleep(2000)
  }
  throw new Error(`Timed out waiting for the production image to become ready (${lastProblem}).`)
}

async function runDockerSmoke(): Promise<void> {
  const apiKey = (process.env.E2B_API_KEY ?? '').trim()
  if (!apiKey) {
    throw new Error('E2B_API_KEY is required to run the production image E2B smoke test.')
  }
  const image = process.argv[2]?.trim() || E2B_SMOKE_IMAGE
  const hasTemplate = Boolean((process.env.E2B_TEMPLATE ?? '').trim())

  docker(['rm', '-f', CONTAINER_NAME], { allowFailure: true })
  docker(['volume', 'rm', VOLUME_NAME], { allowFailure: true })
  const fakeOAuth = await startFakeGitHubOAuthServer({
    hostname: '0.0.0.0',
    port: FAKE_OAUTH_PORT,
    clientId: E2B_SMOKE_OAUTH_CLIENT_ID,
    clientSecret: E2B_SMOKE_OAUTH_CLIENT_SECRET,
    email: E2B_SMOKE_EMAIL,
  })
  let started = false
  try {
    docker(['volume', 'create', VOLUME_NAME])
    const run = docker(dockerRunArgs({ image, hasTemplate }))
    if (!run.stdout.trim()) {
      throw new Error('docker run did not return a container ID.')
    }
    started = true

    await waitForContainerReady(BASE_URL)
    const healthResponse = await fetch(`${BASE_URL}/api/health`)
    if (!healthResponse.ok) {
      throw new Error(`Health check failed with HTTP ${healthResponse.status}.`)
    }
    const health = (await healthResponse.json()) as Record<string, unknown>
    if (
      health.ok !== true ||
      health.runtime !== 'managed' ||
      health.containerImageReady !== true ||
      health.workspaceStoreReady !== true ||
      health.authConfigured !== true ||
      health.signInRequired !== true
    ) {
      throw new Error(`Unexpected production image health response: ${JSON.stringify(health)}`)
    }

    const session = await runTerminalSession(BASE_URL, {
      oauthAuthorizeBaseUrl: fakeOAuth.localUrl,
    })
    const savedPath = `/data/workspaces/${workspaceIdForEmail(session.email)}/root/e2b-image-smoke.txt`
    const saved = docker(['exec', '-u', 'bun', CONTAINER_NAME, 'cat', savedPath])
    if (saved.stdout !== session.savedContent) {
      throw new Error(
        `Saved workspace file did not match the expected content at ${savedPath}.`,
      )
    }

    console.log(`Production image E2B session passed for ${image}.`)
    console.log(`Template: ${hasTemplate ? 'from E2B_TEMPLATE' : 'E2B default base template'}.`)
  } catch (error) {
    if (started) {
      const logs = docker(['logs', CONTAINER_NAME], { allowFailure: true })
      const text = `${logs.stdout}${logs.stderr}`.trim()
      if (text) {
        console.error(`Container logs:\n${text.slice(-4000)}`)
      }
    }
    throw error
  } finally {
    await fakeOAuth.stop()
    // Prefer a graceful stop so server shutdown can stop any live sandbox
    // before the container is removed.
    if (started) {
      docker(['stop', '--time', '30', CONTAINER_NAME], { allowFailure: true })
    }
    docker(['rm', '-f', CONTAINER_NAME], { allowFailure: true })
    docker(['volume', 'rm', VOLUME_NAME], { allowFailure: true })
  }
}

if (import.meta.main) {
  runDockerSmoke().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    },
  )
}
