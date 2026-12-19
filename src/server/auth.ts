import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const AUTH_COOKIE = 'ct_user'
export const AUTH_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
export const OAUTH_STATE_COOKIE = 'ct_oauth_state'
export const OAUTH_STATE_MAX_AGE_SECONDS = 10 * 60
export const LOCAL_DEV_EMAIL = 'local@dev.local'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MAX_EMAIL_LENGTH = 254

/** Trims and lowercases an email address. Returns null when it is not valid. */
export function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const email = value.trim().toLowerCase()
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
    return null
  }
  return email
}

function safeEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  const right = createHash('sha256').update(b).digest()
  return timingSafeEqual(left, right)
}

function tokensMatch(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Each signed-in email gets its own saved workspace. The ID is stable across
 * sign-ins and server restarts, so files follow the account.
 */
export function workspaceIdForEmail(email: string): string {
  const hash = createHash('sha256')
    .update(`coding-terminal:workspace:${email.trim().toLowerCase()}`)
    .digest('hex')
  return [
    hash.slice(0, 8),
    hash.slice(8, 12),
    `5${hash.slice(13, 16)}`,
    `a${hash.slice(17, 20)}`,
    hash.slice(20, 32),
  ].join('-')
}

export type AllowlistAuthOptions = {
  allowedEmails?: string
  signInCode?: string
  sessionSecret?: string
  /** True when GitHub OAuth client credentials are set. */
  githubConfigured?: boolean
  /** Shared code is for local development only. Defaults to non-production. */
  allowSharedCode?: boolean
}

export type SignInMethods = {
  github: boolean
  code: boolean
}

export type SignInResult =
  | { ok: true; email: string }
  | { ok: false; error: string }

/** Shared code is allowed for local development and tests, never in production. */
export function sharedCodeAllowed(
  runtimeName: string,
  nodeEnv = process.env.NODE_ENV,
): boolean {
  if (nodeEnv === 'production') return false
  return runtimeName === 'local' || nodeEnv === 'test'
}

const WRONG_CREDENTIALS = 'Email or sign-in code is not correct.'
export const SIGN_IN_NOT_CONFIGURED = 'Sign-in is not set up on this server.'
export const SHARED_CODE_DISABLED = 'Shared sign-in code is disabled. Sign in with GitHub.'

/**
 * Allowlist sign-in. GitHub OAuth is the production sign-in method. In local
 * development (and tests), the shared sign-in code stays available when GitHub
 * OAuth is not configured. A signed, HttpOnly cookie keeps the session.
 */
export class AllowlistAuth {
  private readonly allowedEmails: Set<string>
  private readonly signInCode: string
  private readonly sessionSecret: string
  private readonly stableSessionSecret: boolean
  private readonly githubConfigured: boolean
  private readonly allowSharedCode: boolean

  constructor(options: AllowlistAuthOptions = {}) {
    const rawEmails = options.allowedEmails ?? process.env.TERMINAL_ALLOWED_EMAILS ?? ''
    this.allowedEmails = new Set(
      rawEmails
        .split(/[\s,]+/)
        .map(normalizeEmail)
        .filter((email): email is string => email !== null),
    )
    this.signInCode = (options.signInCode ?? process.env.TERMINAL_SIGN_IN_CODE ?? '').trim()
    this.githubConfigured = Boolean(options.githubConfigured)
    this.allowSharedCode = options.allowSharedCode ?? process.env.NODE_ENV !== 'production'
    const configuredSecret = (
      options.sessionSecret ??
      process.env.TERMINAL_SESSION_SECRET ??
      ''
    ).trim()
    this.stableSessionSecret = configuredSecret.length > 0
    this.sessionSecret = configuredSecret || randomBytes(32).toString('hex')
  }

  private githubReady(): boolean {
    return this.githubConfigured && this.allowedEmails.size > 0
  }

  private sharedCodeReady(): boolean {
    return (
      this.allowedEmails.size > 0 &&
      this.allowSharedCode &&
      this.signInCode.length > 0 &&
      !this.githubReady()
    )
  }

  configured(): boolean {
    return this.githubReady() || this.sharedCodeReady()
  }

  methods(): SignInMethods {
    return { github: this.githubReady(), code: this.sharedCodeReady() }
  }

  /** Checks the allowlist and returns the normalized email. */
  allowedEmail(emailInput: unknown): string | null {
    const email = normalizeEmail(emailInput)
    return email && this.allowedEmails.has(email) ? email : null
  }

  /** False when the server made a random secret and sign-ins end at restart. */
  hasStableSessionSecret(): boolean {
    return this.stableSessionSecret
  }

  /** Local development shared-code sign-in. Disabled in production. */
  signIn(emailInput: unknown, codeInput: unknown): SignInResult {
    if (!this.sharedCodeReady()) {
      return {
        ok: false,
        error: this.githubReady() ? SHARED_CODE_DISABLED : SIGN_IN_NOT_CONFIGURED,
      }
    }
    const email = this.allowedEmail(emailInput)
    const code = typeof codeInput === 'string' ? codeInput.trim() : ''
    const codeMatches = safeEqual(code, this.signInCode)
    if (!email || !codeMatches) return { ok: false, error: WRONG_CREDENTIALS }
    return { ok: true, email }
  }

  createToken(email: string, now = Date.now()): string {
    const normalized = email.trim().toLowerCase()
    const payload = Buffer.from(
      JSON.stringify({ email: normalized, exp: now + AUTH_COOKIE_MAX_AGE_SECONDS * 1000 }),
    ).toString('base64url')
    const signature = createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url')
    return `${payload}.${signature}`
  }

  /** Returns the signed-in email when the token is valid and still allowed. */
  verifyToken(token: string | null | undefined, now = Date.now()): string | null {
    if (!token) return null
    const parts = token.split('.')
    if (parts.length !== 2) return null
    const [payload, signature] = parts
    if (!payload || !signature) return null
    const expected = createHmac('sha256', this.sessionSecret)
      .update(payload)
      .digest('base64url')
    if (!tokensMatch(signature, expected)) return null
    let data: unknown
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    } catch {
      return null
    }
    if (!data || typeof data !== 'object') return null
    const { email, exp } = data as { email?: unknown; exp?: unknown }
    if (typeof email !== 'string' || typeof exp !== 'number' || !Number.isFinite(exp)) {
      return null
    }
    if (exp <= now) return null
    const normalized = normalizeEmail(email)
    if (!normalized || normalized !== email || !this.allowedEmails.has(normalized)) {
      return null
    }
    return normalized
  }

  /**
   * Signed OAuth state with a short expiry. The same value goes in the
   * authorize URL and an HttpOnly cookie, so a callback must match both and
   * must not be expired or tampered with.
   */
  createOAuthState(now = Date.now()): string {
    const expiresAt = now + OAUTH_STATE_MAX_AGE_SECONDS * 1000
    const payload = `${randomBytes(24).toString('base64url')}.${expiresAt}`
    const signature = createHmac('sha256', this.sessionSecret)
      .update(`oauth-state:${payload}`)
      .digest('base64url')
    return `${payload}.${signature}`
  }

  verifyOAuthState(state: string | null | undefined, now = Date.now()): boolean {
    if (!state) return false
    const parts = state.split('.')
    if (parts.length !== 3) return false
    const [nonce, expiresText, signature] = parts
    if (!nonce || !expiresText || !signature) return false
    const expiresAt = Number(expiresText)
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false
    const expected = createHmac('sha256', this.sessionSecret)
      .update(`oauth-state:${nonce}.${expiresText}`)
      .digest('base64url')
    return tokensMatch(signature, expected)
  }
}
