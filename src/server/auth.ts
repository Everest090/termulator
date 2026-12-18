import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const AUTH_COOKIE = 'ct_user'
export const AUTH_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60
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
}

export type SignInResult =
  | { ok: true; email: string }
  | { ok: false; error: string }

const WRONG_CREDENTIALS = 'Email or sign-in code is not correct.'
export const SIGN_IN_NOT_CONFIGURED = 'Sign-in is not set up on this server.'

/**
 * Simple allowlist sign-in. An allowed email and the shared sign-in code
 * create a signed, HttpOnly cookie. No external auth service is needed.
 */
export class AllowlistAuth {
  private readonly allowedEmails: Set<string>
  private readonly signInCode: string
  private readonly sessionSecret: string
  private readonly stableSessionSecret: boolean

  constructor(options: AllowlistAuthOptions = {}) {
    const rawEmails = options.allowedEmails ?? process.env.TERMINAL_ALLOWED_EMAILS ?? ''
    this.allowedEmails = new Set(
      rawEmails
        .split(/[\s,]+/)
        .map(normalizeEmail)
        .filter((email): email is string => email !== null),
    )
    this.signInCode = (options.signInCode ?? process.env.TERMINAL_SIGN_IN_CODE ?? '').trim()
    const configuredSecret = (
      options.sessionSecret ??
      process.env.TERMINAL_SESSION_SECRET ??
      ''
    ).trim()
    this.stableSessionSecret = configuredSecret.length > 0
    this.sessionSecret = configuredSecret || randomBytes(32).toString('hex')
  }

  configured(): boolean {
    return this.allowedEmails.size > 0 && this.signInCode.length > 0
  }

  /** False when the server made a random secret and sign-ins end at restart. */
  hasStableSessionSecret(): boolean {
    return this.stableSessionSecret
  }

  signIn(emailInput: unknown, codeInput: unknown): SignInResult {
    if (!this.configured()) return { ok: false, error: SIGN_IN_NOT_CONFIGURED }
    const email = normalizeEmail(emailInput)
    const code = typeof codeInput === 'string' ? codeInput.trim() : ''
    const codeMatches = safeEqual(code, this.signInCode)
    const allowed = email !== null && this.allowedEmails.has(email)
    if (!allowed || !codeMatches) return { ok: false, error: WRONG_CREDENTIALS }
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
}
