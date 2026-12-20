import { AUTH_COOKIE, AUTH_COOKIE_MAX_AGE_SECONDS } from './auth'

export const SESSION_COOKIE = 'ct_session'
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
export function secureSuffix(req: Request): string {
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return proto === 'https' ? '; Secure' : ''
}

export function authCookieHeader(req: Request, token: string): string {
  return `${AUTH_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${AUTH_COOKIE_MAX_AGE_SECONDS}${secureSuffix(req)}`
}

export function sessionCookieHeader(req: Request, id: string): string {
  return `${SESSION_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secureSuffix(req)}`
}

export function clearCookieHeader(req: Request, name: string): string {
  return `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureSuffix(req)}`
}

export function json(
  body: unknown,
  status = 200,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(JSON.stringify(body), { status, headers })
}

export function redirectResponse(
  location: string,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
  status = 303,
): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'private, no-store',
    ...extraHeaders,
  })
  for (const cookie of cookies) headers.append('Set-Cookie', cookie)
  return new Response(null, { status, headers })
}
