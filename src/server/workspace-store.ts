import { join, resolve } from 'node:path'

const projectRoot = resolve(import.meta.dir, '../..')

/** Shared folder for saved workspaces. Tests set this to a separate folder. */
export function defaultWorkspacesDir(): string {
  return process.env.TERMINAL_WORKSPACES_DIR
    ? resolve(process.env.TERMINAL_WORKSPACES_DIR)
    : join(projectRoot, '.runtime', 'workspaces')
}
