import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import {
  readCgroupCpuUsageMs,
  readProcessTreeCpu,
  startSandboxCpuWatch,
} from '../src/server/sandbox-cpu'
import { processBelongsToSandbox } from '../src/server/sandbox-process'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function procStat(
  pid: number,
  ppid: number,
  ticks: number,
  cutime = 0,
  startTime = '1000',
): string {
  const fields = [
    'S',
    String(ppid),
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    String(ticks),
    '0',
    String(cutime),
    '0',
    '0',
    '0',
    '0',
    '0',
    startTime,
  ]
  return `${pid} (test) ${fields.join(' ')}\n`
}

test('process tree CPU total includes descendants and waited child time', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    const proc = join(temp, 'proc')
    const add = (pid: number, ppid: number, ticks: number, cutime = 0) => {
      mkdirSync(join(proc, String(pid)), { recursive: true })
      writeFileSync(join(proc, String(pid), 'stat'), procStat(pid, ppid, ticks, cutime))
    }
    add(100, 1, 20)
    add(101, 100, 30, 10)
    add(102, 101, 5)
    add(200, 1, 999)

    const tree = readProcessTreeCpu(100, proc)
    expect(tree).not.toBeNull()
    expect(tree!.pids.sort((a, b) => a - b)).toEqual([100, 101, 102])
    // 20 + (30 + 10) + 5 = 65 ticks at 100 ticks per second = 650 ms.
    expect(tree!.cpuMs).toBe(650)
    expect(readProcessTreeCpu(999, proc)).toBeNull()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('process membership rejects a reused root process start time', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    const proc = join(temp, 'proc')
    const add = (pid: number, ppid: number, startTime: string) => {
      mkdirSync(join(proc, String(pid)), { recursive: true })
      writeFileSync(join(proc, String(pid), 'stat'), procStat(pid, ppid, 0, 0, startTime))
    }
    add(100, 1, '1000')
    add(101, 100, '1000')
    expect(processBelongsToSandbox(100, 101, proc, '1000')).toBe(true)
    expect(processBelongsToSandbox(100, 999, proc, '1000')).toBe(false)
    add(100, 1, '2000')
    expect(processBelongsToSandbox(100, 101, proc, '1000')).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('cgroup CPU usage reads usage_usec from cpu.stat', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    writeFileSync(
      join(temp, 'cpu.stat'),
      'usage_usec 1234567\nuser_usec 1000000\nsystem_usec 234567\n',
    )
    expect(readCgroupCpuUsageMs(temp)).toBe(1234.567)
    expect(readCgroupCpuUsageMs(join(temp, 'missing'))).toBeNull()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('fallback CPU watchdog stops a sandbox after its total CPU cap', async () => {
  const proc = Bun.spawn(['/bin/sh', '-c', 'while :; do :; done'], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  let exceededResolve!: () => void
  const exceeded = new Promise<void>((resolve) => {
    exceededResolve = resolve
  })
  const watch = startSandboxCpuWatch({
    pid: proc.pid,
    maxCpuMs: 40,
    burstCpuMs: 10_000,
    intervalMs: 10,
    onExceeded: exceededResolve,
  })
  try {
    const result = await Promise.race([
      exceeded.then(() => 'exceeded'),
      sleep(5_000).then(() => 'timeout'),
    ])
    expect(result).toBe('exceeded')
  } finally {
    watch.stop()
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
  }
})

test('fallback CPU watchdog ignores CPU used before the first sample', async () => {
  const proc = Bun.spawn(['/bin/sh', '-c', 'while :; do :; done'], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  await sleep(150)
  let exceeded = false
  const watch = startSandboxCpuWatch({
    pid: proc.pid,
    maxCpuMs: 10_000,
    burstCpuMs: 40,
    intervalMs: 10,
    onExceeded: () => {
      exceeded = true
    },
  })
  try {
    await sleep(250)
    expect(exceeded).toBe(false)
    expect(proc.exitCode).toBeNull()
  } finally {
    watch.stop()
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
  }
})

test('fallback CPU watchdog kills the busiest process when combined CPU use passes one core', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    const proc = join(temp, 'proc')
    const add = (pid: number, ppid: number, ticks: number) => {
      mkdirSync(join(proc, String(pid)), { recursive: true })
      writeFileSync(join(proc, String(pid), 'stat'), procStat(pid, ppid, ticks))
    }
    add(100, 1, 0)
    add(101, 100, 0)
    add(102, 100, 0)
    const killed: number[] = []
    let exceeded = false
    const watch = startSandboxCpuWatch({
      pid: 100,
      procRoot: proc,
      intervalMs: 10,
      burstCpuMs: 100,
      onExceeded: () => {
        exceeded = true
      },
      kill: (pid) => {
        killed.push(pid)
        rmSync(join(proc, String(pid)), { recursive: true, force: true })
      },
    })
    try {
      // Let the first sample set the CPU baseline.
      await sleep(60)
      // 200 ms of CPU in one tick passes one core: 50 ms for 101 and 150 ms
      // for 102. The watchdog should kill only the busiest process.
      add(101, 100, 5)
      add(102, 100, 15)
      const deadline = Date.now() + 2_000
      while (killed.length === 0 && Date.now() < deadline) await sleep(10)
      await sleep(40)
      expect(killed).toEqual([102])
      expect(exceeded).toBe(false)
    } finally {
      watch.stop()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('fallback CPU watchdog skips a PID reused by an unrelated process before kill', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    const proc = join(temp, 'proc')
    const add = (pid: number, ppid: number, ticks: number) => {
      mkdirSync(join(proc, String(pid)), { recursive: true })
      writeFileSync(join(proc, String(pid), 'stat'), procStat(pid, ppid, ticks))
    }
    add(100, 1, 0)
    add(101, 100, 0)
    add(102, 100, 0)
    const killed: number[] = []
    let reused = false
    const watch = startSandboxCpuWatch({
      pid: 100,
      procRoot: proc,
      intervalMs: 10,
      burstCpuMs: 100,
      onExceeded: () => {},
      beforeKill: () => {
        if (reused) return
        reused = true
        // PID 102 now belongs to an unrelated process, not this sandbox.
        rmSync(join(proc, '102'), { recursive: true, force: true })
        add(102, 1, 15)
      },
      kill: (pid) => {
        killed.push(pid)
        rmSync(join(proc, String(pid)), { recursive: true, force: true })
      },
    })
    try {
      // Let the first sample set the CPU baseline.
      await sleep(60)
      // 200 ms of CPU in one tick: 150 ms for 102 and 50 ms for 101.
      // The watchdog sees 102 in the tree, then skips it as reused and kills 101.
      add(101, 100, 5)
      add(102, 100, 15)
      const deadline = Date.now() + 2_000
      while (killed.length === 0 && Date.now() < deadline) await sleep(10)
      await sleep(40)
      expect(killed).toEqual([101])
      expect(existsSync(join(proc, '102'))).toBe(true)
    } finally {
      watch.stop()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('cgroup CPU watchdog uses cpu.stat and skips process scanning', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cpu-test-'))
  try {
    writeFileSync(join(temp, 'cpu.stat'), 'usage_usec 20000\n')
    let exceededResolve!: () => void
    const exceeded = new Promise<void>((resolve) => {
      exceededResolve = resolve
    })
    const watch = startSandboxCpuWatch({
      pid: process.pid,
      cgroupPath: temp,
      maxCpuMs: 10,
      intervalMs: 10,
      onExceeded: exceededResolve,
    })
    try {
      const result = await Promise.race([
        exceeded.then(() => 'exceeded'),
        sleep(2_000).then(() => 'timeout'),
      ])
      expect(result).toBe('exceeded')
    } finally {
      watch.stop()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
