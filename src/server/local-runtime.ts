import { join } from 'node:path'
import {
  baseHomeDir,
  containerCommand,
  createInstance,
  removeInstance,
  resetInstances,
  rootfsReady,
  writeInstancePid,
  writeInstanceWorkspace,
} from './container'
import {
  abortError,
  throwIfAborted,
  type ContainerRuntime,
  type ContainerSession,
  type ContainerStartOptions,
  type ContainerStopResult,
} from './runtime'
import type { SandboxLimitKind } from './sandbox-limits'
import { sandboxLimitMonitor } from './sandbox-monitor'
import {
  pruneWorkspaces,
  restoreWorkspace,
  saveWorkspace,
  savedWorkspaceRoot,
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'

/** Minimal environment for the host-side launcher, not for the container shell. */
const HOST_ENV = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' }

/**
 * Local development runtime. Each container is a Linux namespace container
 * started from scripts/container-enter.sh, with a private copy of the base
 * image on disk.
 */
export class LocalContainerRuntime implements ContainerRuntime {
  readonly name = 'local'
  readonly savesWorkspace = true
  readonly notReadyMessage =
    'The container image is not ready. Run "bash scripts/setup-rootfs.sh" on the server, then reload.'

  ready(): boolean {
    return rootfsReady()
  }

  async reset(): Promise<void> {
    await resetInstances((workspaceId, root) => {
      const saved = saveWorkspace(workspaceId, root)
      if (!saved.ok) {
        console.warn(
          `Could not save workspace ${workspaceId} after a crash: ${saved.message}`,
        )
      }
    })
    await pruneWorkspaces()
  }

  savedHomeDir(workspaceId: string): string | null {
    return savedWorkspaceRoot(workspaceId) ?? (rootfsReady() ? baseHomeDir() : null)
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    const { sessionId, workspaceId, cols, rows, onData, onExit, signal } = options
    throwIfAborted(signal)
    const root = createInstance(sessionId)
    try {
      await withWorkspaceLock(workspaceId, () => {
        throwIfAborted(signal)
        restoreWorkspace(workspaceId, root)
        throwIfAborted(signal)
        // Write the marker after restore so a crash during restore cannot save a
        // partial copy over the complete saved workspace.
        writeInstanceWorkspace(sessionId, workspaceId)
      })
      throwIfAborted(signal)
    } catch (error) {
      removeInstance(sessionId)
      throw error
    }

    let active = false
    const pending: Uint8Array[] = []
    let terminal: Bun.Terminal
    try {
      throwIfAborted(signal)
      terminal = new Bun.Terminal({
        cols,
        rows,
        data: (_term, data) => {
          if (active) onData(data)
          else pending.push(data)
        },
      })
    } catch (error) {
      removeInstance(sessionId)
      throw error
    }

    let proc: Bun.Subprocess
    try {
      throwIfAborted(signal)
      proc = Bun.spawn(containerCommand(root), { terminal, env: HOST_ENV })
    } catch (error) {
      try {
        terminal.close()
      } catch {}
      removeInstance(sessionId)
      throw error
    }
    if (signal?.aborted) {
      try {
        proc.kill('SIGKILL')
      } catch {}
      try {
        await proc.exited
      } catch {}
      try {
        terminal.close()
      } catch {}
      removeInstance(sessionId)
      throw abortError()
    }
    writeInstancePid(sessionId, proc.pid)
    let exited = false
    let limitKind: SandboxLimitKind | null = null
    const reportLimit = (kind: SandboxLimitKind) => {
      if (limitKind) return
      limitKind = kind
      sandboxLimitMonitor.remove(proc.pid)
      try {
        proc.kill('SIGKILL')
      } catch {}
      if (options.onLimit) options.onLimit(kind)
      else onExit(137)
    }
    sandboxLimitMonitor.add(proc.pid, root, reportLimit)
    void proc.exited.then((code) => {
      exited = true
      sandboxLimitMonitor.remove(proc.pid)
      if (limitKind === null) onExit(code)
    })

    let stopPromise: Promise<ContainerStopResult> | null = null
    const stop = (): Promise<ContainerStopResult> => {
      if (stopPromise) return stopPromise
      stopPromise = withWorkspaceLock<ContainerStopResult>(workspaceId, async () => {
        active = false
        sandboxLimitMonitor.remove(proc.pid)
        if (!exited) {
          try {
            proc.kill('SIGKILL')
          } catch {}
        }
        try {
          await proc.exited
        } catch {}
        try {
          terminal.close()
        } catch {}
        const saved = saveWorkspace(workspaceId, root)
        try {
          removeInstance(sessionId)
        } catch {}
        return saved.ok ? { ok: true } : { ok: false, message: saved.message }
      }).then(async (result) => {
        // Prune after the workspace lock is free so pruning cannot wait on a
        // lock that this stop holds.
        await pruneWorkspaces()
        return result
      })
      return stopPromise
    }

    active = true
    for (const chunk of pending.splice(0)) onData(chunk)

    return {
      homeDir: join(root, 'root'),
      write(data: string) {
        try {
          terminal.write(data)
        } catch {}
      },
      resize(nextCols: number, nextRows: number) {
        try {
          terminal.resize(nextCols, nextRows)
        } catch {}
      },
      stop,
    }
  }
}
