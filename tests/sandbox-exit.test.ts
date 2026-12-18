import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import {
  classifySandboxExit,
  readCgroupOomKilled,
  type SandboxExitFlags,
} from '../src/server/sandbox-exit'

const noFlags: SandboxExitFlags = {
  signal: 0,
  processLimit: false,
  diskFull: false,
}

test('limit exit classification uses exit facts instead of old errors', () => {
  expect(
    classifySandboxExit({
      code: 2,
      flags: { ...noFlags, processLimit: true },
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBe('process')
  // A later normal exit 2 after an earlier fork error is not a process stop.
  expect(
    classifySandboxExit({
      code: 2,
      flags: noFlags,
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBeNull()
  expect(
    classifySandboxExit({
      code: 1,
      flags: { ...noFlags, diskFull: true },
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBe('disk')
  // A later normal exit 1 after disk space was freed is not a disk stop.
  expect(
    classifySandboxExit({
      code: 1,
      flags: noFlags,
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBeNull()
  expect(
    classifySandboxExit({
      code: 0,
      flags: { ...noFlags, diskFull: true },
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBeNull()
  expect(
    classifySandboxExit({
      code: 153,
      flags: { ...noFlags, signal: 25 },
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBe('disk')
  // A user exit 153 without SIGXFSZ is not a disk stop.
  expect(
    classifySandboxExit({
      code: 153,
      flags: noFlags,
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBeNull()
})

test('a user kill after a memory watchdog kill of a worker is not a memory stop', () => {
  expect(
    classifySandboxExit({
      code: 137,
      flags: noFlags,
      memoryStop: false,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBeNull()
  expect(
    classifySandboxExit({
      code: 137,
      flags: noFlags,
      memoryStop: true,
      oomKilled: false,
      explicitStop: false,
    }),
  ).toBe('memory')
  expect(
    classifySandboxExit({
      code: 137,
      flags: noFlags,
      memoryStop: true,
      oomKilled: false,
      explicitStop: true,
    }),
  ).toBeNull()
})

test('cgroup OOM group kill marks exit 137 as a memory stop', () => {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-exit-test-'))
  try {
    const cgroup = join(temp, 'sandbox-id')
    mkdirSync(cgroup)
    const events = join(cgroup, 'memory.events')
    const classify = (code: number, explicitStop = false) =>
      classifySandboxExit({
        code,
        flags: noFlags,
        memoryStop: false,
        oomKilled: readCgroupOomKilled(cgroup),
        explicitStop,
      })

    // No memory.events file yet is not an OOM kill.
    expect(readCgroupOomKilled(cgroup)).toBe(false)
    expect(classify(137)).toBeNull()

    writeFileSync(
      events,
      'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n',
    )
    expect(readCgroupOomKilled(cgroup)).toBe(false)
    expect(classify(137)).toBeNull()

    // The kernel counted one OOM group kill in this sandbox cgroup.
    writeFileSync(
      events,
      'low 0\nhigh 0\nmax 4096\noom 1\noom_kill 6\noom_group_kill 1\n',
    )
    expect(readCgroupOomKilled(cgroup)).toBe(true)
    expect(classify(137)).toBe('memory')
    // Only exit 137 after an OOM group kill is a memory stop.
    expect(classify(1)).toBeNull()
    expect(classify(0)).toBeNull()
    // An explicit stop hides the OOM group kill.
    expect(classify(137, true)).toBeNull()

    // A single-process worker OOM stays in memory.events after a later user
    // kill, so it must not be a memory stop.
    writeFileSync(
      events,
      'low 0\nhigh 0\nmax 4096\noom 1\noom_kill 1\noom_group_kill 0\n',
    )
    expect(readCgroupOomKilled(cgroup)).toBe(false)
    expect(classify(137)).toBeNull()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
