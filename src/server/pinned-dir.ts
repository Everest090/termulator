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
const DOT = Buffer.from('.')
const DOT_DOT = Buffer.from('..')
const SLASH = 0x2f
const NUL = 0x00

export type PinnedDirEntry = {
  raw: Buffer
  /** UTF-8 name, or null when the bytes are not valid UTF-8. */
  name: string | null
}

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
  entryPath(name: string): string
  entryPath(name: Buffer): Buffer
  entryPath(name: string | Buffer): string | Buffer {
    return this.resolveEntryPath(name)
  }

  private resolveEntryPath(name: string | Buffer): string | Buffer {
    const base = this.path
    if (typeof name === 'string') {
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
        throw new Error('Invalid entry name')
      }
      return `${base}/${name}`
    }
    if (
      name.length === 0 ||
      name.equals(DOT) ||
      name.equals(DOT_DOT) ||
      name.includes(SLASH) ||
      name.includes(NUL)
    ) {
      throw new Error('Invalid entry name')
    }
    return Buffer.concat([Buffer.from(`${base}/`), name])
  }

  listEntries(): PinnedDirEntry[] {
    this.ensureOpen()
    const names = readdirSync(this.path, { encoding: 'buffer' })
    return names.map((value) => {
      const raw = Buffer.from(value)
      const name = raw.toString('utf8')
      return { raw, name: Buffer.from(name, 'utf8').equals(raw) ? name : null }
    })
  }

  stat(): Stats {
    this.ensureOpen()
    return fstatSync(this.fd)
  }

  lstat(name: string | Buffer): Stats {
    return lstatSync(this.resolveEntryPath(name))
  }

  openChildDir(name: string | Buffer): PinnedDir {
    const fd = openSync(this.resolveEntryPath(name), OPEN_DIR_FLAGS)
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

  openRegularFile(name: string | Buffer): { fd: number; stat: Stats } | null {
    let fd: number
    try {
      fd = openSync(this.resolveEntryPath(name), OPEN_FILE_FLAGS)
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

  createFile(name: string | Buffer, mode = 0o600): number {
    return openSync(
      this.resolveEntryPath(name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      mode,
    )
  }

  readlink(name: string | Buffer): string {
    return readlinkSync(this.resolveEntryPath(name))
  }

  readlinkRaw(name: string | Buffer): Buffer {
    return Buffer.from(readlinkSync(this.resolveEntryPath(name), { encoding: 'buffer' }))
  }

  renameChild(from: string | Buffer, to: string | Buffer): void {
    renameSync(this.resolveEntryPath(from), this.resolveEntryPath(to))
  }

  unlinkChild(name: string | Buffer): void {
    unlinkSync(this.resolveEntryPath(name))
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
