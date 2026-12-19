import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { projectRoot } from '../src/server/container'
import { TEMPLATE_CHECK_REQUIRED_TOOLS } from '../src/server/e2b-runtime'
import {
  E2B_TEMPLATE_BASE_IMAGE,
  E2B_TEMPLATE_CPU_COUNT,
  E2B_TEMPLATE_MEMORY_MB,
  E2B_TEMPLATE_NAME,
  E2B_TEMPLATE_REFERENCE,
  E2B_TEMPLATE_VERSION,
  templateToolCheckCommand,
} from '../scripts/build-e2b-template'
import { TEST_SKIP_E2B_RESET_WARNING } from '../src/server/test-hooks'

type WorkflowStep = {
  name?: string
  run?: string
  uses?: string
  with?: Record<string, string>
}
type Workflow = { jobs?: Record<string, { steps?: WorkflowStep[] }> }

const SMOKE_STEP = 'Test container startup and health check'
const RESTORE_STEP = 'Test backup restore into a fresh volume'
const ROOT_VOLUME_STEP = 'Test root-owned workspace volume'
function readProjectFile(path: string): string {
  return readFileSync(join(projectRoot, path), 'utf8')
}

function containerSteps(): WorkflowStep[] {
  const workflow = Bun.YAML.parse(readProjectFile('.github/workflows/ci.yml')) as Workflow
  const steps = workflow.jobs?.container?.steps
  if (!Array.isArray(steps)) throw new Error('ci.yml container job has no steps')
  return steps
}

function containerStep(name: string): string {
  const step = containerSteps().find((entry) => entry.name === name)
  if (!step || typeof step.run !== 'string') {
    throw new Error(`ci.yml container job is missing step: ${name}`)
  }
  return step.run
}

function scriptText(name: string): string {
  return readProjectFile(join('scripts', name))
}

function workflowBunVersions(file: string): string[] {
  const workflow = Bun.YAML.parse(readProjectFile(file)) as {
    jobs?: Record<
      string,
      { steps?: Array<{ uses?: string; with?: Record<string, unknown> }> }
    >
  }
  const versions: string[] = []
  for (const job of Object.values(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (!step.uses?.startsWith('oven-sh/setup-bun@')) continue
      versions.push(String(step.with?.['bun-version'] ?? ''))
    }
  }
  return versions
}

function dockerfileBunVersion(): string {
  const versions = [
    ...readProjectFile('Dockerfile').matchAll(/^FROM oven\/bun:([0-9.]+)-alpine\b/gm),
  ].map((match) => match[1])
  expect(versions.length).toBeGreaterThan(0)
  expect(new Set(versions).size).toBe(1)
  return versions[0]!
}

test('GitHub Actions workflow files are valid YAML', () => {
  const workflowsDir = join(projectRoot, '.github/workflows')
  const files = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))
  expect(files.length).toBeGreaterThan(0)

  for (const file of files) {
    const source = readFileSync(join(workflowsDir, file), 'utf8')
    let workflow: unknown
    try {
      workflow = Bun.YAML.parse(source)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`${file} is not valid YAML: ${message}`)
    }
    expect(typeof workflow).toBe('object')
    expect(workflow).not.toBeNull()
    const jobs = (workflow as Record<string, unknown>).jobs
    expect(typeof jobs).toBe('object')
    expect(jobs).not.toBeNull()
    for (const job of Object.values(jobs as Record<string, unknown>)) {
      expect(typeof job).toBe('object')
      expect(job).not.toBeNull()
      const steps = (job as Record<string, unknown>).steps
      expect(Array.isArray(steps)).toBe(true)
      expect((steps as unknown[]).length).toBeGreaterThan(0)
    }
  }
})

test('GitHub Actions run scripts are valid bash', () => {
  const workflowsDir = join(projectRoot, '.github/workflows')
  const files = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))
  const tempDir = mkdtempSync(join(tmpdir(), 'coding-terminal-workflow-shell-'))
  try {
    let checked = 0
    for (const file of files) {
      const workflow = Bun.YAML.parse(readFileSync(join(workflowsDir, file), 'utf8')) as {
        jobs?: Record<string, { steps?: WorkflowStep[] }>
      }
      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        for (const [index, step] of (job.steps ?? []).entries()) {
          if (typeof step.run !== 'string') continue
          const scriptPath = join(tempDir, `${file.replace(/[^a-zA-Z0-9_.-]/g, '_')}-${jobName}-${index}.sh`)
          writeFileSync(scriptPath, step.run)
          const result = Bun.spawnSync(['bash', '-n', scriptPath])
          if (result.exitCode !== 0) {
            const stderr = result.stderr?.toString() ?? ''
            throw new Error(
              `Invalid bash in ${file} job ${jobName} step ${step.name ?? index}: ${stderr}`,
            )
          }
          checked += 1
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('CI container image and runtime paths match the Dockerfile', () => {
  const dockerfile = readProjectFile('Dockerfile')
  const ci = readProjectFile('.github/workflows/ci.yml')
  const buildStep = containerStep('Build production image')
  const smoke = containerStep(SMOKE_STEP)
  const restore = containerStep(RESTORE_STEP)
  const rootVolume = containerStep(ROOT_VOLUME_STEP)
  expect(rootVolume).toContain('-v "$data_volume:/data/workspaces"')
  expect(rootVolume).toContain('chown -R 0:0 /data')
  expect(rootVolume).toContain('coding-terminal:ci')
  expect(rootVolume).toContain('grep -Eq \'"ready": *true\' /tmp/rootvol-ready.json')
  expect(rootVolume).toContain('grep -Eq \'"workspaceStoreReady": *true\' /tmp/rootvol-ready.json')
  expect(rootVolume).toContain('test "$(stat -c "%u:%g" /data/workspaces)" = "1000:1000"')
  expect(rootVolume).toContain('test -f /data/workspaces/root-owned/old.txt')

  // Every workflow job pins the Bun version from the Dockerfile.
  const bunVersion = dockerfileBunVersion()
  const bunVersions = workflowBunVersions('.github/workflows/ci.yml')
  expect(bunVersions.length).toBeGreaterThan(0)
  for (const version of bunVersions) expect(version).toBe(bunVersion)

  expect(buildStep.trim()).toBe('docker build -t coding-terminal:ci .')
  const imageTags = [...ci.matchAll(/coding-terminal:[a-z0-9_.-]+/g)].map(
    (match) => match[0],
  )
  expect(new Set(imageTags)).toEqual(new Set(['coding-terminal:ci']))
  expect(smoke).toContain('coding-terminal:ci')
  expect(restore).toContain('coding-terminal:ci')

  // Every base image uses the same pinned digest, and the runtime stage
  // upgrades Alpine packages so the image scan has no known fixable HIGH bugs.
  const baseImages = [
    ...dockerfile.matchAll(/^FROM oven\/bun:([^\s]+)(?: AS \w+)?$/gm),
  ].map((match) => match[1])
  expect(baseImages).toHaveLength(2)
  for (const image of baseImages) {
    expect(image).toMatch(/^1\.3\.14-alpine@sha256:[0-9a-f]{64}$/)
  }
  expect(new Set(baseImages).size).toBe(1)
  expect(dockerfile).toContain('apk upgrade --no-cache')

  expect(dockerfile).not.toMatch(/^USER bun$/m)
  expect(dockerfile).toContain('COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh')
  expect(dockerfile).toContain('apk add --no-cache su-exec')
  expect(dockerfile).toContain('mkdir -p /data/workspaces')
  expect(dockerfile).toContain('chown -R bun:bun /data')
  expect(dockerfile).toContain('VOLUME ["/data/workspaces"]')
  expect(dockerfile).toContain('EXPOSE 3000')
  expect(dockerfile).toContain('COPY src/server ./src/server')
  expect(dockerfile).toContain('COPY src/shared ./src/shared')
  expect(dockerfile).toContain('ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]')
  expect(dockerfile).toContain('CMD ["bun", "run", "src/server/index.ts"]')
  expect(dockerfile).toContain('"su-exec", "bun", "bun", "-e"')

  // CI runs a dependency audit, scans the built image, and checks that the
  // production image fails cleanly with a missing or bad E2B key.
  const testSteps = Bun.YAML.parse(ci) as {
    jobs?: Record<string, { steps?: WorkflowStep[] }>
  }
  const dependencyScan = testSteps.jobs?.test?.steps?.find(
    (step) => step.name === 'Scan dependencies for vulnerabilities',
  )
  expect(dependencyScan?.run).toBe('bun audit')
  const imageScan = containerSteps().find(
    (step) => step.name === 'Scan production image for vulnerabilities',
  )
  expect(imageScan?.uses).toBe('aquasecurity/trivy-action@v0.36.0')
  expect(imageScan?.with).toEqual({
    'image-ref': 'coding-terminal:ci',
    format: 'table',
    'exit-code': '1',
    'ignore-unfixed': 'true',
    'vuln-type': 'os,library',
    severity: 'CRITICAL,HIGH',
    scanners: 'vuln',
  })
  const missingKeyStep = containerSteps().find(
    (step) => step.name === 'Test production startup fails without an E2B key',
  )
  expect(missingKeyStep?.run).toContain('timeout 30 docker run --rm')
  expect(missingKeyStep?.run).toContain('-e E2B_API_KEY=')
  expect(missingKeyStep?.run).toContain(
    "grep -Fq 'Managed E2B startup check failed: E2B_API_KEY is not set.'",
  )
  expect(missingKeyStep?.run).toContain("grep -Fq 'Coding terminal server listening'")
  expect(missingKeyStep?.run).not.toContain('TERMINAL_TEST_SKIP_E2B_RESET=1')
  const badKeyStep = containerSteps().find(
    (step) => step.name === 'Test production startup fails with a bad E2B key',
  )
  expect(badKeyStep?.run).toContain('timeout 30 docker run --rm')
  expect(badKeyStep?.run).toContain('--add-host host.docker.internal:host-gateway')
  expect(badKeyStep?.run).toContain('E2B_API_URL=http://host.docker.internal:18080')
  expect(badKeyStep?.run).toMatch(/E2B_API_KEY=e2b_0{40}/)
  expect(badKeyStep?.run).toContain('Managed E2B startup check failed:')
  expect(badKeyStep?.run).toContain('Invalid API key|Unauthorized|401')
  expect(badKeyStep?.run).toContain('GET /v2/sandboxes')
  expect(badKeyStep?.run).not.toContain('TERMINAL_TEST_SKIP_E2B_RESET=1')
  expect(badKeyStep?.run).not.toContain('ci-test-key')
  expect(existsSync(join(projectRoot, 'src/server/index.ts'))).toBe(true)
  expect(existsSync(join(projectRoot, 'docker-entrypoint.sh'))).toBe(true)
  const entrypoint = readProjectFile('docker-entrypoint.sh')
  expect(entrypoint).toContain('chown -R bun:bun "$workspace_dir"')
  expect(entrypoint).toContain('exec su-exec bun:bun "$@"')

  for (const assignment of [
    'CONTAINER_RUNTIME=managed',
    'PORT=3000',
    'TERMINAL_HOST=0.0.0.0',
    'TERMINAL_WORKSPACES_DIR=/data/workspaces',
  ]) {
    expect(dockerfile).toContain(assignment)
  }
})

test('Render Blueprint matches the staging setup and docs', () => {
  type BlueprintEnv = {
    key: string
    value?: string
    sync?: boolean
    generateValue?: boolean
  }
  type BlueprintService = {
    type?: string
    name?: string
    runtime?: string
    plan?: string
    branch?: string
    numInstances?: number
    healthCheckPath?: string
    dockerfilePath?: string
    dockerContext?: string
    envVars?: BlueprintEnv[]
    disk?: { name?: string; mountPath?: string; sizeGB?: number }
  }
  const blueprint = Bun.YAML.parse(readProjectFile('render.yaml')) as {
    services?: BlueprintService[]
  }
  expect(blueprint.services).toHaveLength(1)
  const service = blueprint.services![0]!
  expect(service).toMatchObject({
    type: "web",
    name: "coding-terminal-staging",
    runtime: "docker",
    plan: "0.5c-512mb",
    branch: "main",
    numInstances: 1,
    healthCheckPath: "/api/ready",
    dockerfilePath: "./Dockerfile",
    dockerContext: ".",
    disk: {
      name: "coding-terminal-data",
      mountPath: "/data/workspaces",
      sizeGB: 1,
    },
  })
  const env = new Map((service.envVars ?? []).map((entry) => [entry.key, entry]))
  expect(env.get("CONTAINER_RUNTIME")?.value).toBe("managed")
  expect(env.get("TERMINAL_HOST")?.value).toBe("0.0.0.0")
  expect(env.get("PORT")?.value).toBe("10000")
  expect(env.get("TERMINAL_WORKSPACES_DIR")?.value).toBe("/data/workspaces")
  expect(env.get("TRUST_PROXY")?.value).toBe("1")
  expect(env.get("E2B_TEMPLATE")?.value).toBe(E2B_TEMPLATE_REFERENCE)
  for (const key of [
    "E2B_API_KEY",
    "TERMINAL_ALLOWED_EMAILS",
    "GITHUB_OAUTH_CLIENT_ID",
    "GITHUB_OAUTH_CLIENT_SECRET",
  ]) {
    expect(env.get(key)?.sync).toBe(false)
    expect(env.get(key)?.value).toBeUndefined()
  }
  expect(env.get("TERMINAL_PUBLIC_URL")?.value).toBe(
    "https://coding-terminal-staging.onrender.com",
  )
  expect(env.has("TERMINAL_SIGN_IN_CODE")).toBe(false)
  for (const key of ["TERMINAL_SESSION_SECRET", "TERMINAL_METRICS_TOKEN"]) {
    expect(env.get(key)?.generateValue).toBe(true)
    expect(env.get(key)?.value).toBeUndefined()
  }

  const deploy = readProjectFile("DEPLOY.md")
  const readme = readProjectFile("README.md")
  expect(deploy).toContain("## Render staging")
  expect(deploy).toContain("`render.yaml`")
  expect(deploy).toContain("coding-terminal-staging.onrender.com")
  expect(deploy).toContain("E2B_TEMPLATE=coding-terminal:v1")
  expect(deploy).toContain("New → Blueprint")
  expect(deploy).toContain("30 second")
  expect(deploy).toContain("entrypoint")
  expect(readme).toContain("render.yaml")
  for (const text of [deploy, readme]) {
    expect(text).toContain("GITHUB_OAUTH_CLIENT_ID")
    expect(text).toContain("GITHUB_OAUTH_CLIENT_SECRET")
    expect(text).toContain("TERMINAL_PUBLIC_URL")
    expect(text).toContain("/api/auth/github/callback")
  }
})

test('CI health, log, user, lock, and page checks match the Dockerfile and server', () => {
  const dockerfile = readProjectFile('Dockerfile')
  const indexTs = readProjectFile('src/server/index.ts')
  const e2bTs = readProjectFile('src/server/e2b-runtime.ts')
  const lockTs = readProjectFile('src/server/server-instance-lock.ts')
  const testHooksTs = readProjectFile('src/server/test-hooks.ts')
  const html = readProjectFile('index.html')
  const deploy = readProjectFile('DEPLOY.md')
  const smoke = containerStep(SMOKE_STEP)
  const restore = containerStep(RESTORE_STEP)

  // Readiness is served by /api/ready and uses the shared readiness snapshot.
  expect(indexTs).toContain("url.pathname === '/api/ready'")
  expect(indexTs).toContain('function readinessSnapshot()')
  expect(indexTs).toContain('ready ? 200 : 503')
  expect(indexTs).toContain('!shuttingDown')
  expect(indexTs).toContain('shuttingDown,')
  expect(indexTs).not.toContain('testPauseShutdownMs')
  expect(indexTs).not.toContain('TERMINAL_TEST_PAUSE_SHUTDOWN')
  expect(testHooksTs).not.toContain('testPauseShutdownMs')

  // The test job installs nginx for the reverse proxy example integration test.
  const ciWorkflow = Bun.YAML.parse(readProjectFile('.github/workflows/ci.yml')) as Workflow
  const testSteps = ciWorkflow.jobs?.test?.steps ?? []
  const nginxStep = testSteps.find(
    (step) => step.name === 'Install nginx for the reverse proxy example test',
  )
  expect(nginxStep?.run).toBe('sudo apt-get update && sudo apt-get install -y nginx')
  expect(testSteps.some((step) => step.run === 'bun test')).toBe(true)

  // Managed mode is always ready with a key, always requires sign-in, and
  // exposes the runtime name asserted by the workflow.
  expect(e2bTs).toContain("readonly name = 'managed'")
  expect(e2bTs).toMatch(/ready\(\): boolean \{\s*return this\.apiKey\.length > 0\s*\}/)
  expect(indexTs).toMatch(/const localOpen =\s*runtime\.name === 'local' &&/)
  expect(indexTs).toContain(
    "const skipManagedStartupE2B = runtime.name === 'managed' && testSkipE2BReset()",
  )
  expect(indexTs).toContain('console.warn(TEST_SKIP_E2B_RESET_WARNING)')
  expect(indexTs).toContain('await manager.reset()')
  expect(indexTs).toContain('await runtime.preflight?.()')
  expect(indexTs).toContain('process.exit(1)')
  expect(e2bTs).toContain('async preflight(): Promise<void>')
  expect(e2bTs).toContain('E2B template check failed for ${label}')
  expect(e2bTs).toContain('export const TEMPLATE_CHECK_REQUIRED_TOOLS')
  const readme = readProjectFile('README.md')
  expect(readme).toContain('preflight()')
  expect(deploy).toContain('E2B template check failed')
  const requiredToolList = TEMPLATE_CHECK_REQUIRED_TOOLS.map((tool) => `\`${tool}\``).join(', ')
  for (const doc of [deploy, readme]) {
    const prose = doc.replace(/\s+/g, ' ')
    expect(prose).toContain(`required tools: ${requiredToolList}.`)
    expect(prose).toContain('NODE_ENV=test')
    expect(prose).toContain('TERMINAL_TEST_SKIP_E2B_RESET=1')
    expect(prose).toContain(TEST_SKIP_E2B_RESET_WARNING)
  }
  // The repo E2B template is pinned, versioned, and checks every required tool
  // plus curl before the build finishes.
  expect(E2B_TEMPLATE_NAME).toBe('coding-terminal')
  expect(E2B_TEMPLATE_VERSION).toBe('v1')
  expect(E2B_TEMPLATE_REFERENCE).toBe(`${E2B_TEMPLATE_NAME}:${E2B_TEMPLATE_VERSION}`)
  expect(E2B_TEMPLATE_BASE_IMAGE).toBe('python:3.11.6-bookworm')
  expect(E2B_TEMPLATE_CPU_COUNT).toBe(2)
  expect(E2B_TEMPLATE_MEMORY_MB).toBe(512)
  const templateCheck = templateToolCheckCommand()
  for (const tool of TEMPLATE_CHECK_REQUIRED_TOOLS) {
    expect(templateCheck).toContain(tool)
  }
  expect(templateCheck).toContain('curl')
  expect(templateCheck).toContain(E2B_TEMPLATE_REFERENCE)
  const packageJson = JSON.parse(readProjectFile('package.json')) as {
    scripts?: Record<string, string>
  }
  expect(packageJson.scripts?.['e2b:template']).toBe(
    'bun run scripts/build-e2b-template.ts',
  )
  const envExample = readProjectFile('.env.example')
  for (const doc of [deploy, readme, envExample]) {
    expect(doc).toContain('bun run e2b:template')
    expect(doc).toContain(E2B_TEMPLATE_REFERENCE)
  }
  expect(envExample).toContain('NODE_ENV=test')
  expect(envExample).toContain('TERMINAL_TEST_SKIP_E2B_RESET=1')
  expect(envExample).toContain('WARNING')
  expect(testHooksTs).toContain("process.env.NODE_ENV === 'test'")
  expect(testHooksTs).toContain("TERMINAL_TEST_SKIP_E2B_RESET === '1'")
  expect(testHooksTs).toContain('export const TEST_SKIP_E2B_RESET_WARNING')

  // CI greps, the Dockerfile health check, and DEPLOY.md agree on the health
  // and readiness checks.
  const healthGreps = [
    ['runtime', '"runtime": *"managed"'],
    ['containerImageReady', '"containerImageReady": *true'],
    ['workspaceStoreReady', '"workspaceStoreReady": *true'],
    ['authConfigured', '"authConfigured": *true'],
    ['signInRequired', '"signInRequired": *true'],
  ] as const
  for (const [field, pattern] of healthGreps) {
    expect(smoke).toContain(`grep -Eq '${pattern}' /tmp/health.json`)
    expect(deploy).toContain(`"${field}"`)
  }
  expect(smoke).toContain('curl -fsS http://127.0.0.1:3000/api/ready > /tmp/ready.json')
  expect(smoke).toContain("grep -Eq '\"ready\": *true' /tmp/ready.json")
  expect(restore).toContain(
    'curl -fsS http://127.0.0.1:3001/api/ready > /tmp/restored-ready.json',
  )
  expect(restore).toContain("grep -Eq '\"ready\": *true' /tmp/restored-ready.json")
  expect(dockerfile).toContain('/api/ready')
  expect(dockerfile).toContain('h.ready === true')
  expect(deploy).toContain('/api/ready')
  expect(deploy).toContain('"ready": true')
  expect(readme).toContain('/api/ready')
  expect(deploy).toContain('"ok": true')
  expect(deploy).toContain('"runtime": "managed"')
  expect(restore).toContain('grep -Eq \'"runtime": *"managed"\' /tmp/restored-health.json')
  expect(restore).toContain(
    'grep -Eq \'"workspaceStoreReady": *true\' /tmp/restored-health.json',
  )

  // Startup log line and warning checks.
  const logLine = 'Coding terminal server listening on http://localhost:3000 (runtime: managed)'
  expect(smoke).toContain(`grep -Fq '${logLine}' /tmp/container.log`)
  expect(indexTs).toContain(
    'Coding terminal server listening on http://${shownHost}:${port} (runtime: ${runtime.name})',
  )
  expect(indexTs).toContain("listen.hostname === '0.0.0.0'")
  expect(indexTs).toContain("? 'localhost'")
  expect(deploy).toContain('(runtime: managed)')

  const warnings = [
    [
      'Sign-in is not configured.',
      'Sign-in is not configured. Set TERMINAL_ALLOWED_EMAILS, GITHUB_OAUTH_CLIENT_ID and GITHUB_OAUTH_CLIENT_SECRET.',
    ],
    [
      'Managed sandboxes need sign-in.',
      'Managed sandboxes need sign-in. Set E2B_API_KEY on the server, then reload.',
    ],
    [
      'TERMINAL_SESSION_SECRET is not set.',
      'TERMINAL_SESSION_SECRET is not set. The server made a temporary secret, so everyone must sign in again after a restart.',
    ],
  ] as const
  for (const [prefix, source] of warnings) {
    expect(smoke).toContain(`grep -Fq '${prefix}' /tmp/container.log`)
    expect(`${indexTs}\n${e2bTs}`).toContain(source)
  }

  // The CI smoke and restore containers share the same image environment.
  const envOption = /-e ([A-Z0-9_]+=\S+)/g
  const smokeEnv = [...smoke.matchAll(envOption)].map((match) => match[1]).sort()
  const restoreEnv = [...restore.matchAll(envOption)].map((match) => match[1]).sort()
  expect(smokeEnv).toEqual([
    'E2B_API_KEY=ci-test-key',
    'NODE_ENV=test',
    'TERMINAL_ALLOWED_EMAILS=ci@example.test',
    'TERMINAL_SESSION_SECRET=ci-session-secret-0123456789abcdef',
    'TERMINAL_SIGN_IN_CODE=ci-sign-in-code',
    'TERMINAL_TEST_SKIP_E2B_RESET=1',
  ])
  expect(restoreEnv).toEqual(smokeEnv)
  expect(smoke).toContain(
    "grep -Fq 'WARNING: TERMINAL_TEST_SKIP_E2B_RESET=1 skipped the managed startup E2B sandbox reclamation and template check' /tmp/container.log",
  )
  expect(smoke).toContain('-p 127.0.0.1:3000:3000')
  expect(restore).toContain('-p 127.0.0.1:3001:3000')

  // The container entrypoint fixes the workspace owner as root, then the
  // server process runs as the non-root bun user.
  expect(smoke).toContain(
    "test \"$(docker exec coding-terminal-ci stat -c '%u' /proc/1)\" = \"1000\"",
  )
  expect(smoke).toContain(
    "test \"$(docker exec coding-terminal-ci stat -c '%g' /proc/1)\" = \"1000\"",
  )
  expect(smoke).toContain(
    'test "$(docker exec -u bun coding-terminal-ci id -un)" = "bun"',
  )
  expect(smoke).toContain('docker exec -u bun coding-terminal-ci sh -eu -c')
  expect(restore).toContain('test "$(stat -c "%u" /proc/1)" = "1000"')
  expect(restore).toContain('test "$(stat -c "%g" /proc/1)" = "1000"')
  expect(restore).toContain('docker exec -u bun "$app_name" sh -eu -c')
  expect(restore).toContain('test "$(id -u)" = "1000"')
  expect(restore).toContain('test "$(id -g)" = "1000"')
  expect(restore).toContain('-v "$restore_volume:/data/workspaces"')

  const lockDir = lockTs.match(/const LOCK_DIR = '([^']+)'/)?.[1]
  const lockName = lockTs.match(/const LOCK_NAME = '([^']+)'/)?.[1]
  const workspaceDir = dockerfile.match(/TERMINAL_WORKSPACES_DIR=([^\s\\]+)/)?.[1]
  expect(lockDir).toBe('.locks')
  expect(lockName).toBe('server-instance')
  expect(lockTs).toContain('`${LOCK_NAME}.lock`')
  expect(workspaceDir).toBe('/data/workspaces')
  expect(smoke).toContain(`test -d ${workspaceDir}/${lockDir}/${lockName}.lock`)
  expect(smoke).toContain(`/data/workspaces/.ci-write-check`)

  // The served page title and the restored workspace read/write checks.
  expect(html).toContain('<title>Coding Terminal</title>')
  expect(smoke).toContain("grep -Fq '<title>Coding Terminal</title>' /tmp/page.html")
  expect(restore).toContain('grep -Fxq restored-ok /data/workspaces/ci-restored/root/restore.txt')
  expect(restore).toContain(
    'printf "%s\\n" restored-write > /data/workspaces/ci-restored/root/write-check.txt',
  )
  expect(restore).toContain(
    'grep -Fxq restored-write /data/workspaces/ci-restored/root/write-check.txt',
  )
})

test('rootfs setup and sandbox launcher resolve chroot on Ubuntu 24.04 and 26.04', () => {
  const setup = scriptText('setup-rootfs.sh')
  const enter = scriptText('container-enter.sh')
  const helper = scriptText('chroot-path.sh')

  for (const script of [setup, enter]) {
    expect(script).not.toContain('/usr/sbin/chroot "$ROOT"')
    expect(script).not.toContain('exec /usr/sbin/chroot')
    expect(script).not.toContain('command -v chroot')
    expect(script).toContain('resolve_chroot')
    expect(script).toContain('chroot-path.sh')
    expect(script).toContain('the chroot command is missing')
  }
  expect(setup.indexOf('resolve_chroot')).toBeLessThan(setup.indexOf('curl -fsSL'))
  expect(setup).toContain('CHROOT="$CHROOT" TOOLS_ROOT="$STAGING" /usr/bin/unshare')
  expect(setup).toContain('exec "$CHROOT" "$ROOT" /usr/bin/env -i')
  expect(enter).toContain('"$CHROOT" "$ROOT" /usr/bin/env -i')
  expect(helper.indexOf('/usr/bin/chroot')).toBeLessThan(helper.indexOf('/usr/sbin/chroot'))
  expect(helper).not.toContain('command -v')

  // Exercise the shared resolver with fake Ubuntu 24.04 and 26.04 layouts.
  const helperPath = join(projectRoot, 'scripts', 'chroot-path.sh')
  const tempDir = mkdtempSync(join(tmpdir(), 'coding-terminal-chroot-'))
  try {
    const makeRoot = (name: string, paths: string[]) => {
      const root = join(tempDir, name)
      for (const path of paths) {
        const file = join(root, path)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 })
        chmodSync(file, 0o755)
      }
      return root
    }
    const runResolve = (root?: string) => {
      const script = root === undefined
        ? '. "$1"; resolve_chroot'
        : '. "$1"; resolve_chroot "$2"'
      const args = root === undefined
        ? ['sh', '-c', script, 'sh', helperPath]
        : ['sh', '-c', script, 'sh', helperPath, root]
      const result = Bun.spawnSync(args)
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString().trim(),
      }
    }

    const ubuntu26 = makeRoot('ubuntu26', ['usr/bin/chroot'])
    expect(runResolve(ubuntu26)).toEqual({
      exitCode: 0,
      stdout: join(ubuntu26, 'usr/bin/chroot'),
    })
    const ubuntu24 = makeRoot('ubuntu24', ['usr/sbin/chroot'])
    expect(runResolve(ubuntu24)).toEqual({
      exitCode: 0,
      stdout: join(ubuntu24, 'usr/sbin/chroot'),
    })
    const both = makeRoot('both', ['usr/sbin/chroot', 'usr/bin/chroot'])
    expect(runResolve(both)).toEqual({
      exitCode: 0,
      stdout: join(both, 'usr/bin/chroot'),
    })
    const missing = makeRoot('missing', [])
    const missingResult = runResolve(missing)
    expect(missingResult.exitCode).not.toBe(0)
    expect(missingResult.stdout).toBe('')
    expect(runResolve().exitCode).toBe(0)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('backup and restore scripts are single-sourced and shared by CI and DEPLOY.md', () => {
  const backup = scriptText('backup-volume.sh')
  const restore = scriptText('restore-volume.sh')
  const ci = readProjectFile('.github/workflows/ci.yml')
  const deploy = readProjectFile('DEPLOY.md')
  const restoreStep = containerStep(RESTORE_STEP)

  for (const name of ['backup-volume.sh', 'restore-volume.sh']) {
    const path = join(projectRoot, 'scripts', name)
    expect(existsSync(path)).toBe(true)
    expect(statSync(path).mode & 0o111).not.toBe(0)
  }

  const usagePattern = /echo "Usage: \$0 ([^"]+)" >&2/
  const usage = backup.match(usagePattern)?.[1]
  expect(usage).toBe('<volume-name> <backup-folder> [archive-name]')
  expect(restore.match(usagePattern)?.[1]).toBe(usage)
  for (const script of [backup, restore]) {
    expect(script).toContain('if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then')
    expect(script).toContain('backup_dir="$(cd "$2" && pwd)"')
    expect(script).toContain('archive="${3:-coding-terminal-data.tgz}"')
  }

  // Backup reads the volume read-only and writes the archive to the backup
  // folder. Restore reads the archive read-only, writes the volume, and fixes
  // the owner for the image's uid 1000 bun user.
  expect(backup).toContain('-v "$volume:/data:ro"')
  expect(backup).toContain('-v "$backup_dir:/backup"')
  expect(backup).not.toContain('-v "$backup_dir:/backup:ro"')
  expect(backup).toContain('alpine sh -eu -c \'tar czf "/backup/$1" -C /data .\' _ "$archive"')
  expect(backup).not.toContain('chown')
  expect(restore).toContain('-v "$volume:/data"')
  expect(restore).toContain('-v "$backup_dir:/backup:ro"')
  expect(restore).toContain('if [ ! -f "$backup_dir/$archive" ]; then')
  expect(restore).toContain(
    'alpine sh -eu -c \'tar xzf "/backup/$1" -C /data; chown -R 1000:1000 /data\' _ "$archive"',
  )

  // The workflow and docs call the scripts; neither inlines the tar commands.
  expect(restoreStep).toContain(
    'bash scripts/backup-volume.sh "$data_volume" "$backup_dir"',
  )
  expect(restoreStep).toContain(
    'bash scripts/restore-volume.sh "$restore_volume" "$backup_dir"',
  )
  expect(restoreStep).toContain(
    'stat -c \'%u:%g\' /data/ci-restored/root/restore.txt)" = "1000:1000"',
  )
  expect(restoreStep).toContain('trap cleanup EXIT')
  expect(restoreStep).toContain('docker volume rm "$data_volume" "$restore_volume"')
  expect(ci).not.toContain('tar czf')
  expect(ci).not.toContain('tar xzf')
  expect(restoreStep).not.toContain('alpine tar')

  expect(deploy).toContain('bash scripts/backup-volume.sh coding-terminal-data "$PWD"')
  expect(deploy).toContain('bash scripts/restore-volume.sh coding-terminal-data "$PWD"')
  expect(deploy).not.toContain('tar czf')
  expect(deploy).not.toContain('alpine tar')
  expect(deploy).toContain('coding-terminal-data.tgz')
  expect(deploy).toContain('-v coding-terminal-data:/data/workspaces')
  expect(deploy).toContain(
    'user and group `1000`, which is the non-root `bun` user in the image',
  )
  expect(deploy).toContain('same backup and restore')
  expect(deploy).toContain('checks the restored owner')
  expect(deploy).toContain('write a new file in the restored workspace folder')
})

test('scheduled E2B smoke workflow runs the real tests with configured secrets', () => {
  const source = readProjectFile('.github/workflows/e2b-smoke.yml')
  const workflow = Bun.YAML.parse(source) as {
    on?: {
      schedule?: Array<{ cron?: string }>
      workflow_dispatch?: unknown
    }
    permissions?: Record<string, string>
    concurrency?: { group?: string; 'cancel-in-progress'?: boolean }
    jobs?: Record<
      string,
      {
        'timeout-minutes'?: number
        steps?: Array<{
          name?: string
          uses?: string
          run?: string
          env?: Record<string, string>
          with?: Record<string, string>
        }>
      }
    >
  }

  // Runs weekly and by hand only. It must not run on pull_request,
  // pull_request_target, or push, where the E2B secret is not safe.
  const triggers = workflow.on ?? {}
  expect(triggers.schedule).toEqual([{ cron: '17 3 * * 1' }])
  expect(Object.keys(triggers).sort()).toEqual(['schedule', 'workflow_dispatch'])
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(workflow.concurrency).toEqual({ group: 'e2b-smoke', 'cancel-in-progress': false })

  const jobs = Object.values(workflow.jobs ?? {})
  expect(jobs).toHaveLength(1)
  const job = jobs[0]!
  expect(job['timeout-minutes']).toBeGreaterThanOrEqual(10)
  const steps = job.steps ?? []

  // The workflow pins the Bun version from the Dockerfile.
  const e2bBunVersions = workflowBunVersions('.github/workflows/e2b-smoke.yml')
  expect(e2bBunVersions.length).toBeGreaterThan(0)
  for (const version of e2bBunVersions) {
    expect(version).toBe(dockerfileBunVersion())
  }

  const install = steps.find((step) => step.run?.includes('bun install --frozen-lockfile'))
  expect(install).toBeDefined()

  // Secrets stay in the step env, and each run script stops with a clear
  // message when the key is missing.
  const secretSteps = [
    { name: 'Run real E2B tests', expectedArgs: '[run test:e2b]' },
    {
      name: 'Run a real E2B session from the production image',
      expectedArgs: '[run scripts/e2b-image-smoke.ts coding-terminal:e2b-smoke]',
    },
  ] as const
  const resolvedSecretSteps = secretSteps.map((entry) => {
    const step = steps.find((candidate) => candidate.name === entry.name)
    expect(step).toBeDefined()
    expect(step?.env).toEqual({
      E2B_API_KEY: '${{ secrets.E2B_API_KEY }}',
      E2B_TEMPLATE: '${{ secrets.E2B_TEMPLATE }}',
    })
    expect(step?.run ?? '').not.toContain('E2B_API_KEY=')
    return { ...entry, step: step! }
  })
  expect(source).not.toContain('ci-test-key')

  const buildImageStep = steps.find(
    (step) => step.name === 'Build production image for the E2B session test',
  )
  expect(buildImageStep?.run).toBe('docker build -t coding-terminal:e2b-smoke .')
  const imageRun = resolvedSecretSteps[1]!.step.run ?? ''
  expect(imageRun).toContain('bun run scripts/e2b-image-smoke.ts coding-terminal:e2b-smoke')
  expect(imageRun).not.toContain('TERMINAL_TEST_SKIP_E2B_RESET')

  const imageSmokeScript = readProjectFile('scripts/e2b-image-smoke.ts')
  expect(imageSmokeScript).toContain(
    'E2B_API_KEY is required to run the production image E2B smoke test.',
  )
  expect(imageSmokeScript).toContain("'--env'")
  expect(imageSmokeScript).toContain('NODE_ENV=production')
  expect(imageSmokeScript).toContain('/root/e2b-image-smoke.txt')
  expect(imageSmokeScript).toContain('/api/session/end')
  expect(imageSmokeScript).toContain("['stop', '--time', '30'")
  expect(imageSmokeScript).not.toContain('TERMINAL_TEST_SKIP_E2B_RESET=1')

  // Run each actual workflow step with a fake bun on PATH. Unset, empty, and
  // whitespace-only keys must stop with the clear message before bun starts.
  // A dummy key must start the expected bun command, and E2B_TEMPLATE must
  // reach that process unchanged when it is set, empty, or unset.
  const guardDir = mkdtempSync(join(tmpdir(), 'coding-terminal-e2b-guard-'))
  try {
    const binDir = join(guardDir, 'bin')
    mkdirSync(binDir)
    const fakeBun = join(binDir, 'bun')
    writeFileSync(
      fakeBun,
      [
        '#!/usr/bin/env bash',
        "printf 'FAKE_BUN_ARGS=[%s]\\n' \"$*\"",
        "printf 'FAKE_BUN_KEY=[%s]\\n' \"${E2B_API_KEY:+set}\"",
        "printf 'FAKE_BUN_TEMPLATE=[%s]\\n' \"${E2B_TEMPLATE-<unset>}\"",
        '',
      ].join('\n'),
    )
    chmodSync(fakeBun, 0o755)
    const runStepScript = (
      entry: (typeof resolvedSecretSteps)[number],
      secrets: Record<string, string | undefined>,
    ) => {
      const stepPath = join(
        guardDir,
        `${entry.name.replace(/[^a-zA-Z0-9]+/g, '-')}.sh`,
      )
      writeFileSync(stepPath, entry.step.run ?? '')
      const env: Record<string, string> = {
        PATH: `${binDir}:${process.env.PATH ?? ''}`,
      }
      for (const name of ['HOME', 'TMPDIR']) {
        const value = process.env[name]
        if (value !== undefined) env[name] = value
      }
      // Resolve the parsed step env through its secret expressions so a broken
      // workflow mapping fails here too, not only in the source assertion.
      for (const [name, expression] of Object.entries(entry.step.env ?? {})) {
        const match = /^\$\{\{\s*secrets\.([A-Za-z0-9_]+)\s*\}\}$/.exec(expression)
        if (!match) {
          throw new Error(`Run step env ${name} is not a repository secret: ${expression}`)
        }
        const value = secrets[match[1]!]
        if (value !== undefined) env[name] = value
      }
      const result = Bun.spawnSync(['bash', stepPath], { env })
      return {
        exitCode: result.exitCode,
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      }
    }
    for (const entry of resolvedSecretSteps) {
      for (const apiKey of [undefined, '', ' \t\n ']) {
        const result = runStepScript(entry, {
          E2B_API_KEY: apiKey,
          E2B_TEMPLATE: 'team-template',
        })
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain('Repository secret E2B_API_KEY is not set.')
        expect(result.stdout).not.toContain('FAKE_BUN_')
      }
      const templateCases: Array<[Record<string, string>, string]> = [
        [{ E2B_API_KEY: 'e2b_test_key', E2B_TEMPLATE: 'team-template' }, '[team-template]'],
        [{ E2B_API_KEY: 'e2b_test_key', E2B_TEMPLATE: '' }, '[]'],
        [{ E2B_API_KEY: 'e2b_test_key' }, '[<unset>]'],
      ]
      for (const [secrets, expectedTemplate] of templateCases) {
        const result = runStepScript(entry, secrets)
        expect(result.exitCode).toBe(0)
        expect(result.stdout).toContain(`FAKE_BUN_ARGS=${entry.expectedArgs}`)
        expect(result.stdout).toContain('FAKE_BUN_KEY=[set]')
        expect(result.stdout).toContain(`FAKE_BUN_TEMPLATE=${expectedTemplate}`)
      }
    }
  } finally {
    rmSync(guardDir, { recursive: true, force: true })
  }

  // The package script enables the opt-in tests for both real E2B test files.
  const pkg = JSON.parse(readProjectFile('package.json')) as {
    scripts?: Record<string, string>
  }
  const testE2b = pkg.scripts?.['test:e2b'] ?? ''
  expect(testE2b).toContain('E2B_SMOKE=1')
  expect(testE2b).toContain('tests/e2b-smoke.test.ts')
  expect(testE2b).toContain('tests/e2b-server.test.ts')
  for (const file of ['tests/e2b-smoke.test.ts', 'tests/e2b-server.test.ts']) {
    const testSource = readProjectFile(file)
    expect(testSource).toContain("E2B_SMOKE === '1'")
    expect(testSource).toContain('E2B_API_KEY')
    expect(testSource).toContain('E2B_TEMPLATE')
  }

  // The docs tell operators how to enable the scheduled workflow and what
  // happens when the key is missing.
  const missingKeyNote =
    'The workflow fails with a clear message when `E2B_API_KEY` is absent, empty, or only whitespace; it does not skip the run.'
  for (const doc of [readProjectFile('DEPLOY.md'), readProjectFile('README.md')]) {
    const plain = doc.replace(/\s+/g, ' ')
    expect(plain).toContain('.github/workflows/e2b-smoke.yml')
    expect(plain).toContain('E2B_API_KEY')
    expect(plain).toContain('E2B_TEMPLATE')
    expect(plain).toContain("E2B's default `base` template")
    expect(plain).toContain(missingKeyNote)
  }
})
