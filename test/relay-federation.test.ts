import { test, expect } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'

test('federation defaults off, restricts rooms and retains the previous routes after a bad reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-federation-'))
  const hub = new Hub(join(dir, 'state.json'))
  try {
    expect(hub.federation).toBeUndefined()
    const peer = { domain: 'A', key: randomBytes(32).toString('base64'), rooms: ['g_shared'] }
    const config = { domain: 'B', peers: [peer] }
    hub.configureFederation(config)
    const active = hub.federation!
    expect(active.invitePrefix('g_shared')).toBe('B:')
    expect(active.invitePrefix('g_local')).toBe('')
    for (const bad of [{ key: '' }, { domain: 'b' }, { rooms: ['*'] }, { url: 'file:///tmp' }]) {
      expect(() => hub.configureFederation({ domain: 'B', peers: [{ ...peer, ...bad }] })).toThrow()
      expect(hub.federation).toBe(active)
    }
    hub.configureFederation({ domain: 'B', peers: [] })
    expect(hub.federation?.invitePrefix('g_shared')).toBe('')
  } finally {
    hub.close()
    rmSync(dir, {recursive: true, force: true})
  }
})

test.skipIf(process.platform === 'win32')('SIGHUP reloads the configured relay without restarting after a bad file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-reload-'))
  const file = join(dir, 'federation.json')
  const valid = JSON.stringify({domain:'B', peers:[]})
  writeFileSync(file, valid)
  const child = spawn(process.execPath, [join(import.meta.dir, '../src/relay/main.ts'), '--port=0', '--host=127.0.0.1'], {
    cwd: dir, env: {CE_RELAY_FEDERATION_FILE: file}, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', data => { output += data })
  child.stderr.on('data', data => { output += data })
  const until = async (line: string) => {
    for (let n = 0; n < 200 && child.exitCode === null && !output.includes(line); n++) await Bun.sleep(10)
    expect(output).toContain(line)
  }
  const exited = new Promise(resolve => child.once('exit', resolve))
  try {
    await until('listening on')
    writeFileSync(file, '{}')
    child.kill('SIGHUP')
    await until('keeping current configuration')
    writeFileSync(file, valid)
    child.kill('SIGHUP')
    await until('federation configuration reloaded')
  } finally {
    child.kill('SIGTERM')
    await exited
    rmSync(dir, {recursive: true, force: true})
  }
}, 10000)
