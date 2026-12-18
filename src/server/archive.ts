import { closeSync } from 'node:fs'
import { deflateRawSync } from 'node:zlib'
import { PinnedDir, readFdLimited } from './pinned-dir'
import {
  WORKSPACE_FILE_MAX_BYTES,
  WORKSPACE_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  type LimitReason,
} from './workspace'

export type ZipResult =
  | { ok: true; data: Uint8Array<ArrayBuffer> }
  | { ok: false; status: number; message: string }

export type WorkspaceTreeEntry = {
  name: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  size: number
  mode: number
}

export type WorkspaceTreeReader = {
  readRoot(): Promise<boolean>
  listDir(path: string): Promise<WorkspaceTreeEntry[]>
  readFile(path: string): Promise<Uint8Array>
}

type ZipEntry = { name: string; dir: boolean; mode: number; data: Buffer }
type Totals = { bytes: number; entries: number }

class ZipLimitError extends Error {
  constructor(readonly reason: LimitReason) {
    super(reason)
  }
}

class ZipNameTooLongError extends Error {}

const MAX_ZIP_NAME_BYTES = 0xffff
const ZIP_NAME_TOO_LONG_MESSAGE =
  'Cannot download the workspace: a file or folder path is too long.'

function checkZipName(name: string): void {
  if (Buffer.byteLength(name, 'utf8') > MAX_ZIP_NAME_BYTES) throw new ZipNameTooLongError()
}

const numberFormat = new Intl.NumberFormat('en-US')
const MB = 1024 * 1024
// Backslash and control characters can confuse zip extractors, and symlinks
// are skipped. Names that are not safe to put in a zip are left out.
const UNSAFE_NAME = /[\\\x00-\x1f\x7f]/

function limitMessage(reason: LimitReason): string {
  if (reason === 'size') {
    return `Cannot download the workspace: /root is larger than the ${WORKSPACE_MAX_BYTES / MB} MB workspace limit.`
  }
  if (reason === 'entries') {
    return `Cannot download the workspace: /root has more than ${numberFormat.format(WORKSPACE_MAX_ENTRIES)} files and folders.`
  }
  return `Cannot download the workspace: a file in /root is larger than the ${WORKSPACE_FILE_MAX_BYTES / MB} MB limit.`
}

function zipError(error: unknown): ZipResult {
  if (error instanceof ZipLimitError) {
    return { ok: false, status: 413, message: limitMessage(error.reason) }
  }
  if (error instanceof ZipNameTooLongError) {
    return { ok: false, status: 413, message: ZIP_NAME_TOO_LONG_MESSAGE }
  }
  return { ok: false, status: 409, message: 'Could not read the files in /root.' }
}

function collect(
  dir: PinnedDir,
  prefix: string,
  entries: ZipEntry[],
  totals: Totals,
): void {
  const children = dir.listEntries().sort((a, b) => Buffer.compare(a.raw, b.raw))
  for (const entry of children) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new ZipLimitError('entries')
    if (entry.name === null || UNSAFE_NAME.test(entry.name)) continue
    const name = entry.name
    const stat = dir.lstat(name)
    const zipName = prefix ? `${prefix}/${name}` : name
    if (stat.isDirectory()) {
      checkZipName(`${zipName}/`)
      const child = dir.openChildDir(name)
      try {
        entries.push({
          name: `${zipName}/`,
          dir: true,
          mode: child.stat().mode & 0o777,
          data: Buffer.alloc(0),
        })
        collect(child, zipName, entries, totals)
      } finally {
        child.close()
      }
    } else if (stat.isFile()) {
      checkZipName(zipName)
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) throw new ZipLimitError('file-size')
      const opened = dir.openRegularFile(name)
      if (!opened) continue
      try {
        if (opened.stat.size > WORKSPACE_FILE_MAX_BYTES) throw new ZipLimitError('file-size')
        const data = readFdLimited(opened.fd, WORKSPACE_FILE_MAX_BYTES)
        if (!data) throw new ZipLimitError('file-size')
        totals.bytes += data.byteLength
        if (totals.bytes > WORKSPACE_MAX_BYTES) throw new ZipLimitError('size')
        entries.push({ name: zipName, dir: false, mode: opened.stat.mode & 0o777, data })
      } finally {
        closeSync(opened.fd)
      }
    }
  }
}

async function collectTree(
  reader: WorkspaceTreeReader,
  dirPath: string,
  prefix: string,
  entries: ZipEntry[],
  totals: Totals,
): Promise<void> {
  const children = await reader.listDir(dirPath)
  children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  for (const child of children) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new ZipLimitError('entries')
    if (UNSAFE_NAME.test(child.name)) continue
    const zipName = prefix ? `${prefix}/${child.name}` : child.name
    const childPath = `${dirPath}/${child.name}`
    if (child.kind === 'dir') {
      checkZipName(`${zipName}/`)
      entries.push({
        name: `${zipName}/`,
        dir: true,
        mode: child.mode & 0o777,
        data: Buffer.alloc(0),
      })
      await collectTree(reader, childPath, zipName, entries, totals)
    } else if (child.kind === 'file') {
      checkZipName(zipName)
      if (child.size > WORKSPACE_FILE_MAX_BYTES) throw new ZipLimitError('file-size')
      const data = Buffer.from(await reader.readFile(childPath))
      if (data.byteLength > WORKSPACE_FILE_MAX_BYTES) throw new ZipLimitError('file-size')
      totals.bytes += data.byteLength
      if (totals.bytes > WORKSPACE_MAX_BYTES) throw new ZipLimitError('size')
      entries.push({
        name: zipName,
        dir: false,
        mode: child.mode & 0o777,
        data,
      })
    }
  }
}

/** Builds a zip from a remote tree with the same limits and skipped names. */
export async function buildWorkspaceZipFromReader(
  reader: WorkspaceTreeReader,
): Promise<ZipResult> {
  try {
    if (!(await reader.readRoot())) {
      return { ok: false, status: 409, message: 'The /root folder is not available.' }
    }
    const entries: ZipEntry[] = []
    await collectTree(reader, '/root', '', entries, { bytes: 0, entries: 0 })
    return { ok: true, data: new Uint8Array(buildZip(entries)) }
  } catch (error) {
    return zipError(error)
  }
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let value = i
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    }
    table[i] = value >>> 0
  }
  return table
})()

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function buildZip(entries: ZipEntry[]): Buffer {
  const now = new Date()
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f)
  const dosDate =
    (((now.getFullYear() - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f)

  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const method = entry.dir ? 0 : 8
    const compressed = entry.dir ? Buffer.alloc(0) : deflateRawSync(entry.data)
    const crc = entry.dir ? 0 : crc32(entry.data)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(dosTime, 10)
    local.writeUInt16LE(dosDate, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    localParts.push(local, name, compressed)

    const fileType = entry.dir ? 0o040000 : 0o100000
    const external = ((fileType | entry.mode) << 16) >>> 0
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(0x0314, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(dosTime, 12)
    central.writeUInt16LE(dosDate, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt16LE(0, 30)
    central.writeUInt16LE(0, 32)
    central.writeUInt16LE(0, 34)
    central.writeUInt16LE(0, 36)
    central.writeUInt32LE(external, 38)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, name)

    offset += 30 + name.length + compressed.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)

  return Buffer.concat([...localParts, ...centralParts, end])
}

/**
 * Makes a zip of one workspace home folder. It follows the same size and
 * entry limits as saved workspaces so one download stays small.
 */
export function buildWorkspaceZip(homeDir: string): ZipResult {
  const dir = PinnedDir.open(homeDir)
  if (!dir) {
    return { ok: false, status: 409, message: 'The /root folder is not available.' }
  }
  try {
    const entries: ZipEntry[] = []
    collect(dir, '', entries, { bytes: 0, entries: 0 })
    return { ok: true, data: new Uint8Array(buildZip(entries)) }
  } catch (error) {
    return zipError(error)
  } finally {
    dir.close()
  }
}
