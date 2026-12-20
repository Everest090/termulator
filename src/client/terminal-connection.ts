import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { RECONNECT_WINDOW_MS } from '../shared/timeouts'
import type { ClientMessage, ServerMessage } from '../shared/types'
import { resolveSessionResponse, type SessionResponseBody } from './session-response'

export type TerminalStatus = 'connecting' | 'reconnecting' | 'ready' | 'ended' | 'error'

const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 15_000]

type TerminalConnectionOptions = {
  signedIn: boolean
  setStatus: Dispatch<SetStateAction<TerminalStatus>>
  setNotice: (notice: string) => void
  setExpiresAt: (expiresAt: number | null) => void
  setNow: (now: number) => void
  setDisplaced: (displaced: boolean) => void
}

/**
 * Owns the xterm.js view and WebSocket connection for a signed-in session.
 * The returned token ref is also used by the workspace actions.
 */
export function useTerminalConnection({
  signedIn,
  setStatus,
  setNotice,
  setExpiresAt,
  setNow,
  setDisplaced,
}: TerminalConnectionOptions) {
  const hostRef = useRef<HTMLDivElement>(null)
  const tokenRef = useRef<string | null>(null)
  const reconnectNowRef = useRef<(() => void) | null>(null)
  // True from the first "ready" message until the shell ends or the session
  // is lost. The exit-session confirms read this so they ask only for a
  // running shell, not while it is starting or retrying its first connection.
  const sessionRunningRef = useRef(false)

  useEffect(() => {
    const host = hostRef.current
    if (!host || !signedIn) return

    const terminal = new XTerm({
      cursorBlink: true,
      screenReaderMode: true,
      fontFamily:
        'ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 14,
      lineHeight: 1.25,
      scrollback: 2000,
      theme: {
        background: '#0e1116',
        foreground: '#e8e3d8',
        cursor: '#f0b354',
        cursorAccent: '#0e1116',
        selectionBackground: '#34445a',
        black: '#1b1f26',
        red: '#e06c75',
        green: '#98c379',
        yellow: '#e5c07b',
        blue: '#61afef',
        magenta: '#c678dd',
        cyan: '#56b6c2',
        white: '#d7dae0',
        brightBlack: '#5c6370',
        brightRed: '#ef7b85',
        brightGreen: '#b3d68f',
        brightYellow: '#f2d18a',
        brightBlue: '#7fc0f5',
        brightMagenta: '#d79ae8',
        brightCyan: '#74ccd6',
        brightWhite: '#ffffff',
      },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open(host)

    const fitNow = () => {
      try {
        fit.fit()
      } catch {}
    }
    fitNow()

    let disposed = false
    let connecting = false
    let terminalEnded = false
    let socket: WebSocket | null = null
    let reconnectAttempt = 0
    let reconnectDeadline = 0
    let reconnectTimer: number | null = null

    const send = (message: ClientMessage) => {
      if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message))
    }
    terminal.onData((data) => send({ type: 'input', data }))
    terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }))

    const observer = new ResizeObserver(() => fitNow())
    observer.observe(host)

    const clearReconnectTimer = () => {
      if (reconnectTimer === null) return
      window.clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    const stopWithError = (message: string) => {
      connecting = false
      if (disposed) return
      terminalEnded = true
      sessionRunningRef.current = false
      clearReconnectTimer()
      setStatus('error')
      setNotice(message)
    }

    const scheduleReconnect = (reason?: string) => {
      if (disposed || terminalEnded) return
      if (reconnectDeadline === 0) reconnectDeadline = Date.now() + RECONNECT_WINDOW_MS
      const remaining = reconnectDeadline - Date.now()
      if (remaining <= 0) {
        terminalEnded = true
        sessionRunningRef.current = false
        clearReconnectTimer()
        setStatus((current) =>
          current === 'ready' || current === 'connecting' || current === 'reconnecting'
            ? 'ended'
            : current,
        )
        setNotice('The live connection closed. Reload the page to start a new session.')
        return
      }
      if (reconnectTimer !== null) return
      setStatus((current) =>
        current === 'ready' || current === 'connecting' || current === 'reconnecting'
          ? 'reconnecting'
          : current,
      )
      setNotice(reason ?? 'Connection lost. Reconnecting to your session…')
      const delay =
        RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)]!
      reconnectAttempt += 1
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = null
        void connect()
      }, Math.min(delay, remaining))
    }

    const reconnectNow = () => {
      if (disposed || connecting || terminalEnded) return
      if (
        socket &&
        (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)
      ) {
        return
      }
      clearReconnectTimer()
      reconnectAttempt = 0
      const previous = socket
      socket = null
      previous?.close()
      void connect()
    }
    reconnectNowRef.current = reconnectNow

    async function connect() {
      if (disposed || connecting || terminalEnded) return
      connecting = true
      let token: string
      try {
        const response = await fetch('/api/session', { cache: 'no-store' })
        const body =
          response.status === 401
            ? null
            : ((await response.json().catch(() => null)) as SessionResponseBody | null)
        const result = resolveSessionResponse(response.status, body)
        if (result.kind === 'terminal') {
          stopWithError(result.message)
          return
        }
        if (result.kind === 'retry') {
          connecting = false
          scheduleReconnect(result.notice)
          return
        }
        token = result.token
      } catch {
        connecting = false
        scheduleReconnect()
        return
      }
      if (disposed || terminalEnded) {
        connecting = false
        return
      }
      tokenRef.current = token

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      let ws: WebSocket
      try {
        ws = new WebSocket(
          `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`,
        )
      } catch {
        connecting = false
        scheduleReconnect()
        return
      }
      connecting = false
      ws.binaryType = 'arraybuffer'
      socket = ws

      ws.onopen = () => {
        if (disposed || socket !== ws) return
        setStatus((current) => (current === 'reconnecting' ? 'connecting' : current))
        ws.send(
          JSON.stringify({
            type: 'resize',
            cols: terminal.cols,
            rows: terminal.rows,
          } satisfies ClientMessage),
        )
      }

      ws.onmessage = (event) => {
        if (disposed || socket !== ws) return
        if (event.data instanceof ArrayBuffer) {
          terminal.write(new Uint8Array(event.data))
          return
        }
        if (typeof event.data !== 'string') return
        let message: ServerMessage
        try {
          message = JSON.parse(event.data) as ServerMessage
        } catch {
          return
        }
        if (message.type === 'ready') {
          sessionRunningRef.current = true
          reconnectAttempt = 0
          reconnectDeadline = 0
          clearReconnectTimer()
          setStatus('ready')
          setExpiresAt(message.expiresAt)
          setNow(Date.now())
          setNotice('Connected. Type a command below.')
          terminal.focus()
        } else if (message.type === 'exit') {
          terminalEnded = true
          sessionRunningRef.current = false
          clearReconnectTimer()
          setStatus('ended')
          if (message.workspaceError) {
            setNotice(`The shell exited with code ${message.code}. ${message.workspaceError}`)
            terminal.write(`\r\n\x1b[33m[${message.workspaceError}]\x1b[0m\r\n`)
          } else {
            setNotice(
              `The shell exited with code ${message.code}. Your files in /root are saved. Start a new session to continue.`,
            )
            terminal.write('\r\n\x1b[33m[sandbox stopped]\x1b[0m\r\n')
          }
        } else if (message.type === 'ended') {
          terminalEnded = true
          sessionRunningRef.current = false
          clearReconnectTimer()
          setStatus('ended')
          setNotice(message.message)
          terminal.write(`\r\n\x1b[33m[${message.message}]\x1b[0m\r\n`)
        } else if (message.type === 'error') {
          terminalEnded = true
          sessionRunningRef.current = false
          clearReconnectTimer()
          setStatus('error')
          setNotice(message.message)
        }
      }

      ws.onclose = (event) => {
        if (disposed || socket !== ws) return
        socket = null
        if (terminalEnded) return
        if (event.code === 4001) {
          terminalEnded = true
          sessionRunningRef.current = false
          clearReconnectTimer()
          setDisplaced(true)
          setStatus('ended')
          setNotice('This session opened in another window. Reload the page to take over.')
          return
        }
        scheduleReconnect()
      }
    }

    void connect()

    return () => {
      disposed = true
      reconnectNowRef.current = null
      clearReconnectTimer()
      observer.disconnect()
      socket?.close()
      socket = null
      tokenRef.current = null
      sessionRunningRef.current = false
      terminal.dispose()
    }
  }, [signedIn])

  return { hostRef, tokenRef, reconnectNowRef, sessionRunningRef }
}
