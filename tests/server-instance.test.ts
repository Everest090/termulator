import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import { freePort, sleep, waitFor } from './e2e-helpers'
import { authTestEnv } from './test-helpers'

setDefaultTimeout(20_000)

function serverEnv(
  port: number,
  tempRoot: string,
  overrides: Record<string, string>,
): Record<string, string | undefined> {
  return {
    ...process.env,
    ...authTestEnv(),
    PORT: String(port),
    TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
    TERMINAL_WORKSPACES_DIR: join(tempRoot, 'workspaces'),
    ...overrides,
  }
}

const managedSkipReset = {
  CONTAINER_RUNTIME: 'managed',
  E2B_API_KEY: 'ci-test-key',
  TERMINAL_TEST_SKIP_E2B_RESET: '1',
}

async function startManagedServer(
  tempRoot: string,
  overrides: Record<string, string> = managedSkipReset,
): Promise<{ base: string; proc: ReturnType<typeof Bun.spawn> }> {
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: serverEnv(port, tempRoot, overrides),
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor('managed server health', async () => {
      try {
        const response = await fetch(`${base}/api/health`)
        if (!response.ok) return false
        const data = (await response.json()) as {
          ok?: boolean
          containerImageReady?: boolean
          workspaceStoreReady?: boolean
          runtime?: string
        }
        return Boolean(
          data.ok &&
            data.runtime === 'managed' &&
            data.containerImageReady &&
            data.workspaceStoreReady,
        )
      } catch {
        return false
      }
    })
  } catch (error) {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    throw error
  }
  return { base, proc }
}

async function stopProcess(proc: ReturnType<typeof Bun.spawn> | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return
  try {
    proc.kill('SIGKILL')
  } catch {}
  await proc.exited
}

test('managed startup locks the workspace store against a second server', async () => {
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'server-instance-'))
  const lockDir = join(tempRoot, 'workspaces', '.locks', 'server-instance.lock')
  const e2bRequests: string[] = []
  const fakeE2b = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      e2bRequests.push(`${req.method} ${new URL(req.url).pathname}`)
      return Response.json({ error: 'unexpected E2B request' }, { status: 500 })
    },
  })
  const first = await startManagedServer(tempRoot)
  let second: ReturnType<typeof Bun.spawn> | null = null
  let third: ReturnType<typeof Bun.spawn> | null = null
  let fourth: ReturnType<typeof Bun.spawn> | null = null
  try {
    expect(existsSync(lockDir)).toBe(true)

    // The second server would run E2B reset against this fake endpoint. The
    // store lease must stop it before it sends any request.
    const secondPort = await freePort()
    second = Bun.spawn([process.execPath, 'src/server/index.ts'], {
      cwd: projectRoot,
      env: serverEnv(secondPort, tempRoot, {
        CONTAINER_RUNTIME: 'managed',
        E2B_API_KEY: 'ci-test-key',
        E2B_API_URL: `http://127.0.0.1:${fakeE2b.port}`,
        TERMINAL_TEST_SKIP_E2B_RESET: '',
      }),
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const result = await Promise.race([
      second.exited.then((code) => ({ code })),
      sleep(5000).then(() => 'timeout' as const),
    ])
    if (result === 'timeout') {
      second.kill('SIGKILL')
      await second.exited
      throw new Error('Second managed server did not stop at the workspace store lock')
    }
    expect(result.code).toBe(1)
    const secondError =
      second.stderr instanceof ReadableStream ? await new Response(second.stderr).text() : ''
    expect(secondError).toContain(
      'Another coding terminal server already uses the workspace store',
    )
    expect(e2bRequests).toEqual([])

    const firstHealth = await fetch(`${first.base}/api/health`)
    expect(firstHealth.status).toBe(200)
    expect(existsSync(lockDir)).toBe(true)

    // A normal stop releases the lease at once.
    first.proc.kill('SIGTERM')
    await first.proc.exited
    expect(existsSync(lockDir)).toBe(false)

    const replacement = await startManagedServer(tempRoot)
    third = replacement.proc
    expect(existsSync(lockDir)).toBe(true)
    expect((await fetch(`${replacement.base}/api/health`)).status).toBe(200)

    // A crash leaves the lease folder behind. The next start reclaims it.
    replacement.proc.kill('SIGKILL')
    await replacement.proc.exited
    expect(existsSync(lockDir)).toBe(true)

    const recovered = await startManagedServer(tempRoot)
    fourth = recovered.proc
    expect((await fetch(`${recovered.base}/api/health`)).status).toBe(200)
    recovered.proc.kill('SIGTERM')
    await recovered.proc.exited
    expect(existsSync(lockDir)).toBe(false)
  } finally {
    await stopProcess(first.proc)
    await stopProcess(second)
    await stopProcess(third)
    await stopProcess(fourth)
    await fakeE2b.stop(true)
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
