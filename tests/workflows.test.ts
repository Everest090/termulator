import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'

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
