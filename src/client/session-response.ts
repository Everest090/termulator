export type SessionResponseBody = {
  token?: unknown
  error?: unknown
}

export type SessionResponseDecision =
  | { kind: 'token'; token: string }
  | { kind: 'terminal'; message: string }
  | { kind: 'retry'; notice?: string }

const SIGN_IN_EXPIRED_MESSAGE =
  'Your sign-in has expired. Reload the page to sign in again.'
const SESSION_START_FAILED_MESSAGE =
  'Could not start a session. Reload the page to try again.'
const TEMPORARILY_UNAVAILABLE_MESSAGE =
  'The server is temporarily unavailable. Reconnecting to your session…'

/**
 * Decides what the page should do after asking /api/session for a token.
 * Keeps terminal errors and retriable errors separate, with the same messages
 * the page shows to the user.
 */
export function resolveSessionResponse(
  status: number,
  body: SessionResponseBody | null,
): SessionResponseDecision {
  if (status === 401) {
    return { kind: 'terminal', message: SIGN_IN_EXPIRED_MESSAGE }
  }

  const token = typeof body?.token === 'string' && body.token ? body.token : null
  if (status >= 200 && status < 300 && token) {
    return { kind: 'token', token }
  }

  const error = typeof body?.error === 'string' && body.error ? body.error : undefined
  if (status === 503) {
    return {
      kind: 'retry',
      notice: error || TEMPORARILY_UNAVAILABLE_MESSAGE,
    }
  }
  if (status >= 400 && status < 500) {
    return {
      kind: 'terminal',
      message: error || SESSION_START_FAILED_MESSAGE,
    }
  }

  // Network failures, other server errors and malformed responses retry with
  // the default "Connection lost" notice.
  return { kind: 'retry' }
}
