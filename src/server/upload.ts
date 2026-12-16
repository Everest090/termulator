import { closeSync } from 'node:fs'
import { PinnedDir, writeAllFd } from './pinned-dir'
import {
  measurePinnedHome,
  WORKSPACE_FILE_MAX_BYTES,
  WORKSPACE_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  type LimitReason,
} from './workspace'

const MAX_UPLOAD_FILES = 20
// The workspace data limit plus room for multipart headers and boundaries.
export const MAX_UPLOAD_BODY_BYTES = WORKSPACE_MAX_BYTES + 1024 * 1024
const MAX_NAME_BYTES = 255
const INVALID_NAME = /[\x00-\x1f\x7f/\\]/
const numberFormat = new Intl.NumberFormat('en-US')
const MB = 1024 * 1024

export type UploadResult =
  | { ok: true; files: string[]; bytes: number }
  | { ok: false; status: number; error: string }

export type UploadEntry = { kind: 'file' | 'dir' | 'symlink' | 'other'; size: number }

export type UploadMeasureResult =
  | { ok: true; bytes: number; entries: number }
  | { ok: false; reason: LimitReason | 'error' }

export type UploadTarget = {
  /** Opens the home folder; false means /root is missing or unsafe. */
  open(): Promise<boolean>
  close(): Promise<void> | void
  measure(): Promise<UploadMeasureResult>
  lstat(name: string): Promise<UploadEntry | null>
  writeTemp(name: string, data: Uint8Array): Promise<void>
  renameTemp(temp: string, dest: string): Promise<void>
  removeTemp(temp: string): Promise<void>
}

function fail(status: number, error: string): { ok: false; status: number; error: string } {
  return { ok: false, status, error }
}

function limitText(reason: LimitReason): string {
  if (reason === 'size') {
    return `The upload was not accepted: /root would be larger than the ${WORKSPACE_MAX_BYTES / MB} MB workspace limit.`
  }
  if (reason === 'entries') {
    return `The upload was not accepted: /root would have more than ${numberFormat.format(WORKSPACE_MAX_ENTRIES)} files and folders.`
  }
  return `The upload was not accepted: a file in /root is larger than the ${WORKSPACE_FILE_MAX_BYTES / MB} MB file limit.`
}

function nameError(name: string): string | null {
  if (name.length === 0) return 'A file name is empty.'
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) {
    return `A file name is longer than ${MAX_NAME_BYTES} bytes.`
  }
  if (name === '.' || name === '..') return `The file name "${name}" is not allowed.`
  if (INVALID_NAME.test(name)) {
    return 'File names cannot contain slashes, backslashes or control characters.'
  }
  return null
}

export async function readBodyLimited(
  req: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) return null
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

type ParsedUpload =
  | { ok: true; files: File[] }
  | { ok: false; status: number; error: string }

async function parseUpload(req: Request): Promise<ParsedUpload> {
  const contentType = req.headers.get('content-type') ?? ''
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mediaType !== 'multipart/form-data') {
    return fail(415, 'Send files as a multipart form.')
  }
  const body = await readBodyLimited(req, MAX_UPLOAD_BODY_BYTES)
  if (!body) {
    return fail(
      413,
      `The upload is too large. A workspace can hold at most ${WORKSPACE_MAX_BYTES / MB} MB of files.`,
    )
  }

  let form: FormData
  try {
    form = await new Request('http://upload.local/', {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body,
    }).formData()
  } catch {
    return fail(400, 'Could not read the upload form.')
  }

  const values = form.getAll('files')
  if (values.length === 0) return fail(400, 'No files were selected.')
  if (values.length > MAX_UPLOAD_FILES) {
    return fail(400, `Upload up to ${MAX_UPLOAD_FILES} files at a time.`)
  }

  const files: File[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value === 'string') return fail(400, 'The upload form is not valid.')
    const badName = nameError(value.name)
    if (badName) return fail(400, badName)
    if (seen.has(value.name)) {
      return fail(400, `The file "${value.name}" was selected more than once.`)
    }
    seen.add(value.name)
    if (value.size > WORKSPACE_FILE_MAX_BYTES) {
      return fail(
        413,
        `The file "${value.name}" is larger than the ${WORKSPACE_FILE_MAX_BYTES / MB} MB file limit.`,
      )
    }
    files.push(value)
  }
  return { ok: true, files }
}

async function removeStaged(target: UploadTarget, staged: { temp: string }[]): Promise<void> {
  for (const item of staged) {
    try {
      await target.removeTemp(item.temp)
    } catch {}
  }
}

/**
 * Shared upload path for local folders and the managed sandbox. All names,
 * sizes and limits are checked before any file is written, and files are
 * staged under fresh names so an existing symlink or folder is never followed
 * or replaced.
 */
export async function saveUploadsToTarget(
  req: Request,
  target: UploadTarget,
): Promise<UploadResult> {
  const parsed = await parseUpload(req)
  if (!parsed.ok) return parsed
  const files = parsed.files

  if (!(await target.open())) {
    return fail(409, 'The /root folder is not available. Start a new session or check /root.')
  }
  try {
    const usage = await target.measure()
    if (!usage.ok) {
      if (usage.reason === 'error') {
        return fail(500, 'Could not check the files in /root. Please try again.')
      }
      return fail(413, limitText(usage.reason))
    }

    let nextBytes = usage.bytes
    let nextEntries = usage.entries
    for (const file of files) {
      const existing = await target.lstat(file.name)
      if (existing) {
        if (existing.kind === 'dir') {
          return fail(409, `A folder named "${file.name}" already exists in /root.`)
        }
        if (existing.kind === 'symlink') {
          return fail(409, `A link named "${file.name}" already exists in /root. Use another name.`)
        }
        if (existing.kind !== 'file') {
          return fail(409, `"${file.name}" already exists in /root and is not a regular file.`)
        }
        nextBytes -= existing.size
      } else {
        nextEntries += 1
      }
      nextBytes += file.size
      if (nextBytes > WORKSPACE_MAX_BYTES) return fail(413, limitText('size'))
      if (nextEntries > WORKSPACE_MAX_ENTRIES) return fail(413, limitText('entries'))
    }

    const staged: { temp: string; dest: string }[] = []
    let uploadedBytes = 0
    try {
      for (const file of files) {
        const buffer = new Uint8Array(await file.arrayBuffer())
        if (buffer.byteLength !== file.size) {
          await removeStaged(target, staged)
          return fail(400, `The upload for "${file.name}" was incomplete.`)
        }
        const temp = `.upload-${crypto.randomUUID()}.tmp`
        staged.push({ temp, dest: file.name })
        await target.writeTemp(temp, buffer)
        uploadedBytes += buffer.byteLength
      }
      for (const item of staged) await target.renameTemp(item.temp, item.dest)
    } catch {
      await removeStaged(target, staged)
      return fail(500, 'Could not store the uploaded files. Please try again.')
    }

    return { ok: true, files: files.map((file) => file.name), bytes: uploadedBytes }
  } finally {
    await target.close()
  }
}

/** Writes uploads into a live local container's /root folder. */
export async function saveUploads(req: Request, homeDir: string): Promise<UploadResult> {
  let root: PinnedDir | null = null
  return saveUploadsToTarget(req, {
    async open() {
      // Pin /root with O_DIRECTORY | O_NOFOLLOW so a symlink swap cannot
      // redirect the measurement or writes below.
      root = PinnedDir.open(homeDir)
      return root !== null
    },
    close() {
      root?.close()
      root = null
    },
    async measure() {
      if (!root) return { ok: false, reason: 'error' }
      return measurePinnedHome(root)
    },
    async lstat(name) {
      if (!root) throw new Error('Root folder is closed')
      let existing
      try {
        existing = root.lstat(name)
      } catch {
        return null
      }
      if (existing.isDirectory()) return { kind: 'dir', size: existing.size }
      if (existing.isSymbolicLink()) return { kind: 'symlink', size: existing.size }
      if (existing.isFile()) return { kind: 'file', size: existing.size }
      return { kind: 'other', size: existing.size }
    },
    async writeTemp(temp, data) {
      if (!root) throw new Error('Root folder is closed')
      const fd = root.createFile(temp, 0o644)
      try {
        writeAllFd(fd, data)
      } finally {
        closeSync(fd)
      }
    },
    async renameTemp(temp, dest) {
      if (!root) throw new Error('Root folder is closed')
      root.renameChild(temp, dest)
    },
    async removeTemp(temp) {
      try {
        root?.unlinkChild(temp)
      } catch {}
    },
  })
}
