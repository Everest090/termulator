import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'
import { acquireServerInstanceLease } from '../src/server/server-instance-lock'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function makeStore(prefix: string): { temp: string; store: string; lockDir: string } {
  mkdirSync(join(projectRoot, '.runtime'), { recursive: true })
  const temp = mkdtempSync(join(projectRoot, '.runtime', prefix))
  const store = join(temp, 'workspaces')
  return { temp, store, lockDir: join(store, '.locks', 'server-instance.lock') }
}

function writeForeignLease(lockDir: string): { ownerFile: string; token: string } {
  mkdirSync(lockDir, { recursive: true })
  const token = 'foreign-host-lease-token'
  const ownerFile = join(lockDir, token)
  writeFileSync(
    ownerFile,
    JSON.stringify({
      pid: 99_999_999,
      host: `${hostname()}-other`,
      token,
      createdAt: Date.now(),
    }),
  )
  return { ownerFile, token }
}

test('server lease is exclusive, renews its heartbeat and releases cleanly', async () => {
  const { temp, store, lockDir } = makeStore('server-lease-basic-')
  try {
    const options = { leaseMs: 150, renewMs: 25, retryMs: 10 }
    const first = await acquireServerInstanceLease(store, options)
    expect(first).not.toBeNull()
    expect(readdirSync(lockDir)).toHaveLength(1)
    const ownerFile = join(lockDir, readdirSync(lockDir)[0]!)
    const before = statSync(ownerFile).mtimeMs
    await sleep(90)
    const after = statSync(ownerFile).mtimeMs
    expect(after).toBeGreaterThan(before)

    const started = Date.now()
    expect(await acquireServerInstanceLease(store, options)).toBeNull()
    expect(Date.now() - started).toBeLessThan(100)

    first!.release()
    first!.release()
    expect(existsSync(lockDir)).toBe(false)
    const second = await acquireServerInstanceLease(store, options)
    expect(second).not.toBeNull()
    second!.release()
    expect(existsSync(lockDir)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a crashed server on another host is replaced after one lease interval', async () => {
  const { temp, store, lockDir } = makeStore('server-lease-crash-')
  try {
    writeForeignLease(lockDir)
    const started = Date.now()
    const lease = await acquireServerInstanceLease(store, {
      leaseMs: 100,
      renewMs: 20,
      retryMs: 10,
    })
    expect(lease).not.toBeNull()
    const elapsed = Date.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(90)
    expect(elapsed).toBeLessThan(600)
    expect(readdirSync(lockDir)).not.toContain('foreign-host-lease-token')
    lease!.release()
    expect(existsSync(lockDir)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a live server on another host keeps its lease and is never taken over', async () => {
  const { temp, store, lockDir } = makeStore('server-lease-live-')
  try {
    const { ownerFile, token } = writeForeignLease(lockDir)
    const heartbeat = setInterval(() => {
      const now = new Date()
      utimesSync(ownerFile, now, now)
    }, 20)
    try {
      const started = Date.now()
      const contender = await acquireServerInstanceLease(store, {
        leaseMs: 100,
        renewMs: 20,
        retryMs: 10,
      })
      expect(contender).toBeNull()
      expect(Date.now() - started).toBeGreaterThanOrEqual(100)
      expect(readdirSync(lockDir)).toEqual([token])
    } finally {
      clearInterval(heartbeat)
    }

    // After the heartbeat stops, the lease expires and a new server can start.
    const old = new Date(Date.now() - 1000)
    utimesSync(ownerFile, old, old)
    const replacement = await acquireServerInstanceLease(store, {
      leaseMs: 100,
      renewMs: 20,
      retryMs: 10,
    })
    expect(replacement).not.toBeNull()
    expect(readdirSync(lockDir)).not.toContain(token)
    replacement!.release()
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
