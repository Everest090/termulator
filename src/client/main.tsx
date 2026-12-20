import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveAuthResponse, type AuthCheckResult } from './auth-response'
import { Brand } from './brand'
import { SignIn } from './sign-in'
import { useTerminalConnection, type TerminalStatus } from './terminal-connection'
import './style.css'

type AuthState = { status: 'checking' } | AuthCheckResult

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

const STATUS_LABEL: Record<TerminalStatus, string> = {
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

function sessionIsActive(current: TerminalStatus): boolean {
  return current === 'ready' || current === 'connecting' || current === 'reconnecting'
}

function App() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const usageRefreshPausedRef = useRef(false)
  const [auth, setAuth] = useState<AuthState>({ status: 'checking' })
  const [authAttempt, setAuthAttempt] = useState(0)
  const [status, setStatus] = useState<TerminalStatus>('connecting')
  const [notice, setNotice] = useState('Starting your sandbox…')
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const [restarting, setRestarting] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [usage, setUsage] = useState<WorkspaceUsage | null>(null)
  const [workspaceDeleted, setWorkspaceDeleted] = useState(false)
  const [runtimeName, setRuntimeName] = useState<'local' | 'managed' | null>(null)
  const [displaced, setDisplaced] = useState(false)
  const [hintOpen, setHintOpen] = useState(
    () => typeof window === 'undefined' || !window.matchMedia('(max-width: 640px)').matches,
  )
  const { hostRef, tokenRef, reconnectNowRef } = useTerminalConnection({
    signedIn: auth.status === 'signed-in',
    setStatus,
    setNotice,
    setExpiresAt,
    setNow,
    setDisplaced,
  })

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

  useEffect(() => {
    const query = window.matchMedia('(max-width: 640px)')
    const sync = () => setHintOpen(!query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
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

  async function startNewSession() {
    if (restarting || signingOut) return
    if (
      sessionIsActive(status) &&
      !window.confirm(
        'Start a new session? This ends the current session and stops running commands. Files in /root are saved.',
      )
    ) {
      return
    }
    usageRefreshPausedRef.current = true
    setRestarting(true)
    try {
      const response = await fetch('/api/session/end', { method: 'POST' })
      if (!response.ok) throw new Error(`Session end failed: ${response.status}`)
    } catch {
      usageRefreshPausedRef.current = false
      setRestarting(false)
      setNotice('Could not start a new session. Please try again.')
      return
    }
    window.location.reload()
  }

  async function signOut() {
    if (restarting || signingOut) return
    if (
      sessionIsActive(status) &&
      !window.confirm(
        'Sign out and end the current session? Running commands will stop. Files in /root are saved.',
      )
    ) {
      return
    }
    usageRefreshPausedRef.current = true
    setSigningOut(true)
    try {
      const response = await fetch('/api/auth/sign-out', { method: 'POST' })
      if (!response.ok) throw new Error(`Sign-out failed: ${response.status}`)
    } catch {
      usageRefreshPausedRef.current = false
      setSigningOut(false)
      setNotice('Could not sign out. Please try again.')
      return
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
    const send = (overwrite: string[]) => {
      const form = new FormData()
      for (const file of files) form.append('files', file, file.name)
      const query = overwrite
        .map((name) => `overwrite=${encodeURIComponent(name)}`)
        .join('&')
      return fetch(`/api/workspace/upload${query ? `?${query}` : ''}`, {
        method: 'POST',
        headers: { 'X-Terminal-Token': token },
        body: form,
      })
    }
    try {
      let response = await send([])
      let body = (await response.json().catch(() => null)) as {
        files?: string[]
        error?: string
        existing?: unknown
      } | null
      let replaced: string[] = []
      if (response.status === 409 && Array.isArray(body?.existing)) {
        replaced = body.existing.filter((name): name is string => typeof name === 'string')
        if (replaced.length > 0) {
          const shownExisting = replaced
            .slice(0, 5)
            .map((name) => `- ${name}`)
            .join('\n')
          const extraExisting =
            replaced.length > 5 ? `\n- and ${replaced.length - 5} more` : ''
          const confirmed = window.confirm(
            `These files already exist in /root:\n${shownExisting}${extraExisting}\n\nReplace them?`,
          )
          if (!confirmed) {
            setNotice('Upload canceled. Existing files were not changed.')
            return
          }
          response = await send(replaced)
          body = (await response.json().catch(() => null)) as typeof body
        }
      }
      if (!response.ok) {
        setNotice(body?.error || 'Could not upload the files. Please try again.')
        return
      }
      const names = body?.files ?? []
      const shown = names.slice(0, 3).join(', ')
      const extra = names.length > 3 ? ` and ${names.length - 3} more` : ''
      const replacedText =
        replaced.length === 1
          ? ' (replaced existing file).'
          : replaced.length > 1
            ? ` (replaced ${replaced.length} existing files).`
            : '.'
      setNotice(`Uploaded to /root: ${shown}${extra}${replacedText}`)
      void refreshUsage()
    } catch {
      setNotice('Could not upload the files. Please try again.')
    } finally {
      setUploading(false)
    }
  }

  async function downloadWorkspace() {
    if (downloading || resetting || deleting || workspaceDeleted) return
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
        setWorkspaceDeleted(true)
        setNotice(
          body.deleted
            ? 'Deleted the saved workspace and its files.'
            : 'There was no saved workspace to delete.',
        )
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
        methods={auth.methods}
        onSignedIn={(email) => {
          setStatus('connecting')
          setNotice('Starting your sandbox…')
          setAuth({ status: 'signed-in', email, local: false })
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
  const hintContent =
    runtimeName === 'local' ? (
      <>
        Each account gets its own container with no network access. It stops after 15 minutes, and
        gets one CPU core and 60 seconds of total CPU time. It has <code>python3</code>,{' '}
        <code>node</code> and <code>npm</code>. Sample programs are ready: try{' '}
        <code>python3 hello.py</code> or <code>node hello.js</code>, or edit them with{' '}
        <code>vi hello.py</code>. {savedHint}
      </>
    ) : runtimeName === 'managed' ? (
      <>
        Each account gets its own isolated cloud sandbox with no network access. It stops after 15
        minutes. The available tools depend on the server template. {savedHint}
      </>
    ) : (
      <>
        Each account gets its own isolated sandbox with no network access. It stops after 15
        minutes. {savedHint}
      </>
    )
  const workspaceBusy = resetting || deleting
  const deleteDisabledReason =
    status !== 'ended'
      ? 'Exit the shell to delete the saved workspace.'
      : uploading
        ? 'Wait for the upload to finish before deleting the saved workspace.'
        : ''
  const actionNote = signingOut
    ? 'Signing out. Wait for it to finish.'
    : restarting
      ? 'Starting a new session. Wait for it to finish.'
      : workspaceBusy
        ? 'Wait for the workspace action to finish. Upload and download are paused.'
        : workspaceDeleted
          ? 'Saved workspace deleted. Start a new session to upload or download files.'
          : displaced
            ? 'This session is open in another window. Reload the page to take over.'
            : status === 'ended' && uploading
              ? 'Wait for the upload to finish.'
              : status === 'ended'
                ? 'Upload is off after the shell exits. Start a new session to add files. Download and delete are still available.'
                : ''
  const uploadTitle = signingOut
    ? 'Signing out. Wait for it to finish.'
    : restarting
      ? 'Starting a new session. Wait for it to finish.'
      : uploading
        ? 'Wait for the upload to finish.'
        : workspaceBusy
          ? 'Wait for the workspace action to finish.'
          : displaced
            ? 'Reload the page to take over this session.'
            : status !== 'ready'
              ? 'Start a session before uploading files.'
              : 'Add files to /root.'
  const downloadTitle = signingOut
    ? 'Signing out. Wait for it to finish.'
    : restarting
      ? 'Starting a new session. Wait for it to finish.'
      : displaced
        ? 'Reload the page to take over this session.'
        : workspaceDeleted
          ? 'Start a new session before downloading files.'
          : workspaceBusy
            ? 'Wait for the workspace action to finish.'
            : status === 'connecting' || status === 'reconnecting'
              ? 'Wait for the session to connect.'
              : status === 'error'
                ? 'The session is unavailable. Reload the page to try again.'
                : 'Download the files in /root as workspace.zip.'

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
            disabled={
              uploading ||
              restarting ||
              signingOut ||
              resetting ||
              deleting ||
              displaced ||
              status !== 'ready'
            }
            title={uploadTitle}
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
              signingOut ||
              resetting ||
              deleting ||
              workspaceDeleted ||
              displaced ||
              status === 'connecting' ||
              status === 'reconnecting' ||
              status === 'error'
            }
            title={downloadTitle}
          >
            {downloading ? 'Preparing zip…' : 'Download zip'}
          </button>
          <button
            type="button"
            className="new-session"
            onClick={() => void startNewSession()}
            disabled={
              displaced ||
              restarting ||
              signingOut ||
              status === 'connecting' ||
              status === 'reconnecting'
            }
          >
            {restarting ? 'Starting…' : 'New session'}
          </button>
          {!auth.local && (
            <button
              type="button"
              className="tool-button"
              onClick={() => void signOut()}
              disabled={restarting || signingOut}
            >
              {signingOut ? 'Signing out…' : 'Sign out'}
            </button>
          )}
        </div>
      </header>

      {actionNote && <p className="action-note">{actionNote}</p>}

      {!workspaceDeleted && usage && workspaceView && (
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
                disabled={
                  resetting || deleting || restarting || signingOut || uploading || displaced
                }
                title="Remove all files in /root and the saved copy."
              >
                {resetting ? 'Resetting…' : 'Reset workspace'}
              </button>
              <button
                type="button"
                className="workspace-action workspace-action-danger"
                onClick={() => void deleteWorkspace()}
                disabled={
                  deleting ||
                  resetting ||
                  restarting ||
                  signingOut ||
                  uploading ||
                  displaced ||
                  status !== 'ended'
                }
                title={
                  status === 'ended'
                    ? 'Delete the saved workspace and all its files.'
                    : 'Exit the shell session before deleting the saved workspace.'
                }
                aria-describedby={deleteDisabledReason ? 'delete-workspace-help' : undefined}
              >
                {deleting ? 'Deleting…' : 'Delete workspace'}
              </button>
            </div>
          </div>
          {deleteDisabledReason && (
            <p className="workspace-note" id="delete-workspace-help">
              {deleteDisabledReason}
            </p>
          )}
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
      <details
        className="hint-details"
        open={hintOpen}
        onToggle={(event) => {
          if (event.currentTarget.open !== hintOpen) setHintOpen(event.currentTarget.open)
        }}
      >
        <summary>About this sandbox</summary>
        <p className="hint">{hintContent}</p>
      </details>
    </main>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
