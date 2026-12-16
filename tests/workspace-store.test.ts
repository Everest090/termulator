import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { buildWorkspaceZip } from '../src/server/archive'
import { projectRoot, resetInstances } from '../src/server/container'
import { PinnedDir, readFdLimited, writeAllFd } from '../src/server/pinned-dir'
import { saveUploads } from '../src/server/upload'
import {
  measureUsage,
  pruneWorkspaces,
  restoreWorkspace,
  savedWorkspaceRoot,
  saveWorkspace,
} from '../src/server/workspace'
import { withWorkspaceLock } from '../src/server/workspace-lock'

setDefaultTimeout(20_000)

const WID = '11111111-1111-4111-a111-111111111111'
const WID2 = '22222222-2222-4222-a222-222222222222'

function makeTempRoot(prefix: string): string {
  mkdirSync(join(projectRoot, '.runtime'), { recursive: true })
  return mkdtempSync(join(projectRoot, '.runtime', prefix))
}

function writeRoot(instanceRoot: string, files: Record<string, string>): void {
  const root = join(instanceRoot, 'root')
  mkdirSync(root, { recursive: true })
  for (const [name, data] of Object.entries(files)) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
}

function makeSaved(
  store: string,
  id: string,
  savedAt: number,
  bytes = 1,
): void {
  const dir = join(store, id)
  mkdirSync(join(dir, 'root'), { recursive: true })
  writeFileSync(join(dir, 'size'), String(bytes))
  utimesSync(dir, new Date(savedAt), new Date(savedAt))
}

function uploadRequest(name: string, data: string): Request {
  const form = new FormData()
  form.append('files', new File([data], name))
  return new Request('http://upload.test/', { method: 'POST', body: form })
}

test('a pinned /root handle cannot be redirected by a symlink swap', async () => {
  const temp = makeTempRoot('ws-pin-')
  const instanceRoot = join(temp, 'instance')
  const root = join(instanceRoot, 'root')
  const movedRoot = `${root}.moved`
  const outside = join(temp, 'outside')
  const store = join(temp, 'workspaces')
  try {
    writeRoot(instanceRoot, { 'keep.txt': 'safe\n' })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'host-secret.txt'), 'host secret\n')

    const pinned = PinnedDir.open(root)
    expect(pinned).not.toBeNull()
    renameSync(root, movedRoot)
    symlinkSync(outside, root)

    // The old path is now a symlink, so a fresh no-follow open fails.
    expect(PinnedDir.open(root)).toBeNull()

    // The pinned handle still points at the original folder, not the outside one.
    expect(readFileSync(join(pinned!.entryPath('keep.txt')), 'utf8')).toBe('safe\n')
    expect(() => pinned!.lstat('host-secret.txt')).toThrow()
    const tempName = '.upload-pin.tmp'
    const fd = pinned!.createFile(tempName, 0o644)
    writeAllFd(fd, Buffer.from('pinned write'))
    closeSync(fd)
    pinned!.renameChild(tempName, 'written.txt')
    const opened = pinned!.openRegularFile('written.txt')!
    const data = readFdLimited(opened.fd, 100)!
    closeSync(opened.fd)
    expect(data.toString()).toBe('pinned write')
    expect(readFileSync(join(movedRoot, 'written.txt'), 'utf8')).toBe('pinned write')
    expect(existsSync(join(outside, 'written.txt'))).toBe(false)
    pinned!.close()
    expect(() => pinned!.lstat('keep.txt')).toThrow()

    // With /root already swapped for a symlink, every operation refuses it.
    expect(await saveUploads(uploadRequest('uploaded.txt', 'upload\n'), root)).toMatchObject({
      ok: false,
      status: 409,
    })
    expect(saveWorkspace(WID, instanceRoot, store)).toMatchObject({ ok: false })
    expect(buildWorkspaceZip(root)).toMatchObject({ ok: false, status: 409 })
    expect(readdirSync(outside)).toEqual(['host-secret.txt'])
    expect(existsSync(join(store, WID))).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('swapping /root for a symlink during operations cannot touch the outside folder', async () => {
  const temp = makeTempRoot('ws-swap-')
  const instanceRoot = join(temp, 'instance')
  const root = join(instanceRoot, 'root')
  const outside = join(temp, 'outside')
  const store = join(temp, 'workspaces')
  const stopFile = join(temp, 'stop')
  try {
    writeRoot(instanceRoot, { 'inside.txt': 'inside\n' })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'host-secret.txt'), 'host secret\n')

    const swapperScript = `
root="$1"; outside="$2"; stop="$3"; real="$root.real"
cleanup() {
  rm -f "$root" 2>/dev/null || true
  if [ -d "$real" ]; then mv "$real" "$root" 2>/dev/null || true; fi
}
trap cleanup EXIT
while [ ! -f "$stop" ]; do
  if [ -d "$root" ] && [ ! -L "$root" ]; then
    mv "$root" "$real" 2>/dev/null || continue
    ln -s "$outside" "$root" 2>/dev/null || { mv "$real" "$root" 2>/dev/null || true; continue; }
    sleep 0.002
    rm -f "$root" 2>/dev/null || true
    mv "$real" "$root" 2>/dev/null || true
  else
    sleep 0.001
  fi
done
`
    const swapper = Bun.spawn(['bash', '-c', swapperScript, 'swap', root, outside, stopFile], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    try {
      let swapSeen = false
      for (let i = 0; i < 400 && !swapSeen; i++) {
        try {
          swapSeen = lstatSync(root).isSymbolicLink()
        } catch {}
        if (!swapSeen) await Bun.sleep(5)
      }
      expect(swapSeen).toBe(true)

      for (let i = 0; i < 20; i++) {
        const upload = await saveUploads(
          uploadRequest(`upload-${i}.txt`, 'upload\n'),
          root,
        )
        expect(upload.ok || upload.status === 409).toBe(true)
        expect(readdirSync(outside)).toEqual(['host-secret.txt'])

        const zip = buildWorkspaceZip(root)
        if (zip.ok) {
          expect(Buffer.from(zip.data).includes(Buffer.from('host-secret.txt'))).toBe(false)
        } else {
          expect(zip.status).toBe(409)
        }

        const saved = saveWorkspace(WID, instanceRoot, store)
        const savedRoot = savedWorkspaceRoot(WID, store)
        if (saved.ok) {
          expect(savedRoot).not.toBeNull()
          expect(existsSync(join(savedRoot!, 'host-secret.txt'))).toBe(false)
        }
        expect(readdirSync(outside)).toEqual(['host-secret.txt'])
      }
      expect(readFileSync(join(outside, 'host-secret.txt'), 'utf8')).toBe('host secret\n')
    } finally {
      writeFileSync(stopFile, 'stop')
      await swapper.exited
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('zip and save fail on unreadable files and skip special files', () => {
  const temp = makeTempRoot('ws-special-')
  const instanceRoot = join(temp, 'instance')
  const root = join(instanceRoot, 'root')
  const store = join(temp, 'workspaces')
  const locked = join(root, 'locked.txt')
  try {
    writeRoot(instanceRoot, { 'ok.txt': 'ok\n', 'locked.txt': 'secret\n' })
    chmodSync(locked, 0)
    expect(buildWorkspaceZip(root)).toMatchObject({ ok: false, status: 409 })
    expect(saveWorkspace(WID, instanceRoot, store)).toMatchObject({ ok: false })
    expect(existsSync(join(store, WID))).toBe(false)

    chmodSync(locked, 0o644)
    const fifo = join(root, 'fifo-special-entry')
    const madeFifo = Bun.spawnSync(['mkfifo', fifo])
    expect(madeFifo.exitCode).toBe(0)
    const zip = buildWorkspaceZip(root)
    expect(zip.ok).toBe(true)
    if (zip.ok) {
      const raw = Buffer.from(zip.data)
      expect(raw.includes(Buffer.from('ok.txt'))).toBe(true)
      expect(raw.includes(Buffer.from('fifo-special-entry'))).toBe(false)
    }
    expect(saveWorkspace(WID, instanceRoot, store)).toMatchObject({ ok: true })
    expect(existsSync(join(savedWorkspaceRoot(WID, store)!, 'fifo-special-entry'))).toBe(false)
  } finally {
    try {
      chmodSync(locked, 0o644)
    } catch {}
    rmSync(temp, { recursive: true, force: true })
  }
})

test('save swaps a complete copy, recovers an interrupted backup, and restores files', async () => {
  const temp = makeTempRoot('ws-store-')
  const instances = join(temp, 'instances')
  const store = join(temp, 'workspaces')
  try {
    const first = join(instances, 'first')
    writeRoot(first, { 'notes/todo.txt': 'one\n', 'run.sh': '#!/bin/sh\n' })
    expect(saveWorkspace(WID, first, store)).toEqual({ ok: true })
    const savedRoot = savedWorkspaceRoot(WID, store)
    expect(savedRoot).not.toBeNull()
    expect(readFileSync(join(savedRoot!, 'notes/todo.txt'), 'utf8')).toBe('one\n')

    // Simulate a crash after the old copy was moved to a backup and before
    // the new copy took its place.
    const backup = join(store, `.old-${WID}-${crypto.randomUUID()}`)
    renameSync(join(store, WID), backup)
    expect(savedWorkspaceRoot(WID, store)).toBeNull()
    await pruneWorkspaces(store)
    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'notes/todo.txt'), 'utf8')).toBe(
      'one\n',
    )
    expect(existsSync(backup)).toBe(false)

    // A backup left behind after a completed save is removed.
    const stale = join(store, `.old-${WID}-${crypto.randomUUID()}`)
    mkdirSync(stale)
    await pruneWorkspaces(store)
    expect(existsSync(stale)).toBe(false)
    expect(savedWorkspaceRoot(WID, store)).not.toBeNull()

    // Restore replaces the base image files with the saved copy.
    const second = join(instances, 'second')
    writeRoot(second, { 'hello.py': 'base\n' })
    expect(restoreWorkspace(WID, second, store)).toBe(true)
    expect(readFileSync(join(second, 'root', 'notes/todo.txt'), 'utf8')).toBe('one\n')
    expect(existsSync(join(second, 'root', 'hello.py'))).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('prune removes old workspaces and old temp folders', async () => {
  const temp = makeTempRoot('ws-prune-')
  const store = join(temp, 'workspaces')
  try {
    mkdirSync(store, { recursive: true })
    const now = Date.now()
    const old = now - 31 * 24 * 60 * 60 * 1000
    makeSaved(store, WID, old)
    makeSaved(store, WID2, now)
    const oldTmp = join(store, `.tmp-${crypto.randomUUID()}`)
    const freshTmp = join(store, `.tmp-${crypto.randomUUID()}`)
    mkdirSync(join(oldTmp, 'root'), { recursive: true })
    utimesSync(oldTmp, new Date(now - 2 * 60 * 60 * 1000), new Date(now - 2 * 60 * 60 * 1000))
    mkdirSync(freshTmp, { recursive: true })

    await pruneWorkspaces(store)
    expect(existsSync(join(store, WID))).toBe(false)
    expect(existsSync(join(store, WID2))).toBe(true)
    expect(existsSync(oldTmp)).toBe(false)
    expect(existsSync(freshTmp)).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('prune keeps the saved workspace store under its count and byte limits', async () => {
  const temp = makeTempRoot('ws-limits-')
  const store = join(temp, 'workspaces')
  try {
    mkdirSync(store, { recursive: true })
    const now = Date.now()
    const ids = Array.from({ length: 65 }, () => crypto.randomUUID())
    ids.forEach((id, i) => makeSaved(store, id, now - (65 - i) * 1000))
    await pruneWorkspaces(store)
    expect(readdirSync(store).filter((name) => !name.startsWith('.')).length).toBe(64)
    expect(existsSync(join(store, ids[0]!))).toBe(false)
    expect(existsSync(join(store, ids[64]!))).toBe(true)

    // Ten 32 MB workspaces exceed 256 MB, so the two oldest are removed.
    rmSync(store, { recursive: true, force: true })
    mkdirSync(store, { recursive: true })
    const bigIds = Array.from({ length: 10 }, () => crypto.randomUUID())
    bigIds.forEach((id, i) => makeSaved(store, id, now - (10 - i) * 1000, 32 * 1024 * 1024))
    await pruneWorkspaces(store)
    expect(readdirSync(store).filter((name) => !name.startsWith('.')).length).toBe(8)
    expect(existsSync(join(store, bigIds[0]!))).toBe(false)
    expect(existsSync(join(store, bigIds[1]!))).toBe(false)
    expect(existsSync(join(store, bigIds[9]!))).toBe(true)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('measureUsage reports current totals and over-limit flags', () => {
  const temp = makeTempRoot('ws-usage-')
  try {
    const instance = join(temp, 'instance')
    writeRoot(instance, { 'a.txt': 'hello', 'notes/b.txt': 'abc' })
    const home = join(instance, 'root')
    symlinkSync('a.txt', join(home, 'link'))
    expect(measureUsage(home)).toEqual({
      bytes: 8,
      entries: 4,
      largestFileBytes: 5,
      overBytes: false,
      overEntries: false,
      overFileSize: false,
    })

    const bigHome = join(temp, 'big')
    mkdirSync(bigHome, { recursive: true })
    for (let i = 0; i < 4; i++) {
      const fd = openSync(join(bigHome, `big${i}`), 'w')
      ftruncateSync(fd, 9 * 1024 * 1024)
      closeSync(fd)
    }
    const big = measureUsage(bigHome)!
    expect(big.overBytes).toBe(true)
    expect(big.bytes).toBeGreaterThan(32 * 1024 * 1024)

    const fileHome = join(temp, 'file')
    mkdirSync(fileHome, { recursive: true })
    const bigFile = openSync(join(fileHome, 'one.bin'), 'w')
    ftruncateSync(bigFile, 10 * 1024 * 1024 + 1)
    closeSync(bigFile)
    const single = measureUsage(fileHome)!
    expect(single.overFileSize).toBe(true)
    expect(single.overBytes).toBe(false)

    const manyHome = join(temp, 'many')
    mkdirSync(manyHome, { recursive: true })
    for (let i = 0; i < 1001; i++) writeFileSync(join(manyHome, `f${i}`), '')
    const many = measureUsage(manyHome)!
    expect(many.overEntries).toBe(true)
    expect(many.entries).toBe(1001)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('prune waits for a workspace lock before it removes files', async () => {
  const temp = makeTempRoot('ws-prune-lock-')
  const store = join(temp, 'workspaces')
  try {
    mkdirSync(store, { recursive: true })
    makeSaved(store, WID, Date.now() - 31 * 24 * 60 * 60 * 1000)
    let release!: () => void
    let started!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const running = new Promise<void>((resolve) => {
      started = resolve
    })
    const held = withWorkspaceLock(
      WID,
      async () => {
        started()
        await gate
      },
      store,
    )
    await running
    const pruning = pruneWorkspaces(store)
    await Bun.sleep(20)
    expect(existsSync(join(store, WID))).toBe(true)
    release()
    await held
    await pruning
    expect(existsSync(join(store, WID))).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('workspace lock serializes one workspace and keeps other workspaces separate', async () => {
  const order: string[] = []
  let releaseFirst!: () => void
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const first = withWorkspaceLock(WID, async () => {
    order.push('first-start')
    await gate
    order.push('first-end')
    return 'first'
  })
  const second = withWorkspaceLock(WID, () => {
    order.push('second')
    return 'second'
  })
  const other = withWorkspaceLock(WID2, () => {
    order.push('other')
    return 'other'
  })
  expect(await other).toBe('other')
  expect(order).toEqual(['first-start', 'other'])
  releaseFirst()
  expect(await first).toBe('first')
  expect(await second).toBe('second')
  expect(order).toEqual(['first-start', 'other', 'first-end', 'second'])

  // A failed task releases the lock, and a nested call for the same
  // workspace joins the outer lock instead of waiting on itself.
  await expect(
    withWorkspaceLock(WID, () => {
      throw new Error('lock test failure')
    }),
  ).rejects.toThrow('lock test failure')
  expect(
    await withWorkspaceLock<string>(WID, () =>
      withWorkspaceLock(WID, () => 'nested'),
    ),
  ).toBe('nested')
})

test('workspace locks serialize work across server processes', async () => {
  const temp = makeTempRoot('ws-cross-')
  const store = join(temp, 'workspaces')
  const order = join(temp, 'order.txt')
  const lockModule = join(projectRoot, 'src/server/workspace-lock.ts')
  try {
    mkdirSync(store, { recursive: true })
    const script = `
import { appendFileSync } from 'node:fs'
import { withWorkspaceLock } from ${JSON.stringify(lockModule)}
await withWorkspaceLock(${JSON.stringify(WID)}, async () => {
  appendFileSync(${JSON.stringify(order)}, 'child-start\\n')
  await Bun.sleep(300)
  appendFileSync(${JSON.stringify(order)}, 'child-end\\n')
}, ${JSON.stringify(store)})
`
    const child = Bun.spawn([process.execPath, '-e', script], {
      cwd: projectRoot,
      stdout: 'ignore',
      stderr: 'pipe',
    })
    try {
      let started = false
      for (let i = 0; i < 200 && !started; i++) {
        try {
          started = readFileSync(order, 'utf8').includes('child-start')
        } catch {}
        if (!started) await Bun.sleep(10)
      }
      expect(started).toBe(true)
      await withWorkspaceLock(
        WID,
        () => {
          writeFileSync(order, `${readFileSync(order, 'utf8')}parent\n`)
        },
        store,
      )
      expect(await child.exited).toBe(0)
      expect(readFileSync(order, 'utf8').trim().split('\n')).toEqual([
        'child-start',
        'child-end',
        'parent',
      ])
    } finally {
      child.kill()
      rmSync(temp, { recursive: true, force: true })
    }
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
})

test('a stale lock file from a dead process is recovered', async () => {
  const temp = makeTempRoot('ws-stale-')
  const store = join(temp, 'workspaces')
  try {
    const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const deadPid = dead.pid
    await dead.exited
    const locks = join(store, '.locks')
    mkdirSync(locks, { recursive: true })
    const lockFile = join(locks, `${WID}.lock`)
    writeFileSync(
      lockFile,
      JSON.stringify({
        pid: deadPid,
        host: hostname(),
        token: 'dead-lock',
        createdAt: Date.now(),
      }),
    )
    let ran = false
    await withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
    )
    expect(ran).toBe(true)
    expect(existsSync(lockFile)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('resetInstances leaves instances owned by another live server process', async () => {
  const temp = makeTempRoot('ws-reset-live-')
  const instances = join(temp, 'instances')
  const store = join(temp, 'workspaces')
  const liveId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
  const staleId = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
  const owner = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  try {
    writeRoot(join(instances, liveId, 'rootfs'), { 'live.txt': 'live\n' })
    writeFileSync(join(instances, liveId, 'workspace'), WID)
    writeFileSync(join(instances, liveId, 'server'), String(owner.pid))
    writeRoot(join(instances, staleId, 'rootfs'), { 'stale.txt': 'stale\n' })
    writeFileSync(join(instances, staleId, 'workspace'), WID2)

    const saved: string[] = []
    await resetInstances(
      async (id, root) => {
        saved.push(id)
        saveWorkspace(id, root, store)
      },
      instances,
      store,
    )

    expect(saved).toEqual([WID2])
    expect(existsSync(join(instances, liveId))).toBe(true)
    expect(existsSync(join(instances, staleId))).toBe(false)
    expect(savedWorkspaceRoot(WID, store)).toBeNull()
    expect(readFileSync(join(savedWorkspaceRoot(WID2, store)!, 'stale.txt'), 'utf8')).toBe(
      'stale\n',
    )
  } finally {
    owner.kill()
    await owner.exited
    rmSync(temp, { recursive: true, force: true })
  }
})

test('resetInstances saves marked leftover instances and drops unmarked ones', async () => {
  const temp = makeTempRoot('ws-reset-')
  const instances = join(temp, 'instances')
  const store = join(temp, 'workspaces')
  try {
    const first = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
    const second = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'
    writeRoot(join(instances, first, 'rootfs'), { 'crash.txt': 'kept\n' })
    writeFileSync(join(instances, first, 'workspace'), WID)
    writeRoot(join(instances, second, 'rootfs'), { 'partial.txt': 'partial\n' })

    await resetInstances(
      async (id, root) => {
        await Bun.sleep(1)
        saveWorkspace(id, root, store)
      },
      instances,
      store,
    )

    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'crash.txt'), 'utf8')).toBe('kept\n')
    expect(savedWorkspaceRoot(WID2, store)).toBeNull()
    expect(readdirSync(instances)).toEqual([])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
