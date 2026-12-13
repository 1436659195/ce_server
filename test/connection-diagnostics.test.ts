import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const moduleUrl = new URL('../src/shared/connection-diagnostics.ts', import.meta.url).href
const load = () => import(moduleUrl).catch(() => null)

test('diagnostics survive two independent process starts and retain prior run identity', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const directory = mkdtempSync(join(tmpdir(), 'ce-diagnostics-'))
  try {
    writeFileSync(join(directory, 'ce.log'), 'existing daemon log\n')
    const script = `import { startConnectionDiagnostics, connectionEvent } from ${JSON.stringify(moduleUrl)}; startConnectionDiagnostics({directory: process.env.TEST_LOG_DIR, component:'ce', machineId:'machine-test', version:'test'}); connectionEvent('relay.closed',{connectionId:'socket-test',code:1006,reason:'network lost'},true)`
    for (let i = 0; i < 2; i++) {
      const child = Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, TEST_LOG_DIR: directory } })
      expect(child.exitCode).toBe(0)
    }
    const records = readFileSync(join(directory, 'connections-ce.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const starts = records.filter(r => r.event === 'run.started')
    expect(starts).toHaveLength(2)
    expect(starts[1].previousRunId).toBe(starts[0].runId)
    expect(starts[1].runId).not.toBe(starts[0].runId)
    expect(records.filter(r => r.event === 'relay.closed')).toHaveLength(2)
    expect(records.every(r => r.machineId === 'machine-test' && r.pid > 0 && !Number.isNaN(Date.parse(r.at)))).toBe(true)
    expect(readFileSync(join(directory, 'ce.log'), 'utf8')).toBe('existing daemon log\n')
    if (process.platform !== 'win32') expect(statSync(join(directory, 'connections-ce.jsonl')).mode & 0o777).toBe(0o600)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('diagnostics rotate bounded archives and redact credentials in errors and close reasons', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const directory = mkdtempSync(join(tmpdir(), 'ce-diagnostics-'))
  try {
    const log = new mod.ConnectionDiagnostics({ directory, component: 'ce', machineId: 'machine-test', maxBytes: 1600, archives: 2 })
    for (let i = 0; i < 40; i++) log.record('relay.closed', { connectionId: String(i), reason: 'x'.repeat(200) }, true)
    log.record('relay.error', { token: 'TOP_SECRET', reason: 'wss://user:password@relay.test/session?token=TOP_SECRET&key=PRIVATE_KEY token=TOP_SECRET PIN=123456 {"token":"JSON_SECRET"}', error: 'Authorization: Bearer SECRET_BEARER' }, true)
    const files = readdirSync(directory).filter(f => f.startsWith('connections-ce.jsonl'))
    expect(files.sort()).toEqual(['connections-ce.jsonl', 'connections-ce.jsonl.1', 'connections-ce.jsonl.2'])
    const text = files.map(f => readFileSync(join(directory, f), 'utf8')).join('')
    for (const secret of ['TOP_SECRET', 'PRIVATE_KEY', '123456', 'SECRET_BEARER', 'user:password', 'JSON_SECRET']) expect(text).not.toContain(secret)
    for (const file of files) expect(statSync(join(directory, file)).size).toBeLessThanOrEqual(1600)
    expect(JSON.parse(readFileSync(join(directory, 'connections-ce.jsonl'), 'utf8').trim().split('\n').at(-1)!)).toMatchObject({ event: 'relay.error' })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('rotation continues across process restarts and evicts the oldest archive', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const directory = mkdtempSync(join(tmpdir(), 'ce-diagnostics-'))
  try {
    const script = `import { ConnectionDiagnostics } from ${JSON.stringify(moduleUrl)}; const log=new ConnectionDiagnostics({directory:process.env.TEST_LOG_DIR,component:'ce',maxBytes:1600,archives:4}); for(let i=0;i<30;i++) log.record('rotation.test',{marker:process.env.TEST_MARKER,n:i,reason:'x'.repeat(600)},true); log.record('oversized.test',Object.fromEntries(Array.from({length:100},(_,i)=>['field'+i,'x'.repeat(2000)])),true)`
    for (const marker of ['FIRST_PROCESS', 'SECOND_PROCESS']) {
      const child = Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, TEST_LOG_DIR: directory, TEST_MARKER: marker } })
      expect(child.exitCode).toBe(0)
    }
    const files = readdirSync(directory)
    const logs = files.filter(f => f.startsWith('connections-ce.jsonl'))
    expect(logs).toHaveLength(5)
    expect(files.filter(f => f.endsWith('.tmp'))).toHaveLength(0)
    expect(files.filter(f => f.endsWith('-run.json'))).toHaveLength(1)
    expect(logs.reduce((bytes, f) => bytes + statSync(join(directory, f)).size, 0)).toBeLessThanOrEqual(5 * 1600)
    const text = logs.map(f => readFileSync(join(directory, f), 'utf8')).join('')
    expect(text).not.toContain('FIRST_PROCESS')
    expect(text).toContain('SECOND_PROCESS')
    expect(JSON.parse(readFileSync(join(directory, 'connections-ce.jsonl'), 'utf8').trim().split('\n').at(-1)!)).toMatchObject({ event: 'oversized.test', truncated: true })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('an unavailable log directory never prevents connection handling', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const directory = mkdtempSync(join(tmpdir(), 'ce-diagnostics-'))
  try {
    const file = join(directory, 'file')
    writeFileSync(file, 'occupied')
    expect(() => new mod.ConnectionDiagnostics({ directory: file, component: 'ce' }).record('relay.closed', {}, true)).not.toThrow()
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('relay heartbeat timeout and close carry the registered machine and connection identity', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ce-diagnostics-'))
  try {
    const serverUrl = new URL('../src/relay/server.ts', import.meta.url).href
    const hubUrl = new URL('../src/relay/hub.ts', import.meta.url).href
    const script = `
      import {startConnectionDiagnostics} from ${JSON.stringify(moduleUrl)};
      import {createRelayServer} from ${JSON.stringify(serverUrl)};
      import {Hub} from ${JSON.stringify(hubUrl)};
      import {connect} from 'node:net';
      startConnectionDiagnostics({directory:process.env.TEST_LOG_DIR,component:'relay'});
      const {server,close}=createRelayServer(new Hub(),{heartbeat:{intervalMs:20,maxMissed:2}});
      await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
      const socket=connect(server.address().port,'127.0.0.1');
      socket.on('error',()=>{});socket.on('data',()=>{});
      socket.on('connect',()=>socket.write('GET /?cid=audit-machine HTTP/1.1\\r\\nHost: localhost\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n'));
      await new Promise(resolve=>socket.on('close',resolve));
      await close();
    `
    const child = Bun.spawnSync([process.execPath, '-e', script], { env: { ...process.env, TEST_LOG_DIR: directory }, timeout: 5000 })
    expect(child.exitCode).toBe(0)
    const records = readFileSync(join(directory, 'connections-relay.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const timeout = records.find(r => r.event === 'heartbeat.timeout')
    expect(timeout).toMatchObject({ cid: 'audit-machine', missed: 2, role: 'cli' })
    expect(records.find(r => r.event === 'relay.client_registered')?.connectionId).toBe(timeout.connectionId)
    expect(records.find(r => r.event === 'relay.client_closed')?.connectionId).toBe(timeout.connectionId)
    expect(records.filter(r => r.event === 'heartbeat.pong' || r.event === 'heartbeat.ping')).toHaveLength(0)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
