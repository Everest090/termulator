import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

/** Limits for one browser's saved files in /root. */
export const WORKSPACE_MAX_BYTES = 32 * 1024 * 1024
export const WORKSPACE_MAX_ENTRIES = 1000
export const WORKSPACE_FILE_MAX_BYTES = 10 * 1024 * 1024
export const WORKSPACE_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

/** Limits for all saved workspaces on the server. */
const STORE_MAX_BYTES = 256 * 1024 * 1024
const STORE_MAX_COUNT = 64
const WORKSPACE_TTL_MS = WORKSPACE_COOKIE_MAX_AGE_SECONDS * 1000
const TMP_TTL_MS = 60 * 60 * 1000

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const projectRoot = resolve(import.meta.dir, '../..')
// Tests set this to a separate folder so they do not touch live workspaces.
const workspacesDir = process.env.TERMINAL_WORKSPACES_DIR
  ? resolve(process.env.TERMINAL_WORKSPACES_DIR)
  : join(projectRoot, '.runtime', 'workspaces')

export type SaveResult =
  | { ok: true; bytes: number }
  | { ok: false; message: string }

export type LimitReason = 'size' | 'entries' | 'file-size'

class LimitError extends Error {
  constructor(readonly reason: LimitReason) {
    super(reason)
  }
}

/** Counts files and folders in a home folder while checking the limits. */
export function measureHome(
  homeDir: string,
): { ok: true; bytes: number; entries: number } | { ok: false; reason: LimitReason | 'error' } {
  const totals = { bytes: 0, entries: 0 }
  try {
    const stat = lstatSync(homeDir)
    if (!stat.isDirectory()) return { ok: false, reason: 'error' }
    measureDir(homeDir, totals)
    return { ok: true, ...totals }
  } catch (error) {
    if (error instanceof LimitError) return { ok: false, reason: error.reason }
    return { ok: false, reason: 'error' }
  }
}

function measureDir(dir: string, totals: { bytes: number; entries: number }): void {
  for (const name of readdirSync(dir)) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new LimitError('entries')
    const path = join(dir, name)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      measureDir(path, totals)
    } else if (stat.isFile()) {
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      totals.bytes += stat.size
      if (totals.bytes > WORKSPACE_MAX_BYTES) throw new LimitError('size')
    }
  }
}

const numberFormat = new Intl.NumberFormat('en-US')

function limitMessage(reason: LimitReason): string {
  if (reason === 'size') {
    return `Your files were not saved: /root is larger than the ${WORKSPACE_MAX_BYTES / (1024 * 1024)} MB workspace limit.`
  }
  if (reason === 'entries') {
    return `Your files were not saved: /root has more than ${numberFormat.format(WORKSPACE_MAX_ENTRIES)} files and folders.`
  }
  return `Your files were not saved: a file in /root is larger than the ${WORKSPACE_FILE_MAX_BYTES / (1024 * 1024)} MB file limit.`
}

const SAVE_FAILED = 'Your files could not be saved.'

/**
 * Copies one folder tree while checking the workspace limits. Regular files,
 * folders and symlinks are kept; other file types are skipped. Folder modes
 * are applied after their contents are copied so read-only folders work.
 */
function snapshotDir(
  srcDir: string,
  destDir: string,
  totals: { bytes: number; entries: number },
): void {
  const dirMode = lstatSync(srcDir).mode & 0o777
  mkdirSync(destDir, { recursive: true })
  for (const name of readdirSync(srcDir)) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new LimitError('entries')
    const src = join(srcDir, name)
    const dest = join(destDir, name)
    const stat = lstatSync(src)
    if (stat.isDirectory()) {
      snapshotDir(src, dest, totals)
    } else if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(src), dest)
    } else if (stat.isFile()) {
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      copyFileSync(src, dest)
      const copied = lstatSync(dest).size
      if (copied > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      totals.bytes += copied
      if (totals.bytes > WORKSPACE_MAX_BYTES) throw new LimitError('size')
      chmodSync(dest, stat.mode & 0o777)
    }
  }
  chmodSync(destDir, dirMode)
}

/** Copies a saved snapshot back into a new container. */
function copyTree(src: string, dest: string): void {
  const stat = lstatSync(src)
  if (stat.isDirectory()) {
    mkdirSync(dest, { recursive: true })
    for (const name of readdirSync(src)) copyTree(join(src, name), join(dest, name))
    chmodSync(dest, stat.mode & 0o777)
  } else if (stat.isSymbolicLink()) {
    symlinkSync(readlinkSync(src), dest)
  } else if (stat.isFile()) {
    copyFileSync(src, dest)
    chmodSync(dest, stat.mode & 0o777)
  }
}

/**
 * Saves the files in the container's /root folder for this workspace.
 * The old saved copy stays unchanged when the new files break a limit or
 * cannot be copied.
 */
export function saveWorkspace(id: string, instanceRoot: string): SaveResult {
  if (!ID_PATTERN.test(id)) return { ok: false, message: SAVE_FAILED }
  const source = join(instanceRoot, 'root')
  let staging: string | null = null
  let bytes = 0
  try {
    if (!lstatSync(source).isDirectory()) return { ok: false, message: SAVE_FAILED }
    mkdirSync(workspacesDir, { recursive: true })
    staging = join(workspacesDir, `.tmp-${id}-${crypto.randomUUID()}`)
    mkdirSync(staging, { recursive: true })
    const totals = { bytes: 0, entries: 0 }
    snapshotDir(source, join(staging, 'root'), totals)
    bytes = totals.bytes
    writeFileSync(join(staging, 'size'), String(bytes))
    const target = join(workspacesDir, id)
    rmSync(target, { recursive: true, force: true })
    renameSync(staging, target)
    staging = null
  } catch (error) {
    if (staging) rmSync(staging, { recursive: true, force: true })
    if (error instanceof LimitError) return { ok: false, message: limitMessage(error.reason) }
    return { ok: false, message: SAVE_FAILED }
  }
  pruneStore(id)
  return { ok: true, bytes }
}

/** Path to a saved workspace's root folder, or null when none is saved. */
export function savedWorkspaceRoot(id: string): string | null {
  if (!ID_PATTERN.test(id)) return null
  const saved = join(workspacesDir, id, 'root')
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
export function restoreWorkspace(id: string, instanceRoot: string): boolean {
  const saved = savedWorkspaceRoot(id)
  if (!saved) return false
  const dest = join(instanceRoot, 'root')
  rmSync(dest, { recursive: true, force: true })
  copyTree(saved, dest)
  return true
}

/** Removes saved workspaces that are too old or over the server limits. */
export function pruneWorkspaces(): void {
  pruneStore('')
}

function pruneStore(keepId: string): void {
  try {
    if (!existsSync(workspacesDir)) return
    const now = Date.now()
    const items: { id: string; path: string; savedAt: number; bytes: number }[] = []
    for (const name of readdirSync(workspacesDir)) {
      const path = join(workspacesDir, name)
      try {
        const stat = lstatSync(path)
        if (!stat.isDirectory()) continue
        if (name.startsWith('.')) {
          if (now - stat.mtimeMs > TMP_TTL_MS) rmSync(path, { recursive: true, force: true })
          continue
        }
        if (now - stat.mtimeMs > WORKSPACE_TTL_MS) {
          rmSync(path, { recursive: true, force: true })
          continue
        }
        let bytes = 0
        try {
          bytes = Number(readFileSync(join(path, 'size'), 'utf8')) || 0
        } catch {}
        items.push({ id: name, path, savedAt: stat.mtimeMs, bytes })
      } catch {}
    }
    let count = items.length
    let totalBytes = items.reduce((sum, item) => sum + item.bytes, 0)
    items.sort((a, b) => a.savedAt - b.savedAt)
    for (const item of items) {
      if (count <= STORE_MAX_COUNT && totalBytes <= STORE_MAX_BYTES) break
      if (item.id === keepId) continue
      rmSync(item.path, { recursive: true, force: true })
      count -= 1
      totalBytes -= item.bytes
    }
  } catch {}
}
