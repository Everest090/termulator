import { Template, defaultBuildLogger } from 'e2b'
import {
  TEMPLATE_CHECK_REQUIRED_TOOLS,
  TEMPLATE_CHECK_SHELLS,
} from '../src/server/e2b-runtime'

/** E2B template name and version used by the managed runtime. */
export const E2B_TEMPLATE_NAME = 'coding-terminal'
export const E2B_TEMPLATE_VERSION = 'v1'
export const E2B_TEMPLATE_REFERENCE = `${E2B_TEMPLATE_NAME}:${E2B_TEMPLATE_VERSION}`
export const E2B_TEMPLATE_BASE_IMAGE = 'python:3.11.6-bookworm'
export const E2B_TEMPLATE_CPU_COUNT = 2
export const E2B_TEMPLATE_MEMORY_MB = 512
/** Extra tools the template build checks for the real E2B smoke test. */
export const E2B_TEMPLATE_EXTRA_TOOLS = ['curl'] as const

/** Shell commands that fail the template build when a required tool is missing. */
export function templateToolCheckCommand(): string {
  const shellPaths = new Set<string>(TEMPLATE_CHECK_SHELLS)
  const commands = [
    ...TEMPLATE_CHECK_REQUIRED_TOOLS.filter((tool) => !shellPaths.has(tool)),
    ...E2B_TEMPLATE_EXTRA_TOOLS,
  ]
  const lines = ['set -eu']
  for (const path of TEMPLATE_CHECK_SHELLS) {
    lines.push(`test -x ${path} || { echo "missing ${path}" >&2; exit 1; }`)
  }
  lines.push(
    `for tool in ${commands.join(' ')}; do command -v "$tool" >/dev/null 2>&1 || { echo "missing $tool" >&2; exit 1; }; done`,
  )
  lines.push('test -d /root')
  lines.push(`printf '%s\\n' '${E2B_TEMPLATE_REFERENCE}' > /etc/coding-terminal-template`)
  return lines.join('\n')
}

export const e2bTemplate = Template()
  .fromImage(E2B_TEMPLATE_BASE_IMAGE)
  .setEnvs({ CODING_TERMINAL_TEMPLATE: E2B_TEMPLATE_REFERENCE })
  .runCmd(templateToolCheckCommand(), { user: 'root' })

async function main(): Promise<void> {
  const apiKey = process.env.E2B_API_KEY?.trim()
  if (!apiKey) {
    throw new Error('E2B_API_KEY is required to build the E2B template.')
  }
  if (process.argv.length > 2) {
    throw new Error('Usage: bun run e2b:template (no arguments)')
  }
  const build = await Template.build(e2bTemplate, E2B_TEMPLATE_REFERENCE, {
    apiKey,
    cpuCount: E2B_TEMPLATE_CPU_COUNT,
    memoryMB: E2B_TEMPLATE_MEMORY_MB,
    onBuildLogs: defaultBuildLogger(),
  })
  console.log(
    `Built E2B template ${build.name} (tags: ${build.tags.join(', ') || 'default'}, build: ${build.buildId}).`,
  )
  console.log(`Set E2B_TEMPLATE=${E2B_TEMPLATE_REFERENCE} for the server and E2B smoke workflow.`)
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
