import { expect } from 'bun:test'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'

export function ensureRuntimeDir(): string {
  const dir = join(projectRoot, '.runtime')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function runtimeTempDir(prefix: string): string {
  return mkdtempSync(join(ensureRuntimeDir(), prefix))
}

export const TEST_ALLOWED_EMAILS = 'alice@example.test,bob@example.test'
export const TEST_SIGN_IN_CODE = 'test-sign-in-code'
export const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdef'

export type CookieJar = Map<string, string>

export function authTestEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    TERMINAL_ALLOWED_EMAILS: TEST_ALLOWED_EMAILS,
    TERMINAL_SIGN_IN_CODE: TEST_SIGN_IN_CODE,
    TERMINAL_SESSION_SECRET: TEST_SESSION_SECRET,
    TERMINAL_LOCAL_OPEN: '',
    TERMINAL_HOST: '',
    TERMINAL_METRICS_TOKEN: '',
    GITHUB_OAUTH_CLIENT_ID: '',
    GITHUB_OAUTH_CLIENT_SECRET: '',
    TERMINAL_PUBLIC_URL: '',
    TERMINAL_GITHUB_OAUTH_BASE_URL: '',
    TERMINAL_GITHUB_API_BASE_URL: '',
  }
}

export function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

export function absorbCookies(response: Response, jar: CookieJar): string[] {
  const raw = response.headers.getSetCookie()
  for (const item of raw) {
    const pair = item.split(';')[0]
    const at = pair.indexOf('=')
    if (at > 0) {
      const name = pair.slice(0, at)
      const value = pair.slice(at + 1)
      if (!value) jar.delete(name)
      else jar.set(name, value)
    }
  }
  return raw
}

export async function signIn(
  base: string,
  jar: CookieJar,
  email = 'alice@example.test',
  code = TEST_SIGN_IN_CODE,
): Promise<Response> {
  const response = await fetch(`${base}/api/auth/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code }),
  })
  if (response.ok) absorbCookies(response, jar)
  return response
}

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

export type Terminal = {
  sessionId: string
  token: string
  jar: CookieJar
  controls: ServerMessage[]
  output: () => string
  send: (text: string) => void
  run: (body: string) => Promise<{ output: string; tag: string }>
  close: () => void
}

export async function openTerminal(
  base: string,
  port: number,
  jar: CookieJar,
): Promise<Terminal> {
  const sessionResponse = await fetch(`${base}/api/session`, {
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
    token,
    jar,
    controls,
    output,
    send,
    async run(body: string) {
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

export async function verifyZip(zipPath: string) {
  const script = [
    'import json, sys, zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as z:',
    '    names = z.namelist()',
    '    texts = {}',
    '    sizes = {}',
    '    for n in names:',
    '        if n.endswith("/"):',
    '            continue',
    '        info = z.getinfo(n)',
    '        sizes[n] = info.file_size',
    '        if info.file_size < 200:',
    '            texts[n] = z.read(n).decode("utf-8", "replace")',
    '    print(json.dumps({"bad": z.testzip(), "names": names, "texts": texts, "sizes": sizes}))',
  ].join('\n')
  const result = Bun.spawnSync(['python3', '-c', script, zipPath])
  expect(result.exitCode).toBe(0)
  const data = JSON.parse(result.stdout.toString()) as {
    bad: string | null
    names: string[]
    texts: Record<string, string>
    sizes: Record<string, number>
  }
  expect(data.bad).toBeNull()
  for (const name of data.names) {
    expect(name.startsWith('/')).toBe(false)
    expect(name.includes('\\')).toBe(false)
    expect(name.split('/')).not.toContain('..')
    expect(name.split('/')).not.toContain('.')
    expect(name.includes('.upload-')).toBe(false)
  }
  return data
}
