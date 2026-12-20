import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { handleUserWorkspaceDelete } from '../src/server/workspace-actions'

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

type DeleteOptions = Parameters<typeof handleUserWorkspaceDelete>[1]

function deleteOptions(activity: { live?: unknown[]; starting?: boolean; ending?: boolean }) {
  const sessions = {
    getWorkspaceActivity: () => ({
      live: [],
      starting: false,
      ending: false,
      ...activity,
    }),
  } as unknown as DeleteOptions['sessions']
  return { sessions, isUploadInProgress: () => false }
}

test('workspace delete rejects an invalid workspace ID and active sessions', async () => {
  expect(await handleUserWorkspaceDelete('../bad', deleteOptions({}))).toEqual({
    status: 400,
    body: { error: 'Invalid workspace ID.' },
  })
  for (const activity of [
    { live: ['session'] },
    { starting: true },
    { ending: true },
  ]) {
    expect(await handleUserWorkspaceDelete(WID, deleteOptions(activity))).toEqual({
      status: 409,
      body: {
        error:
          'End the active session before deleting the saved workspace. Exit the shell or wait for it to end.',
      },
    })
  }
})

test('workspace delete refuses an upload in progress', async () => {
  const result = await handleUserWorkspaceDelete(WID, {
    ...deleteOptions({}),
    isUploadInProgress: () => true,
  })
  expect(result).toEqual({
    status: 409,
    body: { error: 'An upload is in progress for this workspace. Wait for it to finish.' },
  })
})

test('workspace delete returns 500 when the workspace store cannot be locked', async () => {
  const dir = makeTempDir()
  const blocker = join(dir, 'not-a-folder')
  writeFileSync(blocker, 'blocked\n')
  process.env.TERMINAL_WORKSPACES_DIR = blocker
  expect(await handleUserWorkspaceDelete(WID, deleteOptions({}))).toEqual({
    status: 500,
    body: { error: 'Could not delete the saved workspace. Please try again.' },
  })
})
