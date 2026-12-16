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
import type {
  ContainerRuntime,
  ContainerSession,
  ContainerStartOptions,
  ContainerStopResult,
} from './runtime'
import { restoreWorkspace, saveWorkspace, savedWorkspaceRoot } from './workspace'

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
    resetInstances((workspaceId, root) => {
      saveWorkspace(workspaceId, root)
    })
  }

  savedHomeDir(workspaceId: string): string | null {
    return savedWorkspaceRoot(workspaceId) ?? (rootfsReady() ? baseHomeDir() : null)
  }

  async start(options: ContainerStartOptions): Promise<ContainerSession> {
    const { sessionId, workspaceId, cols, rows, onData, onExit } = options
    const root = createInstance(sessionId)
    writeInstanceWorkspace(sessionId, workspaceId)
    try {
      restoreWorkspace(workspaceId, root)
    } catch (error) {
      removeInstance(sessionId)
      throw error
    }

    let active = false
    const pending: Uint8Array[] = []
    const terminal = new Bun.Terminal({
      cols,
      rows,
      data: (_term, data) => {
        if (active) onData(data)
        else pending.push(data)
      },
    })

    let proc: Bun.Subprocess
    try {
      proc = Bun.spawn(containerCommand(root), { terminal, env: HOST_ENV })
    } catch (error) {
      try {
        terminal.close()
      } catch {}
      removeInstance(sessionId)
      throw error
    }
    writeInstancePid(sessionId, proc.pid)
    let exited = false
    void proc.exited.then((code) => {
      exited = true
      onExit(code)
    })

    let stopPromise: Promise<ContainerStopResult> | null = null
    const stop = (): Promise<ContainerStopResult> => {
      if (stopPromise) return stopPromise
      stopPromise = (async () => {
        active = false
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
      })()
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
