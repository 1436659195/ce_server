import { expect, test } from 'bun:test'
import { createServer } from 'node:http'
import { WebSocketServer } from 'ws'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const entry = new URL('../src/cli/main.ts', import.meta.url).pathname

test('isolated daemon persists disconnect evidence across SIGINT and restart, then recovers a stalled registration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'd-'))
  const home = join(directory, 'h')
  const work = join(directory, 'w')
  mkdirSync(join(home, '.ce'), { recursive: true })
  mkdirSync(work)
  const logPath = join(home, '.ce', 'diagnostics', 'connections-ce.jsonl')
  writeFileSync(join(home, '.ce', 'ce.log'), 'PREEXISTING_LOG\n')
  const records = (): Array<Record<string, any>> => {
    try { return readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { return [] }
  }
  const waitFor = async (check: () => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs
    while (!check()) {
      if (Date.now() >= deadline) throw new Error(`isolated daemon timed out: ${JSON.stringify(records().slice(-4))}`)
      await Bun.sleep(25)
    }
  }
  const server = createServer()
  const wss = new WebSocketServer({ server })
  let stalled = false
  wss.on('connection', ws => { if (!stalled) ws.send(JSON.stringify({ type: 'registered', sid: 'isolated-machine', token: 'ISOLATED_TEST_TOKEN' })) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  let child: ReturnType<typeof Bun.spawn> | undefined
  const start = () => Bun.spawn([process.execPath, entry, '--daemon', '--communication-only', `--relay=ws://127.0.0.1:${port}`, `--workdir=${work}`, '--claude-bin=/usr/bin/true'], {
    cwd: work, stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: join(home, 'cache'), CE_DIGITAL_PEOPLE: '0', CE_MESSAGING_RELAY_URLS: '', INVOCATION_ID: '', CE_SUPERVISED: '', WATCHDOG_USEC: '' },
  })
  const stop = async () => {
    if (!child) return
    child.kill('SIGINT')
    await Promise.race([child.exited, Bun.sleep(8000).then(() => { throw new Error('isolated daemon failed to stop') })])
    expect(child.exitCode).toBe(0)
    child = undefined
  }
  try {
    child = start()
    await waitFor(() => records().some(r => r.event === 'relay.registered'))
    for (const socket of wss.clients) socket.close(1012, 'isolated server maintenance')
    await waitFor(() => records().filter(r => r.event === 'relay.registered').length === 2)
    expect(records().some(r => r.event === 'relay.closed' && r.code === 1012 && r.reason === 'isolated server maintenance')).toBe(true)
    expect(records().some(r => r.event === 'relay.reconnect_scheduled' && r.delayMs === 2000)).toBe(true)
    await stop()
    const oldLog = readFileSync(logPath, 'utf8')
    stalled = true
    child = start()
    await waitFor(() => records().some(r => r.event === 'relay.registration_timeout'), 22_000)
    stalled = false
    await waitFor(() => records().filter(r => r.event === 'relay.registered').length === 3)
    await stop()
    const starts = records().filter(r => r.event === 'run.started')
    expect(starts).toHaveLength(2)
    expect(starts[1].previousRunId).toBe(starts[0].runId)
    expect(readFileSync(logPath, 'utf8').startsWith(oldLog)).toBe(true)
    expect(readFileSync(logPath, 'utf8')).not.toContain('ISOLATED_TEST_TOKEN')
    expect(readFileSync(join(home, '.ce', 'ce.log'), 'utf8')).toContain('PREEXISTING_LOG')
  } finally {
    if (child) { child.kill('SIGINT'); await child.exited }
    for (const socket of wss.clients) socket.terminate()
    wss.close()
    server.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 45_000)
