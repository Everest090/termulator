import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import { cookieHeader, signIn, type CookieJar } from './test-helpers'
import {
  connectSocket,
  makeFakeCgroupDir,
  openAliceSession,
  startSharedStoreServer,
  waitFor,
  waitForGenericExit,
  waitForStart,
  type SharedServer,
  type TerminalSocket,
} from './e2e-helpers'

setDefaultTimeout(60_000)

test('quota fallback matches ready and health, then a later sandbox restores cgroups', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-quota-fallback-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'quota-fallback', servers, {
      TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
      TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
      TERMINAL_TEST_SANDBOX_MEMORY_CGROUP_FAIL_ONCE: '1',
    })
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const openAndCheck = async (memoryQuota: string, cpuQuota: string) => {
      const socket = await openAliceSession(server, sockets)
      const ready = socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'ready' }> => m.type === 'ready',
      )
      if (!ready) throw new Error('Ready status message was not sent')
      expect(ready).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxMemoryQuota: memoryQuota,
          sandboxCpuQuota: cpuQuota,
        }),
      )
      expect(await getHealth()).toMatchObject({
        sandboxMemoryQuota: ready.sandboxMemoryQuota,
        sandboxCpuQuota: ready.sandboxCpuQuota,
      })
      return socket
    }

    const fallback = await openAndCheck('per-process', 'cgroup')
    fallback.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitForGenericExit(fallback, 'fallback session', 0)

    await openAndCheck('cgroup', 'cgroup')
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('CPU quota fallback matches ready status and health', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cpu-quota-fallback-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      'cpu-quota-fallback',
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        TERMINAL_TEST_SANDBOX_CPU_CGROUP_FAIL_ONCE: '1',
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const openAndCheck = async (memoryQuota: string, cpuQuota: string) => {
      const socket = await openAliceSession(server, sockets)
      const ready = socket.controls.find(
        (m): m is Extract<ServerMessage, { type: 'ready' }> => m.type === 'ready',
      )
      if (!ready) throw new Error('Ready status message was not sent')
      expect(ready).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxMemoryQuota: memoryQuota,
          sandboxCpuQuota: cpuQuota,
        }),
      )
      expect(await getHealth()).toMatchObject({
        sandboxMemoryQuota: ready.sandboxMemoryQuota,
        sandboxCpuQuota: ready.sandboxCpuQuota,
      })
      return socket
    }

    const fallback = await openAndCheck('cgroup', 'per-process')
    fallback.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitForGenericExit(fallback, 'CPU fallback session', 0)

    await openAndCheck('cgroup', 'cgroup')
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

async function expectStartClearsQuota(
  name: string,
  testEnv: Record<string, string>,
): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', `e2e-${name}-`))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      name,
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        ...testEnv,
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await connectSocket(server.base, server.port, jar)
    sockets.push(socket)
    expect(await waitForStart(socket)).toEqual({
      ok: false,
      message: 'Could not start a container on the server. Please try again.',
    })
    expect(existsSync(join(cgroupDir, `sandbox-${socket.sessionId}`))).toBe(false)
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'per-process',
      sandboxCpuQuota: 'per-process',
    })
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('failed local sandbox start clears the reported quota mode', () =>
  expectStartClearsQuota('quota-start-failure', {
    TERMINAL_TEST_SANDBOX_FAIL_AFTER_QUOTA: '1',
  }),
)

async function expectAttachCancelClearsQuota(name: string): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', `e2e-${name}-`))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      name,
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        TERMINAL_TEST_SANDBOX_PAUSE_AFTER_ATTACH: '1',
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await connectSocket(server.base, server.port, jar)
    sockets.push(socket)
    const cgroupPath = join(cgroupDir, `sandbox-${socket.sessionId}`)
    const attachedPid = await waitFor(
      'sandbox process attach to cgroup',
      () => {
        try {
          const pid = readFileSync(join(cgroupPath, 'cgroup.procs'), 'utf8').trim()
          return /^\d+$/.test(pid) ? Number(pid) : false
        } catch {
          return false
        }
      },
    )
    expect(attachedPid).toBeGreaterThan(0)
    expect(socket.controls.some((m) => m.type === 'ready')).toBe(false)

    const end = await fetch(`${server.base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(end.status).toBe(200)
    await end.arrayBuffer()
    const ended = await waitFor(
      'pending attached start ended message',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'ended' }> =>
            m.type === 'ended',
        ),
    )
    expect(ended).toEqual({
      type: 'ended',
      message: 'You ended this session. Start a new session to continue.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'stopped' })
    await waitFor(
      'cgroup folder removal after attach cancellation',
      () => !existsSync(cgroupPath),
      10_000,
    )
    const health = await waitFor(
      'quota fallback health after attach cancellation',
      async () => {
        const current = await getHealth()
        return current.sandboxMemoryQuota === 'per-process' &&
          current.sandboxCpuQuota === 'per-process'
          ? current
          : false
      },
    )
    expect(health).toMatchObject({
      sandboxMemoryQuota: 'per-process',
      sandboxCpuQuota: 'per-process',
    })
    expect(existsSync(cgroupPath)).toBe(false)
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('cancelled local sandbox start after process attach clears the reported quota mode', () =>
  expectAttachCancelClearsQuota('quota-start-cancel-attach'),
)

async function expectCancelClearsQuota(name: string, keepCgroup = false): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', `e2e-${name}-`))
  const workspacesDir = join(tempRoot, 'workspaces')
  const cgroupDir = makeFakeCgroupDir(tempRoot)
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      name,
      servers,
      {
        TERMINAL_DISABLE_SANDBOX_CGROUPS: '0',
        TERMINAL_SANDBOX_CGROUP_DIR: cgroupDir,
        TERMINAL_TEST_SANDBOX_PAUSE_AFTER_QUOTA: '1',
      },
    )
    const getHealth = async () =>
      (await (await fetch(`${server.base}/api/health`)).json()) as {
        sandboxMemoryQuota: string
        sandboxCpuQuota: string
      }
    const getMetrics = async () =>
      (await (await fetch(`${server.base}/api/metrics`)).json()) as {
        cgroupRemovalFailures: number
      }
    expect(await getHealth()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
      sandboxCpuQuota: 'cgroup',
    })

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await connectSocket(server.base, server.port, jar)
    sockets.push(socket)
    const cgroupPath = join(cgroupDir, `sandbox-${socket.sessionId}`)
    await waitFor('pending start cgroup folder', () => existsSync(cgroupPath))
    if (keepCgroup) writeFileSync(join(cgroupPath, 'keep'), 'x')
    expect(socket.controls.some((m) => m.type === 'ready')).toBe(false)

    const end = await fetch(`${server.base}/api/session/end`, {
      method: 'POST',
      headers: { Cookie: cookieHeader(jar) },
    })
    expect(end.status).toBe(200)
    await end.arrayBuffer()
    const ended = await waitFor(
      'pending start ended message',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'ended' }> =>
            m.type === 'ended',
        ),
    )
    expect(ended).toEqual({
      type: 'ended',
      message: 'You ended this session. Start a new session to continue.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'stopped' })
    expect(existsSync(cgroupPath)).toBe(keepCgroup)
    const health = await waitFor(
      'quota fallback health after cgroup removal attempt',
      async () => {
        const current = await getHealth()
        return current.sandboxMemoryQuota === 'per-process' &&
          current.sandboxCpuQuota === 'per-process'
          ? current
          : false
      },
    )
    expect(health).toMatchObject({
      sandboxMemoryQuota: 'per-process',
      sandboxCpuQuota: 'per-process',
    })
    expect(existsSync(cgroupPath)).toBe(keepCgroup)
    expect((await getMetrics()).cgroupRemovalFailures).toBe(keepCgroup ? 1 : 0)
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('cancelled pending local start clears the reported quota mode', () =>
  expectCancelClearsQuota('quota-start-cancel'),
)

test('cancelled pending local start clears quota mode when cgroup removal fails', () =>
  expectCancelClearsQuota('quota-start-cancel-remove-fail', true),
)
