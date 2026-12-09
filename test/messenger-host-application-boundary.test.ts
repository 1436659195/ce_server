import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { generateKeyPair, seal, sharedSecret } from '../src/shared/crypto'
import type { GroupMember } from '../src/shared/group'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-application-boundary-'))
  const statePath = join(directory, 'chat.json'), keys = generateKeyPair()
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: {}, keyEpochs: { history: 1 }, hires: {}, agents: {
    Retired: { joinedAt: 1, groups: {}, bot: { id: 'retired', sourceSessionId: '', retirement: { ownerPhoneId: 'owner', requestedAt: 1, purgeRequestedAt: 1, purgedAt: 1, dmGroupId: 'retired-room' } } },
    Active: { cwd: directory, joinedAt: 2, groups: {}, bot: { id: 'active', sourceSessionId: 'digital:active', dmGroupId: 'dm', policy: { ownerPhoneId: 'owner', revision: 1, permissions: botPermissionPreset('readonly') } } },
  } }))
  const hub = new ChatHub({ cid: 'machine', privKey: keys.privateKey, pubKey: keys.publicKey, statePath, sendEnvelope() {} })
  cleanup.push(async () => { await hub.close(); rmSync(directory, { recursive: true, force: true }) })
  return hub
}

test('a retired account cannot block signed cooperation delivery to an independent active membership', () => {
  const hub = fixture()
  const base = { joinedAt: 0, lastSeenAt: 0, readUpTo: 0 }
  const members: GroupMember[] = [
    { ...base, memberId: 'active-seat', name: 'Active', botId: 'active', machineId: 'machine', ownerPhoneId: 'owner', protocol: 2 },
    { ...base, memberId: 'sender-seat', name: 'Sender', botId: 'sender', machineId: 'sender-machine', ownerPhoneId: 'owner', protocol: 2 },
  ]
  hub.messenger.importIdentity({ account: hub.messenger.store.account('active')!, groups: { group: { memberId: 'active-seat', groupName: 'Group', active: true, members, meta: { name: 'Group', createdBy: 'owner', createdAt: 0, protocol: 2, membershipEpoch: 1, keyEpoch: 1 } } } })
  const event = { id: 'peer-ack', kind: 'ack', ackId: 'earlier' }
  expect(() => (hub as any).onSignedPeer('group', { kind: 'peer_event', event }, { eventId: 'signed-peer', routes: ['active-seat'], authorAccountId: 'sender-seat', membershipEpoch: 1, keyEpoch: 1, ciphertext: 'verified-upstream' })).not.toThrow()
  expect((hub as any).state.agents.Active.groups.group.peerQueue).toMatchObject([{ messageRef: 'signed-peer', event, auth: { botId: 'sender', targetBotId: 'active', groupId: 'group', epoch: 1 } }])
})

test('an independent communication member can receive keys for a historical retired-bot room', () => {
  const hub = fixture(), key = Buffer.alloc(32, 7)
  hub.messenger.importIdentity({ account: { id: 'independent', name: 'Independent', ownerId: 'owner', createdAt: 3 }, groups: { 'retired-room': { memberId: 'independent-seat', groupName: 'Shared room', active: true, meta: { name: 'Shared room', createdBy: 'owner', createdAt: 0, keyEpoch: 2 } } } })
  hub.setKey('retired-room', key.toString('base64'))
  expect(Buffer.from(hub.messenger.key('retired-room', 2))).toEqual(key)
})

test('a purged legacy bot leaves a durable communication fence against delayed keys', () => {
  const hub = fixture(), roomId = 'retired-room', key = Buffer.alloc(32, 8)
  expect(hub.messenger.store.setting<boolean>(`legacy-closed-room:${roomId}`)).toBe(true)
  hub.setKey(roomId, key.toString('base64'))
  expect(() => hub.messenger.key(roomId)).toThrow('key_unavailable')
  const ephemeral = generateKeyPair()
  const slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, hub.communication.options.publicKey), key)])
  hub.onEnvelope({ op: 'group-keyslot', groupId: roomId, payload: { groupId: roomId, slot: slot.toString('base64'), keyEpoch: 4 } })
  expect(() => hub.messenger.key(roomId, 4)).toThrow('key_unavailable')
})

test('a stale native epoch cannot overwrite a historical communication key when a current key arrives', () => {
  const hub = fixture(), oldKey = Buffer.alloc(32, 1), currentKey = Buffer.alloc(32, 3)
  hub.messenger.setKey('history', oldKey, 1)
  hub.messenger.setKey('history', currentKey, 3)
  hub.setKey('history', currentKey.toString('base64'))
  expect(Buffer.from(hub.messenger.key('history', 1))).toEqual(oldKey)
  expect(Buffer.from(hub.messenger.key('history', 3))).toEqual(currentKey)
})
