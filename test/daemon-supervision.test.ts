import { expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRelayServer } from '../src/relay/server'
import { Hub } from '../src/relay/hub'
import { startPtyHost, readPtyHostState } from '../src/cli/pty-host'
import { PtyHostClient } from '../src/cli/pty-client'

// A real CE process, isolated HOME, local relay and independent pty-host.
// strace also catches a transient detached daemon that exits before /proc polling.
const run = process.platform === 'linux' && existsSync('/usr/bin/strace') ? test : test.skip
const entry = resolve(import.meta.dir, '../src/cli/main.ts')

async function until(check: () => boolean | Promise<boolean>, timeout = 10_000) {
  const deadline = Date.now() + timeout
  while (!await check()) {
    if (Date.now() >= deadline) throw new Error('isolated daemon timed out')
    await Bun.sleep(30)
  }
}

for (const [supervision, operation, exit] of [
  ['invocation', 'restart', 75], ['explicit', 'restart', 75],
  ['invocation', 'stop', 0], ['explicit', 'stop', 0],
] as const) run(`supervised ${supervision}: ${operation} exits ${exit} without spawning another daemon`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ce-supervision-process-'))
  const ptySocket = join(directory, '.ce', 'pty-host.sock')
  const ptyState = join(directory, '.ce', 'pty-host.json')
  let ptyHostClosed = false
  const ptyHost = await startPtyHost({
    socketPath: ptySocket,
    statePath: ptyState,
    onShutdown: () => { ptyHostClosed = true },
  })
  const relay = createRelayServer(new Hub())
  let connections = 0
  relay.server.on('upgrade', () => { connections++ })
  await new Promise<void>(done => relay.server.listen(0, '127.0.0.1', done))
  const relayPort = (relay.server.address() as { port: number }).port
  const trace = join(directory, 'process.trace')
  const log = openSync(join(directory, 'daemon.log'), 'w', 0o600)
  const command = process.env.CE_SUPERVISION_TEST_BINARY
    ? [process.env.CE_SUPERVISION_TEST_BINARY] : [process.execPath, '--no-env-file', 'run', entry]
  const child = spawn('/usr/bin/strace', ['-f', '-e', 'trace=process', '-o', trace, ...command,
    '--daemon', `--relay=ws://127.0.0.1:${relayPort}`, `--workdir=${directory}`, '--claude-bin=/bin/false'], {
    cwd: directory, detached: true, stdio: ['ignore', log, log],
    env: { PATH: process.env.PATH, HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8',
      ...(supervision === 'invocation' ? { INVOCATION_ID: 'synthetic-invocation' } : { CE_SUPERVISED: '1' }) },
  })
  closeSync(log)
  const stateFile = join(directory, '.ce/daemon.json')
  const daemonExecutions = () => readFileSync(trace, 'utf8').match(/^.*\bexecve\(.*"--daemon".*$/gm)?.length ?? 0
  try {
    let port: number | undefined
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`isolated daemon exited early: ${child.exitCode}`)
      try { port = JSON.parse(readFileSync(stateFile, 'utf8')).port } catch { return false }
      if (!port) return false
      return (await (await fetch(`http://127.0.0.1:${port}/control/state`)).json() as { wsConnected: boolean }).wsConnected
    })
    const response = await fetch(`http://127.0.0.1:${port}/control/${operation}`, { method: 'POST' })
    expect(await response.json()).toEqual({ ok: true })
    await until(() => {
      if (daemonExecutions() > 1) throw new Error('supervised control spawned another daemon')
      return child.exitCode !== null
    })
    expect(child.exitCode).toBe(exit)
    expect(daemonExecutions()).toBe(1)
    expect(connections).toBe(1)
    expect(existsSync(stateFile)).toBe(false)
    if (operation === 'restart') {
      // 重启时 pty-host 保持存活，终端不中断
      expect(ptyHostClosed).toBe(false)
      expect(readPtyHostState(ptyState)).not.toBeNull()
      const probe = new PtyHostClient({ socketPath: ptySocket, statePath: ptyState, autoSpawn: false })
      try {
        expect((await probe.health()).ok).toBe(true)
      } finally {
        probe.disconnect()
      }
    } else {
      // 停止时 pty-host 连同所有终端一起关闭
      await until(() => ptyHostClosed, 3000)
      expect(existsSync(ptySocket)).toBe(false)
      expect(existsSync(ptyState)).toBe(false)
    }
  } finally {
    // Kill only this test session and any detached CE with this exact synthetic HOME.
    if (child.pid) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
    for (const pid of readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
      try {
        const environment = readFileSync(`/proc/${pid}/environ`).toString().split('\0')
        if (environment.includes(`HOME=${directory}`)) process.kill(Number(pid), 'SIGKILL')
      } catch {}
    }
    await relay.close()
    await ptyHost.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 15_000)
