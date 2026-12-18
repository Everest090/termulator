import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import { sandboxCgroups } from '../src/server/sandbox-cgroup'
import { testRequireSandboxCgroup } from '../src/server/test-hooks'
import type { ServerMessage } from '../src/shared/types'
import {
  FILL_MEMORY_AND_ALLOCATE,
  openAliceSession,
  readSessionAuditEvents,
  startSharedStoreServer,
  waitFor,
  waitForGenericExit,
  type SharedServer,
  type TerminalSocket,
} from './e2e-helpers'

setDefaultTimeout(60_000)

const requireCgroup = testRequireSandboxCgroup()
const memoryCgroupMode = sandboxCgroups.mode

test.skipIf(!requireCgroup && memoryCgroupMode !== 'cgroup')(
  'real-sandbox cgroup memory OOM stops the session with the memory limit message',
  async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  if (requireCgroup) expect(memoryCgroupMode).toBe('cgroup')

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cgroup-memory-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const auditLog = join(tempRoot, 'audit.log')
    const server = await startSharedStoreServer(
      tempRoot,
      workspacesDir,
      'cgroup-memory',
      servers,
      { TERMINAL_AUDIT_LOG: auditLog },
    )
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      sandboxMemoryQuota: 'cgroup',
    })
    // Save one workspace file in a normal session first.
    const first = await openAliceSession(server, sockets)
    expect(first.controls.find((m) => m.type === 'ready')).toEqual(
      expect.objectContaining({
        type: 'ready',
        sandboxMemoryQuota: 'cgroup',
      }),
    )
    const setupTag = 'cgroup-keep'
    first.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${setupTag}; echo saved-before-oom > /root/keep.txt && echo "SETUP-$T-OK"\r`,
      }),
    )
    await waitFor(
      'cgroup previous workspace file setup',
      () => first.output().includes(`SETUP-${setupTag}-OK`),
      15_000,
    )
    first.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'cgroup previous workspace exit',
      () => first.controls.find((m) => m.type === 'exit'),
      15_000,
    )
    await waitFor(
      'cgroup previous workspace instance removal',
      () => !existsSync(join(server.instancesDir, first.sessionId)),
      15_000,
    )
    first.close()

    const socket = await openAliceSession(server, sockets)
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `echo changed > /root/keep.txt; echo lost > /root/lost.txt; ${FILL_MEMORY_AND_ALLOCATE}\r`,
      }),
    )
    const ended = await waitFor(
      'cgroup memory limit stop message',
      () =>
        socket.controls.find(
          (m): m is Extract<ServerMessage, { type: 'ended' }> =>
            m.type === 'ended',
        ),
      25_000,
    )
    expect(ended).toEqual({
      type: 'ended',
      message:
        'This session reached its memory limit and was stopped. Your files could not be saved.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
    const events = readSessionAuditEvents(auditLog, socket.sessionId)
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'limit.stopped',
        limit: 'memory',
        phase: 'running',
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'session.ended',
        reason: 'limit',
        limit: 'memory',
        saved: false,
      }),
    )

    // The unsaved changes did not replace the earlier saved workspace.
    const reopened = await openAliceSession(server, sockets)
    const checkTag = Math.random().toString(36).slice(2, 8)
    reopened.ws.send(
      JSON.stringify({
        type: 'input',
        data: `T=${checkTag}; [ "$(cat /root/keep.txt)" = saved-before-oom ] && echo "KEEP-$T-OK" || echo "KEEP-$T-BAD"; [ ! -e /root/lost.txt ] && echo "LOST-$T-ABSENT" || echo "LOST-$T-PRESENT"; echo "CHECK-$T-END"\r`,
      }),
    )
    await waitFor(
      'cgroup saved-file check',
      () => reopened.output().includes(`CHECK-${checkTag}-END`),
      15_000,
    )
    const checkOutput = reopened.output()
    expect(checkOutput).toContain(`KEEP-${checkTag}-OK`)
    expect(checkOutput).not.toContain(`KEEP-${checkTag}-BAD`)
    expect(checkOutput).toContain(`LOST-${checkTag}-ABSENT`)
    expect(checkOutput).not.toContain(`LOST-${checkTag}-PRESENT`)
    reopened.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'cgroup reopened session exit',
      () => reopened.controls.find((m) => m.type === 'exit'),
      15_000,
    )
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

const cpuCgroupCapable =
  sandboxCgroups.cpuMode === 'cgroup' && availableParallelism() >= 2

test.skipIf(!requireCgroup && !cpuCgroupCapable)(
  'real-sandbox cgroup CPU bandwidth caps parallel workers',
  async () => {
    if (!rootfsReady()) {
      throw new Error(
        'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
      )
    }
    if (requireCgroup) {
      expect(sandboxCgroups.cpuMode).toBe('cgroup')
      expect(availableParallelism()).toBeGreaterThanOrEqual(2)
    }

    const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cgroup-cpu-'))
    const workspacesDir = join(tempRoot, 'workspaces')
    const servers: SharedServer[] = []
    const sockets: TerminalSocket[] = []
    try {
      const server = await startSharedStoreServer(
        tempRoot,
        workspacesDir,
        'cgroup-cpu',
        servers,
      )
      const healthResponse = await fetch(`${server.base}/api/health`)
      expect(healthResponse.status).toBe(200)
      expect(await healthResponse.json()).toMatchObject({
        sandboxCpuQuota: 'cgroup',
      })
      const socket = await openAliceSession(server, sockets)
      expect(socket.controls.find((m) => m.type === 'ready')).toEqual(
        expect.objectContaining({
          type: 'ready',
          sandboxCpuQuota: 'cgroup',
        }),
      )
      const tag = `cpu-cgroup-${Math.random().toString(36).slice(2, 8)}`
      socket.ws.send(
        JSON.stringify({
          type: 'input',
          data: `start=$(date +%s); for i in 1 2 3 4; do (python3 -c 'import time; s=time.process_time(); exec("while time.process_time()-s<1: pass")' && echo "CPU-DONE-$i") & done; wait; end=$(date +%s); echo "CPU-WALL-$((end-start))"; echo "${tag}-END"\r`,
        }),
      )
      await waitFor(
        'real cgroup CPU command',
        () => socket.output().includes(`${tag}-END`),
        20_000,
      )
      const output = socket.output()
      const wall = Number(output.match(/CPU-WALL-(\d+)/)?.[1])
      expect(wall).toBeGreaterThanOrEqual(3)
      expect((output.match(/CPU-DONE-[1-4]/g) ?? []).length).toBe(4)
      socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
      await waitForGenericExit(socket, 'real cgroup CPU session', 0)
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
  },
)
