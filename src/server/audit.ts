import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { SessionLimitReason } from './limits'

export type SessionEndReason =
  | 'exit'
  | 'stopped'
  | 'expired'
  | 'closed'
  | 'output-limit'
  | 'limit'
  | 'shutdown'

export type LimitStopKind =
  | 'process'
  | 'memory'
  | 'cpu'
  | 'disk'
  | 'output'
  | 'pending-output'
  | 'start-timeout'
  | 'session-time'

export type SessionRejectedReason =
  | SessionLimitReason
  | 'account-mismatch'
  | 'ending'
  | 'starting'
  | 'not-ready'
  | 'reconnect-timeout'
  | 'shutdown'

export type PendingCancelReason =
  | 'start-timeout'
  | 'pending-output'
  | 'disconnected'
  | 'stopped'
  | 'shutdown'

export type PruneRemovalReason = 'expired' | 'count' | 'bytes' | 'temporary' | 'backup'

export type WorkspaceDeleteReason = 'user' | 'operator'

export type SignInFailureReason =
  | 'wrong-credentials'
  | 'rate-limited'
  | 'bad-request'
  | 'body-too-large'
  | 'not-configured'
  | 'oauth-state'
  | 'oauth-denied'
  | 'oauth-failed'
  | 'oauth-unavailable'
  | 'email-unverified'
  | 'not-allowed'

export type AuditEvent =
  | {
      event: 'session.started'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
      runtime: string
    }
  | {
      event: 'session.ended'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
      runtime: string
      reason: SessionEndReason
      durationMs: number
      saved: boolean
      exitCode?: number
      limit?: LimitStopKind
    }
  | {
      event: 'session.start_rejected'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
      reason: SessionRejectedReason
    }
  | {
      event: 'session.start_failed'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
    }
  | {
      event: 'session.start_cancelled'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
      reason: PendingCancelReason
      durationMs: number
    }
  | {
      event: 'limit.stopped'
      sessionId: string
      workspaceId: string
      account: string
      ip: string
      limit: LimitStopKind
      phase: 'pending' | 'running'
      durationMs: number
    }
  | {
      event: 'workspace.pruned'
      workspaceId: string | null
      reason: PruneRemovalReason
      bytes?: number
    }
  | {
      event: 'workspace.reset'
      workspaceId: string
      bytes?: number
    }
  | {
      event: 'workspace.deleted'
      workspaceId: string
      reason: WorkspaceDeleteReason
      bytes?: number
    }
  | {
      event: 'sign_in.failed'
      email: string | null
      ip: string
      reason: SignInFailureReason
      retryAfterSeconds?: number
    }

export type AuditSink = (line: string) => void

function defaultSink(line: string): void {
  const target = process.env.TERMINAL_AUDIT_LOG?.trim()
  if (!target || target === '-') {
    process.stdout.write(line)
    return
  }
  try {
    const path = resolve(target)
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, line, { mode: 0o600 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      process.stderr.write(`Could not write the audit log: ${message}\n`)
    } catch {}
  }
}

/**
 * Writes one JSON object per line. By default events go to stdout, or to the
 * file in TERMINAL_AUDIT_LOG when that variable is set. Use "-" for stdout.
 */
export class AuditLog {
  constructor(private readonly sink: AuditSink = defaultSink) {}

  record(event: AuditEvent): void {
    const entry = {
      time: new Date().toISOString(),
      pid: process.pid,
      ...event,
    }
    try {
      this.sink(`${JSON.stringify(entry)}\n`)
    } catch {}
  }
}

export const auditLog = new AuditLog()
