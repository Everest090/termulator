import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import {
  createNativePidfdOps,
  killSandboxProcess,
  readProcessStartTime,
  type PidfdHost,
  type SandboxPidfdOps,
} from '../src/server/sandbox-process'

function addProc(procRoot: string, pid: number, ppid: number): void {
  mkdirSync(join(procRoot, String(pid)), { recursive: true })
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

function withTempProc(run: (procRoot: string) => void): void {
  const temp = mkdtempSync(join(projectRoot, '.runtime', 'sandbox-process-test-'))
  try {
    run(join(temp, 'proc'))
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function captureWarnings(run: () => void): string[] {
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((arg) => String(arg)).join(' '))
  }
  try {
    run()
  } finally {
    console.warn = originalWarn
  }
  return warnings
}

test('killSandboxProcess kills a sandbox process through a pidfd', async () => {
  const proc = Bun.spawn(['sleep', '30'])
  try {
    expect(
      killSandboxProcess({
        rootPid: proc.pid,
        pid: proc.pid,
        rootStartTime: readProcessStartTime('/proc', proc.pid),
      }),
    ).toBe(true)
    await proc.exited
    expect(proc.signalCode).toBe('SIGKILL')
  } finally {
    if (proc.exitCode === null) {
      try {
        proc.kill('SIGKILL')
      } catch {}
    }
    await proc.exited
  }
})

test('killSandboxProcess leaves a process outside the sandbox alive', async () => {
  const root = Bun.spawn(['sleep', '30'])
  const other = Bun.spawn(['sleep', '30'])
  try {
    expect(killSandboxProcess({ rootPid: root.pid, pid: other.pid })).toBe(false)
    expect(other.exitCode).toBeNull()
  } finally {
    for (const proc of [root, other]) {
      try {
        proc.kill('SIGKILL')
      } catch {}
      await proc.exited
    }
  }
})

test('killSandboxProcess sends the signal through the pidfd after the PID is reused', () => {
  withTempProc((procRoot) => {
    addProc(procRoot, 100, 1)
    addProc(procRoot, 102, 100)
    const events: string[] = []
    const pidfd: SandboxPidfdOps = {
      open(pid) {
        events.push(`open:${pid}`)
        return 7
      },
      signal(fd, signal) {
        events.push(`signal:${fd}:${signal}`)
        return true
      },
      close(fd) {
        events.push(`close:${fd}`)
      },
    }
    const killed = killSandboxProcess({
      rootPid: 100,
      pid: 102,
      procRoot,
      rootStartTime: '1000',
      pidfd,
      beforeSignal: () => {
        events.push('reused')
        // The worker exits after the check and an unrelated process takes PID 102.
        rmSync(join(procRoot, '102'), { recursive: true, force: true })
        addProc(procRoot, 102, 1)
      },
    })
    expect(killed).toBe(true)
    // The pidfd opens before the PID is reused and carries the signal after.
    expect(events).toEqual(['open:102', 'reused', 'signal:7:9', 'close:7'])
  })
})

test('killSandboxProcess warns about a pidfd_open failure only for a sandbox PID', () => {
  withTempProc((procRoot) => {
    addProc(procRoot, 100, 1)
    addProc(procRoot, 102, 100)
    addProc(procRoot, 103, 1)
    const pidfd = (reason: string): SandboxPidfdOps => ({
      open() {
        return null
      },
      openError() {
        return reason
      },
      signal() {
        return false
      },
      close() {},
    })

    const warnings = captureWarnings(() => {
      // A reused PID outside the sandbox must not trigger a warning.
      expect(
        killSandboxProcess({
          rootPid: 100,
          pid: 103,
          procRoot,
          rootStartTime: '1000',
          pidfd: pidfd('pidfd_open failed with EPERM (1)'),
        }),
      ).toBe(false)
      // A sandbox PID that cannot open a pidfd reports why kills are skipped.
      expect(
        killSandboxProcess({
          rootPid: 100,
          pid: 102,
          procRoot,
          rootStartTime: '1000',
          pidfd: pidfd('pidfd_open failed with ENOSYS (38)'),
        }),
      ).toBe(false)
    })
    expect(warnings).toEqual([
      'Sandbox watchdog kills are skipped: pidfd_open failed with ENOSYS (38).',
    ])
  })
})

test('createNativePidfdOps warns why watchdog kills are skipped when pidfd is unsupported or libc is missing', () => {
  const warnings = captureWarnings(() => {
    expect(createNativePidfdOps({ platform: 'darwin', arch: 'x64' })).toBeNull()
    expect(createNativePidfdOps({ platform: 'linux', arch: 'mips64' })).toBeNull()
    expect(
      createNativePidfdOps({
        platform: 'linux',
        arch: 'x64',
        openLib: (() => {
          throw new Error('cannot open shared object file')
        }) as unknown as PidfdHost['openLib'],
      }),
    ).toBeNull()
  })
  expect(warnings).toEqual([
    'Sandbox watchdog kills are skipped: pidfd is only available on Linux (host is darwin).',
    'Sandbox watchdog kills are skipped: pidfd syscall numbers are not known for mips64.',
    'Sandbox watchdog kills are skipped: could not load libc (libc.so.6: cannot open shared object file; libc.musl-x86_64.so.1: cannot open shared object file; ld-musl-x86_64.so.1: cannot open shared object file; libc.so: cannot open shared object file).',
  ])
})

test('killSandboxProcess warns about a pidfd_send_signal failure only for a sandbox PID', () => {
  withTempProc((procRoot) => {
    addProc(procRoot, 100, 1)
    addProc(procRoot, 102, 100)
    addProc(procRoot, 104, 100)
    const pidfd = (reason: string): SandboxPidfdOps => ({
      open() {
        return 7
      },
      signal() {
        return false
      },
      signalError() {
        return reason
      },
      close() {},
    })

    const warnings = captureWarnings(() => {
      // The PID is replaced by an unrelated process after the membership check.
      expect(
        killSandboxProcess({
          rootPid: 100,
          pid: 102,
          procRoot,
          rootStartTime: '1000',
          pidfd: pidfd('pidfd_send_signal failed with EPERM (1)'),
          beforeSignal: () => {
            rmSync(join(procRoot, '102'), { recursive: true, force: true })
            addProc(procRoot, 102, 1)
          },
        }),
      ).toBe(false)
      // A sandbox PID that cannot get a signal reports why kills are skipped.
      expect(
        killSandboxProcess({
          rootPid: 100,
          pid: 104,
          procRoot,
          rootStartTime: '1000',
          pidfd: pidfd('pidfd_send_signal failed with ENOSYS (38)'),
        }),
      ).toBe(false)
    })
    expect(warnings).toEqual([
      'Sandbox watchdog kills are skipped: pidfd_send_signal failed with ENOSYS (38).',
    ])
  })
})
