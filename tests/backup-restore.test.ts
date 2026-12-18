import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectRoot } from '../src/server/container'

const USAGE_SUFFIX = '<volume-name> <backup-folder> [archive-name]'

function runScript(name: string, args: string[]): { exitCode: number; stderr: string } {
  const result = Bun.spawnSync(['bash', join(projectRoot, 'scripts', name), ...args], {
    cwd: projectRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return {
    exitCode: result.exitCode,
    stderr: new TextDecoder().decode(result.stderr),
  }
}

test('backup and restore scripts reject a wrong argument count with usage', () => {
  for (const name of ['backup-volume.sh', 'restore-volume.sh']) {
    for (const args of [
      [],
      ['coding-terminal-data'],
      ['coding-terminal-data', '.', 'archive.tgz', 'extra'],
    ]) {
      const result = runScript(name, args)
      expect(result.exitCode).toBe(2)
      expect(result.stderr).toContain('Usage:')
      expect(result.stderr).toContain(USAGE_SUFFIX)
    }
  }
})

test('restore reports a missing archive before it calls Docker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-restore-test-'))
  try {
    const missingDefault = runScript('restore-volume.sh', ['coding-terminal-data', dir])
    expect(missingDefault.exitCode).toBe(1)
    expect(missingDefault.stderr).toContain(
      `Backup archive not found: ${dir}/coding-terminal-data.tgz`,
    )

    const missingCustom = runScript('restore-volume.sh', [
      'coding-terminal-data',
      dir,
      'other.tgz',
    ])
    expect(missingCustom.exitCode).toBe(1)
    expect(missingCustom.stderr).toContain(`Backup archive not found: ${dir}/other.tgz`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup rejects a missing backup folder before it calls Docker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-terminal-backup-test-'))
  const missing = join(dir, 'missing')
  try {
    const result = runScript('backup-volume.sh', ['coding-terminal-data', missing])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.length).toBeGreaterThan(0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
