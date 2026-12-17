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
import {
  attachGatedProcess,
  gatedCommand,
  SandboxMemoryQuotaManager,
} from '../src/server/sandbox-cgroup'
import { SANDBOX_MAX_MEMORY_BYTES } from '../src/server/sandbox-limits'

function makeCgroupDir(path: string, controllers: string) {
  mkdirSync(path, { recursive: true })
  writeFileSync(join(path, 'cgroup.controllers'), `${controllers}\n`)
  writeFileSync(join(path, 'cgroup.subtree_control'), '\n')
}

function makeTempRoot(): string {
  return mkdtempSync(join(projectRoot, '.runtime', 'sandbox-cgroup-test-'))
}

test('sandbox cgroup manager enables memory and sets one total cap per sandbox', () => {
  const temp = makeTempRoot()
  try {
    const root = join(temp, 'cgroup')
    makeCgroupDir(root, 'cpu memory pids')
    makeCgroupDir(join(root, 'coding-terminal'), 'cpu memory pids')
    const manager = new SandboxMemoryQuotaManager({ mountRoot: root })
    expect(manager.mode).toBe('cgroup')
    expect(
      readFileSync(join(root, 'cgroup.subtree_control'), 'utf8'),
    ).toContain('+memory')
    expect(
      readFileSync(
        join(root, 'coding-terminal', 'cgroup.subtree_control'),
        'utf8',
      ),
    ).toContain('+memory')

    const quota = manager.create('11111111-1111-4111-a111-111111111111')
    expect(quota).not.toBeNull()
    expect(quota!.path).toContain('sandbox-11111111-1111-4111-a111-111111111111')
    expect(readFileSync(join(quota!.path, 'memory.max'), 'utf8')).toBe(
      String(SANDBOX_MAX_MEMORY_BYTES),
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

    const noMemory = join(temp, 'no-memory')
    makeCgroupDir(noMemory, 'cpu pids')
    const fallback = new SandboxMemoryQuotaManager({ managerDir: noMemory })
    expect(fallback.mode).toBe('per-process')
    expect(fallback.create('sandbox-id')).toBeNull()
  } finally {
    rmSync(temp, { recursive: true, force: true })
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

test('gated process resumes when cgroup attach fails', async () => {
  const proc = Bun.spawn(gatedCommand(['/bin/echo', 'fallback']), {
    stdout: 'pipe',
  })
  const attached = await attachGatedProcess(
    {
      path: 'test',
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
