import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react'
import { createRoot } from 'react-dom/client'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { RECONNECT_WINDOW_MS } from '../shared/timeouts'
import type { ClientMessage, ServerMessage } from '../shared/types'
import { resolveAuthResponse, type SignInMethods } from './auth-response'
import { resolveSessionResponse, type SessionResponseBody } from './session-response'
import './style.css'

type Status = 'connecting' | 'reconnecting' | 'ready' | 'ended' | 'error'

type AuthState =
  | { status: 'checking' }
  | { status: 'unavailable' }
  | { status: 'signed-out'; configured: boolean; methods: SignInMethods }
  | { status: 'signed-in'; email: string; local?: boolean }

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  'not-allowed': 'That GitHub email is not on the allowlist for this server.',
  'email-unverified': 'GitHub did not return a verified email address for your account.',
  'oauth-denied': 'GitHub sign-in was canceled.',
  'oauth-state': 'Your sign-in request expired or was not valid. Please try again.',
  'oauth-failed': 'GitHub sign-in could not be completed. Please try again.',
  'github-unavailable': 'GitHub sign-in is not available now. Please try again.',
  'rate-limited': 'Too many sign-in attempts. Wait a few minutes and try again.',
  'not-configured': 'Sign-in is not set up on this server.',
  unavailable: 'Could not reach the terminal server. Please try again.',
}

function initialAuthError(): string {
  const code = new URLSearchParams(window.location.search).get('auth_error')
  if (!code) return ''
  return AUTH_ERROR_MESSAGES[code] ?? 'Could not sign in. Please try again.'
}

type WorkspaceUsage = {
  bytes: number
  entries: number
  largestFileBytes: number
  overBytes: boolean
  overEntries: boolean
  overFileSize: boolean
  maxBytes: number
  maxEntries: number
  maxFileBytes: number
}

type WorkspaceLevel = 'ok' | 'near' | 'over'

const WORKSPACE_WARN_RATIO = 0.8
const USAGE_POLL_MS = 5_000
const AUTH_CHECK_TIMEOUT_MS = 10_000
const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000, 4_000, 8_000, 15_000]

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const value = (unit: number) => (bytes / unit).toFixed(1).replace(/\.0$/, '')
  if (bytes < 1024 * 1024) return `${value(1024)} KB`
  return `${value(1024 * 1024)} MB`
}

function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

function workspaceDisplay(usage: WorkspaceUsage): {
  level: WorkspaceLevel
  warning: string
  percent: number
  overBytes: boolean
} {
  const overBytes = usage.overBytes || usage.bytes > usage.maxBytes
  const overEntries = usage.overEntries || usage.entries > usage.maxEntries
  const overFileSize = usage.overFileSize || usage.largestFileBytes > usage.maxFileBytes
  const over = overBytes || overEntries || overFileSize
  const nearBytes = usage.bytes >= usage.maxBytes * WORKSPACE_WARN_RATIO
  const nearEntries = usage.entries >= usage.maxEntries * WORKSPACE_WARN_RATIO
  const nearFileSize = usage.largestFileBytes >= usage.maxFileBytes * WORKSPACE_WARN_RATIO
  const near = !over && (nearBytes || nearEntries || nearFileSize)
  const percent =
    usage.maxBytes > 0
      ? Math.min(100, Math.round((usage.bytes / usage.maxBytes) * 100))
      : 0

  let warning = ''
  if (overBytes) {
    warning = `Workspace is over ${formatSize(usage.maxBytes)}. This session will not be saved. Delete files in /root.`
  } else if (overEntries) {
    warning = `Workspace has more than ${formatCount(usage.maxEntries)} files or folders. This session will not be saved. Delete some in /root.`
  } else if (overFileSize) {
    warning = `A file in /root is over ${formatSize(usage.maxFileBytes)}. This session will not be saved. Shrink or delete it.`
  } else if (nearBytes) {
    warning = `Workspace is almost full: ${formatSize(usage.bytes)} of ${formatSize(usage.maxBytes)} used. Delete files in /root before the session ends.`
  } else if (nearEntries) {
    warning = `Workspace is close to the file limit: ${formatCount(usage.entries)} of ${formatCount(usage.maxEntries)} files or folders. Delete some in /root before the session ends.`
  } else if (nearFileSize) {
    warning = `A file in /root is close to the ${formatSize(usage.maxFileBytes)} limit. Shrink or delete it before the session ends.`
  }

  return { level: over ? 'over' : near ? 'near' : 'ok', warning, percent, overBytes }
}

const STATUS_LABEL: Record<Status, string> = {
  connecting: 'Starting sandbox',
  reconnecting: 'Reconnecting',
  ready: 'Connected',
  ended: 'Session ended',
  error: 'Unavailable',
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${seconds.toString().padStart(2, '0')}`
}

function Brand() {
  return (
    <div className="brand">
      <span className="brand-mark" aria-hidden="true">
        &gt;_
      </span>
      <span className="brand-name">Coding Terminal</span>
    </div>
  )
}

function SignIn({
  configured,
  methods,
  onSignedIn,
}: {
  configured: boolean
  methods: SignInMethods
  onSignedIn: (email: string) => void
}) {
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState(initialAuthError)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    const url = new URL(window.location.href)
    if (!url.searchParams.has('auth_error')) return
    url.searchParams.delete('auth_error')
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
  }, [])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!configured || submitting) return
    setSubmitting(true)
    setError('')
    try {
      const response = await fetch('/api/auth/sign-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code }),
      })
      const body = (await response.json().catch(() => null)) as {
        email?: string
        error?: string
      } | null
      if (!response.ok || !body?.email) {
        setError(body?.error || 'Could not sign in. Please try again.')
        return
      }
      onSignedIn(body.email)
    } catch {
      setError('Could not reach the terminal server. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="app auth-app">
      <header className="topbar">
        <Brand />
      </header>
      <section className="auth-shell" aria-labelledby="signin-title">
        <h1 className="auth-title" id="signin-title">
          Sign in
        </h1>
        {!configured ? (
          <>
            <p className="auth-copy">
              This terminal is limited to approved email addresses.
            </p>
            <p className="auth-error" role="alert">
              Sign-in is not set up on this server. Set <code>TERMINAL_ALLOWED_EMAILS</code>,{' '}
              <code>GITHUB_OAUTH_CLIENT_ID</code>, and{' '}
              <code>GITHUB_OAUTH_CLIENT_SECRET</code>. For local development, you can set{' '}
              <code>TERMINAL_SIGN_IN_CODE</code> instead.
            </p>
          </>
        ) : methods.github ? (
          <>
            <p className="auth-copy">
              This terminal is limited to approved email addresses. Sign in with GitHub. Your
              verified GitHub email must be on the allowlist.
            </p>
            {error && (
              <p className="auth-error" role="alert">
                {error}
              </p>
            )}
            <button
              type="button"
              className="new-session"
              onClick={() => window.location.assign('/api/auth/github/start')}
            >
              Sign in with GitHub
            </button>
          </>
        ) : (
          <>
            <p className="auth-copy">
              Local development sign-in. Enter an approved email and the sign-in code for this
              server.
            </p>
            <form className="auth-form" onSubmit={(event) => void submit(event)}>
              <label>
                <span>Email address</span>
                <input
                  type="email"
                  name="email"
                  autoComplete="username"
                  autoFocus
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </label>
              <label>
                <span>Sign-in code</span>
                <input
                  type="password"
                  name="code"
                  autoComplete="current-password"
                  required
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              {error && (
                <p className="auth-error" role="alert">
                  {error}
                </p>
              )}
              <button type="submit" className="new-session" disabled={submitting}>
                {submitting ? 'Signing in…' : 'Sign in'}
              </button>
            </form>
          </>
        )}
      </section>
    </main>
  )
}

function App() {
  const hostRef = useRef<HTMLDivElement>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const tokenRef = useRef<string | null>(null)
  const reconnectNowRef = useRef<(() => void) | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const terminalEndedRef = useRef(false)
  const usageRefreshPausedRef = useRef(false)
  const [auth, setAuth] = useState<AuthState>({ status: 'checking' })
  const [authAttempt, setAuthAttempt] = useState(0)
  const [status, setStatus] = useState<Status>('connecting')
  const [notice, setNotice] = useState('Starting your sandbox…')
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [restarting, setRestarting] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [usage, setUsage] = useState<WorkspaceUsage | null>(null)
  const [runtimeName, setRuntimeName] = useState<'local' | 'managed' | null>(null)
  const [displaced, setDisplaced] = useState(false)

  useEffect(() => {
    let cancelled = false
    const loadRuntime = async () => {
      try {
        const response = await fetch('/api/health', { cache: 'no-store' })
        const body = (await response.json().catch(() => null)) as { runtime?: unknown } | null
        if (!cancelled && (body?.runtime === 'local' || body?.runtime === 'managed')) {
          setRuntimeName(body.runtime)
        }
      } catch {}
    }
    void loadRuntime()
    return () => {
      cancelled = true
    }
  }, [])

  const refreshUsage = useCallback(async () => {
    if (usageRefreshPausedRef.current) return
    const token = tokenRef.current
    if (!token) return
    try {
      const response = await fetch('/api/workspace/usage', {
        headers: { 'X-Terminal-Token': token },
        cache: 'no-store',
      })
      if (!response.ok) return
      const body = (await response.json().catch(() => null)) as WorkspaceUsage | null
      if (body && typeof body.bytes === 'number') setUsage(body)
    } catch {}
  }, [])

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), AUTH_CHECK_TIMEOUT_MS)
    const check = async () => {
      try {
        const response = await fetch('/api/auth/me', {
          cache: 'no-store',
          signal: controller.signal,
        })
        const body: unknown = await response.json().catch(() => null)
        if (cancelled) return
        setAuth(resolveAuthResponse(response.status, body))
      } catch {
        if (!cancelled) setAuth({ status: 'unavailable' })
      } finally {
        window.clearTimeout(timeoutId)
      }
    }
    void check()
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      controller.abort()
    }
  }, [authAttempt])

  useEffect(() => {
    if (auth.status !== 'signed-in') {
      setUsage(null)
      return
    }
    if (status !== 'ready' && status !== 'ended') return
    void refreshUsage()
    if (status !== 'ready') return
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') void refreshUsage()
    }
    const timer = window.setInterval(refreshIfVisible, USAGE_POLL_MS)
    document.addEventListener('visibilitychange', refreshIfVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refreshIfVisible)
    }
  }, [auth.status, status, refreshUsage])

  useEffect(() => {
    if (status !== 'ready') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [status])

  useEffect(() => {
    const host = hostRef.current
    if (!host || auth.status !== 'signed-in') return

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

    const send = (message: ClientMessage) => {
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
    }
    terminal.onData((data) => send({ type: 'input', data }))
    terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }))

    const observer = new ResizeObserver(() => fitNow())
    observer.observe(host)

    let disposed = false
    let connecting = false
    let reconnectAttempt = 0
    let reconnectDeadline = 0
    let reconnectTimer: number | null = null

    const clearReconnectTimer = () => {
      if (reconnectTimer === null) return
      window.clearTimeout(reconnectTimer)
      reconnectTimer = null
    }

    const stopWithError = (message: string) => {
      connecting = false
      if (disposed) return
      terminalEndedRef.current = true
      clearReconnectTimer()
      setStatus('error')
      setNotice(message)
    }

    const scheduleReconnect = (reason?: string) => {
      if (disposed || terminalEndedRef.current) return
      if (reconnectDeadline === 0) reconnectDeadline = Date.now() + RECONNECT_WINDOW_MS
      const remaining = reconnectDeadline - Date.now()
      if (remaining <= 0) {
        terminalEndedRef.current = true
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
      if (disposed || connecting || terminalEndedRef.current) return
      const current = wsRef.current
      if (
        current &&
        (current.readyState === WebSocket.CONNECTING || current.readyState === WebSocket.OPEN)
      ) {
        return
      }
      clearReconnectTimer()
      reconnectAttempt = 0
      const previous = wsRef.current
      wsRef.current = null
      previous?.close()
      void connect()
    }
    reconnectNowRef.current = reconnectNow

    async function connect() {
      if (disposed || connecting || terminalEndedRef.current) return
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
      if (disposed || terminalEndedRef.current) {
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
      wsRef.current = ws

      ws.onopen = () => {
        if (disposed || wsRef.current !== ws) return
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
        if (disposed || wsRef.current !== ws) return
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
          reconnectAttempt = 0
          reconnectDeadline = 0
          clearReconnectTimer()
          setStatus('ready')
          setExpiresAt(message.expiresAt)
          setNow(Date.now())
          setNotice('Connected. Type a command below.')
          terminal.focus()
        } else if (message.type === 'exit') {
          terminalEndedRef.current = true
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
          terminalEndedRef.current = true
          clearReconnectTimer()
          setStatus('ended')
          setNotice(message.message)
          terminal.write(`\r\n\x1b[33m[${message.message}]\x1b[0m\r\n`)
        } else if (message.type === 'error') {
          terminalEndedRef.current = true
          clearReconnectTimer()
          setStatus('error')
          setNotice(message.message)
        }
      }

      ws.onclose = (event) => {
        if (disposed || wsRef.current !== ws) return
        wsRef.current = null
        if (terminalEndedRef.current) return
        if (event.code === 4001) {
          terminalEndedRef.current = true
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
      wsRef.current?.close()
      wsRef.current = null
      tokenRef.current = null
      terminal.dispose()
    }
  }, [auth.status])

  async function startNewSession() {
    if (restarting) return
    usageRefreshPausedRef.current = true
    setRestarting(true)
    try {
      await fetch('/api/session/end', { method: 'POST' })
    } catch {
      // Reloading still gives a fresh attempt.
    }
    window.location.reload()
  }

  async function signOut() {
    usageRefreshPausedRef.current = true
    try {
      await fetch('/api/auth/sign-out', { method: 'POST' })
    } catch {
      // Reloading still signs out locally and shows sign-in again.
    }
    window.location.reload()
  }

  async function uploadFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0 || uploading) return
    const token = tokenRef.current
    if (!token) {
      setNotice('Start a session before uploading files.')
      return
    }
    setUploading(true)
    try {
      const form = new FormData()
      for (const file of files) form.append('files', file, file.name)
      const response = await fetch('/api/workspace/upload', {
        method: 'POST',
        headers: { 'X-Terminal-Token': token },
        body: form,
      })
      const body = (await response.json().catch(() => null)) as {
        files?: string[]
        error?: string
      } | null
      if (!response.ok) {
        setNotice(body?.error || 'Could not upload the files. Please try again.')
        return
      }
      const names = body?.files ?? []
      const shown = names.slice(0, 3).join(', ')
      const extra = names.length > 3 ? ` and ${names.length - 3} more` : ''
      setNotice(`Uploaded to /root: ${shown}${extra}.`)
      void refreshUsage()
    } catch {
      setNotice('Could not upload the files. Please try again.')
    } finally {
      setUploading(false)
    }
  }

  async function downloadWorkspace() {
    if (downloading) return
    const token = tokenRef.current
    if (!token) {
      setNotice('Could not download the workspace. Reload the page to try again.')
      return
    }
    setDownloading(true)
    try {
      const response = await fetch('/api/workspace/download', {
        headers: { 'X-Terminal-Token': token },
        cache: 'no-store',
      })
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: string } | null
        setNotice(body?.error || 'Could not download the workspace. Please try again.')
        return
      }
      const blob = await response.blob()
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = 'workspace.zip'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setNotice('Downloaded workspace.zip.')
    } catch {
      setNotice('Could not download the workspace. Please try again.')
    } finally {
      setDownloading(false)
    }
  }

  async function requestWorkspaceAction(
    endpoint: string,
    options: {
      confirmMessage: string
      missingTokenMessage: string
      fallbackError: string
      setBusy: (busy: boolean) => void
      onSuccess: (body: { ok?: boolean; deleted?: boolean }) => void
    },
  ) {
    if (!window.confirm(options.confirmMessage)) return
    const token = tokenRef.current
    if (!token) {
      setNotice(options.missingTokenMessage)
      return
    }
    options.setBusy(true)
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'X-Terminal-Token': token },
        cache: 'no-store',
      })
      const body = (await response.json().catch(() => null)) as {
        ok?: boolean
        deleted?: boolean
        error?: string
      } | null
      if (!response.ok || !body?.ok) {
        setNotice(body?.error || options.fallbackError)
        return
      }
      options.onSuccess(body)
    } catch {
      setNotice(options.fallbackError)
    } finally {
      options.setBusy(false)
    }
  }

  async function resetWorkspace() {
    if (resetting || deleting || restarting) return
    await requestWorkspaceAction('/api/workspace/reset', {
      confirmMessage:
        'Reset the workspace? This removes all files in /root and the saved copy.',
      missingTokenMessage: 'Could not reset the workspace. Reload the page to try again.',
      fallbackError: 'Could not reset the workspace. Please try again.',
      setBusy: setResetting,
      onSuccess: () => {
        setNotice('Workspace reset. All files in /root and the saved copy were removed.')
        void refreshUsage()
      },
    })
  }

  async function deleteWorkspace() {
    if (deleting || resetting || restarting) return
    await requestWorkspaceAction('/api/workspace/delete', {
      confirmMessage: 'Delete the saved workspace and all its files? This cannot be undone.',
      missingTokenMessage: 'Could not delete the saved workspace. Reload the page to try again.',
      fallbackError: 'Could not delete the saved workspace. Please try again.',
      setBusy: setDeleting,
      onSuccess: (body) => {
        setUsage(null)
        setNotice(
          body.deleted
            ? 'Deleted the saved workspace and its files.'
            : 'There was no saved workspace to delete.',
        )
        if (status === 'ended') void refreshUsage()
      },
    })
  }

  if (auth.status === 'checking') {
    return (
      <main className="app auth-app">
        <header className="topbar">
          <Brand />
        </header>
        <p className="notice" role="status" aria-live="polite">
          Checking sign-in…
        </p>
      </main>
    )
  }

  if (auth.status === 'unavailable') {
    return (
      <main className="app auth-app">
        <header className="topbar">
          <Brand />
        </header>
        <section className="auth-shell" aria-labelledby="auth-unavailable-title">
          <h1 className="auth-title" id="auth-unavailable-title">
            Could not check sign-in
          </h1>
          <p className="auth-error" role="alert">
            Could not reach the terminal server. Check your connection and try again.
          </p>
          <button
            type="button"
            className="new-session"
            onClick={() => {
              setAuth({ status: 'checking' })
              setAuthAttempt((attempt) => attempt + 1)
            }}
          >
            Try again
          </button>
        </section>
      </main>
    )
  }

  if (auth.status === 'signed-out') {
    return (
      <SignIn
        configured={auth.configured}
        methods={auth.methods}
        onSignedIn={(email) => {
          setStatus('connecting')
          setNotice('Starting your sandbox…')
          setAuth({ status: 'signed-in', email })
        }}
      />
    )
  }

  const remaining = expiresAt !== null ? expiresAt - now : null
  const workspaceView = usage ? workspaceDisplay(usage) : null
  const terminalTitle =
    runtimeName === 'local'
      ? 'dev@box · Alpine Linux · isolated container'
      : runtimeName === 'managed'
        ? 'Managed cloud sandbox · isolated session'
        : 'Isolated session'
  const savedHint = (
    <>
      Files in <code>/root</code> are saved for your next session: up to 32 MB and 1,000 files
      or folders, with 10 MB per file. Use <code>Upload files</code> to add files to{' '}
      <code>/root</code>, or <code>Download zip</code> to get a copy. Use{' '}
      <code>Reset workspace</code> to empty <code>/root</code>, or{' '}
      <code>Delete workspace</code> to remove the saved copy after the session ends.
    </>
  )

  return (
    <main className="app">
      <header className="topbar">
        <Brand />
        <div className="session-info">
          <span
            className="account"
            title={auth.local ? 'Local development account' : 'Signed-in account'}
          >
            {auth.local ? 'Local development' : auth.email}
          </span>
          <span className={`status status-${status}`} role="status" aria-live="polite">
            <span className="dot" aria-hidden="true" />
            {STATUS_LABEL[status]}
          </span>
          {status === 'ready' && remaining !== null && (
            <span className="timer">Ends in {formatRemaining(remaining)}</span>
          )}
          {status === 'reconnecting' && (
            <button
              type="button"
              className="tool-button"
              onClick={() => reconnectNowRef.current?.()}
            >
              Reconnect
            </button>
          )}
          <button
            type="button"
            className="tool-button"
            onClick={() => fileInputRef.current?.click()}
            disabled={uploading || restarting || status !== 'ready'}
          >
            {uploading ? 'Uploading…' : 'Upload files'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            onChange={(event) => void uploadFiles(event)}
          />
          <button
            type="button"
            className="tool-button"
            onClick={() => void downloadWorkspace()}
            disabled={
              downloading ||
              restarting ||
              status === 'connecting' ||
              status === 'reconnecting' ||
              status === 'error'
            }
          >
            {downloading ? 'Preparing zip…' : 'Download zip'}
          </button>
          <button
            type="button"
            className="new-session"
            onClick={() => void startNewSession()}
            disabled={
              displaced || restarting || status === 'connecting' || status === 'reconnecting'
            }
          >
            {restarting ? 'Starting…' : 'New session'}
          </button>
          {!auth.local && (
            <button
              type="button"
              className="tool-button"
              onClick={() => void signOut()}
              disabled={restarting}
            >
              Sign out
            </button>
          )}
        </div>
      </header>

      {usage && workspaceView && (
        <section
          className={`workspace-panel workspace-${workspaceView.level}`}
          aria-label="Workspace size and limits"
        >
          <div className="workspace-header">
            <div className="workspace-summary">
              <span
                className="workspace-title"
                title="Files in /root are saved when the session ends."
              >
                Workspace
              </span>
              <span className="workspace-size">
                {workspaceView.overBytes
                  ? `Over ${formatSize(usage.maxBytes)}`
                  : `${formatSize(usage.bytes)} / ${formatSize(usage.maxBytes)}`}
              </span>
              <span className="workspace-limit">
                {formatCount(usage.entries)} / {formatCount(usage.maxEntries)} files or folders
              </span>
              <span className="workspace-limit">
                Largest file {formatSize(usage.largestFileBytes)} (limit{' '}
                {formatSize(usage.maxFileBytes)})
              </span>
            </div>
            <div className="workspace-actions">
              <button
                type="button"
                className="workspace-action"
                onClick={() => void resetWorkspace()}
                disabled={resetting || deleting || restarting || uploading}
                title="Remove all files in /root and the saved copy."
              >
                {resetting ? 'Resetting…' : 'Reset workspace'}
              </button>
              <button
                type="button"
                className="workspace-action workspace-action-danger"
                onClick={() => void deleteWorkspace()}
                disabled={deleting || resetting || restarting || uploading || status !== 'ended'}
                title={
                  status === 'ended'
                    ? 'Delete the saved workspace and all its files.'
                    : 'Exit the shell session before deleting the saved workspace.'
                }
              >
                {deleting ? 'Deleting…' : 'Delete workspace'}
              </button>
            </div>
          </div>
          <div
            className="workspace-meter"
            role="progressbar"
            aria-label="Workspace storage used"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={workspaceView.percent}
            aria-valuetext={
              workspaceView.overBytes
                ? `Over ${formatSize(usage.maxBytes)} used`
                : `${formatSize(usage.bytes)} of ${formatSize(usage.maxBytes)} used`
            }
          >
            <span style={{ width: `${workspaceView.percent}%` }} />
          </div>
          {workspaceView.warning && (
            <p className="workspace-warning" role="alert">
              {workspaceView.warning}
            </p>
          )}
        </section>
      )}

      <section className="terminal-shell" aria-label="Terminal">
        <div className="terminal-titlebar">
          <span className="dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span className="terminal-title">{terminalTitle}</span>
        </div>
        <div
          className="terminal-host"
          ref={hostRef}
          aria-label="Interactive terminal. Type commands here."
        />
      </section>

      <p className="notice" role="status" aria-live="polite">
        {notice}
      </p>
      <p className="hint">
        {runtimeName === 'local' ? (
          <>
            Each account gets its own container with no network access. It stops after 15 minutes,
            and gets one CPU core and 60 seconds of total CPU time. It has <code>python3</code>,{' '}
            <code>node</code> and <code>npm</code>. Sample programs are ready: try{' '}
            <code>python3 hello.py</code> or <code>node hello.js</code>, or edit them with{' '}
            <code>vi hello.py</code>. {savedHint}
          </>
        ) : runtimeName === 'managed' ? (
          <>
            Each account gets its own isolated cloud sandbox with no network access. It stops
            after 15 minutes. The available tools depend on the server template. {savedHint}
          </>
        ) : (
          <>
            Each account gets its own isolated sandbox with no network access. It stops after 15
            minutes. {savedHint}
          </>
        )}
      </p>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
