import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import { operatorMetrics } from '../src/server/metrics'
import { testQuotaOptions } from '../src/server/test-hooks'
import {
  attachGatedProcess,
  gatedCommand,
  releaseSandboxMemoryQuota,
  SandboxMemoryQuotaManager,
} from '../src/server/sandbox-cgroup'
import {
  SANDBOX_CPU_PERIOD_US,
  SANDBOX_CPU_QUOTA_US,
  SANDBOX_MAX_MEMORY_BYTES,
} from '../src/server/sandbox-limits'

function makeCgroupDir(path: string, controllers: string) {
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'cgroup.controllers'), `${controllers}\n`)
  writeFileSync(join(path, 'cgroup.subtree_control'), '\n')
}

function makeTempRoot(): string {
  return mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cgroup-test-'))
}

test('sandbox cgroup manager enables memory and CPU and sets one total cap per sandbox', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    makeCgroupDir(join(root, 'coding-terminal'), 'cpu memory pids')
    const manager = new SandboxMemoryQuotaManager({ mountRoot: root })
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    expect(
      readFileSync(join(root, 'cgroup.subtree_control'), 'utf8'),
    ).toContain('+memory')
    expect(
      readFileSync(join(root, 'cgroup.subtree_control'), 'utf8'),
    ).toContain('+cpu')
    expect(
      readFileSync(
        join(root, 'coding-terminal', 'cgroup.subtree_control'),
        'utf8',
      ),
    ).toContain('+memory')
    expect(
      readFileSync(
        join(root, 'coding-terminal', 'cgroup.subtree_control'),
        'utf8',
      ),
    ).toContain('+cpu')

    const quota = manager.create('11111111-1111-4111-a111-111111111111')
    expect(quota).not.toBeNull()
    expect(quota!.path).toContain('sandbox-11111111-1111-4111-a111-111111111111')
    expect(quota!.memory).toBe(true)
    expect(quota!.cpu).toBe(true)
    expect(readFileSync(join(quota!.path, 'memory.max'), 'utf8')).toBe(
      String(SANDBOX_MAX_MEMORY_BYTES),
    )
    expect(readFileSync(join(quota!.path, 'memory.oom.group'), 'utf8')).toBe(
      '1',
    )
    expect(readFileSync(join(quota!.path, 'cpu.max'), 'utf8')).toBe(
      `${SANDBOX_CPU_QUOTA_US} ${SANDBOX_CPU_PERIOD_US}`,
    )
    quota!.attach(4242)
    expect(readFileSync(join(quota!.path, 'cgroup.procs'), 'utf8')).toBe('4242')
    for (const name of ['memory.max', 'cgroup.procs']) {
      unlinkSync(join(quota!.path, name))
    }
    expect(quota!.remove()).toBe(true)
    expect(existsSync(quota!.path)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('sandbox cgroup manager uses a delegated folder and falls back cleanly', () => {
  const temp = makeTempRoot()
  try {
    const delegated = join(temp, 'delegated')
    makeCgroupDir(delegated, 'cpu memory pids')
    const manager = new SandboxMemoryQuotaManager({ managerDir: delegated })
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    expect(
      readFileSync(join(delegated, 'cgroup.subtree_control'), 'utf8'),
    ).toContain('+cpu')

    const noMemory = join(temp, 'no-memory')
    makeCgroupDir(noMemory, 'cpu pids')
    const fallback = new SandboxMemoryQuotaManager({ managerDir: noMemory })
    expect(fallback.mode).toBe('per-process')
    expect(fallback.cpuMode).toBe('per-process')
    expect(fallback.create('sandbox-id')).toBeNull()

    const noCpu = join(temp, 'no-cpu')
    makeCgroupDir(noCpu, 'memory pids')
    const partial = new SandboxMemoryQuotaManager({ managerDir: noCpu })
    expect(partial.mode).toBe('cgroup')
    expect(partial.cpuMode).toBe('per-process')
    const memoryOnly = partial.create('memory-only')
    expect(memoryOnly).not.toBeNull()
    expect(memoryOnly!.cpu).toBe(false)
    expect(existsSync(join(memoryOnly!.path, 'cpu.max'))).toBe(false)
    expect(memoryOnly!.remove()).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a missing memory.oom.group falls back only for that sandbox memory quota', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    makeCgroupDir(join(root, 'coding-terminal'), 'cpu memory pids')
    let failGroup = true
    const manager = new SandboxMemoryQuotaManager({
      mountRoot: root,
      writeFile(path, data) {
        if (failGroup && path.endsWith('memory.oom.group')) {
          failGroup = false
          throw new Error('memory.oom.group is missing')
        }
        writeFileSync(path, data)
      },
    })
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')

    const fallback = manager.create('missing-oom-group')
    expect(fallback).not.toBeNull()
    expect(fallback!.memory).toBe(false)
    expect(fallback!.cpu).toBe(true)
    expect(manager.mode).toBe('per-process')
    expect(manager.cpuMode).toBe('cgroup')
    expect(existsSync(join(fallback!.path, 'memory.max'))).toBe(false)
    expect(readFileSync(join(fallback!.path, 'cpu.max'), 'utf8')).toBe(
      `${SANDBOX_CPU_QUOTA_US} ${SANDBOX_CPU_PERIOD_US}`,
    )
    expect(fallback!.remove()).toBe(true)

    const later = manager.create('later-sandbox')
    expect(later).not.toBeNull()
    expect(later!.memory).toBe(true)
    expect(later!.cpu).toBe(true)
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    expect(
      readFileSync(join(later!.path, 'memory.oom.group'), 'utf8'),
    ).toBe('1')
    expect(readFileSync(join(later!.path, 'memory.max'), 'utf8')).toBe(
      String(SANDBOX_MAX_MEMORY_BYTES),
    )
    expect(later!.remove()).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a failed cpu.max falls back only for that sandbox CPU quota', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    makeCgroupDir(join(root, 'coding-terminal'), 'cpu memory pids')
    let failCpu = true
    const manager = new SandboxMemoryQuotaManager({
      mountRoot: root,
      writeFile(path, data) {
        if (failCpu && path.endsWith('cpu.max')) {
          failCpu = false
          throw new Error('cpu.max is missing')
        }
        writeFileSync(path, data)
      },
    })
    expect(manager.cpuMode).toBe('cgroup')

    const fallback = manager.create('missing-cpu')
    expect(fallback).not.toBeNull()
    expect(fallback!.memory).toBe(true)
    expect(fallback!.cpu).toBe(false)
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('per-process')
    expect(existsSync(join(fallback!.path, 'cpu.max'))).toBe(false)
    expect(fallback!.remove()).toBe(true)

    const later = manager.create('later-sandbox')
    expect(later).not.toBeNull()
    expect(later!.memory).toBe(true)
    expect(later!.cpu).toBe(true)
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    expect(readFileSync(join(later!.path, 'cpu.max'), 'utf8')).toBe(
      `${SANDBOX_CPU_QUOTA_US} ${SANDBOX_CPU_PERIOD_US}`,
    )
    expect(later!.remove()).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a sandbox with failed memory and CPU quota writes reports fallback and later sandboxes recover', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    makeCgroupDir(join(root, 'coding-terminal'), 'cpu memory pids')
    let failMemory = true
    let failCpu = true
    const manager = new SandboxMemoryQuotaManager({
      mountRoot: root,
      writeFile(path, data) {
        if (failMemory && path.endsWith('memory.oom.group')) {
          failMemory = false
          throw new Error('memory.oom.group is missing')
        }
        if (failCpu && path.endsWith('cpu.max')) {
          failCpu = false
          throw new Error('cpu.max is missing')
        }
        writeFileSync(path, data)
      },
    })

    expect(manager.create('both-fail')).toBeNull()
    expect(manager.mode).toBe('per-process')
    expect(manager.cpuMode).toBe('per-process')

    const later = manager.create('later-sandbox')
    expect(later).not.toBeNull()
    expect(later!.memory).toBe(true)
    expect(later!.cpu).toBe(true)
    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    expect(later!.remove()).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('sandbox cgroup manager recovers when a concurrent start creates the shared folder', () => {
  const temp = makeTempRoot()
  const previous = process.env.TERMINAL_TEST_SANDBOX_CGROUP_MANAGER_EEXIST
  process.env.TERMINAL_TEST_SANDBOX_CGROUP_MANAGER_EEXIST = '1'
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    const manager = new SandboxMemoryQuotaManager({
      mountRoot: root,
      ...testQuotaOptions(),
    })

    expect(manager.mode).toBe('cgroup')
    expect(manager.cpuMode).toBe('cgroup')
    const managerDir = join(root, 'coding-terminal')
    expect(readFileSync(join(managerDir, 'cgroup.subtree_control'), 'utf8')).toContain(
      '+memory',
    )
    expect(readFileSync(join(managerDir, 'cgroup.subtree_control'), 'utf8')).toContain('+cpu')
    const quota = manager.create('concurrent-start')
    expect(quota).not.toBeNull()
    expect(quota!.memory).toBe(true)
    expect(quota!.cpu).toBe(true)
    expect(quota!.remove()).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.TERMINAL_TEST_SANDBOX_CGROUP_MANAGER_EEXIST
    else process.env.TERMINAL_TEST_SANDBOX_CGROUP_MANAGER_EEXIST = previous
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a sandbox cgroup folder creation failure reports fallback with no retry', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    const managerDir = join(root, 'coding-terminal')
    makeCgroupDir(managerDir, 'cpu memory pids')
    mkdirSync(join(managerDir, 'sandbox-stuck'))
    const manager = new SandboxMemoryQuotaManager({ mountRoot: root })

    expect(manager.create('stuck')).toBeNull()
    expect(manager.mode).toBe('per-process')
    expect(manager.cpuMode).toBe('per-process')
    expect(existsSync(join(managerDir, 'sandbox-stuck'))).toBe(false)

    const later = manager.create('later-sandbox')
    expect(later).toBeNull()
    expect(manager.mode).toBe('per-process')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('sandbox cgroup manager uses the per-process fallback when cgroups are disabled', () => {
  const previous = process.env.TERMINAL_DISABLE_SANDBOX_CGROUPS
  process.env.TERMINAL_DISABLE_SANDBOX_CGROUPS = '1'
  try {
    const manager = new SandboxMemoryQuotaManager()
    expect(manager.mode).toBe('per-process')
    expect(manager.cpuMode).toBe('per-process')
    expect(manager.create('disabled-id')).toBeNull()
  } finally {
    if (previous === undefined) delete process.env.TERMINAL_DISABLE_SANDBOX_CGROUPS
    else process.env.TERMINAL_DISABLE_SANDBOX_CGROUPS = previous
  }
})

test('gated command waits for the server to attach its process', async () => {
  const proc = Bun.spawn(gatedCommand(['/bin/echo', 'ready']), {
    stdout: 'pipe',
  })
  let attachedPid = 0
  const attached = await attachGatedProcess(
    {
      path: 'test',
      memory: true,
      cpu: true,
      attach(pid) {
        attachedPid = pid
      },
      remove() {
        return true
      },
    },
    proc.pid,
  )
  expect(attached).toBe(true)
  expect(attachedPid).toBe(proc.pid)
  expect(await new Response(proc.stdout).text()).toBe('ready\n')
  expect(await proc.exited).toBe(0)
})

test('failed cgroup removal warns and records a metric after retries', async () => {
  const originalWarn = console.warn
  const warnings: string[] = []
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  const before = operatorMetrics.snapshot().cgroupRemovalFailures
  try {
    let attempts = 0
    const released = await releaseSandboxMemoryQuota({
      path: '/fake/sandbox-stuck',
      memory: true,
      cpu: true,
      attach() {},
      remove() {
        attempts += 1
        return false
      },
    })
    expect(released).toBe(false)
    expect(attempts).toBe(25)
    expect(warnings).toEqual([
      'Could not remove sandbox cgroup /fake/sandbox-stuck after retries.',
    ])
    expect(operatorMetrics.snapshot().cgroupRemovalFailures).toBe(before + 1)
  } finally {
    console.warn = originalWarn
  }
})

test('gated process resumes when cgroup attach fails', async () => {
  const proc = Bun.spawn(gatedCommand(['/bin/echo', 'fallback']), {
    stdout: 'pipe',
  })
  const attached = await attachGatedProcess(
    {
      path: 'test',
      memory: true,
      cpu: true,
      attach() {
        throw new Error('attach failed')
      },
      remove() {
        return true
      },
    },
    proc.pid,
  )
  expect(attached).toBe(false)
  expect(await new Response(proc.stdout).text()).toBe('fallback\n')
  expect(await proc.exited).toBe(0)
})
