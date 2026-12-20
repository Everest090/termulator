export type SignInMethods = { github: boolean; code: boolean }

export type AuthCheckResult =
  | { status: 'unavailable' }
  | { status: 'signed-out'; methods: SignInMethods }
  | { status: 'signed-in'; email: string; local: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Decides which sign-in screen to show after asking /api/auth/me.
 * A network error, a non-2xx response or a malformed body is unavailable,
 * never a local code sign-in form.
 */
export function resolveAuthResponse(status: number, body: unknown): AuthCheckResult {
  if (status < 200 || status >= 300 || !isRecord(body)) {
    return { status: 'unavailable' }
  }
  if (typeof body.signedIn !== 'boolean') return { status: 'unavailable' }
  if (body.signedIn) {
    if (typeof body.email !== 'string' || !body.email) return { status: 'unavailable' }
    return { status: 'signed-in', email: body.email, local: body.local === true }
  }
  const methods = body.methods
  if (
    !isRecord(methods) ||
    typeof methods.github !== 'boolean' ||
    typeof methods.code !== 'boolean'
  ) {
    return { status: 'unavailable' }
  }
  return {
    status: 'signed-out',
    methods: { github: methods.github, code: methods.code },
  }
}
