import { existsSync, mkdirSync, rmdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  baseHomeDir,
  containerCommand,
  createInstance,
  liveInstanceRoot,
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
import {
  attachGatedProcess,
  gatedCommand,
  releaseSandboxMemoryQuota,
  sandboxCgroups,
} from './sandbox-cgroup'
import {
  testFailSandboxAfterQuota,
  testPauseSandboxAfterAttach,
  testPauseSandboxAfterQuota,
} from './test-hooks'
import { startSandboxCpuWatch, type SandboxCpuWatch } from './sandbox-cpu'
import {
  classifySandboxExit,
  readCgroupOomKilled,
  readSandboxExitFlags,
} from './sandbox-exit'
import type { SandboxLimitKind } from './sandbox-limits'
import {
  startSandboxMemoryWatch,
  type SandboxMemoryWatch,
} from './sandbox-memory'
import {
  pruneWorkspaces,
  restoreWorkspace,
  saveWorkspace,
  savedWorkspaceRoot,
  WORKSPACE_SAVE_FAILED,
} from './workspace'
import { saveUploads } from './upload'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

/** Minimal environment for the host-side launcher, not for the container shell. */
const HOST_ENV = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' }
const UPLOAD_GUARD_TIMEOUT_MS = 15_000

/**
 * Coordinates an upload with the container script's exit snapshot. The script
 * writes the "exiting" marker before it waits for this guard to be free.
 */
async function acquireExitSaveGuard(
  instanceDir: string,
  signal?: AbortSignal,
): Promise<(() => void) | null> {
  const exiting = join(instanceDir, 'exiting')
  const guard = join(instanceDir, 'upload-lock')
  const deadline = Date.now() + UPLOAD_GUARD_TIMEOUT_MS
  while (true) {
    if (signal?.aborted || existsSync(exiting)) return null
    try {
      mkdirSync(guard)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      if (Date.now() >= deadline) return null
      await Bun.sleep(10)
      continue
    }
    if (existsSync(exiting)) {
      try {
        rmdirSync(guard)
      } catch {}
      return null
    }
    return () => {
      try {
        rmdirSync(guard)
      } catch {}
    }
  }
}

/**
 * Local development runtime. Each container is a Linux namespace container
 * started from scripts/container-enter.sh. It shares a read-only base image
 * with a private tmpfs writable layer. Kernel limits cover disk, entries and
 * processes. Memory and CPU use per-sandbox cgroup caps when available. The
 * fallbacks are an RLIMIT_AS cap per process, a host memory watchdog for total
 * process and tmpfs memory, and a host-side CPU watchdog.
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
    const { sessionId, workspaceId, cols, rows, onData, onExit, onLimit, signal } = options
    throwIfAborted(signal)
    const root = createInstance(sessionId)
    const instance = dirname(root)
    const seed = join(instance, 'seed')
    const saveDir = join(instance, 'save')
    try {
      await withWorkspaceLock(
        workspaceId,
        () => {
          throwIfAborted(signal)
          restoreWorkspace(workspaceId, seed)
          throwIfAborted(signal)
          // Write the marker after restore so a crash during restore cannot save a
          // partial copy over the complete saved workspace.
          writeInstanceWorkspace(sessionId, workspaceId)
        },
        defaultWorkspacesDir(),
        signal,
      )
      throwIfAborted(signal)
    } catch (error) {
      removeInstance(sessionId)
      throw error
    }

    let quota = sandboxCgroups.create(sessionId)
    const releaseQuota = (): Promise<boolean> => {
      const current = quota
      if (!current) return Promise.resolve(true)
      quota = null
      return releaseSandboxMemoryQuota(current)
    }
    const clearQuota = async (): Promise<void> => {
      await releaseQuota()
      sandboxCgroups.recordSandboxQuota(null)
    }

    let active = false
    let explicitStop = false
    let memoryStopped = false
    const pending: Uint8Array[] = []
    let terminal: Bun.Terminal
    try {
      await testPauseSandboxAfterQuota(signal)
      throwIfAborted(signal)
      if (testFailSandboxAfterQuota()) {
        throw new Error('Test sandbox start failure')
      }
      terminal = new Bun.Terminal({
        cols,
        rows,
        data: (_term, data) => {
          if (active) onData(data)
          else pending.push(data)
        },
      })
    } catch (error) {
      await clearQuota()
      removeInstance(sessionId)
      throw error
    }

    let proc: Bun.Subprocess
    try {
      throwIfAborted(signal)
      const command = containerCommand(root)
      proc = Bun.spawn(quota ? gatedCommand(command) : command, {
        terminal,
        env: HOST_ENV,
      })
      if (quota && !(await attachGatedProcess(quota, proc.pid))) {
        await clearQuota()
      }
    } catch (error) {
      try {
        terminal.close()
      } catch {}
      await clearQuota()
      removeInstance(sessionId)
      throw error
    }
    await testPauseSandboxAfterAttach(signal)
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
      await clearQuota()
      removeInstance(sessionId)
      throw abortError()
    }
    const liveRoot = liveInstanceRoot(proc.pid, root)
    try {
      // Host file APIs use the path through /proc directly; this link keeps the
      // old host instance path readable for tools and tests.
      symlinkSync(join(liveRoot, 'root'), join(root, 'root'))
    } catch {}
    writeInstancePid(sessionId, proc.pid)
    let memoryWatch: SandboxMemoryWatch | null = null
    let cpuWatch: SandboxCpuWatch | null = null
    const stopWatches = () => {
      cpuWatch?.stop()
      cpuWatch = null
      memoryWatch?.stop()
      memoryWatch = null
    }
    let exited = false
    let stopPromise: Promise<ContainerStopResult> | null = null
    const stopProcess = async (): Promise<void> => {
      active = false
      try {
        proc.kill('SIGKILL')
      } catch {}
      try {
        await proc.exited
      } catch {}
      try {
        terminal.close()
      } catch {}
      try {
        await releaseQuota()
      } catch {}
    }
    const discardInstance = (): void => {
      try {
        removeInstance(sessionId)
      } catch {}
    }
    const stop = (): Promise<ContainerStopResult> => {
      if (stopPromise) return stopPromise
      explicitStop = true
      stopWatches()
      stopPromise = withWorkspaceLock<ContainerStopResult>(workspaceId, async () => {
        active = false
        // Save while the sandbox root still belongs to a live container.
        let saved: ReturnType<typeof saveWorkspace> | null = null
        if (!exited) saved = saveWorkspace(workspaceId, liveRoot)
        await stopProcess()
        // The container script copies /root to saveDir before a normal exit.
        // A cgroup OOM group kill stops the wrapper before that copy, so this
        // save fails and the stop message reports that files were not saved.
        if (!saved) saved = saveWorkspace(workspaceId, saveDir)
        discardInstance()
        return saved.ok ? { ok: true } : { ok: false, message: saved.message }
      })
        .catch(async (): Promise<ContainerStopResult> => {
          // Without the workspace lock the files cannot be saved, but the
          // sandbox still must stop so it does not stay alive.
          await stopProcess()
          discardInstance()
          return { ok: false, message: WORKSPACE_SAVE_FAILED }
        })
        .then(async (result) => {
          // Prune after the workspace lock is free so pruning cannot wait on a
          // lock that this stop holds.
          try {
            await pruneWorkspaces()
          } catch {}
          return result
        })
      return stopPromise
    }
    memoryWatch = quota?.memory
      ? null
      : startSandboxMemoryWatch({
          pid: proc.pid,
          instanceDir: instance,
          onKill: (_pid, stopsSandbox) => {
            if (stopsSandbox) memoryStopped = true
          },
        })
    cpuWatch = startSandboxCpuWatch({
      pid: proc.pid,
      cgroupPath: quota?.cpu ? quota.path : null,
      onExceeded: () => {
        if (onLimit) {
          onLimit('cpu')
          return
        }
        // Stop through the normal path so the workspace is saved first.
        void stop().catch(() => {
          try {
            proc.kill('SIGKILL')
          } catch {}
        })
      },
    })
    void proc.exited.then((code) => {
      exited = true
      stopWatches()
      const flags = readSandboxExitFlags(instance)
      const oomKilled = quota?.memory ? readCgroupOomKilled(quota.path) : false
      void releaseQuota()
      const limit: SandboxLimitKind | null = classifySandboxExit({
        code,
        flags,
        memoryStop: memoryStopped,
        oomKilled,
        explicitStop,
      })
      if (limit && onLimit) {
        onLimit(limit)
        return
      }
      onExit(code)
    })

    active = true
    for (const chunk of pending.splice(0)) onData(chunk)
    const sandboxMemoryQuota = quota?.memory ? 'cgroup' : 'per-process'
    const sandboxCpuQuota = quota?.cpu ? 'cgroup' : 'per-process'

    const homeDir = join(liveRoot, 'root')
    return {
      homeDir,
      sandboxMemoryQuota,
      sandboxCpuQuota,
      async upload(req: Request) {
        let releaseGuard: (() => void) | null
        try {
          releaseGuard = await acquireExitSaveGuard(instance, req.signal)
        } catch {
          return {
            ok: false,
            status: 409,
            error: 'File upload is not available for this session.',
          }
        }
        if (!releaseGuard) {
          return {
            ok: false,
            status: 409,
            error: 'This session is ending and cannot accept uploads. Start a new session.',
          }
        }
        try {
          return await saveUploads(req, homeDir)
        } finally {
          releaseGuard()
        }
      },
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
