import { randomBytes } from 'node:crypto'

export type FakeGitHubEmail = {
  email: string
  primary?: boolean
  verified?: boolean
  visibility?: string
}

export type FakeGitHubOAuthOptions = {
  hostname?: string
  port?: number
  clientId?: string
  clientSecret?: string
  email?: string
  emails?: FakeGitHubEmail[]
}

export type FakeTokenExchangeResponse = {
  status: number
  body?: unknown
}

export type FakeEmailsResponse = {
  status?: number
  body?: unknown
  /** Send a response with no body, such as a truncated or empty 200. */
  emptyBody?: boolean
}

export type FakeGitHubOAuthServer = {
  /** URL for the host itself (127.0.0.1 when bound to 0.0.0.0). */
  localUrl: string
  /** URL the server is bound to. */
  url: string
  clientId: string
  clientSecret: string
  readonly requests: string[]
  setEmails(emails: FakeGitHubEmail[]): void
  /** Override the token exchange HTTP response for failure-path tests. */
  setTokenExchangeResponse(response: FakeTokenExchangeResponse | null): void
  /** Override the emails API HTTP response for failure-path tests. */
  setEmailsResponse(response: FakeEmailsResponse | null): void
  denyAuthorization(deny?: boolean): void
  stop(): Promise<void>
}

/**
 * Small fake GitHub OAuth provider for local tests and the production image
 * smoke check. It supports the authorize redirect, one-time code exchange, and
 * the verified email list.
 */
export async function startFakeGitHubOAuthServer(
  options: FakeGitHubOAuthOptions = {},
): Promise<FakeGitHubOAuthServer> {
  const hostname = options.hostname ?? '127.0.0.1'
  const clientId = options.clientId ?? 'fake-github-client-id'
  const clientSecret = options.clientSecret ?? 'fake-github-client-secret'
  const requests: string[] = []
  const codes = new Map<string, string>()
  const tokens = new Set<string>()
  let emails: FakeGitHubEmail[] = options.emails ?? [
    {
      email: options.email ?? 'e2b-image-smoke@example.test',
      primary: true,
      verified: true,
      visibility: 'private',
    },
  ]
  let deny = false
  let tokenExchangeResponse: FakeTokenExchangeResponse | null = null
  let emailsResponse: FakeEmailsResponse | null = null

  const server = Bun.serve({
    hostname,
    port: options.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url)
      requests.push(`${req.method} ${url.pathname}`)

      if (req.method === 'GET' && url.pathname === '/login/oauth/authorize') {
        const redirectUri = url.searchParams.get('redirect_uri')
        const state = url.searchParams.get('state')
        const scope = url.searchParams.get('scope') ?? ''
        if (
          url.searchParams.get('client_id') !== clientId ||
          !redirectUri ||
          !state ||
          !scope.split(/\s+/).includes('user:email')
        ) {
          return new Response('Bad authorize request', { status: 400 })
        }
        const callback = new URL(redirectUri)
        callback.searchParams.set('state', state)
        if (deny) {
          callback.searchParams.set('error', 'access_denied')
        } else {
          const code = randomBytes(12).toString('hex')
          codes.set(code, redirectUri)
          callback.searchParams.set('code', code)
        }
        return new Response(null, {
          status: 302,
          headers: { Location: callback.toString(), 'Cache-Control': 'no-store' },
        })
      }

      if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
        if (tokenExchangeResponse) {
          return Response.json(
            tokenExchangeResponse.body ?? { error: 'server_error' },
            { status: tokenExchangeResponse.status },
          )
        }
        const body = new URLSearchParams(await req.text())
        if (
          body.get('client_id') !== clientId ||
          body.get('client_secret') !== clientSecret
        ) {
          return Response.json({ error: 'incorrect_client_credentials' }, { status: 200 })
        }
        const code = body.get('code') ?? ''
        const redirectUri = body.get('redirect_uri') ?? ''
        if (!code || codes.get(code) !== redirectUri) {
          return Response.json({ error: 'bad_verification_code' }, { status: 200 })
        }
        codes.delete(code)
        const accessToken = `fake-github-token-${randomBytes(12).toString('hex')}`
        tokens.add(accessToken)
        return Response.json({
          access_token: accessToken,
          token_type: 'bearer',
          scope: 'user:email',
        })
      }

      if (req.method === 'GET' && url.pathname === '/user/emails') {
        const authorization = req.headers.get('authorization') ?? ''
        const token = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
        if (!token || !tokens.has(token)) {
          return Response.json({ message: 'Bad credentials' }, { status: 401 })
        }
        if (emailsResponse) {
          const status = emailsResponse.status ?? 200
          if (emailsResponse.emptyBody) return new Response(null, { status })
          return Response.json(emailsResponse.body ?? null, { status })
        }
        return Response.json(emails)
      }

      return new Response('Not found', { status: 404 })
    },
  })
  const port = server.port
  if (!port) throw new Error('Fake GitHub OAuth server did not get a port.')
  const url = `http://${hostname}:${port}`
  const localHost = hostname === '0.0.0.0' || hostname === '::' ? '127.0.0.1' : hostname
  return {
    url,
    localUrl: `http://${localHost}:${port}`,
    clientId,
    clientSecret,
    requests,
    setEmails(next) {
      emails = next
      emailsResponse = null
    },
    setTokenExchangeResponse(next) {
      tokenExchangeResponse = next
    },
    setEmailsResponse(next) {
      emailsResponse = next
    },
    denyAuthorization(next = true) {
      deny = next
    },
    async stop() {
      await server.stop(true)
    },
  }
}
