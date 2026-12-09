import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { MessagingHost } from '../src/cli/messaging/host'
import { generateKeyPair, open, seal } from '../src/shared/crypto'
import type { GroupEnvelope, GroupMember } from '../src/shared/group'
import type { PeerAuth } from '../src/cli/bot-runtime/peer'
import type { PeerWire } from '../src/cli/bot-runtime/peer-transport'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

/** Real communication operations with a deterministic Relay, and no application group cache. */
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'independent-membership-')), keys = generateKeyPair()
  const statePath = join(directory, 'chat.json'), groupKey = new Uint8Array(32).fill(7), sent: GroupEnvelope[] = []
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: {}, hires: {}, agents: { B: { joinedAt: 1, cwd: directory, groups: {}, bot: { id: 'b', dmGroupId: 'dm-b', policy: { ownerPhoneId: 'owner', revision: 1, permissions: botPermissionPreset('readonly') } } } } }))
  const members: GroupMember[] = [
    { memberId: 'owner-seat', name: 'Owner', human: true, phoneId: 'owner', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 },
    { memberId: 'a-seat', name: 'A', botId: 'a', machineId: 'machine-a', protocol: 2, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 },
    { memberId: 'b-seat', name: 'B', botId: 'b', machineId: 'machine-b', protocol: 2, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 },
  ]
  const meta = { protocol: 2 as const, name: 'Team', membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false, createdBy: 'owner', createdAt: 1 }
  let chat!: ChatHub
  const sendEnvelope = (envelope: GroupEnvelope) => {
    sent.push(envelope)
    queueMicrotask(() => {
      const data = envelope.op === 'group-join' ? { groupId: 'team', snapshot: { meta, members, msgs: [], seq: 0 } }
        : envelope.op === 'group-sync' ? { meta, members, msgs: [], seq: 0 } : { seq: 1 }
      chat.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId, ok: true, data } })
    })
  }
  const host = new MessagingHost({ directory: join(directory, 'messaging'), cid: 'machine-b', ...keys, sendEnvelope, environment: {}, requestTimeoutMs: 100, initialSyncDelayMs: 600_000 })
  chat = new ChatHub({ messagingHost: host, statePath, cid: 'machine-b', privKey: keys.privateKey, pubKey: keys.publicKey, sendEnvelope })
  cleanup.push(async () => { await chat.close(); host.close(); rmSync(directory, { recursive: true, force: true }) })
  host.engine.setKey('team', groupKey, 1)
  expect(await chat.messageOperation({ op: 'join', accountId: 'b', code: 'invite' }, 'owner')).toMatchObject({ ok: true, data: { roomId: 'team', memberId: 'b-seat' } })
  const internal = chat as any
  expect(internal.state.agents.B.groups).toEqual({})
  const received: Array<{ auth: PeerAuth; event: PeerWire }> = []
  internal.runtime = { enabled: () => true, retireBot: async () => {}, receivePeerFrame: async (auth: PeerAuth, event: PeerWire) => { received.push({ auth, event }) } }
  const event: PeerWire = { id: 'probe', rootId: 'root', kind: 'probe', requestId: 'request', challenge: 'challenge' }
  return { chat, internal, host, sent, groupKey, received, event }
}

test('a digital person can send and receive peer events in a room joined through the independent messaging API', async () => {
  const f = await fixture()
  await f.chat.sendPeer('b', 'team', 'a', f.event)
  const posted = f.sent.find(envelope => envelope.op === 'group-post')!.payload as { ct: string; memberId: string; targetMemberIds: string[] }
  expect(posted.memberId).toBe('b-seat')
  expect(posted.targetMemberIds).toEqual(['a-seat'])
  expect(JSON.parse(new TextDecoder().decode(open(f.groupKey, Buffer.from(posted.ct, 'base64'))))).toEqual({ kind: 'peer_event', event: f.event })
  expect(f.internal.state.agents.B.groups).toEqual({})
  f.chat.onEnvelope({ op: 'group-msg', groupId: 'team', payload: {
    protocol: 2, membershipEpoch: 1, keyEpoch: 1, seq: 2, ts: 1,
    from: { memberId: 'a-seat', botId: 'a', machineId: 'machine-a', name: 'A' }, targetMemberIds: ['b-seat'], eventKind: 'peer_request', cooperation: { rootId: 'root', requestId: 'request' },
    ct: Buffer.from(seal(f.groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'peer_event', event: f.event })))).toString('base64'),
  } })
  await f.internal.drainPeers('B', 'team')
  expect(f.received).toEqual([{ auth: { botId: 'a', machineId: 'machine-a', groupId: 'team', epoch: 1, targetBotId: 'b' }, event: f.event }])
  expect(f.host.engine.identity('b').groups.team.active).toBe(true)
})

test('explicit combined retirement leaves independently joined rooms and cannot revive the account from the digital-person profile', async () => {
  const f = await fixture()
  const token = f.host.engine.authority.issue({ accountIds: ['b'], actions: ['read', 'send'] })
  const context = f.host.engine.authority.resolve(token, 'b', 'read')
  f.host.engine.store.enqueueOutbox({ id: 'queued-reply', accountId: 'b', roomId: 'team', opKey: 'queued-reply', state: 'queued', createdAt: 1, message: { ref: 'queued-reply', roomId: 'team', timestamp: 1, authorAccountId: 'b', text: 'queued before retirement' } })
  expect(await f.chat.botRetire('B', 'stranger')).toMatchObject({ ok: false })
  expect(await f.chat.botRetire('B', 'owner')).toEqual({ ok: true, data: { retired: true } })
  expect(f.sent.filter(envelope => envelope.op === 'group-leave').map(envelope => envelope.groupId)).toEqual(['team'])
  expect(f.host.engine.store.membership('b', 'team')?.active).toBe(false)
  expect(f.host.engine.store.account('b')?.disabled).toBe(true)
  expect(() => f.host.engine.authority.assert(context, 'read')).toThrow('not_authorized')
  expect(f.host.engine.store.getOutbox('queued-reply')?.state).toBe('cancelled')
  expect(f.host.engine.store.setting<boolean>('account-closed:b')).toBe(true)
  expect(f.internal.state.agents.B.groups).toEqual({})
})
