import { createHmac, randomBytes } from 'node:crypto'
import { tokensMatch } from './crypto'
import { normalizeEmail } from './email'

const DEFAULT_OAUTH_BASE_URL = 'https://github.com'
const DEFAULT_API_BASE_URL = 'https://api.github.com'
const DEFAULT_TIMEOUT_MS = 10_000
const USER_AGENT = 'coding-terminal'

export const OAUTH_STATE_COOKIE = 'ct_oauth_state'
export const OAUTH_STATE_MAX_AGE_SECONDS = 10 * 60

export type GitHubOAuthOptions = {
  clientId?: string
  clientSecret?: string
  sessionSecret?: string
  oauthBaseUrl?: string
  apiBaseUrl?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export type GitHubCodeExchangeResult =
  | { ok: true; accessToken: string }
  | { ok: false; reason: 'rejected' | 'unavailable' }

export type GitHubEmailsResult =
  | { ok: true; emails: string[] }
  | { ok: false; reason: 'unverified' | 'failed' | 'unavailable' }

function baseUrl(value: string, fallback: string): string {
  const raw = value.trim() || fallback
  return raw.endsWith('/') ? raw : `${raw}/`
}

/**
 * GitHub OAuth client and state owner. The client secret stays on the server.
 * A verified GitHub email is required before the allowlist is checked.
 */
export class GitHubOAuth {
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly sessionSecret: string
  private readonly oauthBaseUrl: string
  private readonly apiBaseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: GitHubOAuthOptions = {}) {
    this.clientId = (options.clientId ?? process.env.GITHUB_OAUTH_CLIENT_ID ?? '').trim()
    this.clientSecret = (
      options.clientSecret ??
      process.env.GITHUB_OAUTH_CLIENT_SECRET ??
      ''
    ).trim()
    const configuredSecret = (
      options.sessionSecret ??
      process.env.TERMINAL_SESSION_SECRET ??
      ''
    ).trim()
    this.sessionSecret = configuredSecret || randomBytes(32).toString('hex')
    this.oauthBaseUrl = baseUrl(
      options.oauthBaseUrl ?? process.env.TERMINAL_GITHUB_OAUTH_BASE_URL ?? '',
      DEFAULT_OAUTH_BASE_URL,
    )
    this.apiBaseUrl = baseUrl(
      options.apiBaseUrl ?? process.env.TERMINAL_GITHUB_API_BASE_URL ?? '',
      DEFAULT_API_BASE_URL,
    )
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  }

  configured(): boolean {
    return this.clientId.length > 0 && this.clientSecret.length > 0
  }

  authorizeUrl(redirectUri: string, state: string): string {
    const url = new URL('login/oauth/authorize', this.oauthBaseUrl)
    url.searchParams.set('client_id', this.clientId)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('scope', 'user:email')
    url.searchParams.set('state', state)
    return url.toString()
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

  private async request(url: URL, init: RequestInit): Promise<Response | null> {
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: AbortSignal.timeout(this.timeoutMs),
      })
    } catch {
      return null
    }
  }

  async exchangeCode(code: string, redirectUri: string): Promise<GitHubCodeExchangeResult> {
    const response = await this.request(new URL('login/oauth/access_token', this.oauthBaseUrl), {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        code,
        redirect_uri: redirectUri,
      }).toString(),
    })
    if (!response) return { ok: false, reason: 'unavailable' }
    if (!response.ok) {
      return {
        ok: false,
        reason: response.status >= 500 || response.status === 429 ? 'unavailable' : 'rejected',
      }
    }
    const data = (await response.json().catch(() => null)) as {
      access_token?: unknown
      error?: unknown
    } | null
    if (!data || typeof data !== 'object') return { ok: false, reason: 'unavailable' }
    if (typeof data.error === 'string' && data.error.length > 0) {
      return { ok: false, reason: 'rejected' }
    }
    const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : ''
    if (!accessToken) return { ok: false, reason: 'rejected' }
    return { ok: true, accessToken }
  }

  /** Returns verified emails, with the primary address first. */
  async fetchVerifiedEmails(accessToken: string): Promise<GitHubEmailsResult> {
    const emailsUrl = new URL('user/emails', this.apiBaseUrl)
    emailsUrl.searchParams.set('per_page', '100')
    const response = await this.request(emailsUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': USER_AGENT,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    })
    if (!response) return { ok: false, reason: 'unavailable' }
    if (!response.ok) {
      return {
        ok: false,
        reason: response.status >= 500 || response.status === 429 ? 'unavailable' : 'failed',
      }
    }
    const data = (await response.json().catch(() => null)) as unknown
    if (!Array.isArray(data)) return { ok: false, reason: 'unavailable' }
    const verified: { email: string; primary: boolean }[] = []
    for (const entry of data) {
      if (!entry || typeof entry !== 'object') continue
      const { email, primary, verified: isVerified } = entry as {
        email?: unknown
        primary?: unknown
        verified?: unknown
      }
      if (isVerified !== true) continue
      const normalized = normalizeEmail(email)
      if (!normalized) continue
      verified.push({ email: normalized, primary: primary === true })
    }
    if (verified.length === 0) return { ok: false, reason: 'unverified' }
    const primary = verified.filter((entry) => entry.primary).map((entry) => entry.email)
    const others = verified.filter((entry) => !entry.primary).map((entry) => entry.email)
    return { ok: true, emails: [...new Set([...primary, ...others])] }
  }
}
