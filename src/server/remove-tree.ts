import { chmodSync, lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'

function childPath(dir: string | Buffer, name: Buffer): Buffer {
  const base = typeof dir === 'string' ? Buffer.from(dir) : dir
  return Buffer.concat([base, Buffer.from('/'), name])
}

/**
 * Removes a file or folder tree without following symlinks. Saved workspace
 * folders keep their original modes, so owner access is added to directories
 * before their children are removed.
 */
export function removeTree(path: string | Buffer): void {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isDirectory()) {
    try {
      unlinkSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return
  }
  try {
    chmodSync(path, (stat.mode & 0o777) | 0o700)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  let names: Buffer[]
  try {
    names = readdirSync(path, { encoding: 'buffer' }).map((name) => Buffer.from(name))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  for (const name of names) removeTree(childPath(path, name))
  try {
    rmdirSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}
