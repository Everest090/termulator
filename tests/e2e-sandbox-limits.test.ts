import { expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import {
  SANDBOX_MAX_CPU_PERCENT,
  SANDBOX_MAX_CPU_SECONDS,
  SANDBOX_MAX_DISK_BYTES,
  SANDBOX_MAX_MEMORY_BYTES,
  SANDBOX_MAX_PROCESSES,
} from '../src/server/sandbox-limits'
import { authTestEnv, signIn, type CookieJar } from './test-helpers'
import {
  connectSocket,
  FILL_DISK,
  FILL_MEMORY_AND_ALLOCATE,
  freePort,
  openAliceSession,
  openLiveSession,
  readSessionAuditEvents,
  sleep,
  startSharedStoreServer,
  waitFor,
  waitForStart,
  type SharedServer,
  type TerminalSocket,
} from './e2e-helpers'

setDefaultTimeout(60_000)

async function runSandboxLimits(disableCgroups: boolean): Promise<void> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const port = await freePort()
  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-sandbox-limits-'))
  const instancesDir = join(tempRoot, 'instances')
  const workspacesDir = join(tempRoot, 'workspaces')
  const base = `http://127.0.0.1:${port}`
  const serverProc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      TERMINAL_ALLOWED_EMAILS: 'alice@example.test,bob@example.test',
      TERMINAL_MAX_SESSIONS: '10',
      TRUST_PROXY: '0',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: instancesDir,
      TERMINAL_WORKSPACES_DIR: workspacesDir,
      TERMINAL_DISABLE_SANDBOX_CGROUPS: disableCgroups ? '1' : '0',
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })

  const sockets = new Set<TerminalSocket>()
  try {
    const health = await waitFor(
      'server health',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          const data = (await response.json()) as {
            ok: boolean
            containerImageReady: boolean
            sandboxMaxProcesses: number
            sandboxMaxMemoryBytes: number
            sandboxMaxCpuSeconds: number
            sandboxMaxCpuPercent: number
            sandboxMaxDiskBytes: number
            sandboxMemoryQuota: 'cgroup' | 'per-process'
            sandboxCpuQuota: 'cgroup' | 'per-process'
          }
          return data.ok && data.containerImageReady ? data : false
        } catch {
          return false
        }
      },
      10_000,
    )
    expect(health.sandboxMaxProcesses).toBe(SANDBOX_MAX_PROCESSES)
    expect(health.sandboxMaxMemoryBytes).toBe(SANDBOX_MAX_MEMORY_BYTES)
    expect(health.sandboxMaxCpuSeconds).toBe(SANDBOX_MAX_CPU_SECONDS)
    expect(health.sandboxMaxCpuPercent).toBe(SANDBOX_MAX_CPU_PERCENT)
    expect(health.sandboxMaxDiskBytes).toBe(SANDBOX_MAX_DISK_BYTES)
    if (disableCgroups) {
      expect(health.sandboxMemoryQuota).toBe('per-process')
      expect(health.sandboxCpuQuota).toBe('per-process')
    } else {
      expect(['cgroup', 'per-process']).toContain(health.sandboxMemoryQuota)
      expect(['cgroup', 'per-process']).toContain(health.sandboxCpuQuota)
    }

    const openLive = async (jar: CookieJar): Promise<TerminalSocket> => {
      const socket = await connectSocket(base, port, jar)
      sockets.add(socket)
      const started = await waitForStart(socket)
      if (!started.ok) throw new Error(`Session did not start: ${started.message}`)
      if (disableCgroups) {
        const ready = socket.controls.find((m) => m.type === 'ready')
        expect(ready).toEqual(
          expect.objectContaining({
            type: 'ready',
            sandboxMemoryQuota: 'per-process',
            sandboxCpuQuota: 'per-process',
          }),
        )
      }
      await waitFor('shell prompt', () => socket.output().includes('dev@box:'), 15_000)
      return socket
    }
    const runCommand = async (
      socket: TerminalSocket,
      body: string,
    ): Promise<{ tag: string; output: string }> => {
      const tag = Math.random().toString(36).slice(2, 8)
      socket.ws.send(
        JSON.stringify({ type: 'input', data: `T=${tag}; ${body}; echo "DONE-$T-END"\r` }),
      )
      await waitFor(`command ${tag}`, () => socket.output().includes(`DONE-${tag}-END`), 15_000)
      return { tag, output: socket.output() }
    }
    const closeAlive = async (socket: TerminalSocket) => {
      socket.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
      await waitFor(
        'exit message',
        () => socket.controls.find((m) => m.type === 'exit'),
        15_000,
      )
      await waitFor('instance folder removal', () =>
        !existsSync(join(instancesDir, socket.sessionId)),
      )
      socket.close()
    }

    const bobJar: CookieJar = new Map()
    expect((await signIn(base, bobJar, 'bob@example.test')).status).toBe(200)
    const bob = await openLive(bobJar)
    const bobBefore = await runCommand(bob, 'echo "BOB-$T-$((2+3))"')
    expect(bobBefore.output).toContain(`BOB-${bobBefore.tag}-5`)

    const aliceJar: CookieJar = new Map()
    expect((await signIn(base, aliceJar, 'alice@example.test')).status).toBe(200)

    if (!disableCgroups) {
      // Process limit: forks fail inside this sandbox only.
      const aliceProcess = await openLive(aliceJar)
      const processResult = await runCommand(
        aliceProcess,
        "/bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 1 & i=$((i+1)); done; wait; echo CHILD-DONE'; echo \"NPROC-STATUS-$?\"",
      )
      expect(processResult.output).toContain(`NPROC-STATUS-2`)
      await sleep(1_500)
      const afterProcess = await runCommand(aliceProcess, 'echo "STILL-$T-$((1+1))"')
      expect(afterProcess.output).toContain(`STILL-${afterProcess.tag}-2`)
      await closeAlive(aliceProcess)
      const bobAfterProcess = await runCommand(bob, 'echo "BOB-$T-$((4*5))"')
      expect(bobAfterProcess.output).toContain(`BOB-${bobAfterProcess.tag}-20`)
    }

    // Memory limit: the kernel rejects an allocation above 512 MB.
    const aliceMemory = await openLive(aliceJar)
    const memoryResult = await runCommand(
      aliceMemory,
      "python3 -c 'x=bytearray(600*1024*1024); print(len(x))'",
    )
    expect(memoryResult.output).toContain('MemoryError')
    expect(memoryResult.output).not.toContain('629145600')
    const afterMemory = await runCommand(aliceMemory, 'echo "STILL-$T-$((2+2))"')
    expect(afterMemory.output).toContain(`STILL-${afterMemory.tag}-4`)
    const nodeResult = await runCommand(aliceMemory, 'node hello.js')
    expect(nodeResult.output).toContain('hello from Node.js 3')
    // The fallback watchdog kills workers and leaves the shell alive. A cgroup
    // OOM group kill stops the whole sandbox, so the dedicated cgroup e2e test
    // covers that path instead.
    if (health.sandboxMemoryQuota !== 'cgroup') {
      // Four children each stay below the per-process cap but pass the total
      // memory cap together, so at least one is stopped before it reports in.
      // Each worker writes its marker only after a delay, so a killed worker
      // cannot leave a marker behind.
      const aggregate = await runCommand(
        aliceMemory,
        "rm -f /tmp/agg-ok-*; for i in 1 2 3 4; do python3 -c 'import sys,time; x=bytearray(150*1024*1024); x[::4096]=b\"X\"*((len(x)+4095)//4096); time.sleep(2); open(\"/tmp/agg-ok-\"+sys.argv[1],\"w\").write(\"ok\")' $i & done; sleep 3; echo \"AGG-OK-$(ls /tmp/agg-ok-* 2>/dev/null | wc -l)\"; wait",
      )
      expect(aggregate.output).toContain('AGG-OK-')
      const aggregateCount = Number(
        aggregate.output.match(/AGG-OK-(\d+)/)?.[1],
      )
      expect(aggregateCount).toBeLessThan(4)

      // The total cap also counts writable tmpfs memory. A file plus a process
      // below the per-process cap pass the total cap together.
      const tmpfsMemory = await runCommand(
        aliceMemory,
        "rm -f /tmp/memfill* /tmp/tmpmem-done; i=1; while [ $i -le 12 ]; do dd if=/dev/zero of=/tmp/memfill$i bs=1M count=9 2>/dev/null; i=$((i+1)); done; python3 -c 'import time; x=bytearray(430*1024*1024); x[::4096]=b\"X\"*((len(x)+4095)//4096); time.sleep(1); open(\"/tmp/tmpmem-done\",\"w\").write(\"ok\")'; rm -f /tmp/memfill*; echo \"TMP-MEM-$T-$(test -e /tmp/tmpmem-done && echo DONE || echo KILLED)\"",
      )
      expect(tmpfsMemory.output).toContain(`TMP-MEM-${tmpfsMemory.tag}-KILLED`)
    }
    await closeAlive(aliceMemory)
    const bobAfterMemory = await runCommand(bob, 'echo "BOB-$T-$((6*7))"')
    expect(bobAfterMemory.output).toContain(`BOB-${bobAfterMemory.tag}-42`)

    // CPU cap: four one-CPU-second workers cannot run together at four cores.
    // A CPU cgroup shares one core. The fallback kills workers past the cap.
    const aliceCpu = await openLive(aliceJar)
    const cpuResult = await runCommand(
      aliceCpu,
      'start=$(date +%s); for i in 1 2 3 4; do (python3 -c \'import time; s=time.process_time(); exec("while time.process_time()-s<1: pass")\' && echo "CPU-DONE-$i") & done; wait; end=$(date +%s); echo "CPU-WALL-$((end-start))"',
    )
    const cpuWall = Number(cpuResult.output.match(/CPU-WALL-(\d+)/)?.[1])
    if (health.sandboxCpuQuota === 'cgroup') {
      expect(cpuWall).toBeGreaterThanOrEqual(3)
      expect(cpuWall).toBeLessThan(10)
    } else {
      expect(cpuResult.output).toContain('CPU-WALL-')
      expect((cpuResult.output.match(/CPU-DONE-[1-4]/g) ?? []).length).toBeLessThan(4)
    }
    const bobAfterCpu = await runCommand(bob, 'echo "BOB-$T-$((8*9))"')
    expect(bobAfterCpu.output).toContain(`BOB-${bobAfterCpu.tag}-72`)
    await closeAlive(aliceCpu)

    if (!disableCgroups) {
      // Disk limit: tmpfs returns ENOSPC before the sandbox passes 256 MB.
      const aliceDisk = await openLive(aliceJar)
      const diskResult = await runCommand(
        aliceDisk,
        'i=1; while [ $i -le 60 ]; do dd if=/dev/zero of=big$i bs=1M count=9 2>/dev/null || break; i=$((i+1)); done; echo "DISK-FILES-$((i-1))"; dd if=/dev/zero of=too-big bs=1M count=20 2>&1; echo "DISK-WRITE-$?"',
      )
      expect(diskResult.output).toContain('No space left on device')
      expect(diskResult.output).toContain('DISK-WRITE-1')
      const diskFiles = Number(diskResult.output.match(/DISK-FILES-(\d+)/)?.[1])
      expect(diskFiles).toBeGreaterThan(0)
      expect(diskFiles).toBeLessThan(60)
      await closeAlive(aliceDisk)
      const bobAfterDisk = await runCommand(bob, 'echo "BOB-$T-$((7*8))"')
      expect(bobAfterDisk.output).toContain(`BOB-${bobAfterDisk.tag}-56`)
    }

    bob.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor('bob exit', () => bob.controls.find((m) => m.type === 'exit'), 15_000)
  } finally {
    for (const socket of sockets) socket.close()
    try {
      serverProc.kill('SIGKILL')
    } catch {}
    await serverProc.exited
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

test('per-sandbox process, memory, CPU and disk limits are caps and leave another live', async () => {
  await runSandboxLimits(false)
})

test('per-sandbox limits use memory and CPU watchdog fallbacks and leave another live', async () => {
  await runSandboxLimits(true)
})

test('a sandbox session stops with a clear message at the CPU time cap', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-cpu-cap-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'cpu-cap', servers, {
      TERMINAL_TEST_SANDBOX_CPU_SECONDS: '2',
    })
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    const health = (await healthResponse.json()) as { sandboxMaxCpuSeconds?: number }
    expect(health.sandboxMaxCpuSeconds).toBe(2)

    const jar: CookieJar = new Map()
    expect((await signIn(server.base, jar, 'alice@example.test')).status).toBe(200)
    const socket = await openLiveSession(server, jar, sockets)
    const marker = `cpu-saved-${Math.random().toString(36).slice(2, 8)}`
    socket.ws.send(
      JSON.stringify({
        type: 'input',
        data: `echo ${marker} > /root/cpu-cap.txt; python3 -c 'while True: pass'\r`,
      }),
    )
    const ended = await waitFor(
      'CPU limit stop message',
      () => socket.controls.find((m) => m.type === 'ended'),
      15_000,
    )
    expect(ended).toEqual({
      type: 'ended',
      message:
        'This session reached its CPU limit and was stopped. Your files in /root are saved.',
    })
    expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })

    const nextJar: CookieJar = new Map()
    expect((await signIn(server.base, nextJar, 'alice@example.test')).status).toBe(200)
    const next = await openLiveSession(server, nextJar, sockets)
    next.ws.send(
      JSON.stringify({
        type: 'input',
        data: 'cat /root/cpu-cap.txt; echo CPU-SAVED-OK\r',
      }),
    )
    await waitFor(
      'saved CPU workspace file',
      () => {
        const output = next.output()
        return output.includes(marker) && output.includes('CPU-SAVED-OK')
      },
      15_000,
    )
    next.ws.send(JSON.stringify({ type: 'input', data: 'exit 0\r' }))
    await waitFor(
      'reopened session exit',
      () => next.controls.find((m) => m.type === 'exit'),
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

test('sessions stopped by process, memory and disk limits show clear messages', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-limit-messages-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const auditLog = join(tempRoot, 'audit.log')
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'limit-messages', servers, {
      TERMINAL_AUDIT_LOG: auditLog,
    })
    const healthResponse = await fetch(`${server.base}/api/health`)
    expect(healthResponse.status).toBe(200)
    const health = (await healthResponse.json()) as {
      sandboxMemoryQuota?: string
    }
    const memorySaved = health.sandboxMemoryQuota !== 'cgroup'
    const cases: {
      kind: 'process' | 'memory' | 'disk'
      command: string
      message: string
      saved: boolean
      quiet?: boolean
    }[] = [
      {
        kind: 'process',
        command:
          "exec /bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 30 & i=$((i+1)); done; wait'\r",
        message:
          'This session reached its process limit and was stopped. Your files in /root are saved.',
        saved: true,
      },
      {
        kind: 'process',
        command:
          "exec /bin/sh -c 'i=0; while [ $i -lt 90 ]; do sleep 30 & i=$((i+1)); done; wait' 2>/dev/null\r",
        message:
          'This session reached its process limit and was stopped. Your files in /root are saved.',
        saved: true,
        quiet: true,
      },
      {
        kind: 'memory',
        command: `${FILL_MEMORY_AND_ALLOCATE}\r`,
        message: memorySaved
          ? 'This session reached its memory limit and was stopped. Your files in /root are saved.'
          : 'This session reached its memory limit and was stopped. Your files could not be saved.',
        saved: memorySaved,
      },
      {
        kind: 'disk',
        command: `${FILL_DISK}; exec dd if=/dev/zero of=/root/next bs=1M count=9\r`,
        message:
          'This session reached its disk limit and was stopped. Your files in /root are saved.',
        saved: true,
      },
    ]
    for (const item of cases) {
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(JSON.stringify({ type: 'input', data: item.command }))
      const ended = await waitFor(
        `${item.kind} limit stop message`,
        () => socket.controls.find((m) => m.type === 'ended'),
        25_000,
      )
      expect(ended).toEqual({ type: 'ended', message: item.message })
      if (item.quiet) {
        expect(socket.output()).not.toContain("can't fork")
      }
      expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
      const events = readSessionAuditEvents(auditLog, socket.sessionId)
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'limit.stopped',
          limit: item.kind,
          phase: 'running',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'session.ended',
          reason: 'limit',
          limit: item.kind,
          saved: item.saved,
        }),
      )
    }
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
