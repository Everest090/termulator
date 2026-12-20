export type SignInMethods = { github: boolean; code: boolean }

export type AuthCheckResult =
  | { status: 'unavailable' }
  | { status: 'signed-out'; configured: boolean; methods: SignInMethods }
  | { status: 'signed-in'; email: string; local: boolean }

/**
 * Decides which sign-in screen to show after asking /api/auth/me.
 * A network error, a non-2xx response or a malformed body is unavailable,
 * never a local code sign-in form.
 */
export function resolveAuthResponse(status: number, body: unknown): AuthCheckResult {
  if (status < 200 || status >= 300) return { status: 'unavailable' }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 'unavailable' }
  }
  const data = body as Record<string, unknown>
  if (typeof data.signedIn !== 'boolean') return { status: 'unavailable' }
  if (data.signedIn) {
    if (typeof data.email !== 'string' || !data.email) return { status: 'unavailable' }
    return { status: 'signed-in', email: data.email, local: data.local === true }
  }
  const methods =
    data.methods && typeof data.methods === 'object' && !Array.isArray(data.methods)
      ? (data.methods as Record<string, unknown>)
      : null
  return {
    status: 'signed-out',
    configured: data.configured !== false,
    methods: {
      github: methods?.github === true,
      code: methods?.code !== false,
    },
  }
}
