import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import {
  readCgroupCpuUsageMs,
  readProcessTreeCpu,
  startSandboxCpuWatch,
} from '../src/server/sandbox-cpu'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function procStat(pid: number, ppid: number, ticks: number, cutime = 0): string {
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
