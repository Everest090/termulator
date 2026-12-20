import { workspaceIdForEmail } from './auth'
import type { WorkspaceDeleteReason } from './audit'
import { tokensMatch } from './crypto'
import { normalizeEmail } from './email'
import type { SessionManager } from './session'
import { readBodyLimited } from './upload'
import {
  clearHomeDir,
  deleteWorkspace,
  isWorkspaceId,
  resetSavedWorkspace,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'

export type WorkspaceDeleteOutcome =
  | { ok: true; deleted: boolean; bytesRemoved: number; sessionsEnded: number }
  | { ok: false; status: number; error: string }

export const UPLOAD_IN_PROGRESS = {
  status: 409,
  error: 'An upload is in progress for this workspace. Wait for it to finish.',
} as const

export function uploadInProgressBody(): { error: string } {
  return { error: UPLOAD_IN_PROGRESS.error }
}

export type WorkspaceActionResponse = {
  status: number
  body: Record<string, unknown>
}

export type WorkspaceLockRunner = <T>(
  workspaceId: string,
  task: () => T | Promise<T>,
) => Promise<T>

type WorkspaceDeleteSessions = Pick<
  SessionManager,
  'getWorkspaceActivity' | 'endWorkspaceSessions'
>

type WorkspaceResetSessions = Pick<SessionManager, 'getWorkspaceActivity'>

function deleteFailed(): WorkspaceDeleteOutcome {
  return {
    ok: false,
    status: 500,
    error: 'Could not delete the saved workspace. Please try again.',
  }
}

export async function deleteSavedWorkspaceWithPolicy(
  sessions: WorkspaceDeleteSessions,
  workspaceId: string,
  options: {
    reason: WorkspaceDeleteReason
    force: boolean
    conflictMessage: string
    sessionMessage: string
    isUploadInProgress?: () => boolean
    lock?: WorkspaceLockRunner
  },
): Promise<WorkspaceDeleteOutcome> {
  if (!isWorkspaceId(workspaceId)) {
    return { ok: false, status: 400, error: 'Invalid workspace ID.' }
  }
  const lock: WorkspaceLockRunner = options.lock ?? withWorkspaceLock
  let sessionsEnded = 0
  for (let attempt = 0; attempt < 5; attempt++) {
    const activity = sessions.getWorkspaceActivity(workspaceId)
    const active = activity.starting || activity.ending || activity.live.length > 0
    if (active) {
      if (!options.force) {
        return { ok: false, status: 409, error: options.conflictMessage }
      }
      try {
        sessionsEnded += await sessions.endWorkspaceSessions(
          workspaceId,
          options.sessionMessage,
          { omitSavedNote: true },
        )
      } catch {
        return {
          ok: false,
          status: 503,
          error: 'Could not end the active session. Try again in a moment.',
        }
      }
      continue
    }
    let busy = false
    let uploadBusy = false
    let result: Awaited<ReturnType<typeof deleteWorkspace>> | null = null
    try {
      result = await lock(workspaceId, async () => {
        if (options.isUploadInProgress?.()) {
          uploadBusy = true
          return null
        }
        const inside = sessions.getWorkspaceActivity(workspaceId)
        if (inside.starting || inside.ending || inside.live.length > 0) {
          busy = true
          return null
        }
        return await deleteWorkspace(workspaceId, undefined, { reason: options.reason })
      })
    } catch {
      return deleteFailed()
    }
    if (uploadBusy) {
      return { ok: false, status: UPLOAD_IN_PROGRESS.status, error: UPLOAD_IN_PROGRESS.error }
    }
    if (busy) continue
    if (!result) return deleteFailed()
    if (!result.ok) return { ok: false, status: 500, error: result.error }
    return {
      ok: true,
      deleted: result.deleted,
      bytesRemoved: result.bytesRemoved,
      sessionsEnded,
    }
  }
  return { ok: false, status: 409, error: 'The workspace is busy. Try again in a moment.' }
}

export type WorkspaceResetOptions = {
  sessions: WorkspaceResetSessions
  isUploadInProgress: () => boolean
  lock?: WorkspaceLockRunner
  clearHome?: (homeDir: string) => boolean
  resetWorkspace?: typeof resetSavedWorkspace
}

export async function handleWorkspaceReset(
  workspaceId: string,
  options: WorkspaceResetOptions,
): Promise<WorkspaceActionResponse> {
  if (options.isUploadInProgress()) {
    return { status: UPLOAD_IN_PROGRESS.status, body: uploadInProgressBody() }
  }
  const lock: WorkspaceLockRunner = options.lock ?? withWorkspaceLock
  const clearHome = options.clearHome ?? clearHomeDir
  const resetWorkspace = options.resetWorkspace ?? resetSavedWorkspace
  let result: WorkspaceActionResponse | null = null
  await lock(workspaceId, async () => {
    if (options.isUploadInProgress()) {
      result = { status: UPLOAD_IN_PROGRESS.status, body: uploadInProgressBody() }
      return
    }
    const activity = options.sessions.getWorkspaceActivity(workspaceId)
    if (activity.starting || activity.ending) {
      result = {
        status: 409,
        body: { error: 'A session is starting or ending. Wait a moment and try again.' },
      }
      return
    }
    let clearedLive = false
    for (const live of activity.live) {
      if (live.homeDir) {
        if (!clearHome(live.homeDir)) {
          result = {
            status: 409,
            body: { error: 'Could not clear the files in /root. Please try again.' },
          }
          return
        }
        clearedLive = true
      } else if (live.workspace?.clear) {
        if (!(await live.workspace.clear())) {
          result = {
            status: 409,
            body: { error: 'Could not clear the files in /root. Please try again.' },
          }
          return
        }
        clearedLive = true
      } else {
        result = {
          status: 409,
          body: { error: 'Workspace reset is not available in this sandbox yet.' },
        }
        return
      }
    }
    const reset = await resetWorkspace(workspaceId)
    if (!reset.ok) {
      result = { status: 500, body: { error: reset.message } }
      return
    }
    result = {
      status: 200,
      body: { ok: true, clearedLive, bytesRemoved: reset.bytesRemoved },
    }
  })
  return result ?? { status: 500, body: { error: 'Could not reset the workspace. Please try again.' } }
}

export type WorkspaceUserDeleteOptions = {
  sessions: WorkspaceDeleteSessions
  isUploadInProgress: () => boolean
  lock?: WorkspaceLockRunner
}

export async function handleUserWorkspaceDelete(
  workspaceId: string,
  options: WorkspaceUserDeleteOptions,
): Promise<WorkspaceActionResponse> {
  if (options.isUploadInProgress()) {
    return { status: UPLOAD_IN_PROGRESS.status, body: uploadInProgressBody() }
  }
  const outcome = await deleteSavedWorkspaceWithPolicy(options.sessions, workspaceId, {
    reason: 'user',
    force: false,
    conflictMessage:
      'End the active session before deleting the saved workspace. Exit the shell or wait for it to end.',
    sessionMessage: '',
    isUploadInProgress: options.isUploadInProgress,
    lock: options.lock,
  })
  if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } }
  return {
    status: 200,
    body: { ok: true, deleted: outcome.deleted, bytesRemoved: outcome.bytesRemoved },
  }
}

export type OperatorWorkspaceDeleteTarget = { workspaceId: string; force: boolean }

export function parseOperatorWorkspaceDelete(
  body: Record<string, unknown>,
):
  | { ok: true; value: OperatorWorkspaceDeleteTarget }
  | { ok: false; status: number; error: string } {
  const workspaceIdInput = typeof body.workspaceId === 'string' ? body.workspaceId.trim() : ''
  const emailInput = typeof body.email === 'string' ? body.email.trim() : ''
  if ((workspaceIdInput.length > 0) === (emailInput.length > 0)) {
    return { ok: false, status: 400, error: 'Send either workspaceId or email.' }
  }
  let workspaceId: string
  if (workspaceIdInput) {
    if (!isWorkspaceId(workspaceIdInput)) {
      return { ok: false, status: 400, error: 'Invalid workspace ID.' }
    }
    workspaceId = workspaceIdInput
  } else {
    const email = normalizeEmail(emailInput)
    if (!email) return { ok: false, status: 400, error: 'Invalid email address.' }
    workspaceId = workspaceIdForEmail(email)
  }
  if (body.force !== undefined && typeof body.force !== 'boolean') {
    return { ok: false, status: 400, error: 'force must be true or false.' }
  }
  return { ok: true, value: { workspaceId, force: body.force === true } }
}

export type OperatorDeleteResponse = {
  status: number
  body: Record<string, unknown>
  headers?: Record<string, string>
}

export async function handleOperatorWorkspaceDelete(
  req: Request,
  options: { metricsToken: string; sessions: WorkspaceDeleteSessions },
): Promise<OperatorDeleteResponse> {
  if (req.method !== 'POST') {
    return { status: 405, body: { error: 'Method not allowed.' } }
  }
  if (!options.metricsToken) {
    return {
      status: 503,
      body: { error: 'Operator actions are disabled. Set TERMINAL_METRICS_TOKEN on the server.' },
    }
  }
  const authorization = (req.headers.get('authorization') ?? '').trim()
  const match = /^Bearer\s+(.+)$/i.exec(authorization)
  const supplied = match?.[1]?.trim() ?? ''
  if (!match || !tokensMatch(supplied, options.metricsToken)) {
    return {
      status: 401,
      body: { error: 'Not authorized.' },
      headers: { 'WWW-Authenticate': 'Bearer' },
    }
  }
  const mediaType = (req.headers.get('content-type') ?? '')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase()
  if (mediaType !== 'application/json') {
    return { status: 415, body: { error: 'Send JSON with workspaceId or email.' } }
  }
  const bodyBytes = await readBodyLimited(req, 4096)
  if (!bodyBytes) return { status: 413, body: { error: 'Request body is too large.' } }
  let body: Record<string, unknown>
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bodyBytes)) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('bad body')
    }
    body = parsed as Record<string, unknown>
  } catch {
    return { status: 400, body: { error: 'Send JSON with workspaceId or email.' } }
  }
  const target = parseOperatorWorkspaceDelete(body)
  if (!target.ok) return { status: target.status, body: { error: target.error } }
  const outcome = await deleteSavedWorkspaceWithPolicy(
    options.sessions,
    target.value.workspaceId,
    {
      reason: 'operator',
      force: target.value.force,
      conflictMessage: 'This workspace has an active session. End it first or send force: true.',
      sessionMessage: 'An operator deleted this workspace. Start a new session to continue.',
    },
  )
  if (!outcome.ok) return { status: outcome.status, body: { error: outcome.error } }
  return {
    status: 200,
    body: {
      ok: true,
      workspaceId: target.value.workspaceId,
      deleted: outcome.deleted,
      bytesRemoved: outcome.bytesRemoved,
      sessionsEnded: outcome.sessionsEnded,
    },
  }
}
