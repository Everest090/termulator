import {
  chmodSync,
  closeSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkspaceZipFromReader, type ZipResult } from './archive'
import type {
  ManagedSandbox,
  ManagedSandboxEntry,
} from './e2b-runtime'
import { PinnedDir, readFdLimited } from './pinned-dir'
import { removeTree } from './remove-tree'
import type { ContainerWorkspace } from './runtime'
import { saveUploadsToTarget, type UploadResult, type UploadTarget } from './upload'
import {
  savedWorkspaceRoot,
  saveWorkspace,
  WORKSPACE_FILE_MAX_BYTES,
  WORKSPACE_MAX_BYTES,
  WORKSPACE_MAX_ENTRIES,
  WORKSPACE_SAVE_FAILED,
  workspaceLimitMessage,
  type LimitReason,
  type SaveResult,
  type WorkspaceUsage,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'

const ROOT = '/root'
const OWNER = { user: 'root' }
const MAX_RESTORE_COMMAND_CHARS = 32 * 1024
const MAX_RESTORE_COMMAND_LINES = 100

type EntryKind = 'file' | 'dir' | 'symlink' | 'other'

class LimitError extends Error {
  constructor(readonly reason: LimitReason) {
    super(reason)
  }
}

function validateEntryName(name: string): void {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) {
    throw new Error('Invalid sandbox entry name')
  }
}

function abortError(): Error {
  const error = new Error('Sandbox start aborted')
  error.name = 'AbortError'
  return error
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError()
}

function waitForAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

function entryKind(entry: ManagedSandboxEntry): EntryKind {
  if (entry.type === 'file') return 'file'
  if (entry.type === 'dir' || (entry.type as string) === 'directory') return 'dir'
  if (entry.type === 'symlink' || (entry.type as string) === 'link') return 'symlink'
  if (entry.symlinkTarget !== undefined) return 'symlink'
  return 'other'
}

function entrySize(entry: ManagedSandboxEntry): number {
  return typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0
    ? entry.size
    : 0
}

function entryMode(entry: ManagedSandboxEntry, fallback: number): number {
  return typeof entry.mode === 'number' && Number.isFinite(entry.mode)
    ? entry.mode & 0o777
    : fallback
}

function remotePath(dir: string, name: string): string {
  return `${dir}/${name}`
}

async function listDirectory(
  sandbox: ManagedSandbox,
  path: string,
  signal?: AbortSignal,
): Promise<ManagedSandboxEntry[]> {
  if (!sandbox.files) throw new Error('Sandbox file access is not available')
  checkAborted(signal)
  const entries = await waitForAbort(sandbox.files.list(path, OWNER), signal)
  if (!Array.isArray(entries)) throw new Error('Bad sandbox directory listing')
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') throw new Error('Bad sandbox entry')
    validateEntryName(entry.name)
  }
  return entries
}

async function rootIsDirectory(
  sandbox: ManagedSandbox,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!sandbox.files) return false
  try {
    checkAborted(signal)
    if (sandbox.files.getInfo) {
      const info = await waitForAbort(sandbox.files.getInfo(ROOT, OWNER), signal)
      if (info.type !== undefined || info.symlinkTarget !== undefined) {
        return entryKind(info) === 'dir'
      }
    }
    await waitForAbort(sandbox.files.list(ROOT, OWNER), signal)
    return true
  } catch {
    if (signal?.aborted) throw abortError()
    return false
  }
}

export async function readRemoteFile(
  sandbox: ManagedSandbox,
  path: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (!sandbox.files) throw new Error('Sandbox file access is not available')
  checkAborted(signal)
  const raw = await waitForAbort(
    sandbox.files.read(path, { format: 'bytes', ...OWNER }),
    signal,
  )
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (typeof raw === 'string') return new TextEncoder().encode(raw)
  throw new Error('Bad sandbox file read')
}

async function readSymlinkTarget(
  sandbox: ManagedSandbox,
  entry: ManagedSandboxEntry,
  path: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (typeof entry.symlinkTarget === 'string') return entry.symlinkTarget
  if (!sandbox.commands) return null
  checkAborted(signal)
  const result = await waitForAbort(
    sandbox.commands.run(`readlink -- ${shellQuote(path)}`, {
      user: 'root',
      cwd: '/',
      shell: ['/bin/sh', '-c'],
    }),
    signal,
  )
  if (result.exitCode === 0 && typeof result.stdout === 'string') {
    return result.stdout.replace(/\n$/, '')
  }
  return null
}

async function measureDir(
  sandbox: ManagedSandbox,
  path: string,
  totals: { bytes: number; entries: number },
): Promise<void> {
  const entries = await listDirectory(sandbox, path)
  for (const entry of entries) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new LimitError('entries')
    const kind = entryKind(entry)
    if (kind === 'dir') {
      await measureDir(sandbox, remotePath(path, entry.name), totals)
    } else if (kind === 'file') {
      const size = entrySize(entry)
      if (size > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      totals.bytes += size
      if (totals.bytes > WORKSPACE_MAX_BYTES) throw new LimitError('size')
    }
  }
}

/** Checks the live managed /root with the same limits as the local path. */
export async function measureSandboxHome(
  sandbox: ManagedSandbox,
): Promise<
  | { ok: true; bytes: number; entries: number }
  | { ok: false; reason: LimitReason | 'error' }
> {
  if (!(await rootIsDirectory(sandbox))) return { ok: false, reason: 'error' }
  const totals = { bytes: 0, entries: 0 }
  try {
    await measureDir(sandbox, ROOT, totals)
    return { ok: true, ...totals }
  } catch (error) {
    if (error instanceof LimitError) return { ok: false, reason: error.reason }
    return { ok: false, reason: 'error' }
  }
}

async function scanUsageDir(
  sandbox: ManagedSandbox,
  path: string,
  usage: WorkspaceUsage,
): Promise<void> {
  const entries = await listDirectory(sandbox, path)
  for (const entry of entries) {
    if (usage.overBytes || usage.overEntries) return
    usage.entries += 1
    if (usage.entries > WORKSPACE_MAX_ENTRIES) {
      usage.overEntries = true
      return
    }
    const kind = entryKind(entry)
    if (kind === 'dir') {
      await scanUsageDir(sandbox, remotePath(path, entry.name), usage)
    } else if (kind === 'file') {
      const size = entrySize(entry)
      if (size > WORKSPACE_FILE_MAX_BYTES) usage.overFileSize = true
      usage.bytes += size
      if (size > usage.largestFileBytes) usage.largestFileBytes = size
      if (usage.bytes > WORKSPACE_MAX_BYTES) {
        usage.overBytes = true
        return
      }
    }
  }
}

export async function measureSandboxUsage(
  sandbox: ManagedSandbox,
): Promise<WorkspaceUsage | null> {
  if (!(await rootIsDirectory(sandbox))) return null
  const usage: WorkspaceUsage = {
    bytes: 0,
    entries: 0,
    largestFileBytes: 0,
    overBytes: false,
    overEntries: false,
    overFileSize: false,
  }
  try {
    await scanUsageDir(sandbox, ROOT, usage)
    return usage
  } catch {
    return null
  }
}

export async function uploadSandboxWorkspace(
  sandbox: ManagedSandbox,
  req: Request,
): Promise<UploadResult> {
  let rootEntries: Promise<ManagedSandboxEntry[]> | null = null
  const target: UploadTarget = {
    async open() {
      rootEntries = null
      return rootIsDirectory(sandbox)
    },
    close() {},
    async measure() {
      return measureSandboxHome(sandbox)
    },
    async lstat(name) {
      rootEntries ??= listDirectory(sandbox, ROOT)
      const entries = await rootEntries
      const entry = entries.find((item) => item.name === name)
      if (!entry) return null
      return { kind: entryKind(entry), size: entrySize(entry) }
    },
    async writeTemp(temp, data) {
      if (!sandbox.files) throw new Error('Sandbox file access is not available')
      await sandbox.files.write(remotePath(ROOT, temp), data, OWNER)
    },
    async renameTemp(temp, dest) {
      if (!sandbox.files) throw new Error('Sandbox file access is not available')
      await sandbox.files.rename(
        remotePath(ROOT, temp),
        remotePath(ROOT, dest),
        OWNER,
      )
    },
    async removeTemp(temp) {
      try {
        await sandbox.files?.remove(remotePath(ROOT, temp), OWNER)
      } catch {}
    },
  }
  try {
    return await saveUploadsToTarget(req, target)
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'Could not check the files in /root. Please try again.',
    }
  }
}

export async function zipSandboxWorkspace(sandbox: ManagedSandbox): Promise<ZipResult> {
  return buildWorkspaceZipFromReader({
    readRoot: () => rootIsDirectory(sandbox),
    listDir: async (path) => {
      const entries = await listDirectory(sandbox, path)
      return entries.map((entry) => {
        const kind = entryKind(entry)
        return {
          name: entry.name,
          kind,
          size: entrySize(entry),
          mode: entryMode(entry, kind === 'dir' ? 0o755 : 0o644),
        }
      })
    },
    readFile: (path) => readRemoteFile(sandbox, path),
  })
}

async function pullDir(
  sandbox: ManagedSandbox,
  remoteDir: string,
  localDir: string,
  totals: { bytes: number; entries: number },
  signal?: AbortSignal,
): Promise<void> {
  const entries = await listDirectory(sandbox, remoteDir, signal)
  for (const entry of entries) {
    totals.entries += 1
    if (totals.entries > WORKSPACE_MAX_ENTRIES) throw new LimitError('entries')
    const kind = entryKind(entry)
    const localPath = join(localDir, entry.name)
    const remoteChild = remotePath(remoteDir, entry.name)
    if (kind === 'dir') {
      mkdirSync(localPath, { recursive: true })
      await pullDir(sandbox, remoteChild, localPath, totals, signal)
      try {
        chmodSync(localPath, entryMode(entry, 0o755))
      } catch {}
    } else if (kind === 'symlink') {
      const target = await readSymlinkTarget(sandbox, entry, remoteChild, signal)
      if (target !== null) symlinkSync(target, localPath)
    } else if (kind === 'file') {
      if (entrySize(entry) > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      const data = await readRemoteFile(sandbox, remoteChild, signal)
      if (data.byteLength > WORKSPACE_FILE_MAX_BYTES) throw new LimitError('file-size')
      totals.bytes += data.byteLength
      if (totals.bytes > WORKSPACE_MAX_BYTES) throw new LimitError('size')
      writeFileSync(localPath, data, { flag: 'wx', mode: 0o600 })
      try {
        chmodSync(localPath, entryMode(entry, 0o644))
      } catch {}
    }
  }
}

/**
 * Copies the live managed /root into the local workspace store. The same
 * snapshot, limit, atomic swap and prune code runs as for the local runtime.
 */
export async function saveSandboxWorkspace(
  sandbox: ManagedSandbox,
  workspaceId: string,
  workspacesDir?: string,
  signal?: AbortSignal,
): Promise<SaveResult> {
  let tempDir: string | null = null
  try {
    if (!(await rootIsDirectory(sandbox, signal))) {
      return { ok: false, message: WORKSPACE_SAVE_FAILED }
    }
    tempDir = mkdtempSync(join(tmpdir(), 'coding-terminal-managed-'))
    const instanceRoot = join(tempDir, 'rootfs')
    mkdirSync(join(instanceRoot, 'root'), { recursive: true })
    const totals = { bytes: 0, entries: 0 }
    await pullDir(sandbox, ROOT, join(instanceRoot, 'root'), totals, signal)
    return saveWorkspace(workspaceId, instanceRoot, workspacesDir)
  } catch (error) {
    if (error instanceof LimitError) {
      return { ok: false, message: workspaceLimitMessage(error.reason) }
    }
    return { ok: false, message: WORKSPACE_SAVE_FAILED }
  } finally {
    if (tempDir) {
      try {
        removeTree(tempDir)
      } catch {}
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

async function clearRemoteDir(
  sandbox: ManagedSandbox,
  path: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!sandbox.files) throw new Error('Sandbox file access is not available')
  checkAborted(signal)
  const entries = await listDirectory(sandbox, path, signal)
  for (const entry of entries) {
    checkAborted(signal)
    const child = remotePath(path, entry.name)
    if (entryKind(entry) === 'dir') {
      await clearRemoteDir(sandbox, child, signal)
    }
    checkAborted(signal)
    await waitForAbort(sandbox.files.remove(child, OWNER), signal)
  }
}

function addModeCommand(
  commands: string[],
  path: string,
  mode: number,
  defaultMode: number,
): void {
  if (mode === defaultMode) return
  commands.push(`chmod ${mode.toString(8)} ${shellQuote(path)}`)
}

async function copyLocalDir(
  sandbox: ManagedSandbox,
  pinned: PinnedDir,
  remoteDir: string,
  commands: string[],
  signal?: AbortSignal,
): Promise<void> {
  if (!sandbox.files) throw new Error('Sandbox file access is not available')
  for (const entry of pinned.listEntries()) {
    checkAborted(signal)
    if (entry.name === null) {
      throw new Error('Saved workspace has a file name that is not valid UTF-8')
    }
    const name = entry.name
    validateEntryName(name)
    const stat = pinned.lstat(name)
    const remoteChild = remotePath(remoteDir, name)
    if (stat.isDirectory()) {
      await waitForAbort(sandbox.files.makeDir(remoteChild, OWNER), signal)
      const child = pinned.openChildDir(name)
      try {
        await copyLocalDir(sandbox, child, remoteChild, commands, signal)
      } finally {
        child.close()
      }
      addModeCommand(commands, remoteChild, stat.mode & 0o777, 0o755)
    } else if (stat.isSymbolicLink()) {
      commands.push(`ln -s -- ${shellQuote(pinned.readlink(name))} ${shellQuote(remoteChild)}`)
    } else if (stat.isFile()) {
      if (stat.size > WORKSPACE_FILE_MAX_BYTES) {
        throw new Error('Saved workspace file is too large')
      }
      const opened = pinned.openRegularFile(name)
      if (!opened) continue
      try {
        const data = readFdLimited(opened.fd, WORKSPACE_FILE_MAX_BYTES)
        if (!data) throw new Error('Saved workspace file is too large')
        checkAborted(signal)
        await waitForAbort(sandbox.files.write(remoteChild, data, OWNER), signal)
        addModeCommand(commands, remoteChild, opened.stat.mode & 0o777, 0o644)
      } finally {
        closeSync(opened.fd)
      }
    }
  }
}

async function runRemoteCommands(
  sandbox: ManagedSandbox,
  commands: string[],
  signal?: AbortSignal,
): Promise<void> {
  const api = sandbox.commands
  if (!api || commands.length === 0) return
  let chunk: string[] = []
  let chars = 0
  const flush = async () => {
    if (chunk.length === 0) return
    checkAborted(signal)
    const result = await waitForAbort(
      api.run(chunk.join('\n'), {
        user: 'root',
        cwd: '/',
        shell: ['/bin/sh', '-c'],
      }),
      signal,
    )
    if (typeof result.exitCode === 'number' && result.exitCode !== 0) {
      throw new Error('Could not finish restoring sandbox files')
    }
    chunk = []
    chars = 0
  }
  for (const command of commands) {
    checkAborted(signal)
    if (
      chunk.length > 0 &&
      (chunk.length >= MAX_RESTORE_COMMAND_LINES ||
        chars + command.length + 1 > MAX_RESTORE_COMMAND_CHARS)
    ) {
      await flush()
    }
    chunk.push(command)
    chars += command.length + 1
  }
  await flush()
}

/**
 * Replaces the managed sandbox /root with the saved workspace snapshot.
 * Leaves the base template files in place when this workspace has no snapshot.
 */
export async function restoreSandboxWorkspace(
  sandbox: ManagedSandbox,
  workspaceId: string,
  workspacesDir?: string,
  signal?: AbortSignal,
): Promise<void> {
  checkAborted(signal)
  const saved = savedWorkspaceRoot(workspaceId, workspacesDir)
  if (!saved) return
  if (!(await rootIsDirectory(sandbox, signal))) {
    throw new Error('Managed sandbox /root is not available')
  }
  checkAborted(signal)
  await clearRemoteDir(sandbox, ROOT, signal)
  checkAborted(signal)
  const root = PinnedDir.open(saved)
  if (!root) throw new Error('Saved workspace is not available')
  const commands: string[] = []
  try {
    await copyLocalDir(sandbox, root, ROOT, commands, signal)
    checkAborted(signal)
    await runRemoteCommands(sandbox, commands, signal)
  } finally {
    root.close()
  }
}

export function createManagedWorkspace(
  sandbox: ManagedSandbox,
  workspaceId?: string,
  workspacesDir?: string,
): ContainerWorkspace {
  const run = <T>(task: () => Promise<T>): Promise<T> =>
    workspaceId ? withWorkspaceLock(workspaceId, task, workspacesDir) : task()
  return {
    upload: (req) => run(() => uploadSandboxWorkspace(sandbox, req)),
    zip: () => run(() => zipSandboxWorkspace(sandbox)),
    usage: () => run(() => measureSandboxUsage(sandbox)),
    clear: () =>
      run(async () => {
        try {
          if (!(await rootIsDirectory(sandbox))) return false
          await clearRemoteDir(sandbox, ROOT)
          return true
        } catch {
          return false
        }
      }),
  }
}
