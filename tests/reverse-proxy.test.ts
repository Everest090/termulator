import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { projectRoot, rootfsReady } from '../src/server/container'
import { runtimeTempDir, TEST_SIGN_IN_CODE } from './test-helpers'

setDefaultTimeout(90_000)

const PROXY_CONFIG = readFileSync(join(projectRoot, 'deploy/nginx/coding-terminal.conf'), 'utf8')
const UPLOAD_BODY_BYTES = 33 * 1024 * 1024
const UPLOAD_FILE_BYTES = 7 * 1024 * 1024 + 768 * 1024
const UPLOAD_FILE_NAMES = [
  'proxy-big-1.bin',
  'proxy-big-2.bin',
  'proxy-big-3.bin',
  'proxy-big-4.bin',
]

type Reply = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
  setCookie: string[]
}

type RequestOptions = {
  port: number
  method?: string
  path: string
  headers?: Record<string, string>
  body?: Buffer | string
  ca?: string
  timeoutMs?: number
}

function tailText(text: string, max = 2000): string {
  const trimmed = text.trimEnd()
  return trimmed.length > max ? `...${trimmed.slice(-max)}` : trimmed
}

function readTextFile(path: string, max = 2000): string {
  try {
    return tailText(readFileSync(path, 'utf8'), max)
  } catch (error) {
    return `<could not read: ${error instanceof Error ? error.message : String(error)}>`
  }
}

function readNginxPid(root: string): string {
  try {
    const pid = readFileSync(join(root, 'nginx.pid'), 'utf8').trim()
    return /^\d+$/.test(pid) ? pid : ''
  } catch {
    return ''
  }
}

function listDir(path: string): string {
  try {
    const names = readdirSync(path)
    if (names.length === 0) return '<empty>'
    return names
      .map((name) => {
        try {
          return `${name}(${lstatSync(join(path, name)).size})`
        } catch {
          return name
        }
      })
      .join(', ')
  } catch (error) {
    return `<could not list: ${error instanceof Error ? error.message : String(error)}>`
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Runs a helper command without blocking the test process, with a hard timeout. */
async function runCommand(
  command: string,
  args: string[],
  timeoutMs = 30_000,
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([command, ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  let stdout = ''
  let stderr = ''
  const pump = async (stream: ReadableStream<Uint8Array>, onText: (text: string) => void) => {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        onText(decoder.decode(value, { stream: true }))
      }
    } catch {}
  }
  const pumps = Promise.all([
    pump(proc.stdout, (text) => {
      stdout = (stdout + text).slice(-8000)
    }),
    pump(proc.stderr, (text) => {
      stderr = (stderr + text).slice(-8000)
    }),
  ])
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try {
      proc.kill('SIGKILL')
    } catch {}
  }, timeoutMs)
  const exitCode = await proc.exited
  clearTimeout(timer)
  await Promise.race([pumps, sleep(2_000)])
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim(), timedOut }
}

async function waitExit(proc: ReturnType<typeof Bun.spawn>, timeoutMs = 5_000): Promise<void> {
  await Promise.race([proc.exited.catch(() => {}), sleep(timeoutMs)])
}

type TrackedProcess = { label: string; proc: ReturnType<typeof Bun.spawn> }
const trackedProcesses: TrackedProcess[] = []
const stepWatch = { label: 'idle', since: Date.now() }
const activeDiagnostics: {
  tempRoot?: string
  home?: string
  terminal?: { ws: WebSocket; controls: unknown[]; output: () => string }
  appLogs?: () => string
} = {}

function markStep(label: string): void {
  stepWatch.label = label
  stepWatch.since = Date.now()
}

function readProcState(pid: number | undefined): string {
  if (!pid) return 'no pid'
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8')
    return status.match(/^State:\s*(.+)$/m)?.[1]?.trim() ?? 'unknown'
  } catch {
    return 'gone'
  }
}

/** Dumps what the test is waiting for and the state of every helper process. */
function collectDiagnostics(): string {
  const lines: string[] = []
  try {
    lines.push(`stuck step: ${stepWatch.label} for ${Date.now() - stepWatch.since} ms`)
    for (const { label, proc } of trackedProcesses) {
      lines.push(
        `process ${label}: pid=${proc.pid} exitCode=${proc.exitCode} state=${readProcState(proc.pid)}`,
      )
    }
    const { tempRoot, home, terminal, appLogs } = activeDiagnostics
    if (appLogs) lines.push(appLogs())
    if (terminal) {
      lines.push(
        `terminal ws state: ${terminal.ws.readyState} controls: ${JSON.stringify(terminal.controls)}`,
      )
      lines.push(`terminal output:\n${tailText(terminal.output(), 2500) || '<empty>'}`)
    }
    if (home) lines.push(`home: ${listDir(home)}`)
    if (tempRoot) {
      lines.push(`tempRoot: ${listDir(tempRoot)}`)
      try {
        for (const name of readdirSync(tempRoot)) {
          if (!name.includes('-proxy-')) continue
          const root = join(tempRoot, name)
          lines.push(
            `proxy ${name}: pid=${readNginxPid(root) || '<none>'} pidRaw=${readTextFile(join(root, 'nginx.pid'), 60) || '<empty>'}`,
          )
          lines.push(`  error.log: ${readTextFile(join(root, 'error.log'), 1500) || '<empty>'}`)
          lines.push(`  access.log: ${readTextFile(join(root, 'access.log'), 800) || '<empty>'}`)
        }
      } catch {}
    }
  } catch (error) {
    lines.push(`diagnostics failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return lines.join('\n')
}

function request({
  port,
  method = 'GET',
  path,
  headers = {},
  body,
  ca,
  timeoutMs = 15_000,
}: RequestOptions) {
  return new Promise<Reply>((resolve, reject) => {
    const makeRequest = ca ? httpsRequest : httpRequest
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let req: ReturnType<typeof makeRequest> | null = null
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        req?.destroy()
      } catch {}
      reject(error)
    }
    req = makeRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        // Use a fresh connection for every request. Bun's default keep-alive
        // agent can reuse a socket that nginx closed after an early 413
        // response, which stalls the next request for about five seconds.
        agent: false,
        headers: {
          ...headers,
          ...(body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) }),
        },
        ...(ca ? { ca, servername: 'localhost' } : {}),
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          const responseHeaders = res.headers
          resolve({
            status: res.statusCode ?? 0,
            headers: responseHeaders,
            body: Buffer.concat(chunks),
            setCookie: (responseHeaders['set-cookie'] as string[] | undefined) ?? [],
          })
        })
        res.on('error', fail)
        res.on('aborted', () =>
          fail(new Error(`${method} ${path} on port ${port}: response ended early`)),
        )
      },
    )
    timer = setTimeout(() => {
      fail(new Error(`${method} ${path} on port ${port} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    req.on('error', fail)
    req.end(body)
  })
}

function cookieHeader(setCookies: string[]): string {
  return setCookies.map((item) => item.split(';')[0]!).join('; ')
}

function setCookieValue(setCookies: string[], name: string): string | undefined {
  for (const item of setCookies) {
    const pair = item.split(';')[0]!
    if (pair.startsWith(`${name}=`)) return pair.slice(name.length + 1)
  }
  return undefined
}

function nginxBinary(): string | null {
  const candidates = [
    process.env.NGINX_BIN,
    Bun.which('nginx'),
    '/usr/sbin/nginx',
    '/usr/local/sbin/nginx',
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

class PortConflictError extends Error {}

/**
 * Reserves distinct loopback ports by holding one listener per port until all
 * of them are chosen. Releasing each probe before choosing the next one let
 * the kernel hand out the same port twice.
 */
async function reserveDistinctPorts(count: number): Promise<number[]> {
  const probes: ReturnType<typeof Bun.serve>[] = []
  try {
    for (let i = 0; i < count; i++) {
      probes.push(Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') }))
    }
    const ports: number[] = []
    for (const probe of probes) {
      if (!probe.port) {
        throw new Error('Could not reserve distinct free ports for the reverse proxy test')
      }
      ports.push(probe.port)
    }
    if (new Set(ports).size !== ports.length) {
      throw new Error('Could not reserve distinct free ports for the reverse proxy test')
    }
    return ports
  } finally {
    await Promise.all(probes.map((probe) => probe.stop(true).catch(() => {})))
  }
}

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
  describe?: () => string,
): Promise<T> {
  const timeoutError = () => {
    let details = ''
    try {
      details = describe?.() ?? ''
    } catch (error) {
      details = `could not collect details: ${error instanceof Error ? error.message : String(error)}`
    }
    return new Error(`Timed out waiting for ${label}${details ? `\n${details}` : ''}`)
  }
  const deadline = Date.now() + timeoutMs
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    const pending: { timer: ReturnType<typeof setTimeout> | null } = { timer: null }
    const expire = new Promise<never>((_, reject) => {
      pending.timer = setTimeout(() => reject(timeoutError()), remaining)
    })
    try {
      const value = await Promise.race([Promise.resolve().then(check), expire])
      if (value) return value
    } finally {
      if (pending.timer) clearTimeout(pending.timer)
    }
    const pause = Math.min(50, deadline - Date.now())
    if (pause <= 0) break
    await new Promise((resolve) => setTimeout(resolve, pause))
  }
  throw timeoutError()
}

function replaceOnce(source: string, from: string, to: string): string {
  const parts = source.split(from)
  expect(parts.length).toBe(2)
  return parts.join(to)
}

function replaceAll(source: string, from: string, to: string): string {
  const parts = source.split(from)
  expect(parts.length).toBeGreaterThan(1)
  return parts.join(to)
}

function testSiteConfig(options: {
  httpPort: number
  httpsPort: number
  upstream: string
  certPath: string
  keyPath: string
}): string {
  let site = PROXY_CONFIG
  site = replaceOnce(site, '    listen 80;\n', `    listen 127.0.0.1:${options.httpPort};\n`)
  site = replaceOnce(site, '    listen [::]:80;\n', '    # IPv6 listener removed for the test.\n')
  site = replaceAll(site, 'server_name terminal.example.com;', 'server_name 127.0.0.1;')
  site = replaceOnce(
    site,
    '    listen 443 ssl http2;\n',
    `    listen 127.0.0.1:${options.httpsPort} ssl http2;\n`,
  )
  site = replaceOnce(
    site,
    '    listen [::]:443 ssl http2;\n',
    '    # IPv6 listener removed for the test.\n',
  )
  site = replaceOnce(
    site,
    '    ssl_certificate /etc/letsencrypt/live/terminal.example.com/fullchain.pem;\n',
    `    ssl_certificate ${options.certPath};\n`,
  )
  site = replaceOnce(
    site,
    '    ssl_certificate_key /etc/letsencrypt/live/terminal.example.com/privkey.pem;\n',
    `    ssl_certificate_key ${options.keyPath};\n`,
  )
  site = replaceOnce(
    site,
    'return 308 https://$host$request_uri;',
    `return 308 https://$host:${options.httpsPort}$request_uri;`,
  )
  return replaceOnce(site, 'proxy_pass http://127.0.0.1:3000;', `proxy_pass ${options.upstream};`)
}

function openWebSocketUpgrade(options: {
  port: number
  ca: string
  path: string
  host?: string
  extraHeaders?: string[]
}): Promise<{ socket: ReturnType<typeof tlsConnect>; responseHead: string }> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(
      {
        host: '127.0.0.1',
        port: options.port,
        ca: options.ca,
        servername: 'localhost',
      },
      () => {
        socket.write(
          [
            `GET ${options.path} HTTP/1.1`,
            `Host: ${options.host ?? 'terminal.example.com'}`,
            ...(options.extraHeaders ?? []),
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            '',
            '',
          ].join('\r\n'),
        )
      },
    )
    let response = ''
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      try {
        socket.destroy()
      } catch {}
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      response += chunk.toString('latin1')
      if (response.includes('\r\n\r\n')) {
        settled = true
        socket.setTimeout(0)
        socket.off('data', onData)
        resolve({ socket, responseHead: response.split('\r\n\r\n', 1)[0]! })
      }
    }
    socket.setTimeout(10_000, () => fail(new Error('WebSocket upgrade timed out')))
    socket.on('data', onData)
    socket.on('error', (error) => fail(error))
  })
}

async function prepareNginxInstance(nginx: string, root: string, site: string): Promise<string> {
  mkdirSync(root, { recursive: true })
  for (const dir of ['body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  const sitePath = join(root, 'site.conf')
  writeFileSync(sitePath, site)
  const configPath = join(root, 'nginx.conf')
  writeFileSync(
    configPath,
    [
      `pid ${join(root, 'nginx.pid')};`,
      `error_log ${join(root, 'error.log')} notice;`,
      'events { worker_connections 64; }',
      'http {',
      `    access_log ${join(root, 'access.log')};`,
      ...[
        ['client_body_temp_path', 'body'],
        ['proxy_temp_path', 'proxy'],
        ['fastcgi_temp_path', 'fastcgi'],
        ['uwsgi_temp_path', 'uwsgi'],
        ['scgi_temp_path', 'scgi'],
      ].map(([directive, name]) => `    ${directive} ${join(root, name!)};`),
      `    include ${sitePath};`,
      '}',
      '',
    ].join('\n'),
  )
  const configCheck = await runCommand(nginx, ['-t', '-p', root, '-c', configPath], 15_000)
  if (configCheck.timedOut) {
    throw new Error(
      `nginx config test timed out:\n${configCheck.stderr || configCheck.stdout || '<no output>'}`,
    )
  }
  if (configCheck.exitCode !== 0) {
    throw new Error(
      `nginx rejected the example config: ${configCheck.stderr || configCheck.stdout}`,
    )
  }
  return configPath
}

function buildLargeUploadBody(): { body: Buffer; boundary: string } {
  const boundary = '----coding-terminal-proxy-33mib'
  const fileData = Buffer.alloc(UPLOAD_FILE_BYTES, 0x61)
  const chunks: Buffer[] = []
  const pushText = (text: string) => chunks.push(Buffer.from(text, 'utf8'))
  for (const name of UPLOAD_FILE_NAMES) {
    pushText(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    )
    chunks.push(fileData)
    pushText('\r\n')
  }
  const paddingHead = `--${boundary}\r\nContent-Disposition: form-data; name="padding"\r\n\r\n`
  const tail = `\r\n--${boundary}--\r\n`
  const fixedBytes =
    chunks.reduce((sum, chunk) => sum + chunk.length, 0) +
    Buffer.byteLength(paddingHead) +
    Buffer.byteLength(tail)
  const paddingBytes = UPLOAD_BODY_BYTES - fixedBytes
  if (paddingBytes <= 0) throw new Error('Upload test files exceed the intended request body')
  pushText(paddingHead)
  chunks.push(Buffer.alloc(paddingBytes, 0x70))
  pushText(tail)
  const body = Buffer.concat(chunks)
  expect(body.length).toBe(UPLOAD_BODY_BYTES)
  return { body, boundary }
}

async function openAppTerminal(port: number, token: string, cookies: string) {
  const BunWebSocket = WebSocket as unknown as new (
    url: string,
    options: { headers: Record<string, string> },
  ) => WebSocket
  const ws = new BunWebSocket(
    `ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`,
    { headers: { Cookie: cookies } },
  )
  ws.binaryType = 'arraybuffer'
  let raw = ''
  const controls: { type?: string; message?: string }[] = []
  ws.onmessage = (event) => {
    if (typeof event.data === 'string') {
      controls.push(JSON.parse(event.data) as { type?: string; message?: string })
    } else if (event.data instanceof ArrayBuffer) {
      raw += new TextDecoder().decode(event.data)
    }
  }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const settle = (action: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      action()
    }
    timer = setTimeout(() => {
      settle(() => reject(new Error('WebSocket connection timed out')))
      try {
        ws.close()
      } catch {}
    }, 10_000)
    ws.onopen = () => settle(resolve)
    ws.onerror = () => settle(() => reject(new Error('WebSocket connection failed')))
    ws.onclose = () => settle(() => reject(new Error('WebSocket closed before it opened')))
  })
  const output = () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  const describe = () =>
    [
      `WebSocket state: ${ws.readyState}`,
      `controls: ${JSON.stringify(controls)}`,
      `output: ${tailText(output(), 1500) || '<empty>'}`,
    ].join('\n')
  try {
    await waitFor(
      'session ready or error',
      () => {
        const error = controls.find((message) => message.type === 'error')
        if (error) throw new Error(`Session did not start: ${error.message}`)
        return controls.some((message) => message.type === 'ready')
      },
      15_000,
      describe,
    )
    await waitFor('shell prompt', () => output().includes('dev@box:'), 15_000, describe)
  } catch (error) {
    try {
      ws.close()
    } catch {}
    throw error
  }
  return { ws, output, controls }
}

async function stopProcess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  try {
    proc.kill('SIGTERM')
  } catch {}
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8_000)),
  ])
  if (!exited) {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await waitExit(proc)
  }
}

type CleanupResource =
  | { kind: 'proc'; proc: ReturnType<typeof Bun.spawn> }
  | { kind: 'server'; server: ReturnType<typeof Bun.serve> }
  | { kind: 'socket'; socket: ReturnType<typeof tlsConnect> }
  | { kind: 'ws'; ws: WebSocket }

type ProxyHarness = {
  tempRoot: string
  keep: (resource: CleanupResource) => void
}

const APP_LISTENING_PREFIX = 'Coding terminal server listening on '

/**
 * Starts the app server on a fresh port. If another process took the port,
 * the app exits before printing its listening line; retry with a new port.
 * The listening line is the proof that this process bound the port.
 */
async function startAppServer(options: {
  tempRoot: string
  keep: ProxyHarness['keep']
}): Promise<{
  proc: ReturnType<typeof Bun.spawn>
  appBase: string
  appPort: number
  logs: () => string
}> {
  const maxAttempts = 5
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const [appPort] = await reserveDistinctPorts(1)
    const appBase = `http://127.0.0.1:${appPort}`
    markStep(`start app attempt ${attempt}`)
    const app = Bun.spawn([process.execPath, 'src/server/index.ts'], {
      cwd: projectRoot,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        TERMINAL_ALLOWED_EMAILS: 'alice@example.test',
        TERMINAL_SIGN_IN_CODE: TEST_SIGN_IN_CODE,
        TERMINAL_SESSION_SECRET: 'reverse-proxy-session-secret-0123456789abcdef',
        TERMINAL_LOCAL_OPEN: '',
        TERMINAL_HOST: '127.0.0.1',
        CONTAINER_RUNTIME: 'local',
        E2B_API_KEY: '',
        TERMINAL_TEST_SKIP_E2B_RESET: '',
        TRUST_PROXY: '1',
        PORT: String(appPort),
        TERMINAL_INSTANCES_DIR: join(options.tempRoot, 'instances'),
        TERMINAL_WORKSPACES_DIR: join(options.tempRoot, 'workspaces'),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    trackedProcesses.push({ label: `app#${attempt}`, proc: app })
    let listening = false
    let appOutput = ''
    let appErrors = ''
    const drainStream = async (
      stream: ReadableStream<Uint8Array>,
      onText: (text: string) => void,
    ) => {
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          onText(decoder.decode(value, { stream: true }))
        }
      } catch {}
    }
    const drain = drainStream(app.stdout, (text) => {
      appOutput = (appOutput + text).slice(-4000)
      if (!listening && appOutput.includes(`${APP_LISTENING_PREFIX}${appBase} `)) {
        listening = true
      }
    })
    const drainErrors = drainStream(app.stderr, (text) => {
      appErrors = (appErrors + text).slice(-2000)
    })
    const logs = () =>
      `app exit code: ${app.exitCode}\napp stdout:\n${appOutput || '<empty>'}\napp stderr:\n${appErrors || '<empty>'}`
    activeDiagnostics.appLogs = logs
    try {
      await waitFor(
        'app server readiness',
        async () => {
          if (app.exitCode !== null) {
            throw new PortConflictError(
              `App server exited with code ${app.exitCode} before it was listening.`,
            )
          }
          if (!listening) return false
          try {
            const response = await fetch(`${appBase}/api/ready`, {
              signal: AbortSignal.timeout(1_500),
            })
            return response.ok
          } catch {
            return false
          }
        },
        15_000,
        logs,
      )
      if (app.exitCode !== null) {
        throw new PortConflictError('App server stopped while it was starting.')
      }
      options.keep({ kind: 'proc', proc: app })
      return { proc: app, appBase, appPort, logs }
    } catch (error) {
      try {
        app.kill('SIGKILL')
      } catch {}
      await waitExit(app)
      await Promise.race([Promise.all([drain, drainErrors]), sleep(2_000)])
      lastError = error instanceof Error ? error : new Error(String(error))
      if (!(error instanceof PortConflictError) || attempt === maxAttempts) throw lastError
    }
  }
  throw lastError ?? new Error('Could not start the app server.')
}

/**
 * Starts an nginx instance for the example site config. If either listener
 * port was taken by another process, nginx fails to bind and exits; retry
 * with new ports. The pid file proves that this nginx bound both listeners.
 */
async function startNginxProxy<T>(options: {
  nginx: string
  tempRoot: string
  label: string
  upstream: string
  certPath: string
  keyPath: string
  keep: ProxyHarness['keep']
  ready: (ports: { httpPort: number; httpsPort: number }) => Promise<T | undefined | false>
  timeoutMs?: number
  describe?: () => string
}): Promise<{
  proc: ReturnType<typeof Bun.spawn>
  root: string
  httpPort: number
  httpsPort: number
  ready: T
}> {
  const maxAttempts = 5
  let lastError: Error | null = null
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const [httpPort, httpsPort] = await reserveDistinctPorts(2)
    const root = join(options.tempRoot, `${options.label}-${attempt}`)
    markStep(`${options.label} config test attempt ${attempt}`)
    const config = await prepareNginxInstance(
      options.nginx,
      root,
      testSiteConfig({
        httpPort,
        httpsPort,
        upstream: options.upstream,
        certPath: options.certPath,
        keyPath: options.keyPath,
      }),
    )
    markStep(`${options.label} readiness attempt ${attempt}`)
    const proc = Bun.spawn([options.nginx, '-p', root, '-c', config, '-g', 'daemon off;'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    trackedProcesses.push({ label: `${options.label}#${attempt}`, proc })
    const errorLog = () => {
      try {
        return readFileSync(join(root, 'error.log'), 'utf8')
      } catch {
        return ''
      }
    }
    try {
      const ready = await waitFor(
        `${options.label} readiness`,
        async () => {
          if (proc.exitCode !== null) {
            throw new PortConflictError(
              `${options.label} exited with code ${proc.exitCode}:\n${errorLog().trim()}`,
            )
          }
          const log = errorLog()
          if (log.includes('Address already in use') || log.includes('still could not bind()')) {
            throw new PortConflictError(`${options.label} could not bind its ports:\n${log.trim()}`)
          }
          // nginx writes its pid into the pid file only after both listeners
          // are bound, so a reply that arrives before that comes from another
          // process. nginx -t leaves an empty pid file behind.
          const pid = readNginxPid(root)
          if (!pid) return false
          return options.ready({ httpPort, httpsPort })
        },
        options.timeoutMs ?? 10_000,
        () =>
          [
            `httpPort ${httpPort}, httpsPort ${httpsPort}, exit code ${proc.exitCode}`,
            `pid: ${readNginxPid(root) || '<none>'} (raw: ${readTextFile(join(root, 'nginx.pid'), 100) || '<empty>'})`,
            ...(options.describe ? [options.describe()] : []),
            `error.log:\n${readTextFile(join(root, 'error.log'), 3000) || '<empty>'}`,
            `access.log:\n${readTextFile(join(root, 'access.log'), 1500) || '<empty>'}`,
          ].join('\n'),
      )
      if (proc.exitCode !== null) {
        throw new PortConflictError(
          `${options.label} stopped while it was starting:\n${errorLog().trim()}`,
        )
      }
      options.keep({ kind: 'proc', proc })
      return { proc, root, httpPort, httpsPort, ready }
    } catch (error) {
      try {
        proc.kill('SIGKILL')
      } catch {}
      await waitExit(proc)
      lastError = error instanceof Error ? error : new Error(String(error))
      if (!(error instanceof PortConflictError) || attempt === maxAttempts) {
        if (error instanceof PortConflictError) {
          throw new Error(`Could not start ${options.label}: ${lastError.message}`)
        }
        throw lastError
      }
    }
  }
  throw lastError ?? new Error(`Could not start ${options.label}.`)
}

async function withProxyTempRoot<T>(run: (harness: ProxyHarness) => Promise<T> | T): Promise<T> {
  const tempRoot = runtimeTempDir('reverse-proxy-')
  markStep('setup')
  const resources: CleanupResource[] = []
  trackedProcesses.length = 0
  activeDiagnostics.tempRoot = tempRoot
  activeDiagnostics.home = undefined
  activeDiagnostics.terminal = undefined
  activeDiagnostics.appLogs = undefined
  // A test timeout hides where the test was waiting. Print the current step
  // and helper state while a wait is stuck, so the CI log shows the cause.
  const watchdog = setInterval(() => {
    if (Date.now() - stepWatch.since < 20_000) return
    console.error(`[reverse-proxy-test] still running\n${collectDiagnostics()}`)
  }, 10_000)
  watchdog.unref?.()
  try {
    return await run({
      tempRoot,
      keep(resource) {
        resources.push(resource)
      },
    })
  } finally {
    clearInterval(watchdog)
    try {
      const procs: ReturnType<typeof Bun.spawn>[] = []
      for (const resource of resources) {
        try {
          if (resource.kind === 'proc') procs.push(resource.proc)
          else if (resource.kind === 'server') {
            await Promise.race([resource.server.stop(true).catch(() => {}), sleep(5_000)])
          } else if (resource.kind === 'socket') resource.socket.destroy()
          else resource.ws.close()
        } catch {}
      }
      await Promise.all(procs.map((proc) => stopProcess(proc)))
    } finally {
      try {
        rmSync(tempRoot, { recursive: true, force: true })
      } finally {
        activeDiagnostics.tempRoot = undefined
        activeDiagnostics.home = undefined
        activeDiagnostics.terminal = undefined
        activeDiagnostics.appLogs = undefined
      }
    }
  }
}

test('failed nginx setup removes its temp root directory', async () => {
  const nginx = nginxBinary()
  if (!nginx) {
    if (process.env.CI) {
      throw new Error('nginx is required in CI. Install nginx before bun test.')
    }
    console.warn('nginx not found; skipping the nginx failure cleanup test.')
    return
  }

  let createdRoot = ''
  await expect(
    withProxyTempRoot(({ tempRoot }) => {
      createdRoot = tempRoot
      return prepareNginxInstance(nginx, join(tempRoot, 'bad-proxy'), 'invalid_nginx_directive;')
    }),
  ).rejects.toThrow('nginx rejected the example config')
  expect(createdRoot).not.toBe('')
  expect(existsSync(createdRoot)).toBe(false)
})

test('nginx reverse proxy example serves HTTPS, WebSockets, a real 33 MiB upload, and forwarding headers', async () => {
  const nginx = nginxBinary()
  if (!nginx) {
    if (process.env.CI) {
      throw new Error('nginx is required in CI. Install nginx before bun test.')
    }
    console.warn('nginx not found; skipping the HTTPS reverse proxy integration test.')
    return
  }

  markStep('nginx version')
  const nginxVersion = await runCommand(nginx, ['-v'], 10_000)
  if (nginxVersion.timedOut || nginxVersion.exitCode !== 0) {
    throw new Error(`Could not run nginx: ${nginxVersion.stderr || nginxVersion.stdout}`)
  }
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  await withProxyTempRoot(async ({ tempRoot, keep }) => {
    const certPath = join(tempRoot, 'cert.pem')
    const keyPath = join(tempRoot, 'key.pem')

    markStep('create TLS certificate')
    const cert = await runCommand(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:localhost',
        '-keyout',
        keyPath,
        '-out',
        certPath,
      ],
      30_000,
    )
    if (cert.timedOut || cert.exitCode !== 0) {
      throw new Error(`Could not create the test TLS certificate: ${cert.stderr || cert.stdout}`)
    }
    const ca = readFileSync(certPath, 'utf8')

    const app = await startAppServer({ tempRoot, keep })
    let appProxyProbe = 'not probed yet'
    const appProxy = await startNginxProxy({
      nginx,
      tempRoot,
      label: 'app-proxy',
      upstream: app.appBase,
      certPath,
      keyPath,
      keep,
      timeoutMs: 15_000,
      describe: () => `last probe: ${appProxyProbe}`,
      ready: async ({ httpsPort }) => {
        try {
          const response = await request({
            port: httpsPort,
            path: '/api/ready',
            ca,
            headers: { Host: 'terminal.example.com' },
            timeoutMs: 2_000,
          })
          appProxyProbe = `HTTP ${response.status}`
          return response.status === 200 ? response : false
        } catch (error) {
          appProxyProbe = `error: ${error instanceof Error ? error.message : String(error)}`
          return false
        }
      },
    })
    const { httpPort, httpsPort } = appProxy

    const redirect = await request({
      port: httpPort,
      path: '/api/ready?from=http',
      headers: { Host: 'terminal.example.com' },
    })
    expect(redirect.status).toBe(308)
    expect(redirect.headers.location).toBe(
      `https://terminal.example.com:${httpsPort}/api/ready?from=http`,
    )

    const ready = appProxy.ready
    const readyJson = JSON.parse(ready.body.toString('utf8')) as Record<string, unknown>
    expect(readyJson).toMatchObject({
      ok: true,
      ready: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'local',
      authConfigured: true,
      signInRequired: true,
      shuttingDown: false,
    })

    // A client-supplied proto header must not downgrade the Secure cookie flag.
    const signIn = await request({
      port: httpsPort,
      method: 'POST',
      path: '/api/auth/sign-in',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'http',
      },
      body: JSON.stringify({ email: 'alice@example.test', code: TEST_SIGN_IN_CODE }),
    })
    expect(signIn.status).toBe(200)
    const userCookie = signIn.setCookie.find((item) => item.startsWith('ct_user='))
    expect(userCookie).toBeDefined()
    expect(userCookie).toContain('; Secure')
    const cookies = cookieHeader(signIn.setCookie)

    // The proxy must replace X-Forwarded-For. With TRUST_PROXY=1 the app
    // counts failures for 127.0.0.1, so the 11th failure gets HTTP 429 even
    // when each request sends a different fake first address.
    for (let i = 1; i <= 10; i++) {
      const failed = await request({
        port: httpsPort,
        method: 'POST',
        path: '/api/auth/sign-in',
        ca,
        headers: {
          Host: 'terminal.example.com',
          'Content-Type': 'application/json',
          'X-Forwarded-For': `203.0.113.${i}`,
        },
        body: JSON.stringify({ email: `unknown-${i}@example.test`, code: 'wrong-code' }),
      })
      expect(failed.status).toBe(401)
    }
    const blocked = await request({
      port: httpsPort,
      method: 'POST',
      path: '/api/auth/sign-in',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.99',
      },
      body: JSON.stringify({ email: 'unknown-11@example.test', code: 'wrong-code' }),
    })
    expect(blocked.status).toBe(429)
    expect(blocked.headers['retry-after']).toBeDefined()

    // Create a real session through HTTPS, then start its local sandbox over
    // the app WebSocket so the real workspace upload endpoint has a live target.
    const session = await request({
      port: httpsPort,
      path: '/api/session',
      ca,
      headers: { Host: 'terminal.example.com', Cookie: cookies },
    })
    expect(session.status).toBe(200)
    const { token } = JSON.parse(session.body.toString('utf8')) as { token: string }
    const sessionCookies = [cookies, cookieHeader(session.setCookie)].filter(Boolean).join('; ')
    const sessionId = setCookieValue(signIn.setCookie, 'ct_session')
    expect(sessionId).toBeTruthy()

    markStep('open app terminal')
    const terminal = await openAppTerminal(app.appPort, token, sessionCookies)
    keep({ kind: 'ws', ws: terminal.ws })
    activeDiagnostics.terminal = { ws: terminal.ws, controls: terminal.controls, output: terminal.output }

    // Build a multipart body of exactly 33 MiB. Four 7.75 MiB files stay under
    // the 10 MiB file limit and 32 MiB workspace limit. A non-file padding field
    // brings the request body to exactly 33 MiB, the proxy and app limit.
    markStep('upload 33 MiB')
    const { body: uploadBody, boundary } = buildLargeUploadBody()
    const upload = await request({
      port: httpsPort,
      method: 'POST',
      path: '/api/workspace/upload',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Cookie: sessionCookies,
        'X-Terminal-Token': token,
      },
      body: uploadBody,
    })
    if (upload.status !== 200) {
      const errorLog = readFileSync(join(appProxy.root, 'error.log'), 'utf8')
        .trim()
        .split('\n')
        .slice(-4)
        .join('\n')
      throw new Error(
        `Expected the real 33 MiB upload to succeed, got ${upload.status}: ${upload.body.subarray(0, 400).toString('utf8')}\nnginx log:\n${errorLog}`,
      )
    }
    expect(JSON.parse(upload.body.toString('utf8'))).toEqual({
      ok: true,
      files: UPLOAD_FILE_NAMES,
      bytes: UPLOAD_FILE_BYTES * UPLOAD_FILE_NAMES.length,
    })

    const home = join(tempRoot, 'instances', sessionId!, 'rootfs', 'root')
    activeDiagnostics.home = home
    for (const name of UPLOAD_FILE_NAMES) {
      expect(existsSync(join(home, name))).toBe(true)
      expect(lstatSync(join(home, name)).size).toBe(UPLOAD_FILE_BYTES)
    }

    const usage = await request({
      port: httpsPort,
      path: '/api/workspace/usage',
      ca,
      headers: {
        Host: 'terminal.example.com',
        Cookie: sessionCookies,
        'X-Terminal-Token': token,
      },
    })
    expect(usage.status).toBe(200)
    const usageJson = JSON.parse(usage.body.toString('utf8')) as {
      ok: boolean
      bytes: number
      largestFileBytes: number
      overBytes: boolean
    }
    expect(usageJson).toMatchObject({
      ok: true,
      overBytes: false,
      largestFileBytes: UPLOAD_FILE_BYTES,
    })
    expect(usageJson.bytes).toBeGreaterThanOrEqual(UPLOAD_FILE_BYTES * UPLOAD_FILE_NAMES.length)
    expect(usageJson.bytes).toBeLessThan(32 * 1024 * 1024)

    markStep('shell verify uploaded files')
    const tag = Math.random().toString(36).slice(2, 8)
    terminal.ws.send(
      JSON.stringify({
        type: 'input',
        data: `for n in 1 2 3 4; do test "$(wc -c < proxy-big-$n.bin)" = "${UPLOAD_FILE_BYTES}" || exit 1; done; echo "PROXY-UPLOAD-${tag}-OK"\r`,
      }),
    )
    await waitFor(
      'shell verifies uploaded files',
      () => terminal.output().includes(`PROXY-UPLOAD-${tag}-OK`),
      10_000,
      () =>
        [
          `WebSocket state: ${terminal.ws.readyState}`,
          `controls: ${JSON.stringify(terminal.controls)}`,
          `home: ${listDir(home)}`,
          app.logs(),
          `output:\n${tailText(terminal.output(), 2000) || '<empty>'}`,
        ].join('\n'),
    )

    // One byte over 33 MiB must be rejected by nginx with HTTP 413 before it
    // reaches the real upload endpoint.
    markStep('oversized upload')
    const oversizedBody = Buffer.alloc(UPLOAD_BODY_BYTES + 1, 0x62)
    const oversized = await request({
      port: httpsPort,
      method: 'POST',
      path: '/api/workspace/upload',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        Cookie: sessionCookies,
        'X-Terminal-Token': token,
      },
      body: oversizedBody,
    })
    expect(oversized.status).toBe(413)
    expect(String(oversized.headers['content-type'])).toContain('text/html')

    // WebSocket upgrade through nginx with a real session token.
    markStep('websocket upgrade via nginx')
    const upgrade = await openWebSocketUpgrade({
      port: httpsPort,
      ca,
      path: `/ws?token=${encodeURIComponent(token)}`,
      host: `terminal.example.com:${httpsPort}`,
      extraHeaders: [`Cookie: ${sessionCookies}`],
    })
    keep({ kind: 'socket', socket: upgrade.socket })
    expect(upgrade.responseHead).toMatch(/^HTTP\/1\.1 101 /)
    const upgradeHeaders = upgrade.responseHead.toLowerCase()
    expect(upgradeHeaders).toContain('upgrade: websocket')
    expect(upgradeHeaders).toContain('connection: upgrade')

    // Echo backend and a second instance of the same example config prove a
    // WebSocket frame travels back and forth through the upgraded tunnel.
    markStep('echo backend')
    const echoServer = Bun.serve<{ path: string }>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (new URL(req.url).pathname === '/ws') {
          if (server.upgrade(req, { data: { path: '/ws' } })) return undefined
          return new Response('Expected a WebSocket upgrade', { status: 400 })
        }
        return new Response('ok')
      },
      websocket: {
        message(ws, message) {
          ws.send(message)
        },
      },
    })
    keep({ kind: 'server', server: echoServer })
    const echoBackendPort = echoServer.port
    if (!echoBackendPort) throw new Error('Could not start the echo backend server.')
    let echoProbe = 'not probed yet'
    const echoProxy = await startNginxProxy({
      nginx,
      tempRoot,
      label: 'echo-proxy',
      upstream: `http://127.0.0.1:${echoBackendPort}`,
      certPath,
      keyPath,
      keep,
      describe: () => `last probe: ${echoProbe}`,
      ready: async ({ httpsPort }) => {
        try {
          const response = await request({
            port: httpsPort,
            path: '/',
            ca,
            headers: { Host: 'terminal.example.com' },
            timeoutMs: 2_000,
          })
          echoProbe = `HTTP ${response.status}, body: ${tailText(response.body.toString('utf8'), 300)}`
          return response.status === 200
        } catch (error) {
          echoProbe = `error: ${error instanceof Error ? error.message : String(error)}`
          return false
        }
      },
    })
    markStep('echo websocket upgrade')
    const echoWs = await openWebSocketUpgrade({
      port: echoProxy.httpsPort,
      ca,
      path: '/ws',
    })
    try {
      expect(echoWs.responseHead).toMatch(/^HTTP\/1\.1 101 /)
      const payload = Buffer.from('proxy-ws-ok', 'utf8')
      const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
      const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!))
      const frame = Buffer.concat([
        Buffer.from([0x81, 0x80 | payload.length]),
        mask,
        masked,
      ])
      markStep('echo frame exchange')
      const received = await new Promise<Buffer>((resolve, reject) => {
        let buffer = Buffer.alloc(0)
        const timer = setTimeout(() => reject(new Error('WebSocket echo timed out')), 10_000)
        const onData = (chunk: Buffer) => {
          buffer = Buffer.concat([buffer, chunk])
          if (buffer.length >= 2 + payload.length) {
            clearTimeout(timer)
            echoWs.socket.off('data', onData)
            resolve(buffer)
          }
        }
        echoWs.socket.on('data', onData)
        echoWs.socket.on('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
        echoWs.socket.write(frame)
      })
      expect(received[0]).toBe(0x81)
      expect(received[1]).toBe(payload.length)
      expect(received.subarray(2, 2 + payload.length).toString('utf8')).toBe('proxy-ws-ok')
    } finally {
      echoWs.socket.destroy()
    }
  })
})
