import type {
  LimitStopKind,
  PruneRemovalReason,
  SessionEndReason,
  SessionRejectedReason,
  SignInFailureReason,
  WorkspaceDeleteReason,
} from './audit'

const SESSION_END_REASONS: SessionEndReason[] = [
  'exit',
  'stopped',
  'expired',
  'closed',
  'output-limit',
  'limit',
  'shutdown',
]

const SESSION_REJECTED_REASONS: SessionRejectedReason[] = [
  'user-live',
  'ip-live',
  'user-start-rate',
  'ip-start-rate',
  'account-mismatch',
  'ending',
  'starting',
  'not-ready',
  'reconnect-timeout',
  'global-capacity',
  'limit-error',
  'shutdown',
]

const LIMIT_STOP_KINDS: LimitStopKind[] = [
  'process',
  'memory',
  'cpu',
  'disk',
  'output',
  'pending-output',
  'start-timeout',
  'session-time',
]

const PRUNE_REMOVAL_REASONS: PruneRemovalReason[] = [
  'expired',
  'count',
  'bytes',
  'temporary',
  'backup',
]

const WORKSPACE_DELETE_REASONS: WorkspaceDeleteReason[] = ['user', 'operator']

const SIGN_IN_FAILURE_REASONS: SignInFailureReason[] = [
  'wrong-credentials',
  'rate-limited',
  'bad-request',
  'body-too-large',
  'not-configured',
  'oauth-state',
  'oauth-denied',
  'oauth-failed',
  'oauth-unavailable',
  'email-unverified',
  'not-allowed',
]

function zeroCounts<K extends string>(keys: readonly K[]): Record<K, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>
}

export type MetricsGauges = {
  activeSessions?: number
  startingSessions?: number
  maxSessions?: number
}

/** In-memory counters for one server process. Labels stay small and fixed. */
export class Metrics {
  private readonly startedAtMs: number
  private sessionsStarted = 0
  private sessionsEnded = 0
  private readonly sessionsEndedByReason = zeroCounts(SESSION_END_REASONS)
  private sessionsStartFailed = 0
  private sessionsStartRejected = 0
  private readonly sessionsStartRejectedByReason = zeroCounts(SESSION_REJECTED_REASONS)
  private limitStops = 0
  private readonly limitStopsByKind = zeroCounts(LIMIT_STOP_KINDS)
  private pruneRemovals = 0
  private pruneBytesRemoved = 0
  private readonly pruneRemovalsByReason = zeroCounts(PRUNE_REMOVAL_REASONS)
  private workspaceResets = 0
  private workspaceResetBytes = 0
  private workspaceDeletes = 0
  private workspaceDeleteBytes = 0
  private readonly workspaceDeletesByReason = zeroCounts(WORKSPACE_DELETE_REASONS)
  private signInFailures = 0
  private readonly signInFailuresByReason = zeroCounts(SIGN_IN_FAILURE_REASONS)
  private cgroupRemovalFailures = 0

  constructor(private readonly now: () => number = () => Date.now()) {
    this.startedAtMs = this.now()
  }

  recordSessionStarted(): void {
    this.sessionsStarted += 1
  }

  recordSessionEnded(reason: SessionEndReason): void {
    this.sessionsEnded += 1
    this.sessionsEndedByReason[reason] += 1
  }

  recordSessionStartFailed(): void {
    this.sessionsStartFailed += 1
  }

  recordSessionStartRejected(reason: SessionRejectedReason): void {
    this.sessionsStartRejected += 1
    this.sessionsStartRejectedByReason[reason] += 1
  }

  recordLimitStop(kind: LimitStopKind): void {
    this.limitStops += 1
    this.limitStopsByKind[kind] += 1
  }

  recordPruneRemoval(reason: PruneRemovalReason, bytes = 0): void {
    this.pruneRemovals += 1
    this.pruneRemovalsByReason[reason] += 1
    if (Number.isFinite(bytes) && bytes > 0) this.pruneBytesRemoved += bytes
  }

  recordWorkspaceReset(bytes = 0): void {
    this.workspaceResets += 1
    if (Number.isFinite(bytes) && bytes > 0) this.workspaceResetBytes += bytes
  }

  recordWorkspaceDeleted(reason: WorkspaceDeleteReason, bytes = 0): void {
    this.workspaceDeletes += 1
    this.workspaceDeletesByReason[reason] += 1
    if (Number.isFinite(bytes) && bytes > 0) this.workspaceDeleteBytes += bytes
  }

  recordSignInFailure(reason: SignInFailureReason): void {
    this.signInFailures += 1
    this.signInFailuresByReason[reason] += 1
  }

  recordCgroupRemovalFailure(): void {
    this.cgroupRemovalFailures += 1
  }

  snapshot(gauges: MetricsGauges = {}) {
    return {
      startedAt: new Date(this.startedAtMs).toISOString(),
      uptimeSeconds: Math.max(0, (this.now() - this.startedAtMs) / 1000),
      sessions: {
        active: gauges.activeSessions ?? 0,
        starting: gauges.startingSessions ?? 0,
        max: gauges.maxSessions ?? null,
        started: this.sessionsStarted,
        ended: this.sessionsEnded,
        endedByReason: { ...this.sessionsEndedByReason },
        startFailed: this.sessionsStartFailed,
        startRejected: this.sessionsStartRejected,
        startRejectedByReason: { ...this.sessionsStartRejectedByReason },
      },
      limitStops: {
        total: this.limitStops,
        byKind: { ...this.limitStopsByKind },
      },
      pruneRemovals: {
        total: this.pruneRemovals,
        bytesRemoved: this.pruneBytesRemoved,
        byReason: { ...this.pruneRemovalsByReason },
      },
      workspaceChanges: {
        resets: this.workspaceResets,
        bytesReset: this.workspaceResetBytes,
        deletes: this.workspaceDeletes,
        bytesDeleted: this.workspaceDeleteBytes,
        deletesByReason: { ...this.workspaceDeletesByReason },
      },
      signInFailures: {
        total: this.signInFailures,
        byReason: { ...this.signInFailuresByReason },
      },
      cgroupRemovalFailures: this.cgroupRemovalFailures,
    }
  }
}

export const operatorMetrics = new Metrics()
