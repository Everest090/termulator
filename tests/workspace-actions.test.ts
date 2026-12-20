import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot, rootfsReady } from '../src/server/container'
import { MAX_REQUESTS_PER_USER } from '../src/server/limits'
import {
  authTestEnv,
  cookieHeader,
  freePort,
  openTerminal,
  runtimeTempDir,
  signIn,
  sleep,
  verifyZip,
  waitFor,
  type CookieJar,
  type Terminal,
} from './test-helpers'

setDefaultTimeout(90_000)

const OPERATOR_TOKEN = 'operator-test-token-0123456789abcdef'

let base = ''
let port = 0
let serverProc: ReturnType<typeof Bun.spawn> | null = null
let tempRoot = ''
let instancesDir = ''
let workspacesDir = ''
let zipCounter = 0
const open: Terminal[] = []

async function connect(jar: CookieJar): Promise<Terminal> {
  const terminal = await openTerminal(base, port, jar)
  open.push(terminal)
  return terminal
}

async function exitTerminal(terminal: Terminal) {
  terminal.send('exit 0\r')
  await waitFor('exit message', () =>
    terminal.controls.find((message) => message.type === 'exit'),
  )
  await waitFor(
    'instance folder removal',
    () => !existsSync(join(instancesDir, terminal.sessionId)),
  )
  terminal.close()
}

function headersFor(terminal: Terminal): Record<string, string> {
  return { Cookie: cookieHeader(terminal.jar), 'X-Terminal-Token': terminal.token }
}

async function jsonBody(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

async function workspaceChanges(): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/api/metrics`, {
    headers: { Authorization: `Bearer ${OPERATOR_TOKEN}` },
  })
  expect(response.status).toBe(200)
  const data = await jsonBody(response)
  return data.workspaceChanges as Record<string, unknown>
}

async function zipNamesFromResponse(response: Response): Promise<string[]> {
  const file = join(tempRoot, `zip-${++zipCounter}.zip`)
  await Bun.write(file, new Uint8Array(await response.arrayBuffer()))
  return (await verifyZip(file)).names
}

beforeAll(async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  port = await freePort()
  tempRoot = runtimeTempDir('e2e-workspace-actions-')
  instancesDir = join(tempRoot, 'instances')
  workspacesDir = join(tempRoot, 'workspaces')
  base = `http://127.0.0.1:${port}`
  serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
      TERMINAL_METRICS_TOKEN: OPERATOR_TOKEN,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await waitFor(
    'server health',
    async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        const data = (await response.json()) as { ok: boolean; containerImageReady: boolean }
        return data.ok && data.containerImageReady
      } catch {
        return false
      }
    },
    10_000,
  )
})

afterAll(async () => {
  for (const terminal of open) terminal.close()
  if (serverProc) {
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
  }
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
})

test('workspace reset clears live and saved files, and delete waits for an ended session', async () => {
  if (!rootfsReady()) throw new Error('Container image is missing.')
  const jar: CookieJar = new Map()
  expect((await signIn(base, jar, 'alice@example.test')).status).toBe(200)
  let t = await connect(jar)
  const workspaceId = workspaceIdForEmail('alice@example.test')
  const savedDir = join(workspacesDir, workspaceId)

  // Sign-in, session cookie and terminal token are required.
  for (const path of ['/api/workspace/reset', '/api/workspace/delete']) {
    expect((await fetch(`${base}${path}`, { method: 'POST' })).status).toBe(401)
    expect(
      (
        await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { Cookie: cookieHeader(jar) },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}${path}`, {
          method: 'POST',
          headers: { Cookie: cookieHeader(jar), 'X-Terminal-Token': 'wrong' },
        })
      ).status,
    ).toBe(403)
  }
  const call = (path: string, init: RequestInit = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { ...headersFor(t), ...(init.headers ?? {}) },
    })
  const getUsage = async () => {
    const response = await call('/api/workspace/usage')
    expect(response.status).toBe(200)
    return jsonBody(response)
  }

  await t.run(
    "mkdir -p notes; printf 'alpha\\n' > alpha.txt; printf 'nested\\n' > notes/a.txt; ln -s /escaped.txt link",
  )

  // Reset while the session is live clears /root and saves an empty workspace.
  const resetActive = await call('/api/workspace/reset', { method: 'POST' })
  expect(resetActive.status).toBe(200)
  expect(await jsonBody(resetActive)).toMatchObject({
    ok: true,
    clearedLive: true,
    bytesRemoved: 0,
  })
  expect(await getUsage()).toMatchObject({
    ok: true,
    bytes: 0,
    entries: 0,
    largestFileBytes: 0,
  })
  const afterClear = await t.run(
    'test ! -e alpha.txt && test ! -e notes && test ! -e link; echo "CLEAR-$T-$?"',
  )
  expect(afterClear.output).toContain(`CLEAR-${afterClear.tag}-0`)

  // The live session stays usable, and uploads after reset work.
  const form = new FormData()
  form.append('files', new File(['after reset\n'], 'after-reset.txt'))
  const upload = await call('/api/workspace/upload', { method: 'POST', body: form })
  expect(upload.status).toBe(200)
  const catUpload = await t.run('cat after-reset.txt')
  expect(catUpload.output).toContain('after reset')

  // Delete is refused while a session is live, even after a reset.
  const activeDelete = await call('/api/workspace/delete', { method: 'POST' })
  expect(activeDelete.status).toBe(409)
  expect((await jsonBody(activeDelete)).error).toContain('End the active session')
  expect(existsSync(join(savedDir, 'root', 'after-reset.txt'))).toBe(false)
  expect((await t.run('cat after-reset.txt')).output).toContain('after reset')

  // Reset and delete are refused while an upload is in progress.
  const gated = startGatedUpload(t, 'during-upload.txt', 'upload survived reset\n')
  await waitForUploadInProgress(t)
  const resetDuringUpload = await call('/api/workspace/reset', { method: 'POST' })
  expect(resetDuringUpload.status).toBe(409)
  expect((await jsonBody(resetDuringUpload)).error).toContain('upload is in progress')
  const deleteDuringUpload = await call('/api/workspace/delete', { method: 'POST' })
  expect(deleteDuringUpload.status).toBe(409)
  expect((await jsonBody(deleteDuringUpload)).error).toContain('upload is in progress')
  gated.release()
  const gatedResponse = await gated.response
  expect(gatedResponse.status).toBe(200)
  await gatedResponse.arrayBuffer()
  const duringUploadLive = await t.run(
    'test -e during-upload.txt; echo "DURING-$T-$?"',
  )
  expect(duringUploadLive.output).toContain(`DURING-${duringUploadLive.tag}-0`)

  await exitTerminal(t)
  expect(existsSync(join(savedDir, 'root', 'after-reset.txt'))).toBe(true)
  expect(existsSync(join(savedDir, 'root', 'during-upload.txt'))).toBe(true)
  expect(readFileSync(join(savedDir, 'size'), 'utf8')).not.toBe('0')

  // Reset after the session ends empties the saved copy and its usage.
  const resetEnded = await call('/api/workspace/reset', { method: 'POST' })
  expect(resetEnded.status).toBe(200)
  const resetEndedBody = await jsonBody(resetEnded)
  expect(resetEndedBody).toMatchObject({ ok: true, clearedLive: false })
  expect(Number(resetEndedBody.bytesRemoved)).toBeGreaterThan(0)
  expect(readdirSync(join(savedDir, 'root'))).toEqual([])
  expect(readFileSync(join(savedDir, 'size'), 'utf8')).toBe('0')
  expect(await getUsage()).toMatchObject({ ok: true, bytes: 0, entries: 0 })
  const emptyDownload = await call('/api/workspace/download')
  expect(emptyDownload.status).toBe(200)
  expect(await zipNamesFromResponse(emptyDownload)).toEqual([])

  // A new session starts from the empty saved snapshot, not the base samples.
  t = await connect(jar)
  const emptyLive = await t.run(
    'test ! -e hello.py && test ! -e after-reset.txt && test ! -e alpha.txt; echo "EMPTY-$T-$?"',
  )
  expect(emptyLive.output).toContain(`EMPTY-${emptyLive.tag}-0`)
  await t.run("printf 'saved by second session\\n' > saved.txt")
  await exitTerminal(t)
  expect(readFileSync(join(savedDir, 'root', 'saved.txt'), 'utf8')).toBe(
    'saved by second session\n',
  )

  // Delete removes the saved workspace and leftover staging/backup folders.
  const tempArtifact = join(workspacesDir, `.tmp-${workspaceId}-leftover`)
  const oldArtifact = join(workspacesDir, `.old-${workspaceId}-leftover`)
  mkdirSync(join(tempArtifact, 'root'), { recursive: true })
  mkdirSync(join(oldArtifact, 'root'), { recursive: true })
  writeFileSync(join(oldArtifact, 'size'), '123')
  const keptArtifact = join(workspacesDir, '.tmp-other-workspace-keep')
  mkdirSync(join(keptArtifact, 'root'), { recursive: true })

  const deleted = await call('/api/workspace/delete', { method: 'POST' })
  expect(deleted.status).toBe(200)
  const deletedBody = await jsonBody(deleted)
  expect(deletedBody).toMatchObject({ ok: true, deleted: true })
  expect(Number(deletedBody.bytesRemoved)).toBeGreaterThan(0)
  expect(existsSync(savedDir)).toBe(false)
  expect(existsSync(tempArtifact)).toBe(false)
  expect(existsSync(oldArtifact)).toBe(false)
  expect(existsSync(keptArtifact)).toBe(true)

  const changesBeforeNoop = await workspaceChanges()
  const secondDelete = await call('/api/workspace/delete', { method: 'POST' })
  expect(secondDelete.status).toBe(200)
  expect(await jsonBody(secondDelete)).toEqual({ ok: true, deleted: false, bytesRemoved: 0 })
  expect(await workspaceChanges()).toEqual(changesBeforeNoop)

  // With no saved workspace, local usage and download show base sample files.
  const baseUsage = await getUsage()
  expect(baseUsage.ok).toBe(true)
  expect(Number(baseUsage.entries)).toBeGreaterThan(0)
  expect(Number(baseUsage.bytes)).toBeGreaterThan(0)
  const baseDownload = await call('/api/workspace/download')
  expect(baseDownload.status).toBe(200)
  const baseNames = await zipNamesFromResponse(baseDownload)
  expect(baseNames).toContain('hello.py')
  expect(baseNames).toContain('hello.js')
  expect(baseNames).not.toContain('saved.txt')

  // The next session starts with base image files and none of the deleted files.
  t = await connect(jar)
  const freshList = await t.run(
    'test -e hello.py && test -e hello.js && test ! -e saved.txt; echo "FRESH-$T-$?"',
  )
  expect(freshList.output).toContain(`FRESH-${freshList.tag}-0`)
  await exitTerminal(t)
})

test('operator delete checks auth, validates input, refuses live sessions unless forced, and cleans files', async () => {
  if (!rootfsReady()) throw new Error('Container image is missing.')
  const jar: CookieJar = new Map()
  expect((await signIn(base, jar, 'alice@example.test')).status).toBe(200)
  const workspaceId = workspaceIdForEmail('alice@example.test')
  const savedDir = join(workspacesDir, workspaceId)
  const operatorUrl = `${base}/api/operator/workspaces/delete`
  const operator = (
    bodyText: string,
    options: { auth?: string; contentType?: string; method?: string } = {},
  ) =>
    fetch(operatorUrl, {
      method: options.method ?? 'POST',
      headers: {
        'Content-Type': options.contentType ?? 'application/json',
        ...(options.auth === undefined ? {} : { Authorization: options.auth }),
      },
      ...(options.method === 'GET' ? {} : { body: bodyText }),
    })

  // Create a saved workspace first.
  let t = await connect(jar)
  expect((await callUpload(t, 'operator.txt', 'saved for operator\n')).status).toBe(200)
  await exitTerminal(t)
  expect(existsSync(join(savedDir, 'root', 'operator.txt'))).toBe(true)

  // Missing, wrong and malformed operator requests are rejected.
  const missingAuth = await operator(JSON.stringify({ workspaceId }))
  expect(missingAuth.status).toBe(401)
  expect(missingAuth.headers.get('www-authenticate')).toBe('Bearer')
  expect((await operator(JSON.stringify({ workspaceId }), { auth: 'Bearer wrong' })).status).toBe(401)
  expect(
    (
      await operator('', {
        auth: `Bearer ${OPERATOR_TOKEN}`,
        method: 'GET',
        contentType: '',
      })
    ).status,
  ).toBe(405)
  expect(
    (
      await operator(JSON.stringify({ workspaceId }), {
        auth: `Bearer ${OPERATOR_TOKEN}`,
        contentType: 'text/plain',
      })
    ).status,
  ).toBe(415)
  const auth = `Bearer ${OPERATOR_TOKEN}`
  expect((await operator('{', { auth })).status).toBe(400)
  expect((await operator('{}', { auth })).status).toBe(400)
  expect((await operator(JSON.stringify({ workspaceId, email: 'alice@example.test' }), { auth })).status).toBe(400)
  expect((await operator(JSON.stringify({ workspaceId: '../../escape' }), { auth })).status).toBe(400)
  expect((await operator(JSON.stringify({ email: 'not-an-email' }), { auth })).status).toBe(400)
  expect((await operator(JSON.stringify({ email: 'alice@example.test', force: 'yes' }), { auth })).status).toBe(400)
  expect(
    (
      await operator(JSON.stringify({ email: 'alice@example.test', pad: 'x'.repeat(5000) }), {
        auth,
      })
    ).status,
  ).toBe(413)

  // A live session blocks operator delete without force.
  t = await connect(jar)
  const liveUpload = await callUpload(t, 'live.txt', 'live file\n')
  expect(liveUpload.status).toBe(200)
  const refused = await operator(JSON.stringify({ email: 'alice@example.test' }), { auth })
  expect(refused.status).toBe(409)
  expect((await jsonBody(refused)).error).toContain('active session')
  expect((await t.run('cat live.txt')).output).toContain('live file')
  expect(existsSync(join(savedDir, 'root', 'operator.txt'))).toBe(true)

  // Force ends the live session, saves, then removes the saved workspace.
  const forced = await operator(
    JSON.stringify({ workspaceId, force: true }),
    { auth },
  )
  expect(forced.status).toBe(200)
  const forcedBody = await jsonBody(forced)
  expect(forcedBody).toMatchObject({
    ok: true,
    workspaceId,
    deleted: true,
    sessionsEnded: 1,
  })
  expect(Number(forcedBody.bytesRemoved)).toBeGreaterThan(0)
  const ended = await waitFor('ended message', () =>
    t.controls.find((message) => message.type === 'ended'),
  )
  if (ended.type === 'ended') {
    expect(ended.message).toContain('An operator deleted this workspace.')
    expect(ended.message).not.toContain('files in /root are saved')
  }
  await waitFor('instance folder removal', () => !existsSync(join(instancesDir, t.sessionId)))
  t.close()
  expect(existsSync(savedDir)).toBe(false)

  // Deleting again is safe and adds no audit event or counter.
  const changesBeforeNoop = await workspaceChanges()
  const missing = await operator(JSON.stringify({ workspaceId }), { auth })
  expect(missing.status).toBe(200)
  expect(await jsonBody(missing)).toEqual({
    ok: true,
    workspaceId,
    deleted: false,
    bytesRemoved: 0,
    sessionsEnded: 0,
  })
  expect(await workspaceChanges()).toEqual(changesBeforeNoop)

  // Delete by normalized email works after the session ends.
  t = await connect(jar)
  expect((await callUpload(t, 'by-email.txt', 'delete by email\n')).status).toBe(200)
  await exitTerminal(t)
  expect(existsSync(savedDir)).toBe(true)
  const byEmail = await operator(JSON.stringify({ email: '  ALICE@Example.Test  ' }), {
    auth,
  })
  expect(byEmail.status).toBe(200)
  const byEmailBody = await jsonBody(byEmail)
  expect(byEmailBody).toMatchObject({
    ok: true,
    workspaceId,
    deleted: true,
    sessionsEnded: 0,
  })
  expect(Number(byEmailBody.bytesRemoved)).toBeGreaterThan(0)
  expect(existsSync(savedDir)).toBe(false)
  expect((await operator(JSON.stringify({ email: 'alice@example.test' }), { auth })).status).toBe(200)
})

test('workspace actions share the API rate limit and return Retry-After', async () => {
  if (!rootfsReady()) throw new Error('Container image is missing.')
  const jar: CookieJar = new Map()
  expect((await signIn(base, jar, 'bob@example.test')).status).toBe(200)
  for (let i = 0; i < MAX_REQUESTS_PER_USER; i++) {
    const response = await fetch(`${base}/api/workspace/reset`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(response.status).toBe(403)
  }
  const limited = await fetch(`${base}/api/workspace/delete`, {
    method: 'POST',
    headers: { Cookie: cookieHeader(jar) },
  })
  expect(limited.status).toBe(429)
  expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
  expect((await jsonBody(limited)).error).toContain('Too many requests')
})

test('operator delete is disabled when TERMINAL_METRICS_TOKEN is not set', async () => {
  const disabledPort = await freePort()
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(disabledPort),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'disabled-instances'),
      TERMINAL_WORKSPACES_DIR: join(tempRoot, 'disabled-workspaces'),
      TERMINAL_METRICS_TOKEN: '',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    const response = await waitFor(
      'disabled operator endpoint',
      async () => {
        try {
          const result = await fetch(
            `http://127.0.0.1:${disabledPort}/api/operator/workspaces/delete`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer anything',
              },
              body: JSON.stringify({ workspaceId: workspaceIdForEmail('alice@example.test') }),
            },
          )
          return result.status === 503 ? result : false
        } catch {
          return false
        }
      },
      10_000,
    )
    expect((await jsonBody(response)).error).toContain('TERMINAL_METRICS_TOKEN')
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
  }
})

async function callUpload(terminal: Terminal, name: string, data: string) {
  const form = new FormData()
  form.append('files', new File([data], name))
  return fetch(`${base}/api/workspace/upload`, {
    method: 'POST',
    headers: headersFor(terminal),
    body: form,
  })
}

function startGatedUpload(terminal: Terminal, name: string, data: string) {
  const boundary = `----gated${Math.random().toString(36).slice(2)}`
  const encoder = new TextEncoder()
  const head = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="${name}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
  )
  const bytes = encoder.encode(data)
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(head)
      controller.enqueue(bytes.subarray(0, Math.min(4, bytes.length)))
      await gate
      controller.enqueue(bytes.subarray(4))
      controller.enqueue(tail)
      controller.close()
    },
  })
  const response = fetch(`${base}/api/workspace/upload`, {
    method: 'POST',
    headers: {
      ...headersFor(terminal),
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(head.length + bytes.length + tail.length),
    },
    body,
    duplex: 'half',
  } as RequestInit)
  return { response, release }
}

async function waitForUploadInProgress(terminal: Terminal) {
  for (let i = 0; i < 20; i++) {
    const probe = await callUpload(terminal, 'lock-probe.txt', 'probe\n')
    if (probe.status === 409) {
      await probe.arrayBuffer()
      return
    }
    expect(probe.status).toBe(200)
    await probe.arrayBuffer()
    await sleep(10)
  }
  throw new Error('Timed out waiting for the upload in progress flag')
}
