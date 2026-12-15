import { test, expect } from 'bun:test'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import type { GroupEnvelope } from '../src/shared/group'

async function relay(dir: string, id: string) {
  const hub = new Hub(join(dir, id + '.json'), 100, null, join(dir, id + '-groups.json'))
  const { server, close } = createRelayServer(hub)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port
  const { sid, token } = hub.register('ce-' + id, {send() {}})
  const socket = { send(raw: string) {
    const frame = JSON.parse(raw)
    if (frame.type !== 9) return
    const env = JSON.parse(Buffer.from(frame.payload, 'base64').toString())
    if (env.op === 'group-result') resolve(env.payload)
  }}
  let resolve: (result: { ok: boolean; data?: any }) => void
  expect(hub.joinPhone(sid, token, socket, 'owner-' + id)).toBe(true)
  const call = (op: GroupEnvelope['op'], payload: object, groupId?: string) => new Promise<{ ok: boolean; data?: any }>((done, fail) => {
    const timer = setTimeout(() => fail(Error('timeout: ' + op)), 2000)
    resolve = result => { clearTimeout(timer); done(result) }
    hub.onMessage(socket, JSON.stringify({type: 9, payload: Buffer.from(JSON.stringify({ op, payload, groupId, reqId: crypto.randomUUID() })).toString('base64')}))
  })
  return { id, hub, url, close, call }
}

test('two relays learn only accepted member invitations and restore both directions after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-auto-'))
  const key = randomBytes(32).toString('base64')
  const start = async () => {
    const a = await relay(dir, 'A'), b = await relay(dir, 'B')
    for (const [local, remote] of [[a,b], [b,a]] as const) {
      local.hub.configureFederation({ domain: local.id, peers: [{ domain: remote.id, key, url: remote.url, autoJoin: true }] })
    }
    return { a, b, async close() { await a.close(); await b.close() } }
  }
  let pair = await start()
  try {
    const ids: string[] = []
    for (const [host, guest] of [[pair.a, pair.b], [pair.b, pair.a]] as const) {
      const room = (await host.call('group-create', { meta: { name: '协作', protocol: 2 }, ownerName: '群主' })).data.groupId
      ids.push(room)
      const invite = (await host.call('group-invite', { memberInvite: true }, room)).data.code
      expect(invite).toStartWith(host.id + ':')
      const member = { name: '受邀者', protocol: 2, pubKey: randomBytes(32).toString('base64') }
      const enter = (inviteCode: string) => guest.call('group-join', { memberInvite: true, inviteCode, member })
      expect((await enter(host.id + ':INVALID')).ok).toBe(false)
      expect((await enter('UNKNOWN:INVALID')).ok).toBe(false)
      expect((await guest.call('group-sync', {}, room)).ok).toBe(false)
      expect(host.hub.groups!.hasVisitor(room, guest.id)).toBe(false)
      expect(guest.hub.groups!.learnedRooms(guest.id, host.id)).toEqual([])
      expect((await enter(invite)).data.pending).toBe(true)
      expect(guest.hub.groups!.learnedRooms(guest.id, host.id)).toEqual([])
      const reviewId = (await host.call('group-admission', { action: 'list' })).data.items[0].id
      await host.call('group-admission', { action: 'approve', reviewId }, room)
      const pending = (await guest.call('group-admission', { action: 'list', domain: host.id })).data.items[0]
      expect((await guest.call('group-join', { memberInvite: true, inviteCode: pending.code, admissionId: pending.id, member })).ok).toBe(true)
      expect((await enter(pending.code)).ok).toBe(true)
      expect(guest.hub.groups!.learnedRooms(guest.id, host.id)).toEqual([room])
      expect(host.hub.groups!.hasVisitor(room, guest.id)).toBe(true)
    }
    await pair.close()
    pair = await start()
    for (const [host, guest, room] of [[pair.a, pair.b, ids[0]!], [pair.b, pair.a, ids[1]!]] as const) {
      expect(guest.hub.groups!.learnedRooms(guest.id, host.id)).toEqual([room])
      expect(host.hub.groups!.hasVisitor(room, guest.id)).toBe(true)
      const sync = await guest.call('group-sync', { markRead: false }, room)
      expect(sync.ok).toBe(true)
      expect(sync.data.members).toHaveLength(2)
    }
    pair.b.hub.configureFederation({domain:'B', peers:[]})
    expect((await pair.b.call('group-sync', {}, ids[0])).ok).toBe(false)
  } finally {
    await pair.close()
    rmSync(dir, {recursive:true, force:true})
  }
}, 15000)

test('a remote friend can close an encrypted direct room and sync its final state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'direct-relay-'))
  const key = randomBytes(32).toString('base64')
  const host = await relay(dir, 'A'), guest = await relay(dir, 'B')
  try {
    host.hub.configureFederation({ domain: host.id, peers: [{ domain: guest.id, key, autoJoin: true }] })
    guest.hub.configureFederation({ domain: guest.id, peers: [{ domain: host.id, key, url: host.url, autoJoin: true }] })
    const room = (await host.call('group-create', {
      meta: { name: crypto.randomUUID(), protocol: 2, kind: 'person-dm' }, ownerName: '甲',
    })).data.groupId
    const invite = { memberInvite: true, direct: true }
    const inviteCode = (await host.call('group-invite', invite, room)).data.code
    const member = { name: '乙', protocol: 2, pubKey: randomBytes(32).toString('base64') }
    expect((await guest.call('group-join', { ...invite, inviteCode, member })).ok).toBe(true)
    expect((await guest.call('group-direct-close', {}, room)).ok).toBe(true)
    for (const user of [host, guest]) {
      const sync = await user.call('group-sync', { markRead: false }, room)
      expect(sync.data.meta).toMatchObject({ kind: 'person-dm', directClosed: true })
      expect(sync.data.members).toHaveLength(2)
    }
  } finally {
    await guest.close()
    await host.close()
    rmSync(dir, {recursive:true, force:true})
  }
})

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
