import { readFileSync, symlinkSync } from 'node:fs'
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
import { startSandboxCpuWatch, type SandboxCpuWatch } from './sandbox-cpu'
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
} from './workspace'
import { withWorkspaceLock } from './workspace-lock'
import { defaultWorkspacesDir } from './workspace-store'

/** Minimal environment for the host-side launcher, not for the container shell. */
const HOST_ENV = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root' }
const LIMIT_EXIT_WINDOW_MS = 3_000

function cgroupOomKilled(path: string): boolean {
  try {
    const raw = readFileSync(join(path, 'memory.events'), 'utf8')
    return /^oom_kill\s+[1-9]\d*\s*$/m.test(raw)
  } catch {
    return false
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
    const releaseQuota = (): Promise<void> => {
      const current = quota
      if (!current) return Promise.resolve()
      quota = null
      return releaseSandboxMemoryQuota(current)
    }

    let active = false
    let processLimitSeenAt = 0
    let memoryLimitSeenAt = 0
    let diskLimitSeenAt = 0
    let limitOutputTail = ''
    const observeLimitOutput = (data: Uint8Array) => {
      if (data.byteLength === 0) return
      const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString(
        'latin1',
      )
      const window = limitOutputTail + text
      const now = Date.now()
      if (window.includes("can't fork")) processLimitSeenAt = now
      if (window.includes('No space left on device')) diskLimitSeenAt = now
      limitOutputTail = window.slice(-128)
    }
    const pending: Uint8Array[] = []
    let terminal: Bun.Terminal
    try {
      throwIfAborted(signal)
      terminal = new Bun.Terminal({
        cols,
        rows,
        data: (_term, data) => {
          observeLimitOutput(data)
          if (active) onData(data)
          else pending.push(data)
        },
      })
    } catch (error) {
      await releaseQuota()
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
        await releaseQuota()
      }
    } catch (error) {
      try {
        terminal.close()
      } catch {}
      await releaseQuota()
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
      await releaseQuota()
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
    const stop = (): Promise<ContainerStopResult> => {
      if (stopPromise) return stopPromise
      stopWatches()
      stopPromise = withWorkspaceLock<ContainerStopResult>(workspaceId, async () => {
        active = false
        // Save while the sandbox root still belongs to a live container.
        let saved: ReturnType<typeof saveWorkspace> | null = null
        if (!exited) {
          saved = saveWorkspace(workspaceId, liveRoot)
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
        await releaseQuota()
        // The container script copies /root to saveDir before a normal exit.
        if (!saved) saved = saveWorkspace(workspaceId, saveDir)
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
    memoryWatch = quota
      ? null
      : startSandboxMemoryWatch({
          pid: proc.pid,
          instanceDir: instance,
          onKill: () => {
            memoryLimitSeenAt = Date.now()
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
    void proc.exited.then(async (code) => {
      exited = true
      stopWatches()
      const oomKilled = code === 137 && quota ? cgroupOomKilled(quota.path) : false
      void releaseQuota()
      const recent = (at: number, now: number) =>
        at > 0 && now - at < LIMIT_EXIT_WINDOW_MS
      const classify = (): SandboxLimitKind | null => {
        const now = Date.now()
        if (code === 153) return 'disk'
        if (code === 137 && (oomKilled || recent(memoryLimitSeenAt, now))) {
          return 'memory'
        }
        if (code === 2 && recent(processLimitSeenAt, now)) return 'process'
        if (code !== 0 && recent(diskLimitSeenAt, now)) return 'disk'
        return null
      }
      let limit = classify()
      if (!limit && code !== 0) {
        // Give the last terminal output a moment to arrive before classifying.
        await Bun.sleep(10)
        limit = classify()
      }
      if (limit && onLimit) {
        onLimit(limit)
        return
      }
      onExit(code)
    })

    active = true
    for (const chunk of pending.splice(0)) onData(chunk)

    return {
      homeDir: join(liveRoot, 'root'),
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
