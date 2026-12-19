export const TEST_ALLOWED_EMAILS = 'alice@example.test,bob@example.test'
export const TEST_SIGN_IN_CODE = 'test-sign-in-code'
export const TEST_SESSION_SECRET = 'test-session-secret-0123456789abcdef'

export type CookieJar = Map<string, string>

export function authTestEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    TERMINAL_ALLOWED_EMAILS: TEST_ALLOWED_EMAILS,
    TERMINAL_SIGN_IN_CODE: TEST_SIGN_IN_CODE,
    TERMINAL_SESSION_SECRET: TEST_SESSION_SECRET,
    TERMINAL_LOCAL_OPEN: '',
    TERMINAL_HOST: '',
    GITHUB_OAUTH_CLIENT_ID: '',
    GITHUB_OAUTH_CLIENT_SECRET: '',
    TERMINAL_PUBLIC_URL: '',
    TERMINAL_GITHUB_OAUTH_BASE_URL: '',
    TERMINAL_GITHUB_API_BASE_URL: '',
  }
}

export function cookieHeader(jar: CookieJar): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ')
}

export function absorbCookies(response: Response, jar: CookieJar): string[] {
  const raw = response.headers.getSetCookie()
  for (const item of raw) {
    const pair = item.split(';')[0]
    const at = pair.indexOf('=')
    if (at > 0) {
      const name = pair.slice(0, at)
      const value = pair.slice(at + 1)
      if (!value) jar.delete(name)
      else jar.set(name, value)
    }
  }
  return raw
}

export async function signIn(
  base: string,
  jar: CookieJar,
  email = 'alice@example.test',
  code = TEST_SIGN_IN_CODE,
): Promise<Response> {
  const response = await fetch(`${base}/api/auth/sign-in`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code }),
  })
  if (response.ok) absorbCookies(response, jar)
  return response
}
