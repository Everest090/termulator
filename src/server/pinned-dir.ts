import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs'

const OPEN_DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const OPEN_FILE_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * A directory opened with O_DIRECTORY and O_NOFOLLOW. All child paths go
 * through /proc/self/fd/<fd>, so the handle stays on the original directory
 * even if the container swaps its /root path for a symlink later.
 */
export class PinnedDir {
  private closed = false

  private constructor(private readonly fd: number) {}

  static open(path: string): PinnedDir | null {
    let fd: number
    try {
      fd = openSync(path, OPEN_DIR_FLAGS)
    } catch {
      return null
    }
    try {
      if (!fstatSync(fd).isDirectory()) {
        closeSync(fd)
        return null
      }
      return new PinnedDir(fd)
    } catch {
      try {
        closeSync(fd)
      } catch {}
      return null
    }
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error('Directory handle is closed')
  }

  private get path(): string {
    this.ensureOpen()
    return `/proc/self/fd/${this.fd}`
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      closeSync(this.fd)
    } catch {}
  }

  /** Path of one direct child, resolved under this pinned directory. */
  entryPath(name: string): string {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
      throw new Error('Invalid entry name')
    }
    return `${this.path}/${name}`
  }

  list(): string[] {
    return readdirSync(this.path)
  }

  stat(): Stats {
    this.ensureOpen()
    return fstatSync(this.fd)
  }

  lstat(name: string): Stats {
    return lstatSync(this.entryPath(name))
  }

  openChildDir(name: string): PinnedDir {
    const fd = openSync(this.entryPath(name), OPEN_DIR_FLAGS)
    try {
      if (!fstatSync(fd).isDirectory()) throw new Error('Not a directory')
    } catch (error) {
      try {
        closeSync(fd)
      } catch {}
      throw error
    }
    return new PinnedDir(fd)
  }

  openRegularFile(name: string): { fd: number; stat: Stats } | null {
    let fd: number
    try {
      fd = openSync(this.entryPath(name), OPEN_FILE_FLAGS)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // The entry may vanish or turn into a symlink or special file during a scan.
      if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENXIO') return null
      throw error
    }
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile()) {
        closeSync(fd)
        return null
      }
      return { fd, stat }
    } catch (error) {
      try {
        closeSync(fd)
      } catch {}
      throw error
    }
  }

  createFile(name: string, mode = 0o600): number {
    return openSync(
      this.entryPath(name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    )
  }

  readlink(name: string): string {
    return readlinkSync(this.entryPath(name))
  }

  renameChild(from: string, to: string): void {
    renameSync(this.entryPath(from), this.entryPath(to))
  }

  unlinkChild(name: string): void {
    unlinkSync(this.entryPath(name))
  }
}

/** Reads a regular file descriptor and returns null when it passes maxBytes. */
export function readFdLimited(fd: number, maxBytes: number): Buffer | null {
  const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1))
  const chunks: Buffer[] = []
  let total = 0
  while (true) {
    const count = readSync(fd, chunk, 0, chunk.length, null)
    if (count <= 0) break
    total += count
    if (total > maxBytes) return null
    chunks.push(Buffer.from(chunk.subarray(0, count)))
  }
  return Buffer.concat(chunks, total)
}

export function writeAllFd(fd: number, data: Uint8Array): void {
  let written = 0
  while (written < data.byteLength) {
    const count = writeSync(fd, data, written, data.byteLength - written, null)
    if (count <= 0) throw new Error('Short write')
    written += count
  }
}
