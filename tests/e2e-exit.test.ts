import { expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { projectRoot, rootfsReady } from '../src/server/container'
import type { ServerMessage } from '../src/shared/types'
import {
  FILL_DISK,
  FILL_MEMORY_AND_ALLOCATE,
  openAliceSession,
  readSessionAuditEvents,
  sleep,
  startSharedStoreServer,
  waitFor,
  waitForGenericExit,
  type SharedServer,
  type TerminalSocket,
} from './e2e-helpers'

setDefaultTimeout(60_000)

test(
  'fallback memory limit stop reports unsaved files when the workspace save fails',
  async () => {
    if (!rootfsReady()) {
      throw new Error(
        'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
      )
    }

    const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-fallback-memory-save-'))
    const workspacesDir = join(tempRoot, 'workspaces')
    const servers: SharedServer[] = []
    const sockets: TerminalSocket[] = []
    try {
      const auditLog = join(tempRoot, 'audit.log')
      const server = await startSharedStoreServer(
        tempRoot,
        workspacesDir,
        'fallback-memory-save',
        servers,
        { TERMINAL_AUDIT_LOG: auditLog, TERMINAL_DISABLE_SANDBOX_CGROUPS: '1' },
      )
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(
        JSON.stringify({
          type: 'input',
          data: `echo locked > /root/locked.txt; chmod 000 /root/locked.txt; ${FILL_MEMORY_AND_ALLOCATE}\r`,
        }),
      )
      const ended = await waitFor(
        'fallback memory limit unsaved message',
        () =>
          socket.controls.find(
            (m): m is Extract<ServerMessage, { type: 'ended' }> => m.type === 'ended',
          ),
        25_000,
      )
      expect(ended).toEqual({
        type: 'ended',
        message:
          'This session reached its memory limit and was stopped. Your files could not be saved.',
      })
      expect(await socket.closed).toEqual({ code: 1000, reason: 'limit' })
      const events = readSessionAuditEvents(auditLog, socket.sessionId)
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'limit.stopped',
          limit: 'memory',
          phase: 'running',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'session.ended',
          reason: 'limit',
          limit: 'memory',
          saved: false,
        }),
      )
    } finally {
      for (const socket of sockets) socket.close()
      for (const server of servers) {
        try {
          server.proc.kill('SIGKILL')
        } catch {}
        await server.proc.exited
      }
      rmSync(tempRoot, { recursive: true, force: true })
    }
  },
)

test('deliberate exit with a full disk or full process table shows the generic exit message', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-explicit-exit-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'explicit-exit', servers)
    const fillDisk = `echo 'exit 1' > /root/stdin-disk.sh; ${FILL_DISK}; echo DISK-FULL\r`
    const fillTable = `echo 'exit 2' > /root/exit-proc.sh; echo 'exit 2' > /root/stdin-proc.sh; python3 -c 'import subprocess,time; p=[]; exec("while True:\\n try: p.append(subprocess.Popen([\\\"sleep\\\",\\\"30\\\"]))\\n except OSError: break"); print("TABLE-FULL", flush=True); time.sleep(30)' &\r`
    const send = (socket: TerminalSocket, data: string) =>
      socket.ws.send(JSON.stringify({ type: 'input', data }))
    const openSetup = async (setup: string, marker: string, label: string) => {
      const socket = await openAliceSession(server, sockets)
      send(socket, setup)
      await waitFor(`${label} setup`, () => socket.output().includes(marker), 25_000)
      return socket
    }
    const runCase = async (
      setup: string,
      marker: string,
      exitCode: number,
      label: string,
      command: string,
    ) => {
      const socket = await openSetup(setup, marker, label)
      send(socket, `${command}\r`)
      await waitForGenericExit(socket, label, exitCode)
    }

    // Interactive shell: exit builtin, a removed alias, and a user kill.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk after unalias and command exit',
      'unalias exit 2>/dev/null; command exit 1',
    )
    await runCase(fillDisk, 'DISK-FULL', 137, 'full disk user kill', 'kill -9 $$')
    await runCase(fillTable, 'TABLE-FULL', 2, 'full process table', 'exit 2')

    // EOF runs the interactive shell's EXIT trap, so a full-disk EOF exit
    // stays generic.
    const eofSocket = await openSetup(fillDisk, 'DISK-FULL', 'full disk EOF')
    const eofTag = Math.random().toString(36).slice(2, 8)
    send(eofSocket, `T=${eofTag}; echo "EOF-READY-$T"; false\r`)
    await waitFor(
      'EOF ready',
      () => eofSocket.output().includes(`EOF-READY-${eofTag}`),
      15_000,
    )
    await sleep(150)
    send(eofSocket, '\x04')
    await waitForGenericExit(eofSocket, 'EOF', 1)

    // Wrapped non-interactive shells keep combined flags and script files.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk combined flags',
      "exec /bin/sh -ec 'exit 1'",
    )
    await runCase(
      fillTable,
      'TABLE-FULL',
      2,
      'full process table script file',
      'exec /bin/sh -e /root/exit-proc.sh',
    )

    // Stdin scripts use the same wrapped exit path.
    await runCase(
      fillDisk,
      'DISK-FULL',
      1,
      'full disk stdin -s script',
      'exec /bin/sh -s < /root/stdin-disk.sh',
    )
    await runCase(
      fillTable,
      'TABLE-FULL',
      2,
      'full process table stdin script',
      'exec /bin/sh < /root/stdin-proc.sh',
    )
    await runCase(
      fillDisk,
      'DISK-FULL',
      2,
      'full disk piped stdin script',
      `exec /bin/busybox sh -c "echo 'exit 2' | /bin/sh"`,
    )
    await runCase(
      fillDisk,
      'DISK-FULL',
      2,
      'full disk non-interactive command exit',
      "exec /bin/sh -c 'command exit 2'",
    )
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('plain non-zero exits and a user kill show the generic exit message', async () => {
  if (!rootfsReady()) {
    throw new Error(
      'Container image is missing. Run "bun run test" or "bash scripts/setup-rootfs.sh" first.',
    )
  }

  const tempRoot = mkdtempSync(join(projectRoot, '.runtime', 'e2e-plain-exit-'))
  const workspacesDir = join(tempRoot, 'workspaces')
  const servers: SharedServer[] = []
  const sockets: TerminalSocket[] = []
  try {
    const server = await startSharedStoreServer(tempRoot, workspacesDir, 'plain-exit', servers)
    const cases = [
      { command: 'exit 2', code: 2 },
      { command: 'false; exit', code: 1 },
      { command: 'kill -9 $$', code: 137 },
      // A missing -c operand is a shell error, not a successful empty shell.
      { command: 'exec /bin/sh -c', code: 2 },
    ]
    for (const item of cases) {
      const socket = await openAliceSession(server, sockets)
      socket.ws.send(JSON.stringify({ type: 'input', data: `${item.command}\r` }))
      await waitForGenericExit(socket, item.command, item.code)
    }
  } finally {
    for (const socket of sockets) socket.close()
    for (const server of servers) {
      try {
        server.proc.kill('SIGKILL')
      } catch {}
      await server.proc.exited
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
