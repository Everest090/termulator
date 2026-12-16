import { AsyncLocalStorage } from 'node:async_hooks'

// Tracks the workspace locks held by the current async call chain, so a
// nested call for the same workspace can join the outer lock without queuing
// behind itself. Other call chains still wait.
const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>()

/**
 * One in-process queue per workspace ID. Tasks for the same workspace run one
 * at a time in arrival order. Tasks for other workspaces do not wait for each
 * other.
 */
export class WorkspaceLock {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(workspaceId: string, task: () => T | Promise<T>): Promise<T> {
    if (heldLocks.getStore()?.has(workspaceId)) {
      return Promise.resolve().then(task)
    }
    const previous = this.tails.get(workspaceId) ?? Promise.resolve()
    let release!: () => void
    const tail = new Promise<void>((resolve) => {
      release = resolve
    })
    this.tails.set(workspaceId, tail)
    return previous.then(async () => {
      const next = new Set(heldLocks.getStore())
      next.add(workspaceId)
      try {
        return await heldLocks.run(next, task)
      } finally {
        if (this.tails.get(workspaceId) === tail) this.tails.delete(workspaceId)
        release()
      }
    })
  }
}

export const workspaceLocks = new WorkspaceLock()

export function withWorkspaceLock<T>(
  workspaceId: string,
  task: () => T | Promise<T>,
): Promise<T> {
  return workspaceLocks.run(workspaceId, task)
}
