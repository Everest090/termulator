import { RECONNECT_WINDOW_MS } from '../shared/timeouts'
import type { ServerMessage } from '../shared/types'
import {
  auditLog,
  type AuditLog,
  type LimitStopKind,
  type PendingCancelReason,
  type SessionEndReason,
  type SessionRejectedReason,
} from './audit'
import { GLOBAL_CAPACITY_MESSAGE, SessionLimiter, type LimitResult } from './limits'
import { operatorMetrics, type Metrics } from './metrics'
import {
  abortable,
  createContainerRuntime,
  type ContainerRuntime,
  type ContainerSession,
  type ContainerStopResult,
  type ContainerWorkspace,
  type SandboxLimitKind,
} from './runtime'
import { SANDBOX_LIMIT_MESSAGES } from './sandbox-limits'
import { MAX_SESSIONS } from './session-config'
import { SHUTDOWN_TIMEOUT_MS, SESSION_TTL_MS, START_TIMEOUT_MS } from './timeouts'

export { DEFAULT_MAX_SESSIONS, MAX_SESSIONS, parseMaxSessions } from './session-config'
export { SHUTDOWN_TIMEOUT_MS, SESSION_TTL_MS, START_TIMEOUT_MS } from './timeouts'
const DISCONNECTED_CLOSED_MESSAGE = 'Session closed after the browser disconnected.'
const RECONNECT_EXPIRED_MESSAGE =
  'This session closed after the browser disconnected. Reload the page to start a new session.'
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const RECONNECT_OUTPUT_LIMIT_BYTES = 1024 * 1024
const ENCODER = new TextEncoder()
const RECONNECT_OUTPUT_TRUNCATED_MESSAGE = ENCODER.encode(
  '\r\n\x1b[33m[Some output while reconnecting was dropped.]\x1b[0m\r\n',
)
const MAX_INPUT_BYTES = 64 * 1024
const SWEEP_MS = 5_000
const OUTPUT_LIMIT_MESSAGE =
  'This session made too much output and was stopped. Start a new session.'
const START_TIMEOUT_MESSAGE =
  'Starting the sandbox took too long and was stopped. Please try again.'

type EndReason = SessionEndReason

type ClientSocket = {
  send(data: string | Uint8Array): unknown
  close(code?: number, reason?: string): void
}

type WorkspaceAccess = {
  homeDir: string | null
  workspace?: ContainerWorkspace
  upload?: ContainerSession['upload']
}

type Session = {
  id: string
  workspaceId: string
  userKey: string
  ip: string
  startedAt: number
  container: ContainerSession
  expiresAt: number
  /** Time the browser disconnected, or null while a browser is attached. */
  idleSince: number | null
  outputBytes: number
  reconnectOutput: Uint8Array[]
  reconnectOutputBytes: number
  reconnectOutputDropped: boolean
  socket: ClientSocket | null
  finished: boolean
  /** Set once the stop and cleanup work starts. */
  done: Promise<void> | null
  releaseLimit: () => void | Promise<void>
}

type PendingStart = {
  id: string
  ws: ClientSocket
  workspaceId: string
  userKey: string
  ip: string
  startedAt: number
  closed: boolean
  cancelMessage: string | null
  done: Promise<void>
  finish: () => void
  abort: AbortController
  timer: ReturnType<typeof setTimeout> | null
}

export type SessionManagerOptions = {
  startTimeoutMs?: number
  shutdownTimeoutMs?: number
  maxPendingOutputBytes?: number
  maxReconnectOutputBytes?: number
  audit?: AuditLog
  metrics?: Metrics
  now?: () => number
}

export class SessionManager {
  private sessions = new Map<string, Session>()
  private reconnectTimeouts = new Map<string, number>()
  private starting = new Map<string, PendingStart>()
  private cleaning = new Set<string>()
  private pendingCleanup = new Set<Promise<void>>()
  private sweeper: ReturnType<typeof setInterval> | null = null
  private shuttingDown = false
  private shutdownPromise: Promise<void> | null = null
  private _shutdownTimedOut = false
  private readonly startTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly maxPendingOutputBytes: number
  private readonly maxReconnectOutputBytes: number
  private readonly audit: AuditLog
  private readonly metrics: Metrics
  private readonly now: () => number

  constructor(
    private readonly runtime: ContainerRuntime = createContainerRuntime(),
    private readonly limiter = new SessionLimiter(),
    private readonly maxSessions = MAX_SESSIONS,
    options: SessionManagerOptions = {},
  ) {
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS
    this.maxPendingOutputBytes = options.maxPendingOutputBytes ?? MAX_OUTPUT_BYTES
    this.maxReconnectOutputBytes = Math.max(
      1,
      options.maxReconnectOutputBytes ?? RECONNECT_OUTPUT_LIMIT_BYTES,
    )
    this.audit = options.audit ?? auditLog
    this.metrics = options.metrics ?? operatorMetrics
    this.now = options.now ?? (() => Date.now())
  }

  /** True when shutdown returned at its deadline before all cleanup finished. */
  get shutdownTimedOut(): boolean {
    return this._shutdownTimedOut
  }

  count(): number {
    return this.sessions.size
  }

  startingCount(): number {
    return this.starting.size
  }

  /** True when this session stopped because its browser stayed away too long. */
  reconnectTimedOut(id: string): boolean {
    return this.reconnectTimeouts.has(id)
  }

  /** Save workspace files and remove containers left by an earlier server run. */
  reset(): Promise<void> {
    return this.runtime.reset()
  }

  startSweeper(): void {
    if (this.sweeper) return
    this.sweeper = setInterval(() => this.sweep(), SWEEP_MS)
  }

  /** Attach a browser socket to its session, starting a container if needed. */
  async attach(
    id: string,
    workspaceId: string,
    ip: string,
    ws: ClientSocket,
    userKey: string,
  ): Promise<void> {
    if (this.shuttingDown) {
      this.rejectStart(id, workspaceId, userKey, ip, 'shutdown')
      this.sendJson(ws, {
        type: 'error',
        message: 'The server is shutting down. Please try again soon.',
      })
      ws.close(1013, 'Shutdown')
      return
    }
    const existing = this.sessions.get(id)
    if (existing) {
      if (existing.userKey !== userKey) {
        this.rejectStart(id, workspaceId, userKey, ip, 'account-mismatch')
        this.sendJson(ws, {
          type: 'error',
          message: 'This session belongs to another account.',
        })
        ws.close(1013, 'Account mismatch')
        return
      }
      if (existing.finished) {
        this.rejectStart(id, workspaceId, userKey, ip, 'ending')
        this.sendJson(ws, {
          type: 'error',
          message: 'This session is ending. Reload the page to start a new session.',
        })
        ws.close(1013, 'Ending')
        return
      }
      if (this.disconnectedTooLong(existing, this.now())) {
        void this.startEnd(existing, 'closed', DISCONNECTED_CLOSED_MESSAGE)
        this.rejectStart(id, workspaceId, userKey, ip, 'reconnect-timeout')
        this.sendJson(ws, { type: 'error', message: RECONNECT_EXPIRED_MESSAGE })
        ws.close(1013, 'Closed')
        return
      }
      if (existing.socket && existing.socket !== ws) {
        existing.socket.close(4001, 'Replaced by a newer connection')
      }
      existing.socket = ws
      existing.idleSince = null
      this.sendJson(ws, {
        type: 'ready',
        expiresAt: existing.expiresAt,
        sandboxMemoryQuota: existing.container.sandboxMemoryQuota,
        sandboxCpuQuota: existing.container.sandboxCpuQuota,
      })
      this.replayReconnectOutput(existing, ws)
      return
    }

    if (this.reconnectTimedOut(id)) {
      this.rejectStart(id, workspaceId, userKey, ip, 'reconnect-timeout')
      this.sendJson(ws, { type: 'error', message: RECONNECT_EXPIRED_MESSAGE })
      ws.close(1013, 'Closed')
      return
    }

    if (this.starting.has(id) || this.cleaning.has(id)) {
      this.rejectStart(id, workspaceId, userKey, ip, 'starting')
      this.sendJson(ws, {
        type: 'error',
        message: 'This session is already starting. Wait a moment and reload.',
      })
      ws.close(1013, 'Starting')
      return
    }

    if (!this.runtime.ready()) {
      this.rejectStart(id, workspaceId, userKey, ip, 'not-ready')
      this.sendJson(ws, { type: 'error', message: this.runtime.notReadyMessage })
      ws.close(1011, 'Not ready')
      return
    }

    if (this.sessions.size + this.starting.size >= this.maxSessions) {
      this.rejectStart(id, workspaceId, userKey, ip, 'global-capacity')
      this.sendJson(ws, { type: 'error', message: GLOBAL_CAPACITY_MESSAGE })
      ws.close(1013, 'Busy')
      return
    }

    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const pending: PendingStart = {
      id,
      ws,
      workspaceId,
      userKey,
      ip,
      startedAt: this.now(),
      closed: false,
      cancelMessage: null,
      done,
      finish,
      abort: new AbortController(),
      timer: null,
    }
    this.starting.set(id, pending)
    pending.timer = setTimeout(() => {
      void this.cancelPending(pending, START_TIMEOUT_MESSAGE, {
        reason: 'start-timeout',
        limit: 'start-timeout',
      })
    }, this.startTimeoutMs)

    let reservation: LimitResult
    try {
      const pendingReservation = this.limiter.reserve(userKey, ip, this.maxSessions)
      reservation =
        pendingReservation instanceof Promise ? await pendingReservation : pendingReservation
    } catch {
      this.cleaning.delete(id)
      if (pending.closed) {
        this.finishCancelledStart(pending, ws)
        return
      }
      this.finishPending(id, pending)
      this.rejectStart(id, workspaceId, userKey, ip, 'limit-error')
      this.sendJson(ws, {
        type: 'error',
        message: 'Could not check session limits. Please try again.',
      })
      ws.close(1011, 'Limit check failed')
      return
    }
    if (!reservation.ok) {
      this.cleaning.delete(id)
      if (pending.closed) {
        this.finishCancelledStart(pending, ws)
        return
      }
      this.finishPending(id, pending)
      this.rejectStart(id, workspaceId, userKey, ip, reservation.reason)
      this.sendJson(ws, { type: 'error', message: reservation.message })
      ws.close(1013, reservation.reason === 'global-capacity' ? 'Busy' : 'Limit')
      return
    }
    if (pending.closed) {
      this.cleaning.delete(id)
      await reservation.release()
      this.finishCancelledStart(pending, ws)
      return
    }

    const pendingOutput: Uint8Array[] = []
    let pendingOutputBytes = 0
    let session: Session | undefined
    let earlyExit: number | null = null
    let earlyLimit: SandboxLimitKind | null = null

    let container: ContainerSession
    let startTracked = false
    try {
      const startPromise = this.runtime.start({
        sessionId: id,
        workspaceId,
        cols: 100,
        rows: 30,
        timeoutMs: SESSION_TTL_MS,
        signal: pending.abort.signal,
        onData: (data) => {
          if (session) {
            this.onOutput(session, data)
          } else if (!pending.closed) {
            pendingOutputBytes += data.byteLength
            if (pendingOutputBytes > this.maxPendingOutputBytes) {
              pendingOutput.length = 0
              this.cancelPending(pending, OUTPUT_LIMIT_MESSAGE, {
                reason: 'pending-output',
                limit: 'pending-output',
              })
            } else {
              pendingOutput.push(data)
            }
          }
        },
        onExit: (code) => {
          if (session) this.onExit(session, code)
          else earlyExit = code
        },
        onLimit: (kind) => {
          if (session) {
            void this.startEnd(session, 'limit', SANDBOX_LIMIT_MESSAGES[kind], kind)
          } else {
            earlyLimit = kind
          }
        },
      })
      this.trackPendingCleanup(startPromise, pending)
      startTracked = true
      container = await abortable(startPromise, pending.abort.signal)
    } catch {
      if (!startTracked) this.cleaning.delete(id)
      const cancelled = pending.closed
      this.finishPending(id, pending)
      await reservation.release()
      if (pending.cancelMessage !== null) {
        this.sendJson(ws, { type: 'ended', message: pending.cancelMessage })
        try {
          ws.close(1000, 'stopped')
        } catch {}
        return
      }
      if (pending.closed) return
      if (!cancelled) {
        this.audit.record({
          event: 'session.start_failed',
          sessionId: id,
          workspaceId,
          account: userKey,
          ip,
        })
        this.metrics.recordSessionStartFailed()
      }
      this.sendJson(ws, {
        type: 'error',
        message: 'Could not start a sandbox on the server. Please try again.',
      })
      ws.close(1011, 'Start failed')
      return
    }

    if (pending.closed) {
      // Keep the starting entry while the sandbox stops so a quick reconnect
      // cannot start a second container for the same session ID.
      let stopped: ContainerStopResult
      try {
        stopped = await container.stop()
      } catch {
        stopped = { ok: false, message: 'Your files could not be saved.' }
      }
      this.finishPending(id, pending)
      await reservation.release()
      if (pending.cancelMessage !== null) {
        this.sendJson(ws, {
          type: 'ended',
          message: this.endedMessage(pending.cancelMessage, stopped),
        })
        try {
          ws.close(1000, 'stopped')
        } catch {}
      }
      return
    }
    this.finishPending(id, pending)

    const startedAt = this.now()
    const active: Session = {
      id,
      workspaceId,
      userKey,
      ip,
      startedAt,
      container,
      expiresAt: startedAt + SESSION_TTL_MS,
      idleSince: null,
      outputBytes: 0,
      reconnectOutput: [],
      reconnectOutputBytes: 0,
      reconnectOutputDropped: false,
      socket: ws,
      finished: false,
      done: null,
      releaseLimit: reservation.release,
    }
    session = active
    this.sessions.set(id, active)
    this.audit.record({
      event: 'session.started',
      sessionId: id,
      workspaceId,
      account: userKey,
      ip,
      runtime: this.runtime.name,
    })
    this.metrics.recordSessionStarted()
    this.sendJson(ws, {
      type: 'ready',
      expiresAt: active.expiresAt,
      sandboxMemoryQuota: active.container.sandboxMemoryQuota,
      sandboxCpuQuota: active.container.sandboxCpuQuota,
    })
    for (const chunk of pendingOutput.splice(0)) {
      if (active.finished) break
      this.onOutput(active, chunk)
    }
    if (earlyLimit !== null) {
      void this.startEnd(active, 'limit', SANDBOX_LIMIT_MESSAGES[earlyLimit], earlyLimit)
    } else if (earlyExit !== null) {
      this.onExit(active, earlyExit)
    }
  }

  detach(id: string, ws: ClientSocket): void {
    const pending = this.starting.get(id)
    if (pending && pending.ws === ws) {
      this.cancelPending(pending, null, { reason: 'disconnected' })
    }
    const session = this.sessions.get(id)
    if (session && session.socket === ws) {
      session.socket = null
      session.idleSince = this.now()
    }
  }

  handleMessage(id: string, raw: string): void {
    const session = this.sessions.get(id)
    if (!session || session.finished) return
    if (raw.length > MAX_INPUT_BYTES * 2) return

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const message = parsed as Record<string, unknown>

    if (message.type === 'input') {
      const data = message.data
      if (typeof data !== 'string' || data.length === 0) return
      if (Buffer.byteLength(data) > MAX_INPUT_BYTES) return
      try {
        session.container.write(data)
      } catch {}
      return
    }

    if (message.type === 'resize') {
      const cols = Math.trunc(Number(message.cols))
      const rows = Math.trunc(Number(message.rows))
      if (!Number.isFinite(cols) || !Number.isFinite(rows)) return
      try {
        session.container.resize(
          Math.min(400, Math.max(20, cols)),
          Math.min(200, Math.max(5, rows)),
        )
      } catch {}
    }
  }

  /** True when this exact session is live and belongs to the workspace. */
  hasLiveSession(id: string, workspaceId: string): boolean {
    const session = this.sessions.get(id)
    return Boolean(session && !session.finished && session.workspaceId === workspaceId)
  }

  /** Live file access for one session, if the session and workspace match. */
  workspaceForSession(
    id: string,
    workspaceId: string,
  ): WorkspaceAccess | null {
    const session = this.sessions.get(id)
    if (!session || session.finished || session.workspaceId !== workspaceId) return null
    return this.workspaceAccess(session.container)
  }

  /** Live file access for any active session in this workspace. */
  activeWorkspaceForWorkspace(workspaceId: string): WorkspaceAccess | null {
    for (const session of this.sessions.values()) {
      if (!session.finished && session.workspaceId === workspaceId) {
        return this.workspaceAccess(session.container)
      }
    }
    return null
  }

  private workspaceAccess(container: ContainerSession): WorkspaceAccess {
    return {
      homeDir: container.homeDir,
      ...(container.workspace ? { workspace: container.workspace } : {}),
      ...(container.upload ? { upload: container.upload } : {}),
    }
  }

  /** Live, starting and ending sessions for one workspace. */
  getWorkspaceActivity(workspaceId: string): {
    live: WorkspaceAccess[]
    starting: boolean
    ending: boolean
  } {
    const live: WorkspaceAccess[] = []
    let ending = false
    for (const session of this.sessions.values()) {
      if (session.workspaceId !== workspaceId) continue
      if (session.finished) ending = true
      else live.push(this.workspaceAccess(session.container))
    }
    let starting = false
    for (const pending of this.starting.values()) {
      if (pending.workspaceId === workspaceId) {
        starting = true
        break
      }
    }
    return { live, starting, ending }
  }

  /**
   * Stops every live or starting session for one workspace and waits for them.
   * Set omitSavedNote when the caller deletes the saved files right after.
   */
  async endWorkspaceSessions(
    workspaceId: string,
    message: string,
    options: { omitSavedNote?: boolean } = {},
  ): Promise<number> {
    const tasks: Promise<void>[] = []
    let count = 0
    for (const pending of [...this.starting.values()]) {
      if (pending.workspaceId !== workspaceId) continue
      count += 1
      tasks.push(
        pending.closed
          ? pending.done
          : this.cancelPending(pending, message, { reason: 'stopped' }),
      )
    }
    for (const session of [...this.sessions.values()]) {
      if (session.workspaceId !== workspaceId) continue
      count += 1
      tasks.push(this.startEnd(session, 'stopped', message, undefined, options))
    }
    await Promise.all(tasks)
    return count
  }

  /** Stop a session, optionally only when it belongs to this workspace. */
  endSession(
    id: string,
    reason: EndReason,
    message: string,
    workspaceId?: string,
  ): Promise<void> {
    const pending = this.starting.get(id)
    if (pending) {
      if (workspaceId === undefined || pending.workspaceId === workspaceId) {
        this.cancelPending(pending, message, { reason: 'stopped' })
      }
      return Promise.resolve()
    }
    const session = this.sessions.get(id)
    if (!session) return Promise.resolve()
    if (workspaceId !== undefined && session.workspaceId !== workspaceId) {
      return Promise.resolve()
    }
    return this.startEnd(session, reason, message)
  }

  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise
    this.shuttingDown = true
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = null
    }
    const message = 'The server is shutting down. Please try again soon.'
    const cleanup = [...this.pendingCleanup]
    const pending = [...this.starting.values()].map((start) =>
      this.cancelPending(start, message, { reason: 'shutdown' }),
    )
    const work = Promise.all([
      ...[...this.sessions.values()].map((session) =>
        this.startEnd(session, 'shutdown', message),
      ),
      ...pending,
      ...cleanup,
    ])
    this._shutdownTimedOut = false
    this.shutdownPromise = new Promise<void>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (settled) return
        settled = true
        if (timer !== null) clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(() => {
        if (settled) return
        this._shutdownTimedOut = true
        console.error(
          `Shutdown timed out after ${this.shutdownTimeoutMs} ms with session cleanup still running. Some workspace files may not be saved.`,
        )
        finish()
      }, this.shutdownTimeoutMs)
      void work.then(finish, finish)
    })
    return this.shutdownPromise
  }

  private cancelPending(
    pending: PendingStart,
    message: string | null,
    options: { reason: PendingCancelReason; limit?: LimitStopKind } = { reason: 'stopped' },
  ): Promise<void> {
    if (pending.closed) return pending.done
    pending.closed = true
    this.cleaning.add(pending.id)
    if (message !== null) pending.cancelMessage = message
    if (pending.timer !== null) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    pending.abort.abort()
    const durationMs = Math.max(0, this.now() - pending.startedAt)
    if (options.limit) {
      this.recordLimitStop(
        pending.id,
        pending.workspaceId,
        pending.userKey,
        pending.ip,
        options.limit,
        'pending',
        durationMs,
      )
    } else {
      this.audit.record({
        event: 'session.start_cancelled',
        sessionId: pending.id,
        workspaceId: pending.workspaceId,
        account: pending.userKey,
        ip: pending.ip,
        reason: options.reason,
        durationMs,
      })
    }
    return pending.done
  }

  private trackPendingCleanup(
    start: Promise<ContainerSession>,
    pending: PendingStart,
  ): void {
    // A start cancelled before this tracker exists still needs the ID guard.
    if (pending.abort.signal.aborted) this.cleaning.add(pending.id)
    let tracked!: Promise<void>
    tracked = start
      .then(
        async (container) => {
          if (!pending.abort.signal.aborted) return
          try {
            const stopped = await container.stop()
            if (!stopped.ok) {
              console.warn(
                `Could not clean up late sandbox ${pending.id}: ${stopped.message}`,
              )
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            console.warn(`Could not clean up late sandbox ${pending.id}: ${message}`)
          }
        },
        () => {},
      )
      .finally(() => {
        this.pendingCleanup.delete(tracked)
        this.cleaning.delete(pending.id)
      })
    this.pendingCleanup.add(tracked)
  }

  private finishPending(id: string, pending: PendingStart): void {
    if (pending.timer !== null) {
      clearTimeout(pending.timer)
      pending.timer = null
    }
    if (this.starting.get(id) !== pending) return
    this.starting.delete(id)
    pending.finish()
  }

  private finishCancelledStart(pending: PendingStart, ws: ClientSocket): void {
    this.finishPending(pending.id, pending)
    if (pending.cancelMessage === null) return
    this.sendJson(ws, { type: 'ended', message: pending.cancelMessage })
    try {
      ws.close(1000, 'stopped')
    } catch {}
  }

  private bufferReconnectOutput(session: Session, data: Uint8Array): void {
    if (data.byteLength >= this.maxReconnectOutputBytes) {
      const kept = data.slice(data.byteLength - this.maxReconnectOutputBytes)
      if (session.reconnectOutput.length > 0 || data.byteLength > this.maxReconnectOutputBytes) {
        session.reconnectOutputDropped = true
      }
      session.reconnectOutput = [kept]
      session.reconnectOutputBytes = kept.byteLength
      return
    }
    while (
      session.reconnectOutputBytes + data.byteLength >
      this.maxReconnectOutputBytes
    ) {
      const dropped = session.reconnectOutput.shift()
      if (!dropped) break
      session.reconnectOutputBytes -= dropped.byteLength
      session.reconnectOutputDropped = true
    }
    session.reconnectOutput.push(data.slice())
    session.reconnectOutputBytes += data.byteLength
  }

  private replayReconnectOutput(session: Session, ws: ClientSocket): void {
    if (session.reconnectOutput.length === 0 && !session.reconnectOutputDropped) return
    if (session.reconnectOutputDropped) {
      if (!this.sendBytes(ws, RECONNECT_OUTPUT_TRUNCATED_MESSAGE)) return
      session.reconnectOutputDropped = false
    }
    while (session.reconnectOutput.length > 0) {
      const chunk = session.reconnectOutput[0]!
      if (!this.sendBytes(ws, chunk)) return
      session.reconnectOutput.shift()
      session.reconnectOutputBytes -= chunk.byteLength
    }
  }

  private sendBytes(ws: ClientSocket, data: Uint8Array): boolean {
    try {
      ws.send(data)
      return true
    } catch {
      return false
    }
  }

  private clearReconnectOutput(session: Session): void {
    session.reconnectOutput = []
    session.reconnectOutputBytes = 0
    session.reconnectOutputDropped = false
  }

  private onOutput(session: Session, data: Uint8Array): void {
    if (session.finished) return
    session.outputBytes += data.byteLength
    if (session.outputBytes > MAX_OUTPUT_BYTES) {
      void this.startEnd(session, 'output-limit', OUTPUT_LIMIT_MESSAGE, 'output')
      return
    }
    if (!session.socket) {
      this.bufferReconnectOutput(session, data)
      return
    }
    try {
      session.socket.send(data)
    } catch {
      this.bufferReconnectOutput(session, data)
    }
  }

  private onExit(session: Session, code: number): void {
    if (session.done) return
    session.finished = true
    const durationMs = Math.max(0, this.now() - session.startedAt)
    const socket = session.socket
    session.socket = null
    this.clearReconnectOutput(session)
    session.done = (async () => {
      const stopped = await this.stopContainer(session)
      await session.releaseLimit()
      this.sessions.delete(session.id)
      this.recordSessionEnd(session, 'exit', durationMs, stopped.ok, { exitCode: code })
      if (socket) {
        this.sendJson(socket, {
          type: 'exit',
          code,
          ...(stopped.ok ? {} : { workspaceError: stopped.message }),
        })
        try {
          socket.close(1000, 'exit')
        } catch {}
      }
    })()
  }

  private startEnd(
    session: Session,
    reason: EndReason,
    message: string,
    limit?: LimitStopKind,
    options: { omitSavedNote?: boolean } = {},
  ): Promise<void> {
    if (session.done) return session.done
    if (reason === 'closed') this.rememberReconnectTimeout(session.id)
    session.finished = true
    const durationMs = Math.max(0, this.now() - session.startedAt)
    const socket = session.socket
    session.socket = null
    this.clearReconnectOutput(session)
    session.done = (async () => {
      const stopped = await this.stopContainer(session)
      await session.releaseLimit()
      this.sessions.delete(session.id)
      this.recordSessionEnd(session, reason, durationMs, stopped.ok, { limit })
      if (socket) {
        this.sendJson(socket, {
          type: 'ended',
          message: this.endedMessage(message, stopped, options.omitSavedNote === true),
        })
        try {
          socket.close(1000, reason)
        } catch {}
      }
    })()
    return session.done
  }

  private rejectStart(
    sessionId: string,
    workspaceId: string,
    account: string,
    ip: string,
    reason: SessionRejectedReason,
  ): void {
    this.audit.record({
      event: 'session.start_rejected',
      sessionId,
      workspaceId,
      account,
      ip,
      reason,
    })
    this.metrics.recordSessionStartRejected(reason)
  }

  private recordLimitStop(
    sessionId: string,
    workspaceId: string,
    account: string,
    ip: string,
    limit: LimitStopKind,
    phase: 'pending' | 'running',
    durationMs: number,
  ): void {
    this.audit.record({
      event: 'limit.stopped',
      sessionId,
      workspaceId,
      account,
      ip,
      limit,
      phase,
      durationMs,
    })
    this.metrics.recordLimitStop(limit)
  }

  private recordSessionEnd(
    session: Session,
    reason: EndReason,
    durationMs: number,
    saved: boolean,
    options: { exitCode?: number; limit?: LimitStopKind } = {},
  ): void {
    this.audit.record({
      event: 'session.ended',
      sessionId: session.id,
      workspaceId: session.workspaceId,
      account: session.userKey,
      ip: session.ip,
      runtime: this.runtime.name,
      reason,
      durationMs,
      saved,
      ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })
    this.metrics.recordSessionEnded(reason)
    if (options.limit !== undefined) {
      this.recordLimitStop(
        session.id,
        session.workspaceId,
        session.userKey,
        session.ip,
        options.limit,
        'running',
        durationMs,
      )
    }
  }

  private async stopContainer(session: Session): Promise<ContainerStopResult> {
    try {
      return await session.container.stop()
    } catch {
      return { ok: false, message: 'Your files could not be saved.' }
    }
  }

  private endedMessage(
    message: string,
    stopped: ContainerStopResult,
    omitSavedNote = false,
  ): string {
    if (!stopped.ok) return `${message} ${stopped.message}`
    if (omitSavedNote) return message
    return !this.runtime.savesWorkspace
      ? `${message} Files in this sandbox are not saved.`
      : `${message} Your files in /root are saved.`
  }

  private disconnectedTooLong(session: Session, now: number): boolean {
    return session.idleSince !== null && now - session.idleSince >= RECONNECT_WINDOW_MS
  }

  private rememberReconnectTimeout(id: string): void {
    if (!this.reconnectTimeouts.has(id) && this.reconnectTimeouts.size >= 1024) {
      const oldest = this.reconnectTimeouts.keys().next().value
      if (oldest !== undefined) this.reconnectTimeouts.delete(oldest)
    }
    this.reconnectTimeouts.set(id, this.now())
  }

  /** Runs one expiry and limiter cleanup pass. */
  sweep(now = this.now()): void {
    const pruned = this.limiter.prune(now)
    if (pruned instanceof Promise) void pruned.catch(() => {})
    const tombstoneCutoff = now - SESSION_TTL_MS
    for (const [id, at] of this.reconnectTimeouts) {
      if (at <= tombstoneCutoff) this.reconnectTimeouts.delete(id)
    }
    for (const session of [...this.sessions.values()]) {
      if (session.finished) continue
      if (now >= session.expiresAt) {
        void this.startEnd(
          session,
          'expired',
          'This session reached its 15 minute limit. Start a new session to keep working.',
          'session-time',
        )
      } else if (this.disconnectedTooLong(session, now)) {
        void this.startEnd(session, 'closed', DISCONNECTED_CLOSED_MESSAGE)
      }
    }
  }

  private sendJson(ws: ClientSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message))
    } catch {}
  }
}
