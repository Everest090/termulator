import { expect, setDefaultTimeout, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { projectRoot } from '../src/server/container'
import { TEST_SIGN_IN_CODE } from './test-helpers'

setDefaultTimeout(30_000)

const PROXY_CONFIG_PATH = 'deploy/nginx/coding-terminal.conf'
const PROXY_CONFIG = readFileSync(join(projectRoot, PROXY_CONFIG_PATH), 'utf8')
const UPLOAD_BODY_BYTES = 33 * 1024 * 1024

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
    const onData = (chunk: Buffer) => {
      response += chunk.toString('latin1')
      if (response.includes('\r\n\r\n')) {
        socket.setTimeout(0)
        socket.off('data', onData)
        resolve({ socket, responseHead: response.split('\r\n\r\n', 1)[0]! })
      }
    }
    socket.setTimeout(10_000, () => reject(new Error('WebSocket upgrade timed out')))
    socket.on('data', onData)
    socket.on('error', reject)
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
  expect(PROXY_CONFIG).not.toMatch(/proxy_read_timeout\s+\d+s;/)

  // Forwarding headers used by the app.
  expect(PROXY_CONFIG).toContain('proxy_set_header Host $host;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Real-IP $remote_addr;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-For $remote_addr;')
  expect(PROXY_CONFIG).not.toContain('$proxy_add_x_forwarded_for')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-Proto $scheme;')
  expect(PROXY_CONFIG).toContain('proxy_set_header X-Forwarded-Host $host;')
  expect(PROXY_CONFIG).toContain('proxy_pass http://127.0.0.1:3000;')

  // Docs link to the example and explain how to use it.
  expect(deploy).toContain(PROXY_CONFIG_PATH)
  expect(deploy).toContain('## HTTPS reverse proxy example')
  expect(deploy).toContain('TRUST_PROXY=1')
  expect(deploy).toContain('certbot certonly --standalone')
  expect(deploy).toContain('X-Forwarded-Proto')
  expect(readme).toContain(PROXY_CONFIG_PATH)
})

test('nginx reverse proxy example serves HTTPS, WebSockets, 33 MiB bodies, and forwarding headers', async () => {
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

  const runtimeDir = join(projectRoot, '.runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const tempRoot = mkdtempSync(join(runtimeDir, 'reverse-proxy-'))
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
    rmSync(tempRoot, { recursive: true, force: true })
    throw new Error(`Could not create the test TLS certificate: ${cert.stderr}`)
  }
  const ca = readFileSync(certPath, 'utf8')

  const appNginxRoot = join(tempRoot, 'app-proxy')
  let appNginxConfig: string
  try {
    appNginxConfig = prepareNginxInstance(
      nginx,
      appNginxRoot,
      testSiteConfig({ httpPort, httpsPort, upstream: appBase, certPath, keyPath }),
    )
  } catch (error) {
    rmSync(tempRoot, { recursive: true, force: true })
    throw error
  }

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
      TRUST_PROXY: '1',
      CONTAINER_RUNTIME: 'managed',
      E2B_API_KEY: 'ci-test-key',
      E2B_API_URL: 'http://127.0.0.1:9',
      TERMINAL_TEST_SKIP_E2B_RESET: '1',
      PORT: String(appPort),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const appNginx = Bun.spawn(
    [nginx, '-p', appNginxRoot, '-c', appNginxConfig, '-g', 'daemon off;'],
    { stdout: 'ignore', stderr: 'ignore' },
  )

  let upgradeSocket: ReturnType<typeof tlsConnect> | null = null
  let echoProxy: ReturnType<typeof Bun.spawn> | null = null
  let echoServer: ReturnType<typeof Bun.serve> | null = null
  const cleanup = async () => {
    try {
      upgradeSocket?.destroy()
    } catch {}
    const procs = [appNginx, echoProxy, app].filter(
      (proc): proc is ReturnType<typeof Bun.spawn> => proc !== null,
    )
    for (const proc of procs) {
      try {
        proc.kill('SIGTERM')
      } catch {}
    }
    try {
      await echoServer?.stop(true)
    } catch {}
    await Promise.all(procs.map((proc) => proc.exited))
    rmSync(tempRoot, { recursive: true, force: true })
  }

  try {
    await waitFor('app server readiness', async () => {
      try {
        const response = await fetch(`${appBase}/api/ready`)
        return response.ok
      } catch {
        return false
      }
    })

    const redirect = await request({
      port: httpPort,
      path: '/api/ready?from=http',
      headers: { Host: 'terminal.example.com' },
    })
    expect(redirect.status).toBe(308)
    expect(redirect.headers.location).toBe(
      `https://terminal.example.com:${httpsPort}/api/ready?from=http`,
    )

    const ready = await waitFor('HTTPS readiness through nginx', async () => {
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
    })
    const readyJson = JSON.parse(ready.body.toString('utf8')) as Record<string, unknown>
    expect(readyJson).toMatchObject({
      ok: true,
      ready: true,
      containerImageReady: true,
      workspaceStoreReady: true,
      runtime: 'managed',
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

    // A body of exactly 33 MiB must pass through nginx and arrive complete at
    // a backend that reads it. Use a small echo backend with the same example
    // config so the app's early 405 response on POST /api/ready cannot close
    // the upstream socket in the middle of the body.
    echoServer = Bun.serve({
      hostname: '127.0.0.1',
      port: echoBackendPort,
      async fetch(req, server) {
        if (new URL(req.url).pathname === '/ws') {
          if (server.upgrade(req, { data: { path: '/ws' } })) return undefined
          return new Response('Expected a WebSocket upgrade', { status: 400 })
        }
        const body = Buffer.from(await req.arrayBuffer())
        return Response.json({
          bytes: body.length,
          host: req.headers.get('host'),
          realIp: req.headers.get('x-real-ip'),
          forwardedFor: req.headers.get('x-forwarded-for'),
          forwardedProto: req.headers.get('x-forwarded-proto'),
          forwardedHost: req.headers.get('x-forwarded-host'),
        })
      },
      websocket: {
        message(ws, message) {
          ws.send(message)
        },
      },
    })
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
    echoProxy = Bun.spawn(
      [nginx, '-p', echoNginxRoot, '-c', echoNginxConfig, '-g', 'daemon off;'],
      { stdout: 'ignore', stderr: 'ignore' },
    )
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
    const largeBody = Buffer.alloc(UPLOAD_BODY_BYTES, 0x61)
    const large = await request({
      port: echoHttpsPort,
      method: 'POST',
      path: '/echo',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': 'application/octet-stream',
        'X-Forwarded-For': '203.0.113.50',
        'X-Forwarded-Proto': 'http',
      },
      body: largeBody,
    })
    if (large.status !== 200) {
      const errorLog = readFileSync(join(echoNginxRoot, 'error.log'), 'utf8')
        .trim()
        .split('\n')
        .slice(-4)
        .join('\n')
      throw new Error(
        `Expected the echo backend to accept the 33 MiB body, got ${large.status}: ${large.body.subarray(0, 200).toString('utf8')}\nnginx log:\n${errorLog}`,
      )
    }
    expect(JSON.parse(large.body.toString('utf8'))).toEqual({
      bytes: UPLOAD_BODY_BYTES,
      host: 'terminal.example.com',
      realIp: '127.0.0.1',
      forwardedFor: '127.0.0.1',
      forwardedProto: 'https',
      forwardedHost: 'terminal.example.com',
    })

    // One byte over 33 MiB must be rejected by nginx with HTTP 413, not
    // passed to the app where an early rejection could cause a 502.
    const oversizedBody = Buffer.alloc(UPLOAD_BODY_BYTES + 1, 0x62)
    const oversized = await request({
      port: echoHttpsPort,
      method: 'POST',
      path: '/echo',
      ca,
      headers: {
        Host: 'terminal.example.com',
        'Content-Type': 'application/octet-stream',
      },
      body: oversizedBody,
    })
    expect(oversized.status).toBe(413)

    // A WebSocket frame must echo through the upgraded tunnel.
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

    // WebSocket upgrade through the proxy with a real session token.
    const session = await request({
      port: httpsPort,
      path: '/api/session',
      ca,
      headers: { Host: 'terminal.example.com', Cookie: cookies },
    })
    expect(session.status).toBe(200)
    const { token } = JSON.parse(session.body.toString('utf8')) as { token: string }
    const sessionCookies = [cookies, cookieHeader(session.setCookie)].filter(Boolean).join('; ')

    const upgrade = await openWebSocketUpgrade({
      port: httpsPort,
      ca,
      path: `/ws?token=${encodeURIComponent(token)}`,
      host: `terminal.example.com:${httpsPort}`,
      extraHeaders: [`Cookie: ${sessionCookies}`],
    })
    upgradeSocket = upgrade.socket
    expect(upgrade.responseHead).toMatch(/^HTTP\/1\.1 101 /)
    const upgradeHeaders = upgrade.responseHead.toLowerCase()
    expect(upgradeHeaders).toContain('upgrade: websocket')
    expect(upgradeHeaders).toContain('connection: upgrade')
  } finally {
    await cleanup()
  }
})
