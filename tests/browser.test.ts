import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test'
import { closeSync, existsSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page, type Route } from 'playwright'
import { projectRoot, rootfsReady } from '../src/server/container'
import {
  authTestEnv,
  freePort,
  runtimeTempDir,
  sleep,
  TEST_SIGN_IN_CODE,
  verifyZip,
  waitFor,
} from './test-helpers'

setDefaultTimeout(90_000)

function prerequisiteProblem(): string {
  if (!existsSync(join(projectRoot, 'dist', 'index.html'))) {
    return 'The page is not built. Run "bun run build".'
  }
  try {
    if (!existsSync(chromium.executablePath())) {
      return 'Chromium is not installed. Run "bunx playwright install --with-deps chromium".'
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return `Chromium is not available: ${message.split('\n')[0]}`
  }
  return ''
}

const initialProblem = prerequisiteProblem()
const browserRequired = Boolean(
  process.env.CI || process.env.TERMINAL_BROWSER_TEST_REQUIRED === '1',
)
const skipBrowserTests = !browserRequired && initialProblem !== ''
if (skipBrowserTests) console.warn(`Browser tests skipped: ${initialProblem}`)

let browser: Browser | null = null
let browserProblem = initialProblem
const browserTest = test.skipIf(skipBrowserTests)

beforeAll(async () => {
  if (skipBrowserTests) return
  if (!existsSync(join(projectRoot, 'dist', 'index.html'))) {
    browserProblem = 'The page is not built. Run "bun run build".'
    return
  }
  try {
    browser = await chromium.launch()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    browserProblem = `Chromium could not start: ${message.split('\n')[0]}`
  }
})

/**
 * Bun 1.3.14 closes the two extra stdio pipes that Playwright gives Chromium
 * (stdio index 3 and 4) a second time when the child process handle is
 * garbage collected (oven-sh/bun#47561). If those fd numbers are in use by
 * then, the stale close breaks an unrelated socket, pipe or pidfd in this
 * test process: a stalled read, a lost child exit event or EBADF. Open
 * harmless placeholder fds so the stale close lands on them, collect now,
 * then close the placeholders so later test files start with no stale close.
 */
async function defusePlaywrightPipeDoubleClose(): Promise<void> {
  const sponge: number[] = []
  try {
    for (let i = 0; i < 256; i++) sponge.push(openSync('/dev/null', 'r'))
    for (let i = 0; i < 4; i++) {
      Bun.gc(true)
      await sleep(20)
    }
  } catch {
    // Best effort: a missing /dev/null must not hide the browser test result.
  } finally {
    for (const fd of sponge) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

afterAll(async () => {
  try {
    await browser?.close()
  } finally {
    browser = null
    await defusePlaywrightPipeDoubleClose()
  }
})

function requireBrowser(): Browser {
  if (browser) return browser
  const message = browserProblem || 'Chromium is not available.'
  const separator = /[.!?]$/.test(message) ? ' ' : '. '
  throw new Error(
    message.includes('playwright install')
      ? message
      : `${message}${separator}Run "bunx playwright install --with-deps chromium".`,
  )
}

type PageServer = {
  base: string
  dir: string
  proc: ReturnType<typeof Bun.spawn>
}

async function startPageServer(): Promise<PageServer> {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }
  const port = await freePort()
  const dir = runtimeTempDir('browser-')
  const base = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, 'src/server/index.ts'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...authTestEnv(),
      CONTAINER_RUNTIME: 'local',
      TERMINAL_LOCAL_OPEN: '',
      TERMINAL_MAX_SESSIONS: '',
      PORT: String(port),
      TERMINAL_INSTANCES_DIR: join(dir, 'instances'),
      TERMINAL_WORKSPACES_DIR: join(dir, 'workspaces'),
    },
    stdout: 'ignore',
    stderr: 'ignore',
  })
  try {
    await waitFor(
      'browser test server health',
      async () => {
        try {
          const response = await fetch(`${base}/api/health`)
          if (!response.ok) return false
          const health = (await response.json()) as {
            ok?: boolean
            containerImageReady?: boolean
            runtime?: string
            authConfigured?: boolean
            signInRequired?: boolean
          }
          return Boolean(
            health.ok &&
              health.containerImageReady &&
              health.runtime === 'local' &&
              health.authConfigured &&
              health.signInRequired,
          )
        } catch {
          return false
        }
      },
      10_000,
    )
  } catch (error) {
    try {
      proc.kill('SIGKILL')
    } catch {}
    await proc.exited
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return { base, dir, proc }
}

async function stopPageServer(server: PageServer): Promise<void> {
  try {
    try {
      server.proc.kill('SIGTERM')
    } catch {}
    await Promise.race([server.proc.exited, sleep(5_000)])
    if (server.proc.exitCode === null) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
    }
    await server.proc.exited
  } finally {
    rmSync(server.dir, { recursive: true, force: true })
  }
}

type PageFixture = { server: PageServer; context: BrowserContext; page: Page }

async function withPage(
  activeBrowser: Browser,
  run: (fixture: PageFixture) => Promise<void>,
  options: {
    acceptDownloads?: boolean
    prepare?: (context: BrowserContext) => Promise<void>
  } = {},
): Promise<void> {
  const server = await startPageServer()
  let context: BrowserContext | null = null
  try {
    context = await activeBrowser.newContext({
      acceptDownloads: options.acceptDownloads === true,
    })
    if (options.prepare) await options.prepare(context)
    const page = await context.newPage()
    await run({ server, context, page })
  } finally {
    try {
      await context?.close()
    } catch {}
    await stopPageServer(server)
  }
}

async function terminalText(page: Page): Promise<string> {
  try {
    return await page.locator('.xterm-rows').innerText({ timeout: 1000 })
  } catch {
    return ''
  }
}

async function statusTexts(page: Page): Promise<string[]> {
  try {
    return await page.getByRole('status').allInnerTexts()
  } catch {
    return []
  }
}

async function waitForStatus(page: Page, label: string): Promise<void> {
  await waitFor(
    `browser status ${label}`,
    async () => (await statusTexts(page)).some((text) => text.trim() === label),
    20_000,
  )
}

async function waitForNotice(page: Page, text: string): Promise<void> {
  await waitFor(
    `notice containing ${text}`,
    async () => (await statusTexts(page)).some((value) => value.includes(text)),
    15_000,
  )
}

async function waitForTerminal(page: Page, text: string): Promise<void> {
  await waitFor(
    `terminal output containing ${text}`,
    async () => (await terminalText(page)).includes(text),
    20_000,
  )
}

async function runTerminalCommand(page: Page, command: string): Promise<void> {
  await page.getByRole('region', { name: 'Terminal' }).click()
  await page.keyboard.type(command)
  await page.keyboard.press('Enter')
}

async function runTaggedCommand(page: Page, label: string, body: string): Promise<string> {
  const tag = Math.random().toString(36).slice(2, 8)
  await runTerminalCommand(page, `T=${tag}; ${body}; echo "${label}-$T-END"`)
  await waitForTerminal(page, `${label}-${tag}-END`)
  return tag
}

async function signInThroughPage(page: Page, base: string): Promise<void> {
  await page.goto(base)
  await page.getByLabel('Email address').waitFor({ timeout: 15_000 })
  await page.getByLabel('Email address').fill('alice@example.test')
  await page.getByLabel('Sign-in code').fill(TEST_SIGN_IN_CODE)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await waitForStatus(page, 'Connected')
  await waitForTerminal(page, 'dev@box:')
}

async function waitForWorkspacePanel(page: Page): Promise<void> {
  await page
    .getByRole('region', { name: 'Workspace size and limits' })
    .waitFor({ timeout: 15_000 })
}

async function answerNextConfirm(
  page: Page,
  buttonName: string,
  messagePart: string,
  decision: 'accept' | 'dismiss',
): Promise<void> {
  let message = ''
  page.once('dialog', async (dialog) => {
    message = dialog.message()
    if (decision === 'accept') await dialog.accept()
    else await dialog.dismiss()
  })
  await page.getByRole('button', { name: buttonName, exact: true }).click()
  await waitFor(`confirm dialog for ${buttonName}`, () => message.includes(messagePart), 5_000)
}

function acceptNextConfirm(page: Page, buttonName: string, messagePart: string): Promise<void> {
  return answerNextConfirm(page, buttonName, messagePart, 'accept')
}

function dismissNextConfirm(page: Page, buttonName: string, messagePart: string): Promise<void> {
  return answerNextConfirm(page, buttonName, messagePart, 'dismiss')
}

async function uploadThroughPage(page: Page, path: string, name: string): Promise<void> {
  const chooserPromise = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload files', exact: true }).click()
  const chooser = await chooserPromise
  await chooser.setFiles(path)
  await waitForNotice(page, `Uploaded to /root: ${name}`)
}

async function uploadWithReplacePrompt(
  page: Page,
  path: string,
  name: string,
  accept: boolean,
): Promise<void> {
  let message = ''
  page.once('dialog', async (dialog) => {
    message = dialog.message()
    if (accept) await dialog.accept()
    else await dialog.dismiss()
  })
  const chooserPromise = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Upload files', exact: true }).click()
  const chooser = await chooserPromise
  await chooser.setFiles(path)
  await waitFor(`replace confirm for ${name}`, () => message.includes(`- ${name}`), 5_000)
  if (accept) {
    await waitForNotice(page, `Uploaded to /root: ${name} (replaced existing file).`)
  } else {
    await waitForNotice(page, 'Upload canceled. Existing files were not changed.')
  }
}

browserTest('sign-in page retries after an auth check failure and after a wrong code', async () => {
  const activeBrowser = requireBrowser()
  await withPage(activeBrowser, async ({ server, page }) => {
    let failedOnce = false
    await page.route('**/api/auth/me', async (route) => {
      if (!failedOnce) {
        failedOnce = true
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'temporarily unavailable' }),
        })
        return
      }
      await route.continue()
    })

    await page.goto(server.base)
    await page.getByRole('heading', { name: 'Could not check sign-in' }).waitFor()
    await page.getByRole('alert').filter({ hasText: 'Could not reach the terminal server.' }).waitFor()
    await page.getByRole('button', { name: 'Try again', exact: true }).click()
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor()
    await page.getByText('Enter the approved email and the sign-in code for this server.').waitFor()
    expect(await page.getByText('Local development sign-in').count()).toBe(0)
    expect(failedOnce).toBe(true)

    await page.getByLabel('Email address').fill('alice@example.test')
    await page.getByLabel('Sign-in code').fill('wrong-code')
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page
      .getByRole('alert')
      .filter({ hasText: 'Email or sign-in code is not correct.' })
      .waitFor()

    await page.getByLabel('Sign-in code').fill(TEST_SIGN_IN_CODE)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await waitForStatus(page, 'Connected')
    await page.getByText('alice@example.test', { exact: true }).waitFor()
    await waitForTerminal(page, 'dev@box:')
    await runTaggedCommand(page, 'SIGNED-IN', 'echo "signed in"')
  })
})

browserTest(
  'terminal reconnects automatically, retries after 503, and uses the Reconnect button',
  async () => {
    const activeBrowser = requireBrowser()
    await withPage(
      activeBrowser,
      async ({ server, page }) => {
        let sessionRequests = 0
        await page.route('**/api/session', async (route) => {
          sessionRequests += 1
          if (sessionRequests === 2) await sleep(700)
          if (sessionRequests === 3) {
            await route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'First retry failed.' }),
            })
            return
          }
          if (sessionRequests === 4) {
            await route.fulfill({
              status: 503,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Second retry failed.' }),
            })
            return
          }
          await route.continue()
        })

        await signInThroughPage(page, server.base)
        await runTaggedCommand(
          page,
          'BEFORE',
          'RECONNECT_STATE=kept; echo "before reconnect"',
        )

        const closeSocket = () =>
          page.evaluate(() => {
            const sockets = (window as unknown as { __ctBrowserSockets?: WebSocket[] })
              .__ctBrowserSockets
            sockets?.at(-1)?.close()
          })

        await closeSocket()
        await waitForStatus(page, 'Reconnecting')
        await page.getByRole('button', { name: 'Reconnect', exact: true }).waitFor()
        await waitForStatus(page, 'Connected')
        await waitForTerminal(page, 'dev@box:')
        await runTaggedCommand(page, 'AUTO', 'echo "auto reconnect"')

        await closeSocket()
        await waitForNotice(page, 'First retry failed.')
        await page.getByRole('button', { name: 'Reconnect', exact: true }).waitFor()
        await waitForNotice(page, 'Second retry failed.')
        await waitForStatus(page, 'Reconnecting')
        await page.getByRole('button', { name: 'Reconnect', exact: true }).click()
        await waitForStatus(page, 'Connected')
        await waitForTerminal(page, 'dev@box:')

        await runTaggedCommand(
          page,
          'AFTER',
          'printf \'state=%s\\n\' "$RECONNECT_STATE"',
        )
        const text = await terminalText(page)
        expect(text).toContain('state=kept')
        expect(sessionRequests).toBeGreaterThanOrEqual(5)
        expect(
          await page.evaluate(
            () =>
              (window as unknown as { __ctBrowserSockets?: WebSocket[] }).__ctBrowserSockets
                ?.length ?? 0,
          ),
        ).toBeGreaterThanOrEqual(3)
      },
      {
        prepare: async (context) => {
          await context.addInitScript(() => {
            const OriginalWebSocket = window.WebSocket
            const sockets: WebSocket[] = []
            function TrackedWebSocket(url: string | URL, protocols?: string | string[]) {
              const socket =
                protocols === undefined
                  ? new OriginalWebSocket(url)
                  : new OriginalWebSocket(url, protocols)
              sockets.push(socket)
              return socket
            }
            TrackedWebSocket.prototype = OriginalWebSocket.prototype
            TrackedWebSocket.CONNECTING = OriginalWebSocket.CONNECTING
            TrackedWebSocket.OPEN = OriginalWebSocket.OPEN
            TrackedWebSocket.CLOSING = OriginalWebSocket.CLOSING
            TrackedWebSocket.CLOSED = OriginalWebSocket.CLOSED
            window.WebSocket = TrackedWebSocket as unknown as typeof WebSocket
            ;(window as unknown as { __ctBrowserSockets?: WebSocket[] }).__ctBrowserSockets =
              sockets
          })
        },
      },
    )
  },
)

browserTest('uploaded files appear in the terminal and in the downloaded workspace zip', async () => {
  const activeBrowser = requireBrowser()
  await withPage(
    activeBrowser,
    async ({ server, page }) => {
      await signInThroughPage(page, server.base)
      await waitForWorkspacePanel(page)

      const tag = Math.random().toString(36).slice(2, 8)
      const name = `page-upload-${tag}.txt`
      const content = `uploaded from the browser ${tag}\n`
      const updatedContent = `updated from the browser ${tag}\n`
      const uploadPath = join(server.dir, name)
      writeFileSync(uploadPath, content)
      await uploadThroughPage(page, uploadPath, name)

      await runTaggedCommand(page, 'CAT', `cat /root/${name}`)
      expect(await terminalText(page)).toContain(content.trim())

      await uploadWithReplacePrompt(page, uploadPath, name, false)
      await runTaggedCommand(page, 'UNCHANGED', `cat /root/${name}`)
      expect(await terminalText(page)).toContain(content.trim())
      expect(await terminalText(page)).not.toContain(updatedContent.trim())

      writeFileSync(uploadPath, updatedContent)
      await uploadWithReplacePrompt(page, uploadPath, name, true)
      await runTaggedCommand(page, 'UPDATED', `cat /root/${name}`)
      expect(await terminalText(page)).toContain(updatedContent.trim())

      const downloadPromise = page.waitForEvent('download')
      await page.getByRole('button', { name: 'Download zip', exact: true }).click()
      const download = await downloadPromise
      expect(download.suggestedFilename()).toBe('workspace.zip')
      const zipPath = join(server.dir, 'page-download.zip')
      await download.saveAs(zipPath)
      const zip = await verifyZip(zipPath)
      expect(zip.names).toContain(name)
      expect(zip.texts[name]).toBe(updatedContent)
      await waitForNotice(page, 'Downloaded workspace.zip.')
    },
    { acceptDownloads: true },
  )
})

browserTest('reset and delete workspace act from the page and remove saved files', async () => {
  const activeBrowser = requireBrowser()
  await withPage(activeBrowser, async ({ server, page }) => {
    await signInThroughPage(page, server.base)
    await waitForWorkspacePanel(page)
    await page.getByText('Exit the shell to delete the saved workspace.').waitFor()
    expect(await page.getByRole('button', { name: 'Delete workspace', exact: true }).isDisabled()).toBe(
      true,
    )

    const tag = Math.random().toString(36).slice(2, 8)
    const resetName = `page-reset-${tag}.txt`
    const resetContent = `reset me ${tag}\n`
    const resetPath = join(server.dir, resetName)
    writeFileSync(resetPath, resetContent)
    await uploadThroughPage(page, resetPath, resetName)
    await runTaggedCommand(page, 'PRESENT', `cat /root/${resetName}`)
    expect(await terminalText(page)).toContain(resetContent.trim())

    await waitForWorkspacePanel(page)
    await acceptNextConfirm(page, 'Reset workspace', 'Reset the workspace?')
    await waitForNotice(
      page,
      'Workspace reset. All files in /root and the saved copy were removed.',
    )
    const afterResetTag = await runTaggedCommand(
      page,
      'AFTER-RESET',
      `test -e /root/${resetName} && echo STILL-THERE-$T || echo GONE-$T`,
    )
    expect(await terminalText(page)).toContain(`GONE-${afterResetTag}`)

    const savedName = `page-saved-${tag}.txt`
    await runTaggedCommand(
      page,
      'WROTE',
      `printf '%s\\n' saved > /root/${savedName}; test -f /root/${savedName} && echo wrote`,
    )
    await runTerminalCommand(page, 'exit 0')
    await waitForStatus(page, 'Session ended')
    await waitForNotice(page, 'The shell exited with code 0.')
    await page.getByRole('button', { name: 'Delete workspace', exact: true }).waitFor()

    await acceptNextConfirm(
      page,
      'Delete workspace',
      'Delete the saved workspace and all its files?',
    )
    await waitForNotice(page, 'Deleted the saved workspace and its files.')
    expect(await page.getByRole('region', { name: 'Workspace size and limits' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: 'Download zip', exact: true }).isDisabled()).toBe(
      true,
    )
    await page
      .getByText('Saved workspace deleted. Start a new session to upload or download files.')
      .waitFor()

    await page.getByRole('button', { name: 'New session', exact: true }).click()
    await waitForStatus(page, 'Connected')
    await waitForTerminal(page, 'dev@box:')
    await waitForWorkspacePanel(page)
    const afterDeleteTag = await runTaggedCommand(
      page,
      'AFTER-DELETE',
      `test -e /root/${savedName} && echo KEPT-$T || echo REMOVED-$T`,
    )
    expect(await terminalText(page)).toContain(`REMOVED-${afterDeleteTag}`)
  })
})

browserTest('active session actions ask first and phone layout stays compact', async () => {
  const activeBrowser = requireBrowser()
  await withPage(activeBrowser, async ({ server, page }) => {
    await signInThroughPage(page, server.base)
    await waitForWorkspacePanel(page)

    await dismissNextConfirm(page, 'New session', 'Start a new session?')
    await waitForStatus(page, 'Connected')
    await dismissNextConfirm(page, 'Sign out', 'Sign out and end the current session?')
    await waitForStatus(page, 'Connected')
    await page.getByRole('button', { name: 'Sign out', exact: true }).waitFor()

    let releaseReset!: () => void
    let resetStarted = false
    let resetRouteDone: Promise<void> | null = null
    const resetGate = new Promise<void>((resolve) => {
      releaseReset = resolve
    })
    const resetHandler = (route: Route) => {
      resetStarted = true
      resetRouteDone = (async () => {
        await resetGate
        await route.continue()
      })()
      return resetRouteDone
    }
    await page.route('**/api/workspace/reset', resetHandler)
    try {
      await acceptNextConfirm(page, 'Reset workspace', 'Reset the workspace?')
      await waitFor('reset request to reach the route gate', () => resetStarted, 5_000)
      await page
        .getByText('Wait for the workspace action to finish. Upload and download are paused.')
        .waitFor()
      expect(await page.getByRole('button', { name: 'Upload files', exact: true }).isDisabled()).toBe(
        true,
      )
      expect(await page.getByRole('button', { name: 'Download zip', exact: true }).isDisabled()).toBe(
        true,
      )
    } finally {
      releaseReset()
      // Let the delayed request finish before removing the route so its handler's
      // route.continue() cannot race with unroute and fail with "Route is already handled!".
      if (resetRouteDone) await resetRouteDone
      await page.unroute('**/api/workspace/reset', resetHandler)
    }
    await waitForNotice(page, 'Workspace reset.')

    await page.setViewportSize({ width: 390, height: 844 })
    const summary = page.locator('.hint-details summary')
    await summary.waitFor({ state: 'visible' })
    expect(await summary.innerText()).toContain('About this sandbox')
    const hint = page.locator('.hint')
    expect(await hint.isVisible()).toBe(false)
    await summary.click()
    await waitFor('expanded sandbox hint', () => hint.isVisible(), 3_000)
    const smallTargets = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.tool-button, .new-session, .workspace-action'))
        .filter((element) => (element as HTMLElement).offsetParent !== null)
        .map((element) => ({
          label: element.textContent?.trim() ?? '',
          height: Math.round(element.getBoundingClientRect().height),
        }))
        .filter((item) => item.height < 44),
    )
    expect(smallTargets).toEqual([])

    const newSessionLoaded = page.waitForEvent('load')
    await acceptNextConfirm(page, 'New session', 'Start a new session?')
    await newSessionLoaded
    await waitForStatus(page, 'Connected')
    await waitForTerminal(page, 'dev@box:')

    const signOutLoaded = page.waitForEvent('load')
    await acceptNextConfirm(page, 'Sign out', 'Sign out and end the current session?')
    await signOutLoaded
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor()
  })
})

browserTest('session end confirmations show only while a shell session is running', async () => {
  const activeBrowser = requireBrowser()
  await withPage(activeBrowser, async ({ server, page }) => {
    const dialogs: string[] = []
    page.on('dialog', async (dialog) => {
      dialogs.push(dialog.message())
      await dialog.dismiss()
    })

    // Hold /api/session so the page stays in "Starting sandbox" long enough to
    // click Sign out before any shell is running.
    let releaseSession!: () => void
    let sessionRouteDone: Promise<void> | null = null
    const sessionGate = new Promise<void>((resolve) => {
      releaseSession = resolve
    })
    const sessionHandler = (route: Route) => {
      sessionRouteDone = (async () => {
        await sessionGate
        await route.continue().catch(() => {})
      })()
      return sessionRouteDone
    }
    await page.route('**/api/session', sessionHandler)
    try {
      await page.goto(server.base)
      await page.getByLabel('Email address').waitFor({ timeout: 15_000 })
      await page.getByLabel('Email address').fill('alice@example.test')
      await page.getByLabel('Sign-in code').fill(TEST_SIGN_IN_CODE)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await waitForStatus(page, 'Starting sandbox')
      await page.getByRole('button', { name: 'Sign out', exact: true }).click()
      await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 })
      expect(dialogs).toEqual([])
    } finally {
      releaseSession()
      // Let the held request finish before removing the route.
      if (sessionRouteDone) await sessionRouteDone
      await page.unroute('**/api/session', sessionHandler)
    }

    // A failed first /api/session leaves the page retrying with no shell yet.
    const retryHandler = (route: Route) =>
      route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Server busy. Try again.' }),
      })
    await page.route('**/api/session', retryHandler)
    try {
      await page.goto(server.base)
      await page.getByLabel('Email address').waitFor({ timeout: 15_000 })
      await page.getByLabel('Email address').fill('alice@example.test')
      await page.getByLabel('Sign-in code').fill(TEST_SIGN_IN_CODE)
      await page.getByRole('button', { name: 'Sign in', exact: true }).click()
      await waitForStatus(page, 'Reconnecting')
      await waitForNotice(page, 'Server busy. Try again.')
      await page.getByRole('button', { name: 'Sign out', exact: true }).click()
      await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 })
      expect(dialogs).toEqual([])
    } finally {
      await page.unroute('**/api/session', retryHandler)
    }

    await signInThroughPage(page, server.base)
    await runTerminalCommand(page, 'exit 0')
    await waitForStatus(page, 'Session ended')
    await page.getByRole('button', { name: 'New session', exact: true }).click()
    await waitForStatus(page, 'Connected')
    await waitForTerminal(page, 'dev@box:')

    await runTerminalCommand(page, 'exit 0')
    await waitForStatus(page, 'Session ended')
    const signedOut = page.waitForEvent('load')
    await page.getByRole('button', { name: 'Sign out', exact: true }).click()
    await signedOut
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor({ timeout: 10_000 })
    expect(dialogs).toEqual([])
  })
})
