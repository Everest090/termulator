import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  dockerRunArgs,
  E2B_SMOKE_EMAIL,
  E2B_SMOKE_IMAGE,
  E2B_SMOKE_OAUTH_CLIENT_ID,
  E2B_SMOKE_OAUTH_CLIENT_SECRET,
  E2B_SMOKE_SESSION_SECRET,
  runTerminalSession,
} from '../scripts/e2b-image-smoke'
import { startFakeGitHubOAuthServer } from '../scripts/fake-github-oauth'
import { workspaceIdForEmail } from '../src/server/auth'
import { projectRoot } from '../src/server/container'
import { freePort, waitFor } from './e2e-helpers'
import { authTestEnv } from './test-helpers'

setDefaultTimeout(60_000)

test('image E2B smoke container args use production GitHub OAuth without real secrets in arguments', () => {
  const withTemplate = dockerRunArgs({ image: E2B_SMOKE_IMAGE, hasTemplate: true })
  expect(withTemplate).toContain('--name')
  expect(withTemplate).toContain('coding-terminal-e2b-smoke')
  expect(withTemplate).toContain('127.0.0.1:3000:3000')
  expect(withTemplate).toContain('coding-terminal-e2b-smoke-data:/data/workspaces')
  expect(withTemplate).toContain('--add-host')
  expect(withTemplate).toContain('host.docker.internal:host-gateway')
  expect(withTemplate).toContain(`TERMINAL_ALLOWED_EMAILS=${E2B_SMOKE_EMAIL}`)
  expect(withTemplate).toContain(`GITHUB_OAUTH_CLIENT_ID=${E2B_SMOKE_OAUTH_CLIENT_ID}`)
  expect(withTemplate).toContain(
    `GITHUB_OAUTH_CLIENT_SECRET=${E2B_SMOKE_OAUTH_CLIENT_SECRET}`,
  )
  expect(withTemplate).toContain('TERMINAL_GITHUB_OAUTH_BASE_URL=http://host.docker.internal:18081')
  expect(withTemplate).toContain('TERMINAL_GITHUB_API_BASE_URL=http://host.docker.internal:18081')
  expect(withTemplate).toContain('TERMINAL_PUBLIC_URL=http://127.0.0.1:3000')
  expect(withTemplate).toContain(`TERMINAL_SESSION_SECRET=${E2B_SMOKE_SESSION_SECRET}`)
  expect(withTemplate).not.toContain('TERMINAL_SIGN_IN_CODE')
  expect(withTemplate.slice(-1)).toEqual([E2B_SMOKE_IMAGE])
  expect(withTemplate).toContain('--env')
  expect(withTemplate).toContain('E2B_API_KEY')
  expect(withTemplate).toContain('E2B_TEMPLATE')
  // Secrets come from the environment, not from command arguments.
  expect(withTemplate.join(' ')).not.toContain('E2B_API_KEY=')
  expect(withTemplate.join(' ')).not.toContain('E2B_TEMPLATE=')
  // The image sets production mode. The test-only startup skip is not passed.
  expect(withTemplate.join(' ')).not.toContain('NODE_ENV')
  expect(withTemplate.join(' ')).not.toContain('TERMINAL_TEST_SKIP_E2B_RESET')

  const noTemplate = dockerRunArgs({ image: E2B_SMOKE_IMAGE, hasTemplate: false })
  expect(noTemplate).not.toContain('E2B_TEMPLATE')
  expect(noTemplate).toContain('E2B_API_KEY')
})

test('image E2B smoke client signs in through GitHub OAuth, runs a command, stops, and checks the saved file', async () => {
  const runtimeDir = join(projectRoot, '.runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const tempRoot = mkdtempSync(join(runtimeDir, 'e2b-image-smoke-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const fakeOAuth = await startFakeGitHubOAuthServer({
    clientId: E2B_SMOKE_OAUTH_CLIENT_ID,
    clientSecret: E2B_SMOKE_OAUTH_CLIENT_SECRET,
    email: E2B_SMOKE_EMAIL,
  })
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      CONTAINER_RUNTIME: 'local',
      NODE_ENV: 'production',
      TERMINAL_ALLOWED_EMAILS: E2B_SMOKE_EMAIL,
      TERMINAL_SIGN_IN_CODE: '',
      GITHUB_OAUTH_CLIENT_ID: fakeOAuth.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: fakeOAuth.clientSecret,
      TERMINAL_GITHUB_OAUTH_BASE_URL: fakeOAuth.url,
      TERMINAL_GITHUB_API_BASE_URL: fakeOAuth.url,
      TERMINAL_PUBLIC_URL: base,
      TERMINAL_SESSION_SECRET: E2B_SMOKE_SESSION_SECRET,
      TERMINAL_LOCAL_OPEN: '',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(tempRoot, 'instances'),
      TERMINAL_WORKSPACES_DIR: workspacesDir,
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor(
      'local smoke server health',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          const data = (await response.json()) as {
            ok?: boolean
            containerImageReady?: boolean
            authConfigured?: boolean
            signInRequired?: boolean
          }
          return Boolean(
            data.ok &&
              data.containerImageReady &&
              data.authConfigured &&
              data.signInRequired,
          )
        } catch {
          return false
        }
      },
      30_000,
    )

    const result = await runTerminalSession(base, { expectManagedQuotas: false })
    const savedPath = join(
      workspacesDir,
      workspaceIdForEmail(result.email),
      'root',
      'e2b-image-smoke.txt',
    )
    expect(readFileSync(savedPath, 'utf8')).toBe(result.savedContent)
    expect(
      fakeOAuth.requests.filter((item) => item === 'POST /login/oauth/access_token').length,
    ).toBe(1)
  } finally {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    await fakeOAuth.stop()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
