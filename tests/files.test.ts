import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import { authTestEnv, signIn } from './test-helpers'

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

type CookieJar = Map<string, string>

function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

function absorbCookies(response: Response, jar: CookieJar): void {
  for (const item of response.headers.getSetCookie()) {
    const pair = item.split(';')[0]
    const at = pair.indexOf('=')
    if (at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1))
  }
}

type Terminal = {
  sessionId: string
  token: string
  jar: CookieJar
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

async function verifyZip(zipPath: string) {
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

test('file uploads and workspace zip downloads check paths, sizes and auth', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  const hasPython = Bun.spawnSync(['python3', '--version']).exitCode === 0
  expect(hasPython).toBe(true)

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-files-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const open: Terminal[] = []
  const connect = async (jar: CookieJar) => {
    const terminal = await openTerminal(base, port, jar)
    open.push(terminal)
    return terminal
  }

  try {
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

    const uploadHeaders = (t: Terminal) => ({
      Cookie: cookieHeader(t.jar),
      'X-Terminal-Token': t.token,
    })
    const download = (t: Terminal) =>
      fetch(`${base}/api/workspace/download`, { headers: uploadHeaders(t) })
    const uploadForm = (
      t: Terminal,
      files: { name: string; data: string | Uint8Array<ArrayBuffer> }[],
    ) => {
      const form = new FormData()
      for (const file of files) form.append('files', new File([file.data], file.name))
      return fetch(`${base}/api/workspace/upload`, {
        method: 'POST',
        headers: uploadHeaders(t),
        body: form,
      })
    }
    const rawUpload = (t: Terminal, filename: string) => {
      const boundary = `----test${Math.random().toString(36).slice(2)}`
      const body =
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
        'Content-Type: application/octet-stream\r\n\r\n' +
        `bad\r\n--${boundary}--\r\n`
      return fetch(`${base}/api/workspace/upload`, {
        method: 'POST',
        headers: {
          ...uploadHeaders(t),
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      })
    }

    // Download checks: sign-in, cookies and signed token are required.
    expect((await fetch(`${base}/api/workspace/download`)).status).toBe(401)
    const freshJar: CookieJar = new Map()
    expect((await signIn(base, freshJar, 'bob@example.test')).status).toBe(200)
    const freshSession = await fetch(`${base}/api/session`, {
      headers: { Cookie: cookieHeader(freshJar) },
    })
    expect(freshSession.status).toBe(200)
    absorbCookies(freshSession, freshJar)
    const { token: freshToken } = (await freshSession.json()) as { token: string }
    expect(
      (
        await fetch(`${base}/api/workspace/download`, {
          headers: { Cookie: cookieHeader(freshJar) },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/workspace/download`, {
          headers: { Cookie: cookieHeader(freshJar), 'X-Terminal-Token': 'wrong' },
        })
      ).status,
    ).toBe(403)

    // A browser with no saved workspace can download the base sample files.
    const baseDownload = await fetch(`${base}/api/workspace/download`, {
      headers: { Cookie: cookieHeader(freshJar), 'X-Terminal-Token': freshToken },
    })
    expect(baseDownload.status).toBe(200)
    expect(baseDownload.headers.get('content-type')).toBe('application/zip')
    expect(baseDownload.headers.get('content-disposition')).toContain('workspace.zip')
    const baseZipPath = join(tempRoot, 'base.zip')
    await Bun.write(baseZipPath, new Uint8Array(await baseDownload.arrayBuffer()))
    const baseZip = await verifyZip(baseZipPath)
    expect(baseZip.names).toContain('hello.py')
    expect(baseZip.names).toContain('hello.js')
    expect(baseZip.names).not.toContain('note.txt')
    expect(baseZip.texts['hello.py']).toContain('hello from Python')

    // Upload checks: cookies and the signed token are required.
    const unauthenticatedForm = () => {
      const form = new FormData()
      form.append('files', new File(['x'], 'auth.txt'))
      return form
    }
    expect(
      (
        await fetch(`${base}/api/workspace/upload`, {
          method: 'POST',
          body: unauthenticatedForm(),
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await fetch(`${base}/api/workspace/upload`, {
          method: 'POST',
          headers: { Cookie: cookieHeader(freshJar), 'X-Terminal-Token': 'wrong' },
          body: unauthenticatedForm(),
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${base}/api/workspace/upload`, {
          method: 'POST',
          headers: { 'X-Terminal-Token': freshToken },
          body: unauthenticatedForm(),
        })
      ).status,
    ).toBe(401)

    // Uploads need a live session.
    const noSessionUpload = await fetch(`${base}/api/workspace/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(freshJar), 'X-Terminal-Token': freshToken },
      body: (() => {
        const form = new FormData()
        form.append('files', new File(['x'], 'early.txt'))
        return form
      })(),
    })
    expect(noSessionUpload.status).toBe(409)
    expect(((await noSessionUpload.json()) as { error: string }).error).toContain(
      'Start a session',
    )

    const jarA: CookieJar = new Map()
    expect((await signIn(base, jarA, 'alice@example.test')).status).toBe(200)
    const a = await connect(jarA)
    const workspaceIdA = jarA.get('ct_workspace')!
    const instanceRoot = join(instancesDir, a.sessionId, 'rootfs')
    const home = join(instanceRoot, 'root')
    expect(existsSync(home)).toBe(true)

    const prep = await a.run(
      "mkdir -p notes; echo 'nested file' > notes/a.txt; ln -s /escaped.txt link; " +
        'echo "PREP-$T-OK"',
    )
    expect(prep.output).toContain(`PREP-${prep.tag}-OK`)

    // A valid upload lands in /root and shows up in the shell.
    const first = await uploadForm(a, [{ name: 'note.txt', data: 'first upload\n' }])
    expect(first.status).toBe(200)
    const firstBody = (await first.json()) as { ok: boolean; files: string[]; bytes: number }
    expect(firstBody).toEqual({ ok: true, files: ['note.txt'], bytes: 13 })
    expect(readFileSync(join(home, 'note.txt'), 'utf8')).toBe('first upload\n')
    const seeUpload = await a.run('echo "NOTE-$T-$(cat note.txt)"')
    expect(seeUpload.output).toContain(`NOTE-${seeUpload.tag}-first upload`)

    // Replacing a regular file works.
    const overwrite = await uploadForm(a, [{ name: 'note.txt', data: 'second version\n' }])
    expect(overwrite.status).toBe(200)
    expect(readFileSync(join(home, 'note.txt'), 'utf8')).toBe('second version\n')

    // Bad names are rejected and do not write anything.
    const badNames = [
      '../escape.txt',
      'notes/evil.txt',
      '..\\evil.txt',
      '..',
      '.',
      'a'.repeat(256),
      'bad\x01name.txt',
    ]
    for (const name of badNames) {
      const response = await rawUpload(a, name)
      expect(response.status).toBe(400)
      const body = (await response.json()) as { error: string }
      expect(body.error.length).toBeGreaterThan(0)
    }
    expect(existsSync(join(home, 'escape.txt'))).toBe(false)
    expect(existsSync(join(home, 'evil.txt'))).toBe(false)
    expect(existsSync(join(instanceRoot, 'escape.txt'))).toBe(false)
    expect(existsSync(join(instancesDir, a.sessionId, 'escape.txt'))).toBe(false)
    expect(lstatSync(join(home, 'notes')).isDirectory()).toBe(true)
    expect(lstatSync(join(home, 'link')).isSymbolicLink()).toBe(true)

    // Duplicate names in one request are rejected.
    const duplicate = await uploadForm(a, [
      { name: 'note.txt', data: 'one\n' },
      { name: 'note.txt', data: 'two\n' },
    ])
    expect(duplicate.status).toBe(400)
    expect(((await duplicate.json()) as { error: string }).error).toContain('more than once')
    expect(readFileSync(join(home, 'note.txt'), 'utf8')).toBe('second version\n')

    // A folder or a symlink with the same name cannot be replaced.
    const overFolder = await uploadForm(a, [{ name: 'notes', data: 'x' }])
    expect(overFolder.status).toBe(409)
    expect(((await overFolder.json()) as { error: string }).error).toContain('folder')
    expect(lstatSync(join(home, 'notes')).isDirectory()).toBe(true)

    const overLink = await uploadForm(a, [{ name: 'link', data: 'x' }])
    expect(overLink.status).toBe(409)
    expect(((await overLink.json()) as { error: string }).error).toContain('link')
    expect(lstatSync(join(home, 'link')).isSymbolicLink()).toBe(true)

    // A file over the 10 MB file limit is rejected.
    const tooBig = await uploadForm(a, [
      { name: 'too-big.bin', data: new Uint8Array(10 * 1024 * 1024 + 1) },
    ])
    expect(tooBig.status).toBe(413)
    expect(((await tooBig.json()) as { error: string }).error).toContain('10 MB')
    expect(existsSync(join(home, 'too-big.bin'))).toBe(false)

    // Three 9 MB files fit in the 32 MB workspace limit.
    const nineMB = () => new Uint8Array(9 * 1024 * 1024)
    const bigUpload = await uploadForm(a, [
      { name: 'big1.bin', data: nineMB() },
      { name: 'big2.bin', data: nineMB() },
      { name: 'big3.bin', data: nineMB() },
    ])
    expect(bigUpload.status).toBe(200)
    const bigBody = (await bigUpload.json()) as { files: string[]; bytes: number }
    expect(bigBody.files).toEqual(['big1.bin', 'big2.bin', 'big3.bin'])
    expect(bigBody.bytes).toBe(27 * 1024 * 1024)
    expect(lstatSync(join(home, 'big1.bin')).size).toBe(9 * 1024 * 1024)
    expect(lstatSync(join(home, 'big2.bin')).size).toBe(9 * 1024 * 1024)
    expect(lstatSync(join(home, 'big3.bin')).size).toBe(9 * 1024 * 1024)

    // A fourth 9 MB file would pass 32 MB, so it is rejected without a partial write.
    const overTotal = await uploadForm(a, [{ name: 'big4.bin', data: nineMB() }])
    expect(overTotal.status).toBe(413)
    expect(((await overTotal.json()) as { error: string }).error).toContain('32 MB')
    expect(existsSync(join(home, 'big4.bin'))).toBe(false)
    expect(readFileSync(join(home, 'note.txt'), 'utf8')).toBe('second version\n')

    // More than 20 files in one request and non-form bodies are refused.
    const tooMany = await uploadForm(
      a,
      Array.from({ length: 21 }, (_, i) => ({ name: `many-${i}.txt`, data: 'x' })),
    )
    expect(tooMany.status).toBe(400)
    expect(((await tooMany.json()) as { error: string }).error).toContain('20')
    expect(existsSync(join(home, 'many-0.txt'))).toBe(false)
    const wrongType = await fetch(`${base}/api/workspace/upload`, {
      method: 'POST',
      headers: { ...uploadHeaders(a), 'Content-Type': 'text/plain' },
      body: 'not a form',
    })
    expect(wrongType.status).toBe(415)

    // No temporary upload files stay behind.
    const leftovers = await a.run(
      'ls -A | grep "^\\.upload-" >/dev/null; echo "LEFTOVER-$T-$?"',
    )
    expect(leftovers.output).toContain(`LEFTOVER-${leftovers.tag}-1`)

    // Download the live workspace as a zip and check its contents.
    const liveDownload = await download(a)
    expect(liveDownload.status).toBe(200)
    expect(liveDownload.headers.get('content-type')).toBe('application/zip')
    const liveBytes = new Uint8Array(await liveDownload.arrayBuffer())
    expect(liveBytes.byteLength).toBe(Number(liveDownload.headers.get('content-length')))
    const liveZipPath = join(tempRoot, 'live.zip')
    await Bun.write(liveZipPath, liveBytes)
    const liveZip = await verifyZip(liveZipPath)
    expect(liveZip.names).toContain('notes/')
    expect(liveZip.names).toContain('notes/a.txt')
    expect(liveZip.names).not.toContain('link')
    expect(liveZip.texts['note.txt']).toBe('second version\n')
    expect(liveZip.texts['notes/a.txt']).toBe('nested file\n')
    expect(liveZip.sizes['big1.bin']).toBe(9 * 1024 * 1024)
    expect(liveZip.sizes['big2.bin']).toBe(9 * 1024 * 1024)
    expect(liveZip.sizes['big3.bin']).toBe(9 * 1024 * 1024)

    // A live workspace over the limits cannot be downloaded.
    const addExtra = await a.run(
      'dd if=/dev/zero of=big5.bin bs=1M count=9 2>/dev/null; echo "EXTRA-$T-OK"',
    )
    expect(addExtra.output).toContain(`EXTRA-${addExtra.tag}-OK`)
    const overDownload = await download(a)
    expect(overDownload.status).toBe(413)
    expect(((await overDownload.json()) as { error: string }).error).toContain('32 MB')
    const removeExtra = await a.run('rm -f big5.bin; echo "REMOVED-$T-OK"')
    expect(removeExtra.output).toContain(`REMOVED-${removeExtra.tag}-OK`)

    // End the session and download again from the saved workspace copy.
    a.send('exit 0\r')
    const exitMessage = await waitFor('exit message', () =>
      a.controls.find((m): m is Extract<ServerMessage, { type: 'exit' }> => m.type === 'exit'),
    )
    expect(exitMessage.code).toBe(0)
    expect(exitMessage.workspaceError).toBeUndefined()
    await waitFor('instance folder removal', () => !existsSync(join(instancesDir, a.sessionId)))
    a.close()

    // Uploads after the session ends are refused.
    const lateUpload = await uploadForm(a, [{ name: 'late.txt', data: 'late' }])
    expect(lateUpload.status).toBe(409)
    expect(((await lateUpload.json()) as { error: string }).error).toContain('Start a session')
    expect(existsSync(join(workspacesDir, workspaceIdA, 'root', 'late.txt'))).toBe(false)

    const savedDownload = await download(a)
    expect(savedDownload.status).toBe(200)
    const savedZipPath = join(tempRoot, 'saved.zip')
    await Bun.write(savedZipPath, new Uint8Array(await savedDownload.arrayBuffer()))
    const savedZip = await verifyZip(savedZipPath)
    expect(savedZip.names).toContain('note.txt')
    expect(savedZip.names).not.toContain('link')
    expect(savedZip.texts['note.txt']).toBe('second version\n')
    expect(savedZip.sizes['big3.bin']).toBe(9 * 1024 * 1024)
  } finally {
    for (const terminal of open) terminal.close()
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
