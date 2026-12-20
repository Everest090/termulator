import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  auditLog,
  type AuditLog,
  type PruneRemovalReason,
  type WorkspaceDeleteReason,
} from './audit'
import { operatorMetrics, type Metrics } from './metrics'
import { PinnedDir, readFdLimited } from './pinned-dir'
import { removeTree } from './remove-tree'
import {
  removeWorkspaceArtifacts,
  replaceSavedWorkspace,
  savedBytes,
  type WorkspaceSwapOps,
} from './workspace-swap'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

/** Limits for one browser's saved files in /root. */
export const WORKSPACE_MAX_BYTES = 32 * 1024 * 1024
export const WORKSPACE_MAX_ENTRIES = 1000
export const WORKSPACE_FILE_MAX_BYTES = 10 * 1024 * 1024

/** Limits and cleanup timing for all saved workspaces on the server. */
const STORE_MAX_BYTES = 256 * 1024 * 1024
const STORE_MAX_COUNT = 64
const WORKSPACE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const TMP_TTL_MS = 60 * 60 * 1000

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type SaveResult = { ok: true } | { ok: false; message: string }

export type WorkspaceResetResult =
  | { ok: true; hadSaved: boolean; bytesRemoved: number }
  | { ok: false; message: string }

export type WorkspaceDeleteResult =
  | { ok: true; deleted: boolean; bytesRemoved: number }
  | { ok: false; error: string }

export function isWorkspaceId(id: string): boolean {
  return ID_PATTERN.test(id)
}

export type LimitReason = 'size' | 'entries' | 'file-size'

type Totals = { bytes: number; entries: number }

class LimitError extends Error {
  constructor(readonly reason: LimitReason) {
    super(reason)
  }
}

function countEntry(totals: Totals): void {
  totals.entries += 1
  if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new LimitError('entries')
}

function countBytes(totals: Totals, size: number): void {
  if (size > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
  totals.bytes += size
  if (totals.bytes > WORKSPACE_MAX_BYTES) throw new LimitError('size')
}

/** Counts files and folders in a pinned home folder while checking limits. */
export function measurePinnedHome(
  dir: PinnedDir,
): { ok: true; bytes: number; entries: number } | { ok: false; reason: LimitReason | 'error' } {
  const totals = { bytes: 0, entries: 0 }
  try {
    measureDir(dir, totals)
    return { ok: true, ...totals }
  } catch (error) {
    if (error instanceof LimitError) return { ok: false, reason: error.reason }
    return { ok: false, reason: 'error' }
  }
}

function measureDir(dir: PinnedDir, totals: Totals): void {
  for (const entry of dir.listEntries()) {
    countEntry(totals)
    const name = entry.name ?? entry.raw
    const stat = dir.lstat(name)
    if (stat.isDirectory()) {
      const child = dir.openChildDir(name)
      try {
        measureDir(child, totals)
      } finally {
        child.close()
      }
    } else if (stat.isFile()) {
      countBytes(totals, stat.size)
    }
  }
}

export type WorkspaceUsage = {
  bytes: number
  entries: number
  largestFileBytes: number
  overBytes: boolean
  overEntries: boolean
  overFileSize: boolean
}

/**
 * Measures a home folder for display. It stops walking after the file size,
 * total size or entry limit is passed, so a very large folder stays cheap.
 */
export function measureUsage(homeDir: string): WorkspaceUsage | null {
  const dir = PinnedDir.open(homeDir)
  if (!dir) return null
  const usage: WorkspaceUsage = {
    bytes: 0,
    entries: 0,
    largestFileBytes: 0,
    overBytes: false,
    overEntries: false,
    overFileSize: false,
  }
  try {
    scanUsage(dir, usage)
    return usage
  } catch {
    return null
  } finally {
    dir.close()
  }
}

function scanUsage(dir: PinnedDir, usage: WorkspaceUsage): void {
  for (const entry of dir.listEntries()) {
    if (usage.overBytes || usage.overEntries) return
    usage.entries += 1
    if (usage.entries > WORKSPACE_MAX_ENTRIES) {
      usage.overEntries = true
      return
    }
    const name = entry.name ?? entry.raw
    const stat = dir.lstat(name)
    if (stat.isDirectory()) {
      const child = dir.openChildDir(name)
      try {
        scanUsage(child, usage)
      } finally {
        child.close()
      }
    } else if (stat.isFile()) {
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) usage.overFileSize = true
      usage.bytes += stat.size
      if (stat.size > usage.largestFileBytes) usage.largestFileBytes = stat.size
      if (usage.bytes > WORKSPACE_MAX_BYTES) {
        usage.overBytes = true
        return
      }
    }
  }
}

const numberFormat = new Intl.NumberFormat('en-US')

export function workspaceLimitMessage(reason: LimitReason): string {
  if (reason === 'size') {
    return `Your files were not saved: /root is larger than the ${WORKSPACE_MAX_BYTES / (1024 * 1024)} MB workspace limit.`
  }
  if (reason === 'entries') {
    return `Your files were not saved: /root has more than ${numberFormat.format(WORKSPACE_MAX_ENTRIES)} files and folders.`
  }
  return `Your files were not saved: a file in /root is larger than the ${WORKSPACE_FILE_MAX_BYTES / (1024 * 1024)} MB file limit.`
}

export const WORKSPACE_SAVE_FAILED = 'Your files could not be saved.'

/**
 * Checks that the workspace store can create the folders and replace files
 * used by saves, locks and shared limits. Docker health checks use this to
 * catch a missing, read-only or full persistent disk.
 */
function removeQuietly(path: string): void {
  try {
    unlinkSync(path)
  } catch {}
}

function probeStoreDir(dir: string): void {
  mkdirSync(dir, { recursive: true })
  const temp = join(dir, `.health-${process.pid}-${crypto.randomUUID()}.tmp`)
  const moved = `${temp}.moved`
  writeFileSync(temp, 'ok', { mode: 0o600 })
  try {
    renameSync(temp, moved)
  } catch (error) {
    removeQuietly(temp)
    throw error
  }
  try {
    unlinkSync(moved)
  } catch (error) {
    removeQuietly(moved)
    throw error
  }
}

export function workspaceStoreReady(dir = defaultWorkspacesDir()): boolean {
  try {
    for (const subdir of [dir, join(dir, '.locks'), join(dir, '.limits')]) {
      probeStoreDir(subdir)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Copies one pinned folder tree while checking the workspace limits. Regular
 * files, folders and symlinks are kept; other file types are skipped. Folder
 * modes are applied after their contents are copied so read-only folders work.
 */
function childPath(parent: string | Buffer, name: string | Buffer): string | Buffer {
  if (typeof parent === 'string' && typeof name === 'string') return join(parent, name)
  const base = typeof parent === 'string' ? Buffer.from(parent) : parent
  const leaf = typeof name === 'string' ? Buffer.from(name) : name
  return Buffer.concat([base, Buffer.from('/'), leaf])
}

function snapshotDir(srcDir: PinnedDir, destDir: string | Buffer, totals: Totals): void {
  const dirMode = srcDir.stat().mode & 0o777
  mkdirSync(destDir, { recursive: true })
  for (const entry of srcDir.listEntries()) {
    countEntry(totals)
    const name = entry.name ?? entry.raw
    const dest = childPath(destDir, name)
    const stat = srcDir.lstat(name)
    if (stat.isDirectory()) {
      const child = srcDir.openChildDir(name)
      try {
        snapshotDir(child, dest, totals)
      } finally {
        child.close()
      }
    } else if (stat.isSymbolicLink()) {
      symlinkSync(srcDir.readlinkRaw(name), dest)
    } else if (stat.isFile()) {
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      const opened = srcDir.openRegularFile(name)
      if (!opened) continue
      try {
        const data = readFdLimited(opened.fd, WORKSPACE_FILE_MAX_BYTES)
        if (!data) throw new LimitError('file-size')
        countBytes(totals, data.byteLength)
        writeFileSync(dest, data, { flag: 'wx', mode: 0o600 })
        chmodSync(dest, opened.stat.mode & 0o777)
      } finally {
        closeSync(opened.fd)
      }
    }
  }
  chmodSync(destDir, dirMode)
}

/** Copies a saved snapshot back into a new container. */
function copyTree(src: string | Buffer, dest: string | Buffer): void {
  const stat = lstatSync(src)
  if (stat.isDirectory()) {
    mkdirSync(dest, { recursive: true })
    for (const value of readdirSync(src, { encoding: 'buffer' })) {
      const name = Buffer.from(value)
      copyTree(childPath(src, name), childPath(dest, name))
    }
    chmodSync(dest, stat.mode & 0o777)
  } else if (stat.isSymbolicLink()) {
    symlinkSync(Buffer.from(readlinkSync(src, { encoding: 'buffer' })), dest)
  } else if (stat.isFile()) {
    copyFileSync(src, dest)
    chmodSync(dest, stat.mode & 0o777)
  }
}

/**
 * Saves the files in the container's /root folder for this workspace.
 * The old saved copy stays unchanged when the new files break a limit or
 * cannot be copied. A complete new copy replaces it in one step, with a
 * backup folder so a crash during the swap cannot lose the earlier copy.
 */
export function saveWorkspace(
  id: string,
  instanceRoot: string,
  dir = defaultWorkspacesDir(),
  ops: WorkspaceSwapOps = {},
): SaveResult {
  if (!ID_PATTERN.test(id)) return { ok: false, message: WORKSPACE_SAVE_FAILED }
  const sourceDir = PinnedDir.open(join(instanceRoot, 'root'))
  if (!sourceDir) return { ok: false, message: WORKSPACE_SAVE_FAILED }
  try {
    replaceSavedWorkspace(id, dir, (staging) => {
      const totals = { bytes: 0, entries: 0 }
      snapshotDir(sourceDir, join(staging, 'root'), totals)
      writeFileSync(join(staging, 'size'), String(totals.bytes))
    }, ops)
    return { ok: true }
  } catch (error) {
    if (error instanceof LimitError) {
      return { ok: false, message: workspaceLimitMessage(error.reason) }
    }
    return { ok: false, message: WORKSPACE_SAVE_FAILED }
  } finally {
    sourceDir.close()
  }
}

/** Path to a saved workspace's root folder, or null when none is saved. */
export function savedWorkspaceRoot(
  id: string,
  dir = defaultWorkspacesDir(),
): string | null {
  if (!ID_PATTERN.test(id)) return null
  const saved = join(dir, id, 'root')
  try {
    return lstatSync(saved).isDirectory() ? saved : null
  } catch {
    return null
  }
}

/**
 * Copies the saved /root files into the container. Returns false when this
 * workspace has no saved files yet, so the base image files stay in place.
 */
export function restoreWorkspace(
  id: string,
  instanceRoot: string,
  dir = defaultWorkspacesDir(),
): boolean {
  const saved = savedWorkspaceRoot(id, dir)
  if (!saved) return false
  const dest = join(instanceRoot, 'root')
  removeTree(dest)
  copyTree(saved, dest)
  return true
}

async function withCleanupLock(
  id: string,
  dir: string,
  task: () => void,
): Promise<void> {
  if (ID_PATTERN.test(id)) await withWorkspaceLock(id, task, dir)
  else task()
}

export type WorkspaceObservers = {
  audit?: AuditLog
  metrics?: Metrics
}

/** Removes all files and folders in one live or saved home folder safely. */
export function clearHomeDir(homeDir: string): boolean {
  const dir = PinnedDir.open(homeDir)
  if (!dir) return false
  try {
    for (const entry of dir.listEntries()) {
      removeTree(dir.entryPath(entry.raw))
    }
    return true
  } catch {
    return false
  } finally {
    dir.close()
  }
}

/**
 * Replaces the saved workspace with an empty one. Old saved files, staging
 * folders and backups for this workspace are removed under the workspace lock.
 */
export async function resetSavedWorkspace(
  id: string,
  dir = defaultWorkspacesDir(),
  observers: WorkspaceObservers = {},
  ops: WorkspaceSwapOps = {},
): Promise<WorkspaceResetResult> {
  if (!ID_PATTERN.test(id)) return { ok: false, message: 'Invalid workspace ID.' }
  const audit = observers.audit ?? auditLog
  const metrics = observers.metrics ?? operatorMetrics
  let result: WorkspaceResetResult
  try {
    result = await withWorkspaceLock(
      id,
      (): WorkspaceResetResult => {
        try {
          const swap = replaceSavedWorkspace(id, dir, (staging) => {
            mkdirSync(join(staging, 'root'), { recursive: true })
            writeFileSync(join(staging, 'size'), '0')
          }, ops)
          return { ok: true, ...swap }
        } catch {
          return {
            ok: false,
            message: 'Could not reset the saved workspace. Please try again.',
          }
        }
      },
      dir,
    )
  } catch {
    result = { ok: false, message: 'Could not reset the saved workspace. Please try again.' }
  }
  if (result.ok) {
    audit.record({
      event: 'workspace.reset',
      workspaceId: id,
      ...(result.bytesRemoved > 0 ? { bytes: result.bytesRemoved } : {}),
    })
    metrics.recordWorkspaceReset(result.bytesRemoved)
  }
  return result
}

/**
 * Deletes one saved workspace and all of its files, staging folders and
 * backups. Other workspaces in the store are not changed.
 */
export async function deleteWorkspace(
  id: string,
  dir = defaultWorkspacesDir(),
  options: WorkspaceObservers & { reason?: WorkspaceDeleteReason } = {},
): Promise<WorkspaceDeleteResult> {
  if (!ID_PATTERN.test(id)) return { ok: false, error: 'Invalid workspace ID.' }
  const audit = options.audit ?? auditLog
  const metrics = options.metrics ?? operatorMetrics
  const reason = options.reason ?? 'user'
  let result: WorkspaceDeleteResult
  try {
    result = await withWorkspaceLock(
      id,
      (): WorkspaceDeleteResult => {
        try {
          const target = join(dir, id)
          let deleted = false
          let bytes = 0
          if (existsSync(target)) {
            bytes = savedBytes(target) ?? 0
            removeTree(target)
            deleted = true
          }
          removeWorkspaceArtifacts(dir, id)
          return { ok: true, deleted, bytesRemoved: bytes }
        } catch {
          return {
            ok: false,
            error: 'Could not delete the saved workspace. Please try again.',
          }
        }
      },
      dir,
    )
  } catch {
    result = { ok: false, error: 'Could not delete the saved workspace. Please try again.' }
  }
  if (result.ok && result.deleted) {
    audit.record({
      event: 'workspace.deleted',
      workspaceId: id,
      reason,
      ...(result.bytesRemoved > 0 ? { bytes: result.bytesRemoved } : {}),
    })
    metrics.recordWorkspaceDeleted(reason, result.bytesRemoved)
  }
  return result
}

export async function pruneWorkspaces(
  dir = defaultWorkspacesDir(),
  observers: WorkspaceObservers = {},
): Promise<void> {
  const audit = observers.audit ?? auditLog
  const metrics = observers.metrics ?? operatorMetrics
  const recordRemoval = (
    reason: PruneRemovalReason,
    workspaceId: string,
    bytes?: number,
  ): void => {
    audit.record({
      event: 'workspace.pruned',
      workspaceId: ID_PATTERN.test(workspaceId) ? workspaceId : null,
      reason,
      ...(bytes !== undefined ? { bytes } : {}),
    })
    metrics.recordPruneRemoval(reason, bytes ?? 0)
  }
  try {
    if (!existsSync(dir)) return
    const now = Date.now()
    const names = readdirSync(dir)

    // Finish interrupted saves first: restore an orphaned backup, or drop a
    // backup whose replacement is already in place. Remove old staging folders.
    for (const name of names) {
      const path = join(dir, name)
      if (name.startsWith('.old-')) {
        const id = name.slice(5, 41)
        await withCleanupLock(id, dir, () => {
          try {
            if (!existsSync(path)) return
            const target = join(dir, id)
            if (!existsSync(target)) {
              renameSync(path, target)
            } else {
              const bytes = savedBytes(path)
              removeTree(path)
              recordRemoval('backup', id, bytes)
            }
          } catch {}
        })
      } else if (name.startsWith('.tmp-')) {
        const id = name.slice(5, 41)
        await withCleanupLock(id, dir, () => {
          try {
            if (existsSync(path) && now - lstatSync(path).mtimeMs > TMP_TTL_MS) {
              removeTree(path)
              recordRemoval('temporary', id)
            }
          } catch {}
        })
      }
    }

    const items: { id: string; path: string; savedAt: number; bytes: number }[] = []
    for (const name of names) {
      if (name.startsWith('.')) continue
      const path = join(dir, name)
      await withWorkspaceLock(
        name,
        () => {
          try {
            if (!existsSync(path)) return
            const stat = lstatSync(path)
            if (!stat.isDirectory()) return
            if (now - stat.mtimeMs > WORKSPACE_TTL_MS) {
              const bytes = savedBytes(path)
              removeTree(path)
              recordRemoval('expired', name, bytes)
              return
            }
            let bytes = 0
            try {
              bytes = Number(readFileSync(join(path, 'size'), 'utf8')) || 0
            } catch {}
            items.push({ id: name, path, savedAt: stat.mtimeMs, bytes })
          } catch {}
        },
        dir,
      )
    }

    let count = items.length
    let totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
    items.sort((a, b) => a.savedAt - b.savedAt)
    for (const item of items) {
      if (count <= STORE_MAX_COUNT && totalBytes <= STORE_MAX_BYTES) break
      const reason: PruneRemovalReason = count > STORE_MAX_COUNT ? 'count' : 'bytes'
      let removed = false
      let didRemove = false
      await withWorkspaceLock(
        item.id,
        () => {
          try {
            if (!existsSync(item.path)) {
              removed = true
              return
            }
            const stat = lstatSync(item.path)
            // Skip a workspace that changed after the scan.
            if (!stat.isDirectory() || stat.mtimeMs !== item.savedAt) return
            removeTree(item.path)
            removed = true
            didRemove = true
          } catch {}
        },
        dir,
      )
      if (removed) {
        count -= 1
        totalBytes -= item.bytes
      }
      if (didRemove) recordRemoval(reason, item.id, item.bytes)
    }
  } catch {}
}
