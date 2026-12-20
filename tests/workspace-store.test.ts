import { expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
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
import { buildWorkspaceZip, buildWorkspaceZipFromReader } from '../src/server/archive'
import { AuditLog, type AuditEvent } from '../src/server/audit'
import { projectRoot, resetInstances } from '../src/server/container'
import { Metrics } from '../src/server/metrics'
import { PinnedDir, readFdLimited, writeAllFd } from '../src/server/pinned-dir'
import { removeTree } from '../src/server/remove-tree'
import { saveUploads } from '../src/server/upload'
import {
  clearHomeDir,
  deleteWorkspace,
  isWorkspaceId,
  measureUsage,
  pruneWorkspaces,
  resetSavedWorkspace,
  restoreWorkspace,
  savedWorkspaceRoot,
  saveWorkspace,
  workspaceStoreReady,
} from '../src/server/workspace'
import { withWorkspaceLock } from '../src/server/workspace-lock'
import { removeWorkspaceArtifacts, replaceSavedWorkspace } from '../src/server/workspace-swap'
import { runtimeTempDir } from './test-helpers'

setDefaultTimeout(20_000)

const WID = '11111111-1111-4111-a111-111111111111'
const WID2 = '22222222-2222-4222-a222-222222222222'

function makeTempRoot(prefix: string): string {
  return runtimeTempDir(prefix)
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

function writeLockEntry(
  store: string,
  id: string,
  info: {
    pid: number
    host: string
    token: string
    createdAt: number
    processStart?: string
  },
) {
  const lockDir = join(store, '.locks', `${id}.lock`)
  mkdirSync(lockDir, { recursive: true })
  const ownerFile = join(lockDir, info.token)
  writeFileSync(ownerFile, JSON.stringify(info))
  return { lockDir, ownerFile }
}

function uploadRequest(name: string, data: string): Request {
  const form = new FormData()
  form.append('files', new File([data], name))
  return new Request('http://upload.test/', { method: 'POST', body: form })
}

const DEEP_TREE_SCRIPT = `import os, sys
home, name, max_depth, mode = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
os.chdir(home)
if mode == "create":
    for _ in range(max_depth):
        os.mkdir(name)
        os.chdir(name)
    open("file.txt", "w").write("x")
else:
    depth = 0
    while depth < max_depth and os.listdir(".") == [name]:
        os.chdir(name)
        depth += 1
    for entry in os.listdir("."):
        if os.path.isfile(entry):
            os.unlink(entry)
    for _ in range(depth):
        os.chdir("..")
        os.rmdir(name)
`

function runDeepTreeMode(
  mode: 'create' | 'cleanup',
  home: string,
  name: string,
  depth: number,
) {
  return Bun.spawnSync(['python3', '-c', DEEP_TREE_SCRIPT, home, name, String(depth), mode])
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

test('workspace cleanup removes read-only folders after save, restore and pruning', async () => {
  const temp = makeTempRoot('ws-readonly-')
  const instanceRoot = join(temp, 'instance')
  const root = join(instanceRoot, 'root')
  const store = join(temp, 'workspaces')
  const locked = join(root, 'locked')
  try {
    writeRoot(instanceRoot, { 'locked/inside.txt': 'one\n', 'top.txt': 'top\n' })
    chmodSync(locked, 0o500)
    expect(saveWorkspace(WID, instanceRoot, store)).toEqual({ ok: true })
    const savedRoot = savedWorkspaceRoot(WID, store)!
    expect(lstatSync(join(savedRoot, 'locked')).mode & 0o777).toBe(0o500)

    writeFileSync(join(root, 'top.txt'), 'two\n')
    expect(saveWorkspace(WID, instanceRoot, store)).toEqual({ ok: true })
    expect(readdirSync(store).filter((name) => name.startsWith('.old-'))).toEqual([])

    const restored = join(temp, 'restored')
    writeRoot(restored, { 'locked/old.txt': 'old\n' })
    chmodSync(join(restored, 'root', 'locked'), 0o500)
    expect(restoreWorkspace(WID, restored, store)).toBe(true)
    expect(readFileSync(join(restored, 'root', 'locked', 'inside.txt'), 'utf8')).toBe('one\n')

    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
    utimesSync(join(store, WID), old, old)
    await pruneWorkspaces(store)
    expect(existsSync(join(store, WID))).toBe(false)
  } finally {
    removeTree(temp)
  }
})

test('save, restore and cleanup keep file names that are not valid UTF-8', () => {
  const temp = makeTempRoot('ws-raw-name-')
  const instanceRoot = join(temp, 'instance')
  const root = join(instanceRoot, 'root')
  const store = join(temp, 'workspaces')
  const rawBytes = Buffer.from([0x62, 0x61, 0x64, 0xff, 0x2e, 0x74, 0x78, 0x74])
  const rawPath = (dir: string) => Buffer.concat([Buffer.from(`${dir}/`), rawBytes])
  try {
    writeRoot(instanceRoot, { 'ok.txt': 'ok\n' })
    writeFileSync(rawPath(root), 'raw\n')

    expect(measureUsage(root)).toEqual({
      bytes: 7,
      entries: 2,
      largestFileBytes: 4,
      overBytes: false,
      overEntries: false,
      overFileSize: false,
    })

    const zip = buildWorkspaceZip(root)
    expect(zip.ok).toBe(true)
    if (zip.ok) {
      const zipPath = join(temp, 'raw-name.zip')
      writeFileSync(zipPath, zip.data)
      const result = Bun.spawnSync([
        'python3',
        '-c',
        'import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))',
        zipPath,
      ])
      expect(result.exitCode).toBe(0)
      expect(JSON.parse(result.stdout.toString())).toEqual(['ok.txt'])
    }

    expect(saveWorkspace(WID, instanceRoot, store)).toEqual({ ok: true })
    const savedRoot = savedWorkspaceRoot(WID, store)!
    expect(
      readdirSync(savedRoot, { encoding: 'buffer' }).some((name) => Buffer.from(name).equals(rawBytes)),
    ).toBe(true)
    expect(readFileSync(rawPath(savedRoot), 'utf8')).toBe('raw\n')

    const restored = join(temp, 'restored')
    expect(restoreWorkspace(WID, restored, store)).toBe(true)
    const restoredRoot = join(restored, 'root')
    expect(readFileSync(rawPath(restoredRoot), 'utf8')).toBe('raw\n')
    expect(readFileSync(join(restoredRoot, 'ok.txt'), 'utf8')).toBe('ok\n')

    removeTree(store)
    expect(existsSync(store)).toBe(false)
  } finally {
    removeTree(temp)
  }
})

test('zip download rejects paths that do not fit a zip entry name', async () => {
  const name = 'd'.repeat(200)
  const depth = 340
  const zip = await buildWorkspaceZipFromReader({
    readRoot: async () => true,
    listDir: async (path) => {
      const level = path === '/root' ? 0 : path.split('/').length - 2
      if (level < depth) return [{ name, kind: 'dir', size: 0, mode: 0o755 }]
      return [{ name: 'file.txt', kind: 'file', size: 1, mode: 0o644 }]
    },
    readFile: async () => new Uint8Array([120]),
  })
  expect(zip).toMatchObject({ ok: false, status: 413 })
  if (!zip.ok) expect(zip.message).toContain('path is too long')

  const temp = makeTempRoot('ws-zip-long-')
  const home = join(temp, 'instance', 'root')
  try {
    mkdirSync(home, { recursive: true })
    const create = runDeepTreeMode('create', home, name, depth)
    expect(create.exitCode).toBe(0)
    const local = buildWorkspaceZip(home)
    expect(local).toMatchObject({ ok: false, status: 413 })
    if (!local.ok) expect(local.message).toContain('path is too long')
  } finally {
    if (existsSync(home)) {
      const cleanup = runDeepTreeMode('cleanup', home, name, depth)
      expect(cleanup.exitCode).toBe(0)
    }
    removeTree(temp)
  }
})

function collectWorkspaceObservers(): {
  audit: AuditLog
  events: AuditEvent[]
  metrics: Metrics
} {
  const events: AuditEvent[] = []
  const audit = new AuditLog((line) => events.push(JSON.parse(line) as AuditEvent))
  return { audit, events, metrics: new Metrics() }
}

test('clearHomeDir clears every entry without following symlinks', () => {
  const temp = makeTempRoot('ws-clear-')
  const home = join(temp, 'home')
  const outside = join(temp, 'outside')
  try {
    mkdirSync(join(home, 'notes'), { recursive: true })
    mkdirSync(join(home, '.hidden'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(home, 'file.txt'), 'file\n')
    writeFileSync(join(home, '.env'), 'secret\n')
    writeFileSync(join(home, 'notes', 'a.txt'), 'a\n')
    writeFileSync(join(home, '.hidden', 'b.txt'), 'b\n')
    writeFileSync(join(outside, 'keep.txt'), 'keep\n')
    symlinkSync(outside, join(home, 'link'))
    chmodSync(join(home, 'notes'), 0o500)

    expect(clearHomeDir(home)).toBe(true)
    expect(readdirSync(home)).toEqual([])
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep\n')

    expect(clearHomeDir(join(temp, 'missing'))).toBe(false)
  } finally {
    removeTree(temp)
  }
})

test('removeWorkspaceArtifacts ignores missing folders and reports read errors', () => {
  const temp = makeTempRoot('ws-artifacts-')
  const store = join(temp, 'store')
  try {
    mkdirSync(store)
    expect(() => removeWorkspaceArtifacts(join(temp, 'missing'), WID)).not.toThrow()
    chmodSync(store, 0o300)
    expect(() => removeWorkspaceArtifacts(store, WID)).toThrow()
  } finally {
    try {
      chmodSync(store, 0o700)
    } catch {}
    removeTree(temp)
  }
})

test('resetSavedWorkspace writes an empty workspace, cleans artifacts and audits it', async () => {
  const temp = makeTempRoot('ws-reset-saved-')
  const store = join(temp, 'workspaces')
  try {
    makeSaved(store, WID, Date.now(), 4321)
    writeFileSync(join(store, WID, 'root', 'old.txt'), 'old\n')
    chmodSync(join(store, WID, 'root'), 0o500)
    const tempArtifact = join(store, `.tmp-${WID}-leftover`)
    const oldArtifact = join(store, `.old-${WID}-leftover`)
    mkdirSync(join(tempArtifact, 'root'), { recursive: true })
    mkdirSync(join(oldArtifact, 'root'), { recursive: true })
    writeFileSync(join(oldArtifact, 'size'), '99')
    makeSaved(store, WID2, Date.now(), 10)
    writeFileSync(join(store, WID2, 'root', 'keep.txt'), 'keep\n')
    const keepArtifact = join(store, `.tmp-${WID2}-keep`)
    mkdirSync(join(keepArtifact, 'root'), { recursive: true })

    const { audit, events, metrics } = collectWorkspaceObservers()
    expect(await resetSavedWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      hadSaved: true,
      bytesRemoved: 4321,
    })
    const savedRoot = savedWorkspaceRoot(WID, store)
    expect(savedRoot).not.toBeNull()
    expect(readdirSync(savedRoot!)).toEqual([])
    expect(readFileSync(join(store, WID, 'size'), 'utf8')).toBe('0')
    expect(existsSync(tempArtifact)).toBe(false)
    expect(existsSync(oldArtifact)).toBe(false)
    expect(existsSync(keepArtifact)).toBe(true)
    expect(readFileSync(join(store, WID2, 'root', 'keep.txt'), 'utf8')).toBe('keep\n')
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'workspace.reset',
        workspaceId: WID,
        bytes: 4321,
      }),
    )
    expect(metrics.snapshot().workspaceChanges).toMatchObject({
      resets: 1,
      bytesReset: 4321,
    })

    // Resetting an already empty saved workspace is idempotent.
    expect(await resetSavedWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      hadSaved: true,
      bytesRemoved: 0,
    })
    expect(metrics.snapshot().workspaceChanges.resets).toBe(2)

    const outside = join(temp, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'safe\n')
    expect(await resetSavedWorkspace('../outside', store)).toMatchObject({ ok: false })
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('safe\n')
  } finally {
    removeTree(temp)
  }
})

test('deleteWorkspace removes one saved workspace, its artifacts and records the reason', async () => {
  const temp = makeTempRoot('ws-delete-')
  const store = join(temp, 'workspaces')
  try {
    makeSaved(store, WID, Date.now(), 5432)
    writeFileSync(join(store, WID, 'root', 'old.txt'), 'old\n')
    chmodSync(join(store, WID, 'root'), 0o500)
    const tempArtifact = join(store, `.tmp-${WID}-leftover`)
    const oldArtifact = join(store, `.old-${WID}-leftover`)
    mkdirSync(join(tempArtifact, 'root'), { recursive: true })
    mkdirSync(join(oldArtifact, 'root'), { recursive: true })
    makeSaved(store, WID2, Date.now(), 10)
    const keepArtifact = join(store, `.tmp-${WID2}-keep`)
    mkdirSync(join(keepArtifact, 'root'), { recursive: true })
    const { audit, events, metrics } = collectWorkspaceObservers()

    expect(await deleteWorkspace(WID, store, { audit, metrics, reason: 'operator' })).toEqual({
      ok: true,
      deleted: true,
      bytesRemoved: 5432,
    })
    expect(existsSync(join(store, WID))).toBe(false)
    expect(existsSync(tempArtifact)).toBe(false)
    expect(existsSync(oldArtifact)).toBe(false)
    expect(existsSync(keepArtifact)).toBe(true)
    expect(savedWorkspaceRoot(WID2, store)).not.toBeNull()
    expect(events).toContainEqual(
      expect.objectContaining({
        event: 'workspace.deleted',
        workspaceId: WID,
        reason: 'operator',
        bytes: 5432,
      }),
    )
    expect(metrics.snapshot().workspaceChanges).toMatchObject({
      deletes: 1,
      bytesDeleted: 5432,
      deletesByReason: { user: 0, operator: 1 },
    })

    // Deleting a missing workspace is safe and adds no event or counter.
    const changesBeforeNoop = metrics.snapshot().workspaceChanges
    expect(await deleteWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      deleted: false,
      bytesRemoved: 0,
    })
    expect(events.filter((event) => event.event === 'workspace.deleted')).toHaveLength(1)
    expect(metrics.snapshot().workspaceChanges).toEqual(changesBeforeNoop)
    expect(changesBeforeNoop).toMatchObject({
      deletes: 1,
      bytesDeleted: 5432,
      deletesByReason: { user: 0, operator: 1 },
    })

    // Leftover artifacts are removed, but the no-op result still adds no event.
    const leftoverOnly = join(store, `.tmp-${WID}-leftover`)
    mkdirSync(join(leftoverOnly, 'root'), { recursive: true })
    expect(await deleteWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      deleted: false,
      bytesRemoved: 0,
    })
    expect(existsSync(leftoverOnly)).toBe(false)
    expect(events.filter((event) => event.event === 'workspace.deleted')).toHaveLength(1)
    expect(metrics.snapshot().workspaceChanges).toEqual(changesBeforeNoop)

    expect(await deleteWorkspace('not-a-workspace-id', store)).toMatchObject({ ok: false })
    expect(isWorkspaceId(WID)).toBe(true)
    expect(isWorkspaceId('../outside')).toBe(false)

    expect(await deleteWorkspace(WID2, store, { audit, metrics, reason: 'user' })).toMatchObject({
      ok: true,
      deleted: true,
    })
    expect(metrics.snapshot().workspaceChanges.deletesByReason).toEqual({ user: 1, operator: 1 })
  } finally {
    removeTree(temp)
  }
})

test('reset and delete free workspace store count and byte limits', async () => {
  const temp = makeTempRoot('ws-limits-change-')
  const store = join(temp, 'workspaces')
  const MB = 1024 * 1024
  try {
    // Reset frees bytes: two 200 MB workspaces fit under 256 MB once one is reset.
    const now = Date.now()
    makeSaved(store, WID, now - 2_000, 200 * MB)
    makeSaved(store, WID2, now - 1_000, 200 * MB)
    const { audit, metrics } = collectWorkspaceObservers()
    expect(await resetSavedWorkspace(WID, store, { audit, metrics })).toMatchObject({ ok: true })
    await pruneWorkspaces(store, { audit, metrics })
    expect(existsSync(join(store, WID))).toBe(true)
    expect(existsSync(join(store, WID2))).toBe(true)

    // Delete frees count: 64 workspaces stay when the 65th is added.
    const countStore = join(temp, 'count-workspaces')
    const countNow = Date.now()
    for (let i = 0; i < 64; i++) {
      const id = `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`
      makeSaved(countStore, id, countNow - 64_000 + i, 1)
    }
    expect(await deleteWorkspace(
      '10000000-0000-4000-8000-000000000000',
      countStore,
      { audit, metrics },
    )).toMatchObject({ ok: true, deleted: true })
    const fresh = '20000000-0000-4000-8000-000000000001'
    makeSaved(countStore, fresh, countNow, 1)
    await pruneWorkspaces(countStore, { audit, metrics })
    expect(existsSync(join(countStore, fresh))).toBe(true)
    const kept = readdirSync(countStore).filter((name) => !name.startsWith('.'))
    expect(kept).toHaveLength(64)
    expect(kept).not.toContain('10000000-0000-4000-8000-000000000000')
  } finally {
    removeTree(temp)
  }
})

test('workspaceStoreReady checks workspace, lock and limit folder writes', () => {
  const temp = makeTempRoot('ws-ready-')
  const store = join(temp, 'workspaces')
  const locks = join(store, '.locks')
  try {
    expect(workspaceStoreReady(store)).toBe(true)
    mkdirSync(locks, { recursive: true })
    chmodSync(locks, 0o500)
    expect(workspaceStoreReady(store)).toBe(false)
    chmodSync(locks, 0o700)
    expect(workspaceStoreReady(store)).toBe(true)
  } finally {
    try {
      chmodSync(locks, 0o700)
    } catch {}
    removeTree(temp)
  }
})

test('save and reset share swap cleanup and report leftover cleanup failures', async () => {
  const temp = makeTempRoot('ws-swap-cleanup-')
  const store = join(temp, 'workspaces')
  const instanceRoot = join(temp, 'instance')
  try {
    makeSaved(store, WID, Date.now(), 100)
    writeFileSync(join(store, WID, 'root', 'old.txt'), 'old\n')
    writeRoot(instanceRoot, { 'new.txt': 'new save\n' })

    // A cleanup failure after the save swap fails the save and keeps the
    // artifact, but the new copy is in place and no staging folder remains.
    const artifact = join(store, `.old-${WID}-stuck`)
    mkdirSync(join(artifact, 'root'), { recursive: true })
    const failOnArtifact = (path: string) => {
      if (path === artifact) throw new Error('artifact cleanup failed')
      removeTree(path)
    }
    expect(
      saveWorkspace(WID, instanceRoot, store, { removeTree: failOnArtifact }),
    ).toMatchObject({ ok: false })
    const savedRoot = savedWorkspaceRoot(WID, store)
    expect(savedRoot).not.toBeNull()
    expect(readFileSync(join(savedRoot!, 'new.txt'), 'utf8')).toBe('new save\n')
    expect(existsSync(join(savedRoot!, 'old.txt'))).toBe(false)
    expect(existsSync(artifact)).toBe(true)
    expect(readdirSync(store).filter((name) => name.startsWith(`.tmp-${WID}-`))).toEqual([])
    removeTree(artifact)

    // A successful save also removes stale backup folders for this workspace.
    const stale = join(store, `.old-${WID}-stale`)
    mkdirSync(join(stale, 'root'), { recursive: true })
    writeRoot(instanceRoot, { 'fresh.txt': 'fresh save\n' })
    expect(saveWorkspace(WID, instanceRoot, store)).toEqual({ ok: true })
    expect(existsSync(stale)).toBe(false)
    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'fresh.txt'), 'utf8')).toBe(
      'fresh save\n',
    )

    // Reset reports a cleanup failure the same way and records no audit event.
    const resetArtifact = join(store, `.tmp-${WID}-reset-stuck`)
    mkdirSync(join(resetArtifact, 'root'), { recursive: true })
    const failOnResetArtifact = (path: string) => {
      if (path === resetArtifact) throw new Error('artifact cleanup failed')
      removeTree(path)
    }
    const { audit, events, metrics } = collectWorkspaceObservers()
    expect(
      await resetSavedWorkspace(
        WID,
        store,
        { audit, metrics },
        { removeTree: failOnResetArtifact },
      ),
    ).toMatchObject({ ok: false })
    expect(existsSync(join(store, WID, 'root'))).toBe(true)
    expect(readdirSync(join(store, WID, 'root'))).toEqual([])
    expect(readFileSync(join(store, WID, 'size'), 'utf8')).toBe('0')
    expect(existsSync(resetArtifact)).toBe(true)
    expect(events.filter((event) => event.event === 'workspace.reset')).toHaveLength(0)
    expect(metrics.snapshot().workspaceChanges.resets).toBe(0)
    removeTree(resetArtifact)

    expect(await resetSavedWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      hadSaved: true,
      bytesRemoved: 0,
    })
    expect(events.filter((event) => event.event === 'workspace.reset')).toHaveLength(1)
    expect(metrics.snapshot().workspaceChanges.resets).toBe(1)
  } finally {
    removeTree(temp)
  }
})

test('save and reset report backup removal failures from the shared swap', async () => {
  const temp = makeTempRoot('ws-backup-cleanup-')
  const store = join(temp, 'workspaces')
  const instanceRoot = join(temp, 'instance')
  try {
    makeSaved(store, WID, Date.now(), 100)
    writeFileSync(join(store, WID, 'root', 'old.txt'), 'old\n')
    writeRoot(instanceRoot, { 'new.txt': 'new save\n' })
    const failOnBackup = (path: string) => {
      if (path.startsWith(join(store, `.old-${WID}-`))) {
        throw new Error('backup cleanup failed')
      }
      removeTree(path)
    }

    // The old saved tree becomes the backup. Removing it fails, so save fails
    // too, but the new copy is in place and the backup stays for cleanup.
    expect(
      saveWorkspace(WID, instanceRoot, store, { removeTree: failOnBackup }),
    ).toMatchObject({ ok: false })
    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'new.txt'), 'utf8')).toBe(
      'new save\n',
    )
    const backupsAfterSave = readdirSync(store).filter((name) =>
      name.startsWith(`.old-${WID}-`),
    )
    expect(backupsAfterSave).toHaveLength(1)
    expect(readdirSync(store).filter((name) => name.startsWith(`.tmp-${WID}-`))).toEqual([])
    removeTree(join(store, backupsAfterSave[0]!))

    // Reset shares the same backup cleanup rule and records no audit event.
    const { audit, events, metrics } = collectWorkspaceObservers()
    expect(
      await resetSavedWorkspace(
        WID,
        store,
        { audit, metrics },
        { removeTree: failOnBackup },
      ),
    ).toMatchObject({ ok: false })
    expect(readdirSync(join(store, WID, 'root'))).toEqual([])
    expect(readFileSync(join(store, WID, 'size'), 'utf8')).toBe('0')
    const backupsAfterReset = readdirSync(store).filter((name) =>
      name.startsWith(`.old-${WID}-`),
    )
    expect(backupsAfterReset).toHaveLength(1)
    expect(events).toHaveLength(0)
    expect(metrics.snapshot().workspaceChanges.resets).toBe(0)
    removeTree(join(store, backupsAfterReset[0]!))

    expect(await resetSavedWorkspace(WID, store, { audit, metrics })).toEqual({
      ok: true,
      hadSaved: true,
      bytesRemoved: 0,
    })
    expect(events.filter((event) => event.event === 'workspace.reset')).toHaveLength(1)
  } finally {
    removeTree(temp)
  }
})

test('rollback failure leaves the backup for prune to restore', async () => {
  const temp = makeTempRoot('ws-rollback-')
  const store = join(temp, 'workspaces')
  try {
    makeSaved(store, WID, Date.now(), 9)
    writeFileSync(join(store, WID, 'root', 'old.txt'), 'old data\n')
    let renames = 0
    const failRollback = {
      renameSync: (from: string, to: string) => {
        renames += 1
        if (renames === 1) {
          renameSync(from, to)
          return
        }
        throw new Error('rename failed')
      },
    }
    expect(() =>
      replaceSavedWorkspace(
        WID,
        store,
        (staging) => {
          mkdirSync(join(staging, 'root'), { recursive: true })
          writeFileSync(join(staging, 'root', 'new.txt'), 'new data\n')
          writeFileSync(join(staging, 'size'), '9')
        },
        failRollback,
      ),
    ).toThrow('rename failed')
    expect(savedWorkspaceRoot(WID, store)).toBeNull()
    const backups = readdirSync(store).filter((name) => name.startsWith(`.old-${WID}-`))
    expect(backups).toHaveLength(1)
    expect(readFileSync(join(store, backups[0]!, 'root', 'old.txt'), 'utf8')).toBe('old data\n')
    expect(readdirSync(store).filter((name) => name.startsWith(`.tmp-${WID}-`))).toEqual([])

    await pruneWorkspaces(store)
    expect(readdirSync(store).filter((name) => name.startsWith(`.old-${WID}-`))).toEqual([])
    expect(savedWorkspaceRoot(WID, store)).not.toBeNull()
    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'old.txt'), 'utf8')).toBe(
      'old data\n',
    )
  } finally {
    removeTree(temp)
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

    // Simulate a crash or a failed rollback after the old copy was moved to a
    // backup and before the new copy took its place. Prune must restore it.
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

test('workspace lock wait stops when aborted while another process holds the lock', async () => {
  const temp = makeTempRoot('ws-abort-wait-')
  const store = join(temp, 'workspaces')
  const ready = join(temp, 'ready')
  const lockModule = join(projectRoot, 'src/server/workspace-lock.ts')
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { writeFileSync } from 'node:fs'
import { withWorkspaceLock } from ${JSON.stringify(lockModule)}
await withWorkspaceLock(${JSON.stringify(WID)}, async () => {
  writeFileSync(${JSON.stringify(ready)}, 'held')
  await Bun.sleep(30_000)
}, ${JSON.stringify(store)})
`,
    ],
    { cwd: projectRoot, stdout: 'ignore', stderr: 'pipe' },
  )
  try {
    const readyDeadline = Date.now() + 10_000
    while (!existsSync(ready) && Date.now() < readyDeadline) await Bun.sleep(10)
    expect(existsSync(ready)).toBe(true)

    const controller = new AbortController()
    let ran = false
    const waiting = withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
      controller.signal,
    )
    const tempDeadline = Date.now() + 10_000
    while (
      !readdirSync(join(store, '.locks')).some((name) => name.startsWith('.acquire-')) &&
      Date.now() < tempDeadline
    ) {
      await Bun.sleep(10)
    }
    expect(
      readdirSync(join(store, '.locks')).some((name) => name.startsWith('.acquire-')),
    ).toBe(true)

    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(ran).toBe(false)
    expect(readdirSync(join(store, '.locks'))).toEqual([`${WID}.lock`])
  } finally {
    try {
      child.kill('SIGKILL')
    } catch {}
    await child.exited
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a same-host lock is recovered after PID reuse or when it has no process start', async () => {
  const temp = makeTempRoot('ws-pid-reuse-')
  const store = join(temp, 'workspaces')
  const owner = Bun.spawn(['sleep', '30'], { stdout: 'ignore', stderr: 'ignore' })
  try {
    const reused = writeLockEntry(store, WID, {
      pid: owner.pid,
      host: hostname(),
      token: 'reused-pid-lock',
      createdAt: Date.now(),
      processStart: '0',
    })
    let ran = false
    await withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
    )
    expect(ran).toBe(true)
    expect(existsSync(reused.lockDir)).toBe(false)

    const old = new Date(Date.now() - 16 * 60 * 1000)
    const legacy = writeLockEntry(store, WID, {
      pid: owner.pid,
      host: hostname(),
      token: 'legacy-pid-lock',
      createdAt: old.getTime(),
    })
    utimesSync(legacy.ownerFile, old, old)
    ran = false
    await withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
    )
    expect(ran).toBe(true)
    expect(existsSync(legacy.lockDir)).toBe(false)
  } finally {
    owner.kill()
    await owner.exited
    removeTree(temp)
  }
})

test('a stale lock from a dead process is recovered', async () => {
  const temp = makeTempRoot('ws-stale-')
  const store = join(temp, 'workspaces')
  try {
    const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const deadPid = dead.pid
    await dead.exited
    const { lockDir } = writeLockEntry(store, WID, {
      pid: deadPid,
      host: hostname(),
      token: 'dead-lock',
      createdAt: Date.now(),
    })
    let ran = false
    await withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
    )
    expect(ran).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('a fresh lock from another host is not stolen when the PID matches', async () => {
  const temp = makeTempRoot('ws-stale-host-')
  const store = join(temp, 'workspaces')
  try {
    const { lockDir, ownerFile } = writeLockEntry(store, WID, {
      pid: process.pid,
      host: `${hostname()}-other`,
      token: 'other-host-lock',
      createdAt: Date.now(),
    })
    let ran = false
    const pending = withWorkspaceLock(
      WID,
      () => {
        ran = true
      },
      store,
    )
    await Bun.sleep(80)
    expect(ran).toBe(false)
    expect(existsSync(lockDir)).toBe(true)

    const old = new Date(Date.now() - 16 * 60 * 1000)
    utimesSync(ownerFile, old, old)
    await pending
    expect(ran).toBe(true)
    expect(existsSync(lockDir)).toBe(false)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('concurrent waiters recover one stale lock without overlapping', async () => {
  const temp = makeTempRoot('ws-stale-race-')
  const store = join(temp, 'workspaces')
  const ready = join(temp, 'ready')
  const start = join(temp, 'start')
  const active = join(temp, 'active')
  const overlaps = join(temp, 'overlaps')
  const lockModule = join(projectRoot, 'src/server/workspace-lock.ts')
  const children: ReturnType<typeof Bun.spawn>[] = []
  try {
    const dead = Bun.spawn([process.execPath, '-e', 'process.exit(0)'], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    const deadPid = dead.pid
    await dead.exited
    mkdirSync(ready)
    const { lockDir } = writeLockEntry(store, WID, {
      pid: deadPid,
      host: hostname(),
      token: 'dead-race-lock',
      createdAt: Date.now(),
    })
    const script = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withWorkspaceLock } from ${JSON.stringify(lockModule)}
const mine = String(process.pid) + ':' + Math.random()
writeFileSync(join(${JSON.stringify(ready)}, String(process.pid)), '')
while (!existsSync(${JSON.stringify(start)})) await Bun.sleep(5)
await withWorkspaceLock(${JSON.stringify(WID)}, async () => {
  writeFileSync(${JSON.stringify(active)}, mine)
  await Bun.sleep(60)
  if (readFileSync(${JSON.stringify(active)}, 'utf8') !== mine) {
    appendFileSync(${JSON.stringify(overlaps)}, process.pid + '\\n')
  }
}, ${JSON.stringify(store)})
`
    const count = 6
    for (let i = 0; i < count; i++) {
      children.push(
        Bun.spawn([process.execPath, '-e', script], {
          cwd: projectRoot,
          stdout: 'ignore',
          stderr: 'pipe',
        }),
      )
    }
    const readyDeadline = Date.now() + 10_000
    while (readdirSync(ready).length < count && Date.now() < readyDeadline) {
      await Bun.sleep(10)
    }
    expect(readdirSync(ready).length).toBe(count)
    writeFileSync(start, 'go')
    const failures = await Promise.all(
      children.map(async (child) => {
        const code = await child.exited
        const stderr =
          child.stderr instanceof ReadableStream
            ? await new Response(child.stderr).text()
            : ''
        return code === 0 ? null : `${code}: ${stderr}`
      }),
    )
    expect(failures).toEqual(Array(count).fill(null))
    expect(existsSync(overlaps)).toBe(false)
    expect(existsSync(lockDir)).toBe(false)
    expect(readdirSync(join(store, '.locks'))).toEqual([])
  } finally {
    for (const child of children) child.kill()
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

test('overlapping resetInstances runs save and cleanup once', async () => {
  const temp = makeTempRoot('ws-reset-overlap-')
  const instances = join(temp, 'instances')
  const store = join(temp, 'workspaces')
  const id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  try {
    writeRoot(join(instances, id, 'rootfs'), { 'once.txt': 'once\n' })
    writeFileSync(join(instances, id, 'workspace'), WID)
    let saves = 0
    const reset = () =>
      resetInstances(
        async (workspaceId, root) => {
          saves += 1
          await Bun.sleep(20)
          saveWorkspace(workspaceId, root, store)
        },
        instances,
        store,
      )
    await Promise.all([reset(), reset()])
    expect(saves).toBe(1)
    expect(readFileSync(join(savedWorkspaceRoot(WID, store)!, 'once.txt'), 'utf8')).toBe('once\n')
    expect(readdirSync(instances)).toEqual([])
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
