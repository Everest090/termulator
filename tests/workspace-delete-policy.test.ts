import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deleteSavedWorkspaceWithPolicy } from '../src/server/workspace-actions'

const WID = '11111111-1111-4111-a111-111111111111'
const originalWorkspacesDir = process.env.TERMINAL_WORKSPACES_DIR
const tempDirs: string[] = []

afterEach(() => {
  if (originalWorkspacesDir === undefined) delete process.env.TERMINAL_WORKSPACES_DIR
  else process.env.TERMINAL_WORKSPACES_DIR = originalWorkspacesDir
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ct-policy-'))
  tempDirs.push(dir)
  return dir
}

type PolicySessions = Parameters<typeof deleteSavedWorkspaceWithPolicy>[0]

function fakeSessions(
  activity: { live?: unknown[]; starting?: boolean; ending?: boolean },
  end: () => Promise<number> = async () => 1,
) {
  let endCalls = 0
  const sessions: PolicySessions = {
    getWorkspaceActivity: () =>
      ({
        live: [],
        starting: false,
        ending: false,
        ...activity,
      }) as ReturnType<PolicySessions['getWorkspaceActivity']>,
    endWorkspaceSessions: async () => {
      endCalls += 1
      return await end()
    },
  }
  return { sessions, endCalls: () => endCalls }
}

test('workspace delete policy rejects an invalid workspace ID', async () => {
  const { sessions, endCalls } = fakeSessions({})
  const result = await deleteSavedWorkspaceWithPolicy(sessions, '../bad', {
    reason: 'operator',
    force: false,
    conflictMessage: 'conflict',
    sessionMessage: 'stopped',
  })
  expect(result).toEqual({ ok: false, status: 400, error: 'Invalid workspace ID.' })
  expect(endCalls()).toBe(0)
})

test('workspace delete policy refuses an active session without force', async () => {
  const { sessions, endCalls } = fakeSessions({ live: ['session'] })
  const result = await deleteSavedWorkspaceWithPolicy(sessions, WID, {
    reason: 'operator',
    force: false,
    conflictMessage: 'This workspace has an active session.',
    sessionMessage: 'stopped',
  })
  expect(result).toEqual({
    ok: false,
    status: 409,
    error: 'This workspace has an active session.',
  })
  expect(endCalls()).toBe(0)
})

test('workspace delete policy returns 503 when ending sessions fails', async () => {
  const { sessions, endCalls } = fakeSessions({ live: ['session'] }, async () => {
    throw new Error('end failed')
  })
  const result = await deleteSavedWorkspaceWithPolicy(sessions, WID, {
    reason: 'operator',
    force: true,
    conflictMessage: 'conflict',
    sessionMessage: 'stopped',
  })
  expect(result).toEqual({
    ok: false,
    status: 503,
    error: 'Could not end the active session. Try again in a moment.',
  })
  expect(endCalls()).toBe(1)
})

test('workspace delete policy gives up after five busy attempts', async () => {
  const { sessions, endCalls } = fakeSessions({ live: ['session'] }, async () => 0)
  const result = await deleteSavedWorkspaceWithPolicy(sessions, WID, {
    reason: 'operator',
    force: true,
    conflictMessage: 'conflict',
    sessionMessage: 'stopped',
  })
  expect(result).toEqual({
    ok: false,
    status: 409,
    error: 'The workspace is busy. Try again in a moment.',
  })
  expect(endCalls()).toBe(5)
})

test('workspace delete policy returns 500 when the workspace store cannot be locked', async () => {
  const dir = makeTempDir()
  const blocker = join(dir, 'not-a-folder')
  writeFileSync(blocker, 'blocked\n')
  process.env.TERMINAL_WORKSPACES_DIR = blocker
  const { sessions, endCalls } = fakeSessions({})
  const result = await deleteSavedWorkspaceWithPolicy(sessions, WID, {
    reason: 'user',
    force: false,
    conflictMessage: 'conflict',
    sessionMessage: '',
  })
  expect(result).toEqual({
    ok: false,
    status: 500,
    error: 'Could not delete the saved workspace. Please try again.',
  })
  expect(endCalls()).toBe(0)
})

test('workspace delete policy rechecks uploads under the lock', async () => {
  process.env.TERMINAL_WORKSPACES_DIR = makeTempDir()
  const { sessions, endCalls } = fakeSessions({})
  const result = await deleteSavedWorkspaceWithPolicy(sessions, WID, {
    reason: 'user',
    force: false,
    conflictMessage: 'conflict',
    sessionMessage: '',
    isUploadInProgress: () => true,
  })
  expect(result).toEqual({
    ok: false,
    status: 409,
    error: 'An upload is in progress for this workspace. Wait for it to finish.',
  })
  expect(endCalls()).toBe(0)
})
