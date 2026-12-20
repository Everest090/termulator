import type { SessionManager } from './session'
import {
  clearHomeDir,
  deleteWorkspace,
  isWorkspaceId,
  resetSavedWorkspace,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'

export const UPLOAD_IN_PROGRESS = {
  status: 409,
  body: { error: 'An upload is in progress for this workspace. Wait for it to finish.' },
} as const

type WorkspaceActionResponse = {
  status: number
  body: Record<string, unknown>
}

type WorkspaceLockRunner = <T>(
  workspaceId: string,
  task: () => T | Promise<T>,
) => Promise<T>

type WorkspaceSessions = Pick<SessionManager, 'getWorkspaceActivity'>

type WorkspaceActionOptions = {
  sessions: WorkspaceSessions
  isUploadInProgress: () => boolean
  lock?: WorkspaceLockRunner
}

type WorkspaceActivity = ReturnType<WorkspaceSessions['getWorkspaceActivity']>

function uploadBusyResponse(): WorkspaceActionResponse {
  return { status: UPLOAD_IN_PROGRESS.status, body: UPLOAD_IN_PROGRESS.body }
}

async function runWorkspaceAction(
  workspaceId: string,
  options: WorkspaceActionOptions,
  action: {
    errorMessage: string
    conflict: (activity: WorkspaceActivity) => WorkspaceActionResponse | null
    run: (activity: WorkspaceActivity) => Promise<WorkspaceActionResponse>
  },
): Promise<WorkspaceActionResponse> {
  if (options.isUploadInProgress()) return uploadBusyResponse()
  const lock: WorkspaceLockRunner = options.lock ?? withWorkspaceLock
  try {
    return await lock(workspaceId, async () => {
      if (options.isUploadInProgress()) return uploadBusyResponse()
      const activity = options.sessions.getWorkspaceActivity(workspaceId)
      const conflict = action.conflict(activity)
      if (conflict) return conflict
      return await action.run(activity)
    })
  } catch {
    return { status: 500, body: { error: action.errorMessage } }
  }
}

export async function handleWorkspaceReset(
  workspaceId: string,
  options: WorkspaceActionOptions,
): Promise<WorkspaceActionResponse> {
  return runWorkspaceAction(workspaceId, options, {
    errorMessage: 'Could not reset the workspace. Please try again.',
    conflict: (activity) =>
      activity.starting || activity.ending
        ? {
            status: 409,
            body: { error: 'A session is starting or ending. Wait a moment and try again.' },
          }
        : null,
    run: async (activity) => {
      let clearedLive = false
      for (const live of activity.live) {
        if (live.homeDir) {
          if (!clearHomeDir(live.homeDir)) {
            return {
              status: 409,
              body: { error: 'Could not clear the files in /root. Please try again.' },
            }
          }
          clearedLive = true
        } else if (live.workspace?.clear) {
          if (!(await live.workspace.clear())) {
            return {
              status: 409,
              body: { error: 'Could not clear the files in /root. Please try again.' },
            }
          }
          clearedLive = true
        } else {
          return {
            status: 409,
            body: { error: 'Workspace reset is not available in this sandbox yet.' },
          }
        }
      }
      const reset = await resetSavedWorkspace(workspaceId)
      if (!reset.ok) return { status: 500, body: { error: reset.message } }
      return {
        status: 200,
        body: { ok: true, clearedLive, bytesRemoved: reset.bytesRemoved },
      }
    },
  })
}

export async function handleUserWorkspaceDelete(
  workspaceId: string,
  options: WorkspaceActionOptions,
): Promise<WorkspaceActionResponse> {
  if (!isWorkspaceId(workspaceId)) {
    return { status: 400, body: { error: 'Invalid workspace ID.' } }
  }
  return runWorkspaceAction(workspaceId, options, {
    errorMessage: 'Could not delete the saved workspace. Please try again.',
    conflict: (activity) =>
      activity.starting || activity.ending || activity.live.length > 0
        ? {
            status: 409,
            body: {
              error:
                'End the active session before deleting the saved workspace. Exit the shell or wait for it to end.',
            },
          }
        : null,
    run: async () => {
      const result = await deleteWorkspace(workspaceId)
      if (!result.ok) return { status: 500, body: { error: result.error } }
      return {
        status: 200,
        body: { ok: true, deleted: result.deleted, bytesRemoved: result.bytesRemoved },
      }
    },
  })
}
