import type { ServerMessage } from '../shared/types'
import { SessionLimiter } from './limits'
import {
  createContainerRuntime,
  type ContainerRuntime,
  type ContainerSession,
  type ContainerStopResult,
} from './runtime'

export const SESSION_TTL_MS = 15 * 60 * 1000
export const MAX_SESSIONS = 4
const DISCONNECT_GRACE_MS = 60 * 1000
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024
const MAX_INPUT_BYTES = 64 * 1024
const SWEEP_MS = 5_000

type EndReason = 'expired' | 'stopped' | 'closed' | 'output-limit' | 'shutdown'

type ClientSocket = {
  send(data: string | Uint8Array): unknown
  close(code?: number, reason?: string): void
}

type Session = {
  id: string
  workspaceId: string
  userKey: string
  container: ContainerSession
  expiresAt: number
  /** Time the browser disconnected, or null while a browser is attached. */
  idleSince: number | null
  outputBytes: number
  socket: ClientSocket | null
  finished: boolean
  /** Set once the stop and cleanup work starts. */
  done: Promise<void> | null
  releaseLimit: () => void
}

type PendingStart = {
  ws: ClientSocket
  closed: boolean
}

export class SessionManager {
  private sessions = new Map<string, Session>()
  private starting = new Map<string, PendingStart>()
  private sweeper: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly runtime: ContainerRuntime = createContainerRuntime(),
    private readonly limiter = new SessionLimiter(),
  ) {}

  count(): number {
    return this.sessions.size
  }

  ready(): boolean {
    return this.runtime.ready()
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
    userKey: string = workspaceId,
  ): Promise<void> {
    const existing = this.sessions.get(id)
    if (existing) {
      if (existing.userKey !== userKey) {
        this.sendJson(ws, {
          type: 'error',
          message: 'This session belongs to another account.',
        })
        ws.close(1013, 'Account mismatch')
        return
      }
      if (existing.finished) {
        this.sendJson(ws, {
          type: 'error',
          message: 'This session is ending. Reload the page to start a new session.',
        })
        ws.close(1013, 'Ending')
        return
      }
      if (existing.socket && existing.socket !== ws) {
        existing.socket.close(4001, 'Replaced by a newer connection')
      }
      existing.socket = ws
      existing.idleSince = null
      this.sendJson(ws, { type: 'ready', expiresAt: existing.expiresAt })
      return
    }

    if (this.starting.has(id)) {
      this.sendJson(ws, {
        type: 'error',
        message: 'This session is already starting. Wait a moment and reload.',
      })
      ws.close(1013, 'Starting')
      return
    }

    if (!this.runtime.ready()) {
      this.sendJson(ws, { type: 'error', message: this.runtime.notReadyMessage })
      ws.close(1011, 'Not ready')
      return
    }

    if (this.sessions.size + this.starting.size >= MAX_SESSIONS) {
      this.sendJson(ws, {
        type: 'error',
        message:
          'All terminal slots are busy. Close another session or try again in a few minutes.',
      })
      ws.close(1013, 'Busy')
      return
    }

    const reservation = this.limiter.reserve(userKey, ip)
    if (!reservation.ok) {
      this.sendJson(ws, { type: 'error', message: reservation.message })
      ws.close(1013, 'Limit')
      return
    }

    const pending: PendingStart = { ws, closed: false }
    this.starting.set(id, pending)
    const pendingOutput: Uint8Array[] = []
    let session: Session | undefined
    let earlyExit: number | null = null

    let container: ContainerSession
    try {
      container = await this.runtime.start({
        sessionId: id,
        workspaceId,
        cols: 100,
        rows: 30,
        timeoutMs: SESSION_TTL_MS,
        onData: (data) => {
          if (session) this.onOutput(session, data)
          else pendingOutput.push(data)
        },
        onExit: (code) => {
          if (session) this.onExit(session, code)
          else earlyExit = code
        },
      })
    } catch {
      this.starting.delete(id)
      reservation.release()
      this.sendJson(ws, {
        type: 'error',
        message: 'Could not start a container on the server. Please try again.',
      })
      ws.close(1011, 'Start failed')
      return
    }
    this.starting.delete(id)

    if (pending.closed) {
      try {
        await container.stop()
      } catch {}
      reservation.release()
      return
    }

    const active: Session = {
      id,
      workspaceId,
      userKey,
      container,
      expiresAt: Date.now() + SESSION_TTL_MS,
      idleSince: null,
      outputBytes: 0,
      socket: ws,
      finished: false,
      done: null,
      releaseLimit: reservation.release,
    }
    session = active
    this.sessions.set(id, active)
    this.sendJson(ws, { type: 'ready', expiresAt: active.expiresAt })
    for (const chunk of pendingOutput.splice(0)) {
      if (active.finished) break
      this.onOutput(active, chunk)
    }
    if (earlyExit !== null) this.onExit(active, earlyExit)
  }

  detach(id: string, ws: ClientSocket): void {
    const pending = this.starting.get(id)
    if (pending && pending.ws === ws) pending.closed = true
    const session = this.sessions.get(id)
    if (session && session.socket === ws) {
      session.socket = null
      session.idleSince = Date.now()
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

  /** Home folder of a live session, if the session and workspace match. */
  homeForSession(id: string, workspaceId: string): string | null {
    const session = this.sessions.get(id)
    if (!session || session.finished || session.workspaceId !== workspaceId) return null
    return session.container.homeDir
  }

  /** Home folder of any live session in this workspace, for downloads. */
  activeHomeForWorkspace(workspaceId: string): string | null {
    for (const session of this.sessions.values()) {
      if (!session.finished && session.workspaceId === workspaceId) {
        if (session.container.homeDir) return session.container.homeDir
      }
    }
    return null
  }

  /** Home folder for a zip download: live files first, then saved files. */
  downloadHome(workspaceId: string): string | null {
    return this.activeHomeForWorkspace(workspaceId) ?? this.runtime.savedHomeDir(workspaceId)
  }

  /** Stop a session from an HTTP request. */
  endSession(id: string, reason: EndReason, message: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) return Promise.resolve()
    return this.startEnd(session, reason, message)
  }

  async shutdown(): Promise<void> {
    if (this.sweeper) {
      clearInterval(this.sweeper)
      this.sweeper = null
    }
    await Promise.all(
      [...this.sessions.values()].map((session) =>
        this.startEnd(
          session,
          'shutdown',
          'The server is shutting down. Please try again soon.',
        ),
      ),
    )
  }

  private onOutput(session: Session, data: Uint8Array): void {
    if (session.finished) return
    session.outputBytes += data.byteLength
    if (session.outputBytes > MAX_OUTPUT_BYTES) {
      void this.startEnd(
        session,
        'output-limit',
        'This session made too much output and was stopped. Start a new session.',
      )
      return
    }
    if (session.socket) {
      try {
        session.socket.send(data)
      } catch {}
    }
  }

  private onExit(session: Session, code: number): void {
    if (session.done) return
    session.finished = true
    const socket = session.socket
    session.socket = null
    session.done = (async () => {
      const stopped = await this.stopContainer(session)
      session.releaseLimit()
      this.sessions.delete(session.id)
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

  private startEnd(session: Session, reason: EndReason, message: string): Promise<void> {
    if (session.done) return session.done
    session.finished = true
    const socket = session.socket
    session.socket = null
    session.done = (async () => {
      const stopped = await this.stopContainer(session)
      session.releaseLimit()
      this.sessions.delete(session.id)
      const finalMessage = !stopped.ok
        ? `${message} ${stopped.message}`
        : this.runtime.savesWorkspace === false
          ? `${message} Files in this sandbox are not saved.`
          : `${message} Your files in /root are saved.`
      if (socket) {
        this.sendJson(socket, { type: 'ended', message: finalMessage })
        try {
          socket.close(1000, reason)
        } catch {}
      }
    })()
    return session.done
  }

  private async stopContainer(session: Session): Promise<ContainerStopResult> {
    try {
      return await session.container.stop()
    } catch {
      return { ok: false, message: 'Your files could not be saved.' }
    }
  }

  private sweep(now = Date.now()): void {
    this.limiter.prune(now)
    for (const session of [...this.sessions.values()]) {
      if (session.finished) continue
      if (now >= session.expiresAt) {
        void this.startEnd(
          session,
          'expired',
          'This session reached its 15 minute limit. Start a new session to keep working.',
        )
      } else if (
        session.idleSince !== null &&
        now - session.idleSince > DISCONNECT_GRACE_MS
      ) {
        void this.startEnd(session, 'closed', 'Session closed after the browser disconnected.')
      }
    }
  }

  private sendJson(ws: ClientSocket, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message))
    } catch {}
  }
}
