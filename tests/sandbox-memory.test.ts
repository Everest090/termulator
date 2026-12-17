import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import {
  readProcessTreeMemory,
  readSandboxTmpfsBytes,
  startSandboxMemoryWatch,
} from '../src/server/sandbox-memory'

const MB = 1024 * 1024
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function procStatus(pid: number, ppid: number, rssBytes: number): string {
  return [
    `Name:\t(test)`,
    `State:\tS (sleeping)`,
    `Pid:\t${pid}`,
    `PPid:\t${ppid}`,
    `VmRSS:\t${rssBytes / 1024} kB`,
    '',
  ].join('\n')
}

function addProc(
  procRoot: string,
  pid: number,
  ppid: number,
  rssBytes: number,
  session = 1,
  tty = 0,
) {
  mkdirSync(join(procRoot, String(pid)), { recursive: true })
  writeFileSync(join(procRoot, String(pid), 'status'), procStatus(pid, ppid, rssBytes))
  const fields = [
    'S',
    String(ppid),
    String(session),
    String(session),
    String(tty),
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '0',
    '1000',
  ]
  writeFileSync(
    join(procRoot, String(pid), 'stat'),
    `${pid} (test) ${fields.join(' ')}\n`,
  )
}

test('process tree memory total includes descendants and excludes unrelated processes', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
  try {
    const proc = join(temp, 'proc')
    addProc(proc, 100, 1, 1 * MB)
    addProc(proc, 101, 100, 2 * MB)
    addProc(proc, 102, 101, 512 * 1024)
    addProc(proc, 200, 1, 8 * MB)

    const tree = readProcessTreeMemory(100, proc)
    expect(tree).not.toBeNull()
    expect(tree!.pids.sort((a, b) => a - b)).toEqual([100, 101, 102])
    expect(tree!.rssBytes).toBe(1 * MB + 2 * MB + 512 * 1024)
    expect(tree!.processes.find((item) => item.pid === 101)?.rssBytes).toBe(2 * MB)
    expect(readProcessTreeMemory(999, proc)).toBeNull()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('tmpfs memory counts only sandbox mounts and each tmpfs once', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
  try {
    const proc = join(temp, 'proc')
    const pid = 100
    const instanceDir = join(temp, 'instances with space', 'id')
    mkdirSync(join(proc, String(pid)), { recursive: true })
    const escaped = instanceDir.replace(/ /g, '\\040')
    writeFileSync(
      join(proc, String(pid), 'mountinfo'),
      [
        `61 48 0:36 / ${escaped}/upper rw - tmpfs tmpfs rw,size=262144k`,
        `62 48 0:36 / ${escaped}/upper-bind rw - tmpfs tmpfs rw,size=262144k`,
        `63 48 0:37 / ${escaped}/rootfs rw - overlay overlay rw`,
        `64 48 0:38 / ${escaped}/rootfs/tmp/extra rw - tmpfs tmpfs rw`,
        `65 48 0:39 / /dev/shm rw - tmpfs shm rw`,
      ].join('\n'),
    )
    const calls: string[] = []
    const used = readSandboxTmpfsBytes(pid, instanceDir, {
      procRoot: proc,
      statfs(path) {
        calls.push(path)
        return { blocks: 100, bfree: 90, bsize: 4096 }
      },
    })
    expect(used).toBe(2 * 10 * 4096)
    expect(calls).toEqual([
      `${proc}/${pid}/root${instanceDir}/upper`,
      `${proc}/${pid}/root${instanceDir}/rootfs/tmp/extra`,
    ])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('fallback memory watchdog kills the largest process when total memory passes the cap', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
  try {
    const proc = join(temp, 'proc')
    addProc(proc, 100, 1, 10 * MB)
    addProc(proc, 101, 100, 100 * MB)
    addProc(proc, 102, 100, 120 * MB)
    const instanceDir = join(temp, 'instances', 'id')
    writeFileSync(
      join(proc, '100', 'mountinfo'),
      `61 48 0:36 / ${instanceDir}/upper rw - tmpfs tmpfs rw\n`,
    )
    const killed: number[] = []
    const notified: number[] = []
    const watch = startSandboxMemoryWatch({
      pid: 100,
      instanceDir,
      procRoot: proc,
      maxBytes: 512 * MB,
      intervalMs: 10,
      statfs: () => ({ blocks: 400, bfree: 0, bsize: MB }),
      kill: (pid) => {
        killed.push(pid)
        rmSync(join(proc, String(pid)), { recursive: true, force: true })
      },
      onKill: (pid) => {
        notified.push(pid)
      },
    })
    try {
      const deadline = Date.now() + 2_000
      while (killed.length === 0 && Date.now() < deadline) await sleep(10)
      await sleep(40)
      expect(killed).toEqual([102])
      expect(notified).toEqual([102])
    } finally {
      watch.stop()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('fallback memory watchdog reports only kills on the sandbox session path as stops', async () => {
  const cases = [
    { leaderRss: 5 * MB, workerRss: 500 * MB, expectPid: 102, expectStop: false },
    { leaderRss: 500 * MB, workerRss: 5 * MB, expectPid: 101, expectStop: true },
  ]
  for (const item of cases) {
    const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
    try {
      const proc = join(temp, 'proc')
      addProc(proc, 100, 1, 10 * MB)
      addProc(proc, 101, 100, item.leaderRss, 101, 34816)
      addProc(proc, 102, 101, item.workerRss, 101, 34816)
      const killed: { pid: number; stopsSandbox: boolean }[] = []
      const watch = startSandboxMemoryWatch({
        pid: 100,
        procRoot: proc,
        maxBytes: 512 * MB,
        intervalMs: 10,
        kill: (pid) => {
          killed.push({ pid, stopsSandbox: false })
          rmSync(join(proc, String(pid)), { recursive: true, force: true })
        },
        onKill: (pid, stopsSandbox) => {
          killed[killed.length - 1]!.stopsSandbox = stopsSandbox
        },
      })
      try {
        const deadline = Date.now() + 2_000
        while (killed.length === 0 && Date.now() < deadline) await sleep(10)
        await sleep(40)
        expect(killed).toEqual([
          { pid: item.expectPid, stopsSandbox: item.expectStop },
        ])
      } finally {
        watch.stop()
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }
})

test('fallback memory watchdog skips a PID reused by an unrelated process before kill', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
  try {
    const proc = join(temp, 'proc')
    addProc(proc, 100, 1, 10 * MB)
    addProc(proc, 101, 100, 250 * MB)
    addProc(proc, 102, 100, 350 * MB)
    const instanceDir = join(temp, 'instances', 'id')
    writeFileSync(
      join(proc, '100', 'mountinfo'),
      `61 48 0:36 / ${instanceDir}/upper rw - tmpfs tmpfs rw\n`,
    )
    let reused = false
    const killed: number[] = []
    const watch = startSandboxMemoryWatch({
      pid: 100,
      instanceDir,
      procRoot: proc,
      maxBytes: 512 * MB,
      intervalMs: 10,
      statfs: () => {
        if (!reused) {
          reused = true
          rmSync(join(proc, '102'), { recursive: true, force: true })
          addProc(proc, 102, 1, 350 * MB)
        }
        return { blocks: 100, bfree: 100, bsize: MB }
      },
      kill: (pid) => {
        killed.push(pid)
        rmSync(join(proc, String(pid)), { recursive: true, force: true })
      },
    })
    try {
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

test('fallback memory watchdog kills every process when tmpfs alone passes the cap', async () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-memory-test-'))
  try {
    const proc = join(temp, 'proc')
    addProc(proc, 100, 1, 2 * MB)
    addProc(proc, 101, 100, 4 * MB)
    addProc(proc, 102, 101, 6 * MB)
    const instanceDir = join(temp, 'instances', 'id')
    writeFileSync(
      join(proc, '100', 'mountinfo'),
      `61 48 0:36 / ${instanceDir}/upper rw - tmpfs tmpfs rw\n`,
    )
    const killed: number[] = []
    const watch = startSandboxMemoryWatch({
      pid: 100,
      instanceDir,
      procRoot: proc,
      maxBytes: 128 * MB,
      intervalMs: 10,
      statfs: () => ({ blocks: 200, bfree: 0, bsize: MB }),
      kill: (pid) => {
        killed.push(pid)
        rmSync(join(proc, String(pid)), { recursive: true, force: true })
      },
    })
    try {
      const deadline = Date.now() + 2_000
      while (killed.length < 3 && Date.now() < deadline) await sleep(10)
      await sleep(40)
      expect(killed.sort((a, b) => a - b)).toEqual([100, 101, 102])
    } finally {
      watch.stop()
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
