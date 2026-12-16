import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { resolve, sep } from 'node:path'
import {
  measureHome,
  WORKSPACE_FILE_MAX_BYTES,
  WORKSPACE_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  type LimitReason,
} from './workspace'

export const MAX_UPLOAD_FILES = 20
// The workspace data limit plus room for multipart headers and boundaries.
export const MAX_UPLOAD_BODY_BYTES = WORKSPACE_MAX_BYTES + 1024 * 1024
const MAX_NAME_BYTES = 255
const INVALID_NAME = /[\x00-\x1f\x7f/\\]/
const numberFormat = new Intl.NumberFormat('en-US')
const MB = 1024 * 1024

export type UploadResult =
  | { ok: true; files: string[]; bytes: number }
  | { ok: false; status: number; error: string }

function fail(status: number, error: string): UploadResult {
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

async function readBodyLimited(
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

function removeTemp(paths: string[]): void {
  for (const path of paths) {
    try {
      rmSync(path, { force: true })
    } catch {}
  }
}

/**
 * Reads uploaded files from a multipart request and writes them into the live
 * container's /root folder. All names, sizes and limits are checked before
 * any file is written, and files are staged under fresh names so an existing
 * symlink or folder is never followed or replaced.
 */
export async function saveUploads(req: Request, homeDir: string): Promise<UploadResult> {
  const contentType = req.headers.get('content-type') ?? ''
  if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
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
    if (
      typeof value === 'string' ||
      typeof value.name !== 'string' ||
      typeof value.size !== 'number' ||
      typeof value.arrayBuffer !== 'function'
    ) {
      return fail(400, 'The upload form is not valid.')
    }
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

  // lstat rejects /root if it was replaced by a symlink inside the container.
  const home = resolve(homeDir)
  let homeStat
  try {
    homeStat = lstatSync(home)
  } catch {
    homeStat = null
  }
  if (!homeStat || !homeStat.isDirectory()) {
    return fail(409, 'The /root folder is not available. Start a new session or check /root.')
  }

  const usage = measureHome(home)
  if (!usage.ok) {
    if (usage.reason === 'error') {
      return fail(500, 'Could not check the files in /root. Please try again.')
    }
    return fail(413, limitText(usage.reason))
  }

  let nextBytes = usage.bytes
  let nextEntries = usage.entries
  const targets: { file: File; dest: string }[] = []
  for (const file of files) {
    const dest = resolve(home, file.name)
    if (!dest.startsWith(home + sep)) return fail(400, 'Invalid file name.')
    let existing
    try {
      existing = lstatSync(dest)
    } catch {
      existing = null
    }
    if (existing) {
      if (existing.isDirectory()) {
        return fail(409, `A folder named "${file.name}" already exists in /root.`)
      }
      if (existing.isSymbolicLink()) {
        return fail(409, `A link named "${file.name}" already exists in /root. Use another name.`)
      }
      if (!existing.isFile()) {
        return fail(409, `"${file.name}" already exists in /root and is not a regular file.`)
      }
      nextBytes -= existing.size
    } else {
      nextEntries += 1
    }
    nextBytes += file.size
    if (nextBytes > WORKSPACE_MAX_BYTES) return fail(413, limitText('size'))
    if (nextEntries > WORKSPACE_MAX_ENTRIES) return fail(413, limitText('entries'))
    targets.push({ file, dest })
  }

  const staged: { temp: string; dest: string }[] = []
  let uploadedBytes = 0
  try {
    for (const target of targets) {
      const buffer = new Uint8Array(await target.file.arrayBuffer())
      if (buffer.byteLength !== target.file.size) {
        removeTemp(staged.map((item) => item.temp))
        return fail(400, `The upload for "${target.file.name}" was incomplete.`)
      }
      if (buffer.byteLength > WORKSPACE_FILE_MAX_BYTES) {
        removeTemp(staged.map((item) => item.temp))
        return fail(
          413,
          `The file "${target.file.name}" is larger than the ${WORKSPACE_FILE_MAX_BYTES / MB} MB file limit.`,
        )
      }
      const temp = resolve(home, `.upload-${crypto.randomUUID()}.tmp`)
      if (!temp.startsWith(home + sep)) throw new Error('Invalid temporary path')
      const fd = openSync(
        temp,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o644,
      )
      staged.push({ temp, dest: target.dest })
      try {
        let written = 0
        while (written < buffer.byteLength) {
          const count = writeSync(fd, buffer, written, buffer.byteLength - written)
          if (count <= 0) throw new Error('Short write')
          written += count
        }
      } finally {
        closeSync(fd)
      }
      uploadedBytes += buffer.byteLength
    }
    for (const item of staged) renameSync(item.temp, item.dest)
  } catch {
    removeTemp(staged.map((item) => item.temp))
    return fail(500, 'Could not store the uploaded files. Please try again.')
  }

  return { ok: true, files: targets.map((item) => item.file.name), bytes: uploadedBytes }
}
