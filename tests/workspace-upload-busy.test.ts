import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  handleUserWorkspaceDelete,
  handleWorkspaceReset,
  UPLOAD_IN_PROGRESS,
  uploadInProgressBody,
} from '../src/server/workspace-actions'

const WID = '11111111-1111-4111-a111-111111111111'
const UPLOAD_BUSY_RESPONSE = {
  status: 409,
  body: { error: 'An upload is in progress for this workspace. Wait for it to finish.' },
}
const originalWorkspacesDir = process.env.TERMINAL_WORKSPACES_DIR
const tempDirs: string[] = []

afterEach(() => {
  if (originalWorkspacesDir === undefined) delete process.env.TERMINAL_WORKSPACES_DIR
  else process.env.TERMINAL_WORKSPACES_DIR = originalWorkspacesDir
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeSavedWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ct-upload-busy-'))
  tempDirs.push(dir)
  process.env.TERMINAL_WORKSPACES_DIR = dir
  const workspaceDir = join(dir, WID)
  mkdirSync(join(workspaceDir, 'root'), { recursive: true })
  writeFileSync(join(workspaceDir, 'root', 'keep.txt'), 'keep me\n')
  writeFileSync(join(workspaceDir, 'size'), '8')
  return workspaceDir
}

function idleSessions() {
  return {
    getWorkspaceActivity: () => ({ live: [], starting: false, ending: false }),
    endWorkspaceSessions: async () => 0,
  }
}

function uploadState(initial: boolean) {
  let inProgress = initial
  return {
    isUploadInProgress: () => inProgress,
    startUpload: () => {
      inProgress = true
    },
  }
}

function expectBusy(result: { status: number; body: Record<string, unknown> }) {
  expect(result).toEqual(UPLOAD_BUSY_RESPONSE)
  expect(result.status).toBe(UPLOAD_IN_PROGRESS.status)
  expect(result.body).toEqual(uploadInProgressBody())
}

test('workspace reset refuses an upload that is already in progress before taking the lock', async () => {
  const savedDir = makeSavedWorkspace()
  const uploads = uploadState(true)
  let lockCalls = 0

  const result = await handleWorkspaceReset(WID, {
    sessions: idleSessions(),
    isUploadInProgress: uploads.isUploadInProgress,
    lock: async (_workspaceId, task) => {
      lockCalls += 1
      return await task()
    },
  })

  expectBusy(result)
  expect(lockCalls).toBe(0)
  expect(readFileSync(join(savedDir, 'root', 'keep.txt'), 'utf8')).toBe('keep me\n')
})

test('workspace reset refuses an upload that starts after the precheck and before the lock-held check', async () => {
  const savedDir = makeSavedWorkspace()
  const uploads = uploadState(false)
  let lockCalls = 0

  const result = await handleWorkspaceReset(WID, {
    sessions: idleSessions(),
    isUploadInProgress: uploads.isUploadInProgress,
    lock: async (_workspaceId, task) => {
      lockCalls += 1
      uploads.startUpload()
      return await task()
    },
  })

  expectBusy(result)
  expect(lockCalls).toBe(1)
  expect(readFileSync(join(savedDir, 'root', 'keep.txt'), 'utf8')).toBe('keep me\n')
})

test('workspace user delete refuses an upload that is already in progress before taking the lock', async () => {
  const savedDir = makeSavedWorkspace()
  const uploads = uploadState(true)
  let lockCalls = 0

  const result = await handleUserWorkspaceDelete(WID, {
    sessions: idleSessions(),
    isUploadInProgress: uploads.isUploadInProgress,
    lock: async (_workspaceId, task) => {
      lockCalls += 1
      return await task()
    },
  })

  expectBusy(result)
  expect(lockCalls).toBe(0)
  expect(readFileSync(join(savedDir, 'root', 'keep.txt'), 'utf8')).toBe('keep me\n')
})

test('workspace user delete refuses an upload that starts after the precheck and before the lock-held check', async () => {
  const savedDir = makeSavedWorkspace()
  const uploads = uploadState(false)
  let lockCalls = 0

  const result = await handleUserWorkspaceDelete(WID, {
    sessions: idleSessions(),
    isUploadInProgress: uploads.isUploadInProgress,
    lock: async (_workspaceId, task) => {
      lockCalls += 1
      uploads.startUpload()
      return await task()
    },
  })

  expectBusy(result)
  expect(lockCalls).toBe(1)
  expect(existsSync(savedDir)).toBe(true)
  expect(readFileSync(join(savedDir, 'root', 'keep.txt'), 'utf8')).toBe('keep me\n')
})
