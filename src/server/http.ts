import { tokensMatch } from './crypto'

export const SESSION_COOKIE = 'ct_session'
export const SESSION_COOKIE_MAX_AGE_SECONDS = 24 * 60 * 60
const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get('cookie')
  if (!header) return null
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=') || null
  }
  return null
}

export function sessionIdFrom(req: Request): string | null {
  const value = cookieValue(req, SESSION_COOKIE)
  return value && SESSION_ID_PATTERN.test(value) ? value : null
}

// Add Secure when a proxy reports HTTPS, so the cookie never travels in clear text.
function secureSuffix(req: Request): string {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return proto === 'https' ? '; Secure' : ''
}

export function cookieHeader(
  req: Request,
  name: string,
  value: string,
  maxAgeSeconds: number,
): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secureSuffix(req)}`
}

export function clearCookieHeader(req: Request, name: string): string {
  return cookieHeader(req, name, '', 0)
}

export function bearerTokenMatches(req: Request, expected: string): boolean {
  if (!expected) return false
  const match = /^Bearer\s+(.+)$/i.exec((req.headers.get('authorization') ?? '').trim())
  return Boolean(match && tokensMatch(match[1]!.trim(), expected))
}

export async function readBodyLimited(
  req: Request,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) return null
  if (!req.body) return new Uint8Array(0)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > limit) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {}
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

const MAX_JSON_BODY_BYTES = 4096

type JsonObjectResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 413 | 415 }

/** Reads a small JSON object body for API requests. */
export async function readJsonObject(req: Request): Promise<JsonObjectResult> {
  const mediaType = (req.headers.get('content-type') ?? '')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase()
  if (mediaType !== 'application/json') return { ok: false, status: 415 }
  const bodyBytes = await readBodyLimited(req, MAX_JSON_BODY_BYTES)
  if (!bodyBytes) return { ok: false, status: 413 }
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(bodyBytes))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400 }
    }
    return { ok: true, body: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400 }
  }
}

function responseHeaders(
  base: Record<string, string>,
  cookies: string[],
  extraHeaders: Record<string, string>,
): Headers {
  const headers = new Headers({ ...base, ...extraHeaders })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return headers
}

export function json(
  body: unknown,
  status = 200,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = responseHeaders(
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' },
    cookies,
    extraHeaders,
  )
  return new Response(JSON.stringify(body), { status, headers })
}

export function redirectResponse(
  location: string,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
  status = 303,
): Response {
  const headers = responseHeaders(
    { Location: location, 'Cache-Control': 'private, no-store' },
    cookies,
    extraHeaders,
  )
  return new Response(null, { status, headers })
}
