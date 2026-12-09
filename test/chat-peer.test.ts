import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { PeerStore, type PeerTask } from '../src/cli/bot-runtime/peer'
import { PeerTransport, PEER_LEASE_MS, type PeerWire } from '../src/cli/bot-runtime/peer-transport'

function fixture() {
  let now = 1000, rootActive = true, sourceVisible = true
  const rootDb = new Database(':memory:'), helperDb = new Database(':memory:')
  rootDb.exec('CREATE TABLE results(id TEXT PRIMARY KEY,text TEXT)')
  helperDb.exec('CREATE TABLE helper_tasks(id TEXT PRIMARY KEY,text TEXT)')
  const member = (_gid: string, bot: string) => ({ machineId: `machine-${bot}`, epoch: 1, active: true })
  const task = (id: string): PeerTask | undefined => id === 'root-task' ? { id, botId: 'a', ownerPhoneId: 'owner', groupId: 'g', revision: 1, active: rootActive } : undefined
  const rootPeers = new PeerStore(rootDb, { task, member, humanRoot: () => true, canShare: () => true, runExited: () => true, now: () => now })
  const helperPeers = new PeerStore(helperDb, { task: () => undefined, member, humanRoot: () => false, canShare: () => false, runExited: () => true, now: () => now })
  const queue: Array<{ from: string; target: string; group: string; event: PeerWire }> = []
  const send = async (from: string, group: string, target: string, event: PeerWire) => { queue.push({ from, target, group, event }) }
  const options = { member: (_target: string, gid: string, source: string) => member(gid, source), rootSource: () => ({ seq: 10, ownerPhoneId: 'owner' }), source: () => sourceVisible, send, now: () => now }
  const stopped: string[] = []
  const root = new PeerTransport(rootDb, { ...options, peers: rootPeers, accept: () => { throw Error('not helper') }, result: p => { rootDb.query('INSERT INTO results VALUES(?,?)').run(p.result!.id, p.result!.text) }, cancel: () => {} })
  const helper = new PeerTransport(helperDb, { ...options, peers: helperPeers, accept: grant => { helperDb.query('INSERT INTO helper_tasks VALUES(?,?)').run('helper-task', grant.request.text); return 'helper-task' }, result: () => {}, cancel: id => { stopped.push(id) } })
  rootPeers.start({ id: 'root', taskId: 'root-task', sourceId: 'human-source', actorBotId: 'a' })
  rootPeers.request({ id: 'request', rootId: 'root', actorBotId: 'a', helperBotId: 'b', text: '分析附带公开说明，不访问目录' })
  const deliver = async () => {
    let count = 0
    while (queue.length) {
      if (++count > 100) throw Error('message loop')
      const frame = queue.shift()!
      await (frame.target === 'a' ? root : helper).receive({ botId: frame.from, targetBotId: frame.target, machineId: `machine-${frame.from}`, groupId: frame.group, epoch: 1 }, frame.event)
    }
  }
  return { rootDb, helperDb, rootPeers, root, helper, queue, deliver, stopped, setNow: (value: number) => { now = value }, stopRoot: () => { rootActive = false }, hideSource: () => { sourceVisible = false } }
}

test('two independent hosts require live root admission, keep one budget and return once to original task', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!)
  await f.deliver()
  expect(f.helper.incoming('request')).toMatchObject({ state: 'accepted', helperTaskId: 'helper-task' })
  expect(f.helper.current('helper-task')).toBe(true)
  expect(f.helperDb.query('SELECT COUNT(*) AS n FROM collaboration_roots').get()).toEqual({ n: 0 })
  expect(f.rootPeers.root('root')?.used).toBe(1)
  expect(f.rootPeers.get('request')).toMatchObject({ state: 'accepted', helperTaskId: 'helper-task' })
  await f.helper.complete('helper-task', 'result', '公开说明中有两处问题')
  const duplicate = f.queue.find(frame => frame.event.kind === 'result')!
  await f.deliver()
  f.queue.push(duplicate)
  await f.deliver()
  expect(f.rootDb.query('SELECT * FROM results').all()).toEqual([{ id: 'result', text: '公开说明中有两处问题' }])
  expect(f.rootPeers.get('request')?.state).toBe('completed')
})
test('offline root leaves incoming offer pending and does not start a helper', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!)
  const offer = f.queue.shift()!
  await f.helper.receive({ botId: 'a', targetBotId: 'b', machineId: 'machine-a', groupId: 'g', epoch: 1 }, offer.event)
  expect(f.helper.incoming('request')?.state).toBe('pending')
  expect(f.helperDb.query('SELECT COUNT(*) AS n FROM helper_tasks').get()).toEqual({ n: 0 })
  expect(f.helper.current('helper-task')).toBe(false)
})
test('root stop before admission causes authenticated cancellation, not delayed execution', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!)
  f.stopRoot()
  await f.deliver()
  expect(f.helper.incoming('request')?.state).toBe('cancelled')
  expect(f.helperDb.query('SELECT COUNT(*) AS n FROM helper_tasks').get()).toEqual({ n: 0 })
})
test('membership authentication and locally visible human source are mandatory', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!)
  const frame = f.queue.shift()!
  await expect(f.helper.receive({ botId: 'a', targetBotId: 'b', machineId: 'evil', groupId: 'g', epoch: 1 }, frame.event)).rejects.toThrow(/真实来源/)
  f.hideSource(); f.queue.push(frame)
  await expect(f.deliver()).rejects.toThrow(/来源/)
  expect(f.helperDb.query('SELECT COUNT(*) AS n FROM helper_tasks').get()).toEqual({ n: 0 })
})
test('lease expiry while root is offline denies further work and late results', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!); await f.deliver()
  f.setNow(1001 + PEER_LEASE_MS)
  expect(f.helper.current('helper-task')).toBe(false)
  await expect(f.helper.complete('helper-task', 'late', '迟到结果')).rejects.toThrow(/失效/)
  await f.helper.tick()
  expect(f.queue.some(frame => frame.event.kind === 'probe')).toBe(true)
})

import { ChatHub } from '../src/cli/chat'
import { generateKeyPair, open, seal } from '../src/shared/crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'

function chatFixture() {
  const dir = mkdtempSync(resolve('.task-unified/chat-peer-'))
  const keys = generateKeyPair(), groupKey = new Uint8Array(32).fill(7)
  const hub = new ChatHub({ cid: 'machine-b', privKey: keys.privateKey, pubKey: keys.publicKey, statePath: join(dir, 'chat.json'), sendEnvelope: () => {} }) as any
  const members = [{ memberId: 'owner-seat', human: true, phoneId: 'owner', name: '主人' }, { memberId: 'a-seat', botId: 'a', machineId: 'machine-a', name: 'A', protocol: 2 }, { memberId: 'b-seat', botId: 'b', machineId: 'machine-b', name: 'B', protocol: 2 }]
  hub.state.agents.B = { cwd: dir, joinedAt: 1, bot: { id: 'b', dmGroupId: 'dm-b', policy: { ownerPhoneId: 'owner', revision: 1 } }, groups: { g: { memberId: 'b-seat', groupName: '群', lastReadSeq: 0, botMembers: members, meta: { protocol: 2, name: '群', membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false, createdBy: 'owner' } } } }
  hub.messenger.importIdentity({ account: { id: 'b', name: 'B', ownerId: 'owner', deviceId: 'machine-b', createdAt: 1 }, groups: { g: { memberId: 'b-seat', groupName: '群', members, meta: hub.state.agents.B.groups.g.meta, active: true } } })
  hub.messenger.setKey('g', groupKey, 1)
  const received: any[] = []
  hub.runtime = { enabled: () => true, receivePeerFrame: async (auth: any, event: any) => { received.push({ auth, event }) } }
  const event: PeerWire = { id: 'probe', rootId: 'root', kind: 'probe', requestId: 'request', challenge: 'challenge' }
  const message = { protocol: 2, membershipEpoch: 1, keyEpoch: 1, seq: 1, ts: 1, from: { memberId: 'a-seat', botId: 'a', machineId: 'machine-a', name: 'A' }, targetMemberIds: ['b-seat'], eventKind: 'peer_request', cooperation: { rootId: 'root', requestId: 'request' }, ct: Buffer.from(seal(groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'peer_event', event })))).toString('base64') }
  return { hub, dir, groupKey, event, message, received, cleanup: async () => { await hub.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('ChatHub decrypts targeted peer protocol with relay identities and never relabels it human', async () => {
  const f = chatFixture()
  try {
    f.hub.onEnvelope({ op: 'group-msg', groupId: 'g', payload: f.message })
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toEqual([{ auth: { botId: 'a', machineId: 'machine-a', groupId: 'g', epoch: 1, targetBotId: 'b' }, event: f.event }])
    expect(f.hub.state.agents.B.groups.g.botQueue).toBeUndefined()
    expect(f.hub.state.agents.B.groups.g.peerQueue).toHaveLength(0)
    f.hub.onEnvelope({ op: 'group-msg', groupId: 'g', payload: { ...f.message, seq: 2, from: { ...f.message.from, machineId: 'evil' } } })
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toHaveLength(1)
  } finally { await f.cleanup() }
})
test('ChatHub keeps a failed authenticated peer handoff for offline retry', async () => {
  const f = chatFixture()
  try {
    f.hub.runtime.receivePeerFrame = async () => { throw Error('database unavailable') }
    f.hub.onEnvelope({ op: 'group-msg', groupId: 'g', payload: f.message })
    await f.hub.drainPeers('B', 'g')
    expect(f.hub.state.agents.B.groups.g.peerQueue).toHaveLength(1)
    f.hub.runtime.receivePeerFrame = async (auth: any, event: any) => { f.received.push({ auth, event }) }
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toHaveLength(1)
    expect(f.hub.state.agents.B.groups.g.peerQueue).toHaveLength(0)
  } finally { await f.cleanup() }
})
test('peer delivery uses canonical membership when no application group cache exists', async () => {
  const f = chatFixture()
  try {
    f.hub.state.agents.B.groups = {}
    f.hub.onEnvelope({ op: 'group-msg', groupId: 'g', payload: f.message })
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toEqual([{ auth: { botId: 'a', machineId: 'machine-a', groupId: 'g', epoch: 1, targetBotId: 'b' }, event: f.event }])
  } finally { await f.cleanup() }
})
test('stale application membership cannot authorize peer delivery after communication membership ends', async () => {
  const f = chatFixture()
  try {
    const identity = f.hub.messenger.identity('b')
    f.hub.messenger.importIdentity({ account: identity.account, groups: { g: { ...identity.groups.g, active: false } } })
    f.hub.onEnvelope({ op: 'group-msg', groupId: 'g', payload: f.message })
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toHaveLength(0)
  } finally { await f.cleanup() }
})
test('verified signed cooperation is durably queued while Runtime is absent or disabled', async () => {
  const f = chatFixture(), runtime = f.hub.runtime
  try {
    f.hub.runtime = undefined
    const event = { version: 1, roomId: 'g', eventId: 'evt_peer_1', authorAccountId: 'a-seat', routes: ['b-seat'], membershipEpoch: 1, keyEpoch: 1, ciphertext: f.message.ct }
    f.hub.onSignedPeer('g', { kind: 'peer_event', event: f.event }, event)
    f.hub.onSignedPeer('g', { kind: 'peer_event', event: f.event }, event)
    f.hub.onSignedPeer('g', { kind: 'peer_event', event: { ...f.event, id: 'probe2' } }, { ...event, eventId: 'evt_peer_2' })
    expect(f.hub.state.agents.B.groups.g.peerQueue.map((item: any) => item.messageRef)).toEqual(['evt_peer_1', 'evt_peer_2'])
    f.hub.runtime = { ...runtime, enabled: () => false }
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toHaveLength(0)
    f.hub.runtime = runtime
    await f.hub.drainPeers('B', 'g')
    expect(f.received).toHaveLength(2)
    expect(f.hub.state.agents.B.groups.g.peerQueue).toHaveLength(0)
  } finally { await f.cleanup() }
})
test('ChatHub sends encrypted structured peer frames with a single verified target and stable opKey', async () => {
  const f = chatFixture()
  try {
    f.hub.opSync = async () => ({ ok: true })
    f.hub.messenger.sync = async () => undefined
    const sent: any[] = []
    f.hub.rpc = async (op: string, gid: string, body: any) => { sent.push({ op, gid, body }); return { ok: true, data: { seq: 5 } } }
    await f.hub.sendPeer('b', 'g', 'a', f.event)
    expect(sent[0]).toMatchObject({ op: 'group-post', gid: 'g', body: { memberId: 'b-seat', targetMemberIds: ['a-seat'], eventKind: 'peer_request', cooperation: { rootId: 'root', requestId: 'request' } } })
    expect(JSON.parse(new TextDecoder().decode(open(f.groupKey, new Uint8Array(Buffer.from(sent[0].body.ct, 'base64')))))).toEqual({ kind: 'peer_event', event: f.event })
    await f.hub.sendPeer('b', 'g', 'a', f.event)
    expect(sent[0].body.opKey).toBe(sent[1].body.opKey)
  } finally { await f.cleanup() }
})

test('a lost admission acknowledgement retries the identical offer without extending its deadline', async () => {
  const f = fixture()
  const delivery = f.rootPeers.pendingDeliveries()[0]!
  await f.root.sendDelivery(delivery)
  const first = f.queue.find(frame => frame.event.kind === 'offer')!.event
  f.queue.length = 0
  f.setNow(32000)
  await f.root.sendDelivery(delivery)
  const retry = f.queue.find(frame => frame.event.kind === 'offer')!.event
  expect(retry).toEqual(first)
  await f.deliver()
  expect(f.helper.incoming('request')?.state).toBe('accepted')
})

test('an old permit delivered after a long disconnect cannot masquerade as a fresh root acknowledgement', async () => {
  const f = fixture()
  await f.root.sendDelivery(f.rootPeers.pendingDeliveries()[0]!)
  const offer = f.queue.shift()!
  await f.helper.receive({ botId: 'a', targetBotId: 'b', machineId: 'machine-a', groupId: 'g', epoch: 1 }, offer.event)
  const probe = f.queue.find(frame => frame.event.kind === 'probe')!
  f.queue.length = 0
  await f.root.receive({ botId: 'b', targetBotId: 'a', machineId: 'machine-b', groupId: 'g', epoch: 1 }, probe.event)
  const permit = f.queue.find(frame => frame.event.kind === 'permit')!
  f.queue.length = 0
  f.setNow(1001 + PEER_LEASE_MS)
  await expect(f.helper.receive({ botId: 'a', targetBotId: 'b', machineId: 'machine-a', groupId: 'g', epoch: 1 }, permit.event)).rejects.toThrow(/过期/)
  expect(f.helperDb.query('SELECT COUNT(*) AS n FROM helper_tasks').get()).toEqual({ n: 0 })
  await f.helper.tick()
  expect(f.queue.some(frame => frame.event.kind === 'probe')).toBe(true)
})
