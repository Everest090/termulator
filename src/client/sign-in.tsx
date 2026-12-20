import { useEffect, useState, type FormEvent } from 'react'
import type { SignInMethods } from './auth-response'
import { Brand } from './brand'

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

export function SignIn({
  methods,
  onSignedIn,
}: {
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

  const setupNeeded = !methods.github && !methods.code

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!methods.code || submitting) return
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
        {setupNeeded ? (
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
