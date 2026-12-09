import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { generateKeyPair, open, seal, sharedSecret } from '../src/shared/crypto'
import { FrameType, decodeFrame } from '../src/shared/frame'
import type { GroupEnvelope, GroupMember, GroupResult, GroupStoredMsg } from '../src/shared/group'

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const wire = (envelope: GroupEnvelope) => JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(envelope))) })
class Socket {
  sent: GroupEnvelope[] = []
  receive?: (envelope: GroupEnvelope) => void
  send(data: string) {
    const frame = decodeFrame(new TextEncoder().encode(data))
    if (frame.type !== FrameType.GroupFrame) return
    const envelope = JSON.parse(new TextDecoder().decode(frame.payload)) as GroupEnvelope
    this.sent.push(envelope); this.receive?.(envelope)
  }
}
async function standalone() {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-host-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const relay = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json'))
  const cli = new Socket(), phone = new Socket(), keys = generateKeyPair(), groupKey = new Uint8Array(32).fill(9)
  const registration = relay.register('host', cli)
  expect(relay.joinPhone(registration.sid, registration.token, phone, 'owner')).toBe(true)
  phone.receive = envelope => {
    if (envelope.op !== 'group-meta') return
    const event = envelope.payload as { event: string; member?: GroupMember }
    if (event.event !== 'member-joined' || !event.member?.pubKey) return
    const ephemeral = generateKeyPair()
    const slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, Buffer.from(event.member.pubKey, 'base64')), groupKey)])
    relay.onMessage(phone, wire({ op: 'group-keyslot-set', groupId: envelope.groupId, payload: { groupId: envelope.groupId, memberId: event.member.memberId, slot: b64(slot) } }))
  }
  const options = { directory: join(directory, 'messaging'), cid: 'host', privateKey: keys.privateKey, publicKey: keys.publicKey, environment: {}, requestTimeoutMs: 100, initialSyncDelayMs: 600_000, sendEnvelope(envelope: GroupEnvelope) { relay.onMessage(cli, wire(envelope)) } }
  let host = new MessagingHost(options)
  cli.receive = envelope => host.onEnvelope(envelope)
  cleanup.push(() => host.close())
  const phoneRequest = (envelope: GroupEnvelope) => new Promise<GroupResult>((resolve, reject) => {
    const previous = phone.receive
    const timeout = setTimeout(() => { phone.receive = previous; reject(new Error(`phone_timeout:${envelope.op}`)) }, 1000)
    phone.receive = response => {
      previous?.(response)
      if (response.op !== 'group-result' || (response.payload as GroupResult).reqId !== envelope.reqId) return
      clearTimeout(timeout); phone.receive = previous
      const result = response.payload as GroupResult
      expect(result.ok).toBe(true); resolve(result)
    }
    relay.onMessage(phone, wire(envelope))
  })
  const created = await host.operation({ op: 'accountCreate', name: '普通账号', accountId: 'account' }, 'owner')
  expect(created.ok).toBe(true)
  const roomId = ((await phoneRequest({ op: 'group-create', reqId: 'create', payload: { meta: { name: '独立通讯' }, ownerName: '主人' } })).data as { groupId: string }).groupId
  const code = ((await phoneRequest({ op: 'group-invite', groupId: roomId, reqId: 'invite', payload: { groupId: roomId } })).data as { code: string }).code
  expect((await host.operation({ op: 'join', accountId: 'account', code }, 'owner')).ok).toBe(true)
  return { get host() { return host }, roomId, groupKey, phone, phoneRequest,
    post(text: string, opKey: string, attachments?: unknown[]) { return phoneRequest({ op: 'group-post', groupId: roomId, reqId: opKey, payload: { ct: b64(seal(groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text, ...(attachments ? { attachments } : {}) })))), opKey, readMode: 'explicit' } }) },
    restart() { host.close(); host = new MessagingHost(options); cli.receive = envelope => host.onEnvelope(envelope) },
  }
}

test('standalone host joins, receives, searches, sends and marks only explicitly read messages without a digital person', async () => {
  const fixture = await standalone(), accountId = 'account', roomId = fixture.roomId
  await fixture.post('上次的端口是 8080', 'incoming')
  const read = await fixture.host.operation({ op: 'read', accountId, roomId }, 'owner')
  expect(read.ok).toBe(true)
  const page = read.data as { items: Array<{ text: string }>; coverageToken: string }
  expect(page.items.map(item => item.text)).toEqual(['上次的端口是 8080'])
  expect(((await fixture.host.operation({ op: 'search', accountId, query: '8080' }, 'owner')).data as { items: unknown[] }).items).toHaveLength(1)
  expect(((await fixture.host.operation({ op: 'inbox', accountId }, 'owner')).data as { items: Array<{ unread: number }> }).items[0].unread).toBe(1)
  expect((await fixture.host.operation({ op: 'send', accountId, roomId, text: '收到了', opKey: 'reply' }, 'owner')).ok).toBe(true)
  const message = fixture.phone.sent.filter(item => item.op === 'group-msg').at(-1)!.payload as GroupStoredMsg
  expect(JSON.parse(new TextDecoder().decode(open(fixture.groupKey, Buffer.from(message.ct, 'base64')))).text).toBe('收到了')
  expect((await fixture.host.operation({ op: 'ack', accountId, roomId, coverageToken: page.coverageToken }, 'owner')).ok).toBe(true)
  expect(((await fixture.host.operation({ op: 'inbox', accountId }, 'owner')).data as { items: Array<{ unread: number }> }).items[0].unread).toBe(0)
  expect((await fixture.host.operation({ op: 'read', accountId, roomId }, 'stranger')).ok).toBe(false)
  expect((await fixture.host.operation({ op: 'executorUnbind', accountId }, 'owner')).error).toContain('unsupported_operation')
})

test('host attachment APIs use communication identities and persist through a restart', async () => {
  const fixture = await standalone(), accountId = 'account', roomId = fixture.roomId, bytes = Buffer.from('附件独立于执行器')
  const uploaded = await fixture.host.operation({ op: 'upload', accountId, roomId, request: { action: 'inline', requestId: 'upload-1', name: 'test.txt', mime: 'text/plain', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex'), data: b64(bytes) } }, 'owner')
  expect(uploaded.ok).toBe(true)
  const attachment = uploaded.data as { id: string; accountId: string; botId?: string }
  expect(attachment.accountId).toBe(accountId)
  expect(attachment.botId).toBeUndefined()
  fixture.restart()
  const received = await fixture.host.operation({ op: 'attachment', accountId, roomId, attachment: { kind: 'upload', id: attachment.id } }, 'owner')
  expect(received.ok).toBe(true)
  expect(Buffer.from((received.data as { data: string }).data, 'base64')).toEqual(bytes)
  const manifest = fixture.host.encryptAttachment(accountId, roomId, bytes, 'encrypted.txt', 'text/plain', 'draft')
  await fixture.post('带附件', 'with-blob', [manifest])
  const prepared = await fixture.host.operation({ op: 'read', accountId, roomId, attachments: 'prepare' }, 'owner')
  expect(prepared.ok).toBe(true)
  const local = (prepared.data as { items: Array<{ attachments?: Array<{ accountId: string; botId?: string }> }> }).items.at(-1)!.attachments![0]
  expect(local.accountId).toBe(accountId)
  expect(local.botId).toBeUndefined()
})

test('host sync and room metadata continue after an executor is detached', async () => {
  const fixture = await standalone(), accountId = 'account', roomId = fixture.roomId
  fixture.host.engine.store.saveSetting(`executor-detached:${accountId}`, true)
  await fixture.post('解绑以后仍接收', 'after-detach')
  fixture.restart()
  await fixture.host.bootSync()
  expect(fixture.host.engine.store.read(accountId, roomId).items[0].text).toBe('解绑以后仍接收')
  expect(fixture.host.engine.store.inbox(accountId).items[0].unread).toBe(1)
  const members = await fixture.host.operation({ op: 'members', accountId, roomId }, 'owner')
  expect(members.ok).toBe(true)
  expect((members.data as GroupMember[]).some(member => member.human)).toBe(true)
})

test('leaving a room stops new uploads while preserving access to an owner\'s historical attachments', async () => {
  const fixture = await standalone(), accountId = 'account', roomId = fixture.roomId, bytes = Buffer.from('留存附件')
  const request = { action: 'inline', requestId: 'historical', name: 'history.txt', mime: 'text/plain', size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex'), data: b64(bytes) }
  const uploaded = await fixture.host.operation({ op: 'upload', accountId, roomId, request }, 'owner')
  expect(uploaded.ok).toBe(true)
  expect((await fixture.host.operation({ op: 'leave', accountId, roomId }, 'owner')).ok).toBe(true)
  const read = await fixture.host.operation({ op: 'attachment', accountId, roomId, attachment: { id: (uploaded.data as { id: string }).id, kind: 'upload' } }, 'owner')
  expect(read.ok).toBe(true)
  expect(Buffer.from((read.data as { data: string }).data, 'base64')).toEqual(bytes)
  expect((await fixture.host.operation({ op: 'upload', accountId, roomId, request: { ...request, requestId: 'after-leave' } }, 'owner')).ok).toBe(false)
})

test('legacy import is a one-time migration and never restores stale account, membership or keys', async () => {
  const fixture = await standalone(), host = fixture.host, accountId = 'legacy', roomId = 'old-room', oldKey = new Uint8Array(32).fill(3)
  const snapshot = { sourceId: 'old-chat-state', identities: [{ account: { id: accountId, name: '旧名字', ownerId: 'owner', createdAt: 1 }, groups: { [roomId]: { memberId: 'legacy-member', groupName: '旧群', active: true } } }], keys: [{ roomId, key: oldKey }] }
  expect(host.importLegacy(snapshot).imported).toBe(true)
  host.engine.createAccount({ id: accountId, name: '通讯账号已改名', ownerId: 'owner' })
  host.engine.importIdentity({ account: host.engine.identity(accountId).account, groups: { [roomId]: { memberId: 'legacy-member', groupName: '新版群', active: false } } })
  host.engine.setKey(roomId, new Uint8Array(32).fill(5))
  expect(host.importLegacy(snapshot).imported).toBe(false)
  expect(host.engine.identity(accountId).account.name).toBe('通讯账号已改名')
  expect(host.engine.identity(accountId).groups[roomId].active).toBe(false)
  expect(host.engine.key(roomId)).toEqual(Buffer.from(new Uint8Array(32).fill(5)))
  fixture.restart()
  expect(fixture.host.importLegacy(snapshot).imported).toBe(false)
  expect(fixture.host.engine.identity(accountId).groups[roomId].active).toBe(false)
})

test('delayed key slots preserve historical decryption without rolling the communication key epoch back', async () => {
  const fixture = await standalone(), roomId = fixture.roomId, current = new Uint8Array(32).fill(4), historical = new Uint8Array(32).fill(2)
  fixture.host.engine.setKey(roomId, current, 4)
  const ephemeral = generateKeyPair(), publicKey = fixture.host.options.publicKey
  const slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, publicKey), historical)])
  fixture.host.onEnvelope({ op: 'group-keyslot', groupId: roomId, payload: { groupId: roomId, slot: b64(slot), keyEpoch: 2 } })
  expect(fixture.host.engine.key(roomId)).toEqual(Buffer.from(current))
  expect(fixture.host.engine.key(roomId, 2)).toEqual(Buffer.from(historical))
})

test('legacy retired identities import as disabled accounts without recreating old room memberships', async () => {
  const fixture = await standalone()
  expect(fixture.host.importLegacy({ sourceId: 'retired-profile', identities: [{ account: { id: 'retired', name: 'Retired', ownerId: 'owner', createdAt: 1, disabled: true }, groups: { old: { memberId: 'old-seat', groupName: 'Old', active: true } } }], keys: [] })).toEqual({ imported: true })
  expect(fixture.host.engine.store.account('retired')?.disabled).toBe(true)
  expect(fixture.host.engine.store.membership('retired', 'old')).toBeUndefined()
  fixture.restart()
  expect(fixture.host.engine.store.account('retired')?.disabled).toBe(true)
})

test('legacy import cannot recreate an absent binding in a room with committed signed authority', async () => {
  const fixture = await standalone(), host = fixture.host, roomId = 'already-signed'
  host.engine.store.saveSetting(`signed-room:${roomId}`, { state: { roomId, members: [], version: 2 }, controlIndex: 9 })
  host.importLegacy({ sourceId: 'stale-unsigned-room', identities: [{ account: { id: 'legacy-signed', name: 'Legacy', ownerId: 'owner', createdAt: 1 }, groups: { [roomId]: { memberId: 'old-member', groupName: 'Old', active: true } } }], keys: [{ roomId, key: new Uint8Array(32).fill(3) }] })
  expect(host.engine.identity('legacy-signed').groups[roomId]).toBeUndefined()
  expect(host.engine.store.membership('legacy-signed', roomId)).toBeUndefined()
  expect(() => host.engine.key(roomId)).toThrow('key_unavailable')
})

test('a migrated purged room rejects delayed key slots after restart until an independent account joins', async () => {
  const fixture = await standalone(), roomId = 'purged-room', key = new Uint8Array(32).fill(6)
  const snapshot = { sourceId: 'old-purge-marker', identities: [], keys: [], closedRooms: [roomId] }
  fixture.host.importLegacy(snapshot)
  fixture.restart()
  const host = fixture.host, ephemeral = generateKeyPair(), slot = b64(Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, host.options.publicKey), key)]))
  const envelope = { op: 'group-keyslot' as const, groupId: roomId, payload: { groupId: roomId, slot, keyEpoch: 1 } }
  expect(host.engine.store.setting<boolean>(`legacy-closed-room:${roomId}`)).toBe(true)
  host.onEnvelope(envelope)
  host.engine.onEnvelope(envelope)
  expect(() => host.engine.key(roomId)).toThrow('key_unavailable')
  host.engine.importIdentity({ account: { id: 'independent', name: 'Independent', ownerId: 'owner', createdAt: 1 }, groups: { [roomId]: { memberId: 'new-member', groupName: 'New', active: true } } })
  host.onEnvelope(envelope)
  expect(host.engine.key(roomId)).toEqual(Buffer.from(key))
})

test('delayed key slots cannot update a room after its last communication account leaves', async () => {
  const fixture = await standalone(), host = fixture.host, roomId = fixture.roomId
  expect((await host.operation({ op: 'leave', accountId: 'account', roomId }, 'owner')).ok).toBe(true)
  const ephemeral = generateKeyPair(), slot = b64(Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, host.options.publicKey), new Uint8Array(32).fill(8))]))
  host.onEnvelope({ op: 'group-keyslot', groupId: roomId, payload: { groupId: roomId, slot, keyEpoch: 8 } })
  expect(() => host.engine.key(roomId, 8)).toThrow('key_unavailable')
  expect(host.engine.store.membership('account', roomId)?.active).toBe(false)
})
