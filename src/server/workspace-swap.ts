import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { removeTree } from './remove-tree'

export type WorkspaceSwapOps = {
  renameSync?: (oldPath: string, newPath: string) => void
  removeTree?: (path: string) => void
}

export type SnapshotSwap = { hadSaved: boolean; bytesRemoved: number }

export function savedBytes(path: string): number | undefined {
  try {
    const value = Number(readFileSync(join(path, 'size'), 'utf8'))
    return Number.isFinite(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

export function removeWorkspaceArtifacts(
  dir: string,
  id: string,
  remove: (path: string) => void = removeTree,
): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const name of names) {
    if (name.startsWith(`.tmp-${id}-`) || name.startsWith(`.old-${id}-`)) {
      remove(join(dir, name))
    }
  }
}

/**
 * Creates a staging folder, fills it with populate, and swaps it into place.
 * An old copy moves to a backup first. If the swap fails, the old copy is
 * restored and the staging folder is removed. If restoring the backup also
 * fails, the backup stays under .old-* so prune can restore it later. After a
 * successful swap, the backup and other temporary or backup folders for this
 * workspace are removed. Cleanup errors are thrown so save and reset report
 * failures the same way.
 */
export function replaceSavedWorkspace(
  id: string,
  dir: string,
  populate: (staging: string) => void,
  ops: WorkspaceSwapOps = {},
): SnapshotSwap {
  const rename = ops.renameSync ?? renameSync
  const remove = ops.removeTree ?? removeTree
  const target = join(dir, id)
  const staging = join(dir, `.tmp-${id}-${crypto.randomUUID()}`)
  let backup: string | null = null
  try {
    mkdirSync(dir, { recursive: true })
    mkdirSync(staging, { recursive: true })
    populate(staging)
    const hadSaved = existsSync(target)
    const bytesRemoved = hadSaved ? (savedBytes(target) ?? 0) : 0
    if (hadSaved) {
      backup = join(dir, `.old-${id}-${crypto.randomUUID()}`)
      rename(target, backup)
    }
    try {
      rename(staging, target)
    } catch (error) {
      if (backup) {
        try {
          rename(backup, target)
        } catch {
          // Keep the backup under .old-* so pruneWorkspaces can restore it later.
        }
      }
      throw error
    }
    if (backup) remove(backup)
    removeWorkspaceArtifacts(dir, id, remove)
    return { hadSaved, bytesRemoved }
  } catch (error) {
    if (existsSync(staging)) {
      try {
        remove(staging)
      } catch {}
    }
    throw error
  }
}
