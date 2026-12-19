import { expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import { TEST_SIGN_IN_CODE } from './test-helpers'

setDefaultTimeout(90_000)

const PROXY_CONFIG_PATH = 'deploy/nginx/coding-terminal.conf'
const PROXY_CONFIG = readFileSync(join(projectRoot, PROXY_CONFIG_PATH), 'utf8')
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
}

function request({ port, method = 'GET', path, headers = {}, body, ca }: RequestOptions) {
  return new Promise<Reply>((resolve, reject) => {
    const makeRequest = ca ? httpsRequest : httpRequest
    const req = makeRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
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
          const responseHeaders = res.headers
          resolve({
            status: res.statusCode ?? 0,
            headers: responseHeaders,
            body: Buffer.concat(chunks),
            setCookie: (responseHeaders['set-cookie'] as string[] | undefined) ?? [],
          })
        })
      },
    )
    req.on('error', reject)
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

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port
  await probe.stop(true)
  if (!port) throw new Error('Could not find a free port for the reverse proxy test')
  return port
}

async function waitFor<T>(
  label: string,
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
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

function prepareNginxInstance(nginx: string, root: string, site: string): string {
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
  const configCheck = spawnSync(nginx, ['-t', '-p', root, '-c', configPath], {
    encoding: 'utf8',
  })
  if (configCheck.status !== 0) {
    throw new Error(`nginx rejected the example config: ${configCheck.stderr}`)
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
    ws.onopen = () => resolve()
    ws.onerror = () => reject(new Error('WebSocket connection failed'))
  })
  const output = () => raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  try {
    await waitFor(
      'session ready or error',
      () => {
        const error = controls.find((message) => message.type === 'error')
        if (error) throw new Error(`Session did not start: ${error.message}`)
        return controls.some((message) => message.type === 'ready')
      },
      15_000,
    )
    await waitFor('shell prompt', () => output().includes('dev@box:'), 15_000)
  } catch (error) {
    try {
      ws.close()
    } catch {}
    throw error
  }
  return { ws, output }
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
    await proc.exited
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

async function withProxyTempRoot<T>(run: (harness: ProxyHarness) => Promise<T> | T): Promise<T> {
  const runtimeDir = join(projectRoot, '.runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const tempRoot = mkdtempSync(join(runtimeDir, 'reverse-proxy-'))
  const resources: CleanupResource[] = []
  try {
    return await run({
      tempRoot,
      keep(resource) {
        resources.push(resource)
      },
    })
  } finally {
    try {
      const procs: ReturnType<typeof Bun.spawn>[] = []
      for (const resource of resources) {
        try {
          if (resource.kind === 'proc') procs.push(resource.proc)
          else if (resource.kind === 'server') await resource.server.stop(true)
          else if (resource.kind === 'socket') resource.socket.destroy()
          else resource.ws.close()
        } catch {}
      }
      await Promise.all(procs.map((proc) => stopProcess(proc)))
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }
}

test('nginx reverse proxy example has TLS, WebSocket, body, timeout, and header settings', () => {
  const deploy = readFileSync(join(projectRoot, 'DEPLOY.md'), 'utf8')
  const readme = readFileSync(join(projectRoot, 'README.md'), 'utf8')

  // TLS and HTTP to HTTPS redirect.
  expect(PROXY_CONFIG).toContain('listen 443 ssl http2;')
  expect(PROXY_CONFIG).toContain(
    'ssl_certificate /etc/letsencrypt/live/terminal.example.com/fullchain.pem;',
  )
  expect(PROXY_CONFIG).toContain(
    'ssl_certificate_key /etc/letsencrypt/live/terminal.example.com/privkey.pem;',
  )
  expect(PROXY_CONFIG).toContain('ssl_protocols TLSv1.2 TLSv1.3;')
  expect(PROXY_CONFIG).toContain('listen 80;')
  expect(PROXY_CONFIG).toContain('return 308 https://$host$request_uri;')

  // WebSocket upgrade for /ws.
  expect(PROXY_CONFIG).toContain('map $http_upgrade $connection_upgrade {')
  expect(PROXY_CONFIG).toContain('default upgrade;')
  expect(PROXY_CONFIG).toContain("'' close;")
  expect(PROXY_CONFIG).toContain('proxy_http_version 1.1;')
  expect(PROXY_CONFIG).toContain('proxy_set_header Upgrade $http_upgrade;')
  expect(PROXY_CONFIG).toContain('proxy_set_header Connection $connection_upgrade;')

  // Upload bodies of at least 33 MB.
  const bodyMatch = PROXY_CONFIG.match(/client_max_body_size\s+(\d+)m;/)
  expect(bodyMatch).not.toBeNull()
  expect(Number(bodyMatch![1])).toBeGreaterThanOrEqual(33)

  // Long idle timeouts, longer than the documented 15 minute minimum.
  for (const directive of [
    'proxy_read_timeout',
    'proxy_send_timeout',
    'client_body_timeout',
    'send_timeout',
  ]) {
    const match = PROXY_CONFIG.match(new RegExp(`^\\s*${directive}\\s+1h;`, 'm'))
    expect(match).not.toBeNull()
  }

  // Forwarding headers used by the app.
  expect(PROXY_CONFIG).toContain('proxy_set_header Host $host;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Real-IP $remote_addr;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-For $remote_addr;')
  expect(PROXY_CONFIG).not.toContain('$proxy_add_x_forwarded_for')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-Proto $scheme;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-Host $host;')
  expect(PROXY_CONFIG).toContain('proxy_pass http://127.0.0.1:3000;')

  // Docs link to the example and explain how to use and test it.
  expect(deploy).toContain(PROXY_CONFIG_PATH)
  expect(deploy).toContain('## HTTPS reverse proxy example')
  expect(deploy).toContain('TRUST_PROXY=1')
  expect(deploy).toContain('certbot certonly --standalone')
  expect(deploy).toContain('X-Forwarded-Proto')
  expect(deploy).toContain('real 33 MiB upload')
  expect(readme).toContain(PROXY_CONFIG_PATH)
})

test('failed nginx setup removes its temp root directory', async () => {
  const nginx = nginxBinary()
  if (!nginx) {
    if (process.env.CI) {
      throw new Error('nginx is required in CI. Install nginx before bun test.')
    }
    console.warn('nginx not found; skipping the nginx failure cleanup test.')
    return
  }

  const runtimeDir = join(projectRoot, '.runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const before = new Set(
    readdirSync(runtimeDir).filter((name) => name.startsWith('reverse-proxy-')),
  )
  let createdRoot = ''
  await expect(
    withProxyTempRoot(({ tempRoot }) => {
      createdRoot = tempRoot
      prepareNginxInstance(nginx, join(tempRoot, 'bad-proxy'), 'invalid_nginx_directive;')
    }),
  ).rejects.toThrow('nginx rejected the example config')
  expect(createdRoot).not.toBe('')
  expect(existsSync(createdRoot)).toBe(false)
  const leaked = readdirSync(runtimeDir).filter(
    (name) => name.startsWith('reverse-proxy-') && !before.has(name),
  )
  expect(leaked).toEqual([])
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

  const nginxVersion = spawnSync(nginx, ['-v'], { encoding: 'utf8' })
  if (nginxVersion.status !== 0) {
    throw new Error(`Could not run nginx: ${nginxVersion.stderr}`)
  }
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  await withProxyTempRoot(async ({ tempRoot, keep }) => {
    const [httpPort, httpsPort, appPort, echoHttpPort, echoHttpsPort, echoBackendPort] =
      await Promise.all([
        freePort(),
        freePort(),
        freePort(),
        freePort(),
        freePort(),
        freePort(),
      ])
    const certPath = join(tempRoot, 'cert.pem')
    const keyPath = join(tempRoot, 'key.pem')
    const appBase = `http://127.0.0.1:${appPort}`

    const cert = spawnSync(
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
      { encoding: 'utf8' },
    )
    if (cert.status !== 0) {
      throw new Error(`Could not create the test TLS certificate: ${cert.stderr}`)
    }
    const ca = readFileSync(certPath, 'utf8')

    const appNginxRoot = join(tempRoot, 'app-proxy')
    const appNginxConfig = prepareNginxInstance(
      nginx,
      appNginxRoot,
      testSiteConfig({ httpPort, httpsPort, upstream: appBase, certPath, keyPath }),
    )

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
        TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
        TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
      },
      stdout: 'ignore',
      stderr: 'ignore',
    })
    keep({ kind: 'proc', proc: app })
    const appNginx = Bun.spawn(
      [nginx, '-p', appNginxRoot, '-c', appNginxConfig, '-g', 'daemon off;'],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    keep({ kind: 'proc', proc: appNginx })

    await waitFor(
      'app server readiness',
      async () => {
        try {
          const response = await fetch(`${appBase}/api/ready`)
          return response.ok
        } catch {
          return false
        }
      },
      15_000,
    )

    const redirect = await request({
      port: httpPort,
      path: '/api/ready?from=http',
      headers: { Host: 'terminal.example.com' },
    })
    expect(redirect.status).toBe(308)
    expect(redirect.headers.location).toBe(
      `https://terminal.example.com:${httpsPort}/api/ready?from=http`,
    )

    const ready = await waitFor(
      'HTTPS readiness through nginx',
      async () => {
        try {
          const response = await request({
            port: httpsPort,
            path: '/api/ready',
            ca,
            headers: { Host: 'terminal.example.com' },
          })
          if (response.status !== 200) return false
          return response
        } catch {
          return false
        }
      },
      15_000,
    )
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

    const terminal = await openAppTerminal(appPort, token, sessionCookies)
    keep({ kind: 'ws', ws: terminal.ws })

    // Build a multipart body of exactly 33 MiB. Four 7.75 MiB files stay under
    // the 10 MiB file limit and 32 MiB workspace limit. A non-file padding field
    // brings the request body to exactly 33 MiB, the proxy and app limit.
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
      const errorLog = readFileSync(join(appNginxRoot, 'error.log'), 'utf8')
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
    )

    // One byte over 33 MiB must be rejected by nginx with HTTP 413 before it
    // reaches the real upload endpoint.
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
    const echoServer = Bun.serve<{ path: string }>({
      hostname: '127.0.0.1',
      port: echoBackendPort,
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
    const echoNginxRoot = join(tempRoot, 'echo-proxy')
    const echoNginxConfig = prepareNginxInstance(
      nginx,
      echoNginxRoot,
      testSiteConfig({
        httpPort: echoHttpPort,
        httpsPort: echoHttpsPort,
        upstream: `http://127.0.0.1:${echoBackendPort}`,
        certPath,
        keyPath,
      }),
    )
    const echoProxy = Bun.spawn(
      [nginx, '-p', echoNginxRoot, '-c', echoNginxConfig, '-g', 'daemon off;'],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    keep({ kind: 'proc', proc: echoProxy })
    await waitFor('echo proxy readiness', async () => {
      try {
        const response = await request({
          port: echoHttpsPort,
          path: '/',
          ca,
          headers: { Host: 'terminal.example.com' },
        })
        return response.status === 200
      } catch {
        return false
      }
    })
    const echoWs = await openWebSocketUpgrade({
      port: echoHttpsPort,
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
