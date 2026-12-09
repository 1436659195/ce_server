import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { randomBytes } from 'node:crypto'
import { generateKeyPair } from '../src/shared/crypto'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import type { AccountContext, SendMessage } from '../src/shared/messaging'
import type { PeerWire } from '../src/cli/bot-runtime/peer-transport'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
function fixture(signed: boolean) {
  const directory = mkdtempSync(join(tmpdir(), 'peer-detach-')), keys = generateKeyPair(), statePath = join(directory, 'chat.json')
  const members = [{ memberId: 'self', botId: 'assistant', machineId: 'host', name: 'Assistant', human: false, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }, { memberId: 'peer', botId: 'helper', machineId: 'peer-host', name: 'Helper', human: false, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }]
  const meta = { protocol: 2, keyEpoch: 1, membershipEpoch: 1, createdAt: 1, createdBy: 'owner', name: 'Room' }
  writeFileSync(statePath, JSON.stringify({ v: 1, agents: { Assistant: { joinedAt: 1, cwd: directory, groups: { room: { memberId: 'self', groupName: 'Room', lastReadSeq: 0, meta, botMembers: members } }, bot: { id: 'assistant', policy: { ownerPhoneId: 'owner', revision: 1, permissions: botPermissionPreset('readonly') } } } }, keys: { room: Buffer.from(randomBytes(32)).toString('base64') }, keyEpochs: { room: 1 }, hires: {} }))
  const chat = new ChatHub({ cid: 'host', privKey: keys.privateKey, pubKey: keys.publicKey, statePath, sendEnvelope() {} })
  const engine = chat.messenger
  if (signed) engine.store.saveSetting('signed-room:room', { state: { roomId: 'room', members: ['self', 'peer'], ownerId: 'owner', version: 1, membershipEpoch: 1, keyEpoch: 1 }, controlIndex: 1 })
  engine.importIdentity({ ...engine.identity('assistant'), groups: { room: { memberId: 'self', groupName: 'Room', meta: meta as any, members, active: true } } })
  let unblock!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve }), waiting = new Promise<void>(resolve => { entered = resolve })
  let deliveries = 0
  engine.sync = async () => { entered(); await gate }
  engine.acceptInvites = async () => ({ roomIds: [] })
  ;(chat as any).captureBotMembers = () => {}
  ;(chat as any).rpc = async () => { deliveries++; return { ok: true, data: { seq: 1 } } }
  engine.send = async (ctx: AccountContext, message: SendMessage) => { engine.authority.assert(ctx, 'send', message.roomId); deliveries++; return { messageRef: 'accepted', opKey: message.opKey, state: 'accepted' } }
  cleanup.push(async () => { await chat.close(); rmSync(directory, { recursive: true, force: true }) })
  return { chat, engine, waiting, unblock, get deliveries() { return deliveries } }
}

for (const signed of [true, false]) test(`an in-flight ${signed ? 'signed' : 'legacy'} peer send cannot outlive executor unbinding`, async () => {
  const f = fixture(signed)
  const operation = f.chat.sendPeer('assistant', 'room', 'helper', { id: 'peer-op', kind: 'cancel', requestId: 'request', rootId: 'root' } as PeerWire)
  await f.waiting
  expect(await f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')).toMatchObject({ ok: true })
  f.unblock()
  await expect(operation).rejects.toThrow('not_authorized')
  expect(f.deliveries).toBe(0)
})

for (const signed of [true, false]) test(`an active ${signed ? 'signed' : 'legacy'} executor retains peer sending`, async () => {
  const f = fixture(signed)
  f.unblock()
  await f.chat.sendPeer('assistant', 'room', 'helper', { id: 'active-peer-op', kind: 'cancel', requestId: 'request', rootId: 'root' } as PeerWire)
  expect(f.deliveries).toBe(1)
})
