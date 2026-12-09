import { expect, test } from 'bun:test'
import nacl from 'tweetnacl'
import WebSocket from 'ws'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { generateKeyPair } from '../src/shared/crypto'
import { decodeFrame, FrameType } from '../src/shared/frame'
import { issueDeviceAuthorization } from '../src/shared/messaging-event'
import type { GroupEnvelope, GroupOp, GroupResult } from '../src/shared/group'
import type { ControlCommit } from '../src/relay/messaging/control'

const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
class Peer {
  readonly socket: WebSocket
  readonly registered: Promise<{ sid: string; token: string }>
  receive?: (envelope: GroupEnvelope) => void
  private sequence = 0
  private pending = new Map<string, (result: GroupResult) => void>()
  constructor(url: string) {
    this.socket = new WebSocket(url)
    this.socket.on('error', () => {})
    this.registered = new Promise(resolve => this.socket.on('message', raw => {
      const bytes = new Uint8Array(raw as Buffer), frame = JSON.parse(new TextDecoder().decode(bytes))
      if (frame.type === 'registered' || frame.type === 'joined') resolve(frame)
      if (frame.type !== FrameType.GroupFrame) return
      const envelope = JSON.parse(new TextDecoder().decode(decodeFrame(bytes).payload)) as GroupEnvelope
      if (envelope.op === 'group-result') {
        const result = envelope.payload as GroupResult
        this.pending.get(result.reqId)?.(result)
      }
      this.receive?.(envelope)
    }))
  }
  send(envelope: GroupEnvelope) {
    this.socket.send(JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(envelope))) }))
  }
  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    const reqId = `chat_signed_${++this.sequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`timeout:${op}`)) }, 2000)
      this.pending.set(reqId, result => { clearTimeout(timer); this.pending.delete(reqId); resolve(result) })
      this.send({ op, groupId, reqId, payload })
    })
  }
  close() { this.socket.terminate() }
}

async function fixture(options: { completed?: boolean; messages?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'chat-signed-membership-'))
  const hub = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json'))
  const relay = createRelayServer(hub)
  await new Promise<void>(resolve => relay.server.listen(0, '127.0.0.1', resolve))
  const url = `ws://127.0.0.1:${(relay.server.address() as { port: number }).port}`
  const cli = new Peer(`${url}/?cid=host`), registration = await cli.registered
  const phone = new Peer(`${url}/${registration.sid}?token=${registration.token}&phoneId=owner`)
  await phone.registered
  const keys = generateKeyPair(), owner = nacl.sign.keyPair(), sent: GroupEnvelope[] = []
  const sendEnvelope = (envelope: GroupEnvelope) => { sent.push(envelope); cli.send(envelope) }
  const host = new MessagingHost({ directory: join(directory, 'messaging'), cid: 'host', ...keys, environment: {}, initialSyncDelayMs: 600_000, syncIntervalMs: 600_000, requestTimeoutMs: 1000, sendEnvelope })
  cli.receive = envelope => host.onEnvelope(envelope)
  const created = await phone.request('group-create', undefined, { meta: { name: 'Signed project' }, ownerName: 'Owner' })
  expect(created.ok).toBe(true)
  const roomId = (created.data as { groupId: string }).groupId
  expect((await phone.request('group-owner-pin', undefined, { signingPublicKey: b64(owner.publicKey) })).ok).toBe(true)
  for (const accountId of ['a', 'b']) {
    expect((await host.operation({ op: 'accountCreate', accountId, name: accountId.toUpperCase() }, 'owner')).ok).toBe(true)
    const invite = await phone.request('group-invite', roomId, { groupId: roomId })
    expect((await host.operation({ op: 'join', accountId, code: (invite.data as { code: string }).code }, 'owner')).ok).toBe(true)
    const device = host.engine.deviceKeys(accountId, roomId)
    const certificate = issueDeviceAuthorization({ version: 1, ownerId: 'owner', accountId: device.memberId!, deviceId: device.deviceId, signingPublicKey: device.signingPublicKey, encryptionPublicKey: device.encryptionPublicKey, serial: device.serial, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, owner.secretKey)
    const authorized = host.engine.deviceAuthorize({ accountId, roomId, certificate, ownerSigningPublicKey: b64(owner.publicKey) }, 'owner')
    expect((await phone.request('group-key-package-put', undefined, { keyPackage: authorized.keyPackage })).ok).toBe(true)
  }
  host.engine.setKey(roomId, new Uint8Array(32).fill(7), 1)
  const initial = hub.groups!.controlRoomState(roomId)!
  expect((await phone.request('group-control-bootstrap', roomId, { state: initial, opId: 'bootstrap-chat-signed' })).ok).toBe(true)
  for (const accountId of ['a', 'b']) {
    const token = host.engine.authority.issue({ accountIds: [accountId], actions: ['read'] })
    try { await host.engine.sync(host.engine.authority.resolve(token, accountId, 'read'), roomId) }
    finally { host.engine.authority.revoke(token) }
  }
  if (options.messages) {
    const custody = host.engine.custodyDeviceKeys('owner')
    const certificate = issueDeviceAuthorization({ version: 1, ...custody, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, owner.secretKey)
    expect((await host.operation({ op: 'custodyDeviceAuthorize', certificate, ownerSigningPublicKey: b64(owner.publicKey) }, 'owner')).ok).toBe(true)
    const deadline = Date.now() + 3000
    while (!hub.custody!.hasReadyCustody('owner') && Date.now() < deadline) await Bun.sleep(10)
    expect(hub.custody!.hasReadyCustody('owner')).toBe(true)
  }
  if (options.completed) expect((await host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).ok).toBe(true)
  const statePath = join(directory, 'chat.json')
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: {}, hires: {}, agents: {
    Person: { joinedAt: 1, cwd: directory, platform: 'codex', groups: {}, bot: { id: 'a', sourceSessionId: 'digital:person', dmGroupId: roomId, policy: { ownerPhoneId: 'owner', permissions: botPermissionPreset('readonly'), revision: 1 }, ...(options.completed ? { retirement: { ownerPhoneId: 'owner', requestedAt: 1, completedAt: 2 } } : {}) } },
  } }))
  const chat = new ChatHub({ messagingHost: host, cid: 'host', privKey: keys.privateKey, pubKey: keys.publicKey, statePath, rootDir: directory, syncIntervalMs: 600_000, sendEnvelope })
  cli.receive = envelope => chat.onEnvelope(envelope)
  sent.length = 0
  return { chat, host, phone, cli, roomId, initial, sent, controlState: (id: string) => hub.groups!.controlRoomState(id),
    async close() { await chat.close(); await host.close(); cli.close(); phone.close(); await relay.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('ChatHub retirement closes signed canonical membership without a legacy leave or affecting other accounts', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    const other = f.host.engine.identity('b').groups[f.roomId].memberId
    expect(await f.chat.botRetire('Person', 'owner')).toEqual({ ok: true, data: { retired: true } })
    expect(f.sent.filter(envelope => envelope.op === 'group-leave')).toEqual([])
    expect(f.sent.filter(envelope => envelope.op === 'group-control-leave')).toHaveLength(1)
    const control = await f.phone.request('group-control-get', f.roomId, {})
    expect(control.ok).toBe(true)
    const state = (control.data as ControlCommit).state
    expect(state).toMatchObject({ ownerId: 'owner', version: 2, membershipEpoch: 2, keyEpoch: 1, keyRotationRequired: true })
    expect(state.members).toEqual(f.initial.members.filter(id => id !== member))
    expect(state.members).toContain(other)
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    expect(f.host.engine.store.account('a')?.disabled).toBe(true)
    expect(f.host.engine.store.membership('b', f.roomId)?.active).toBe(true)
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
    expect(await f.chat.botRetire('Person', 'owner')).toEqual({ ok: true, data: { retired: true } })
    expect(f.sent.filter(envelope => envelope.op === 'group-control-leave')).toHaveLength(1)
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: state.version, opId: 'owner-rotate-after-chat-retire', next: { ...state, version: state.version + 1, keyEpoch: state.keyEpoch + 1, keyRotationRequired: false } })).ok).toBe(true)
  } finally { await f.close() }
}, 10_000)

test('digital-person local send and revoke use signed messages and the authoritative message reference', async () => {
  const f = await fixture({ messages: true })
  try {
    const sent = await f.chat.localOp({ op: 'send', agent: 'Person', groupId: f.roomId, text: 'signed local send', opKey: 'chat-local-signed-send' })
    expect(sent).toMatchObject({ ok: true })
    const receipt = sent.data as { messageRef: string; state: string }
    expect(receipt.state).toBe('accepted')
    expect(receipt.messageRef).toStartWith('evt_')
    const page = await f.host.operation({ op: 'read', accountId: 'b', roomId: f.roomId }, 'owner')
    expect(page.ok).toBe(true)
    expect((page.data as { items: Array<{ ref: string; text: string }> }).items).toContainEqual(expect.objectContaining({ ref: receipt.messageRef, text: 'signed local send' }))
    expect(await f.chat.localOp({ op: 'revoke', agent: 'Person', groupId: f.roomId, messageRef: receipt.messageRef, opKey: 'chat-local-signed-revoke' })).toMatchObject({ ok: true })
    const after = await f.host.operation({ op: 'read', accountId: 'b', roomId: f.roomId }, 'owner')
    expect(after.ok).toBe(true)
    expect((after.data as { items: Array<{ ref: string; revokedAt?: number; text?: string }> }).items.filter(item => item.ref === receipt.messageRef && !item.revokedAt && item.text)).toEqual([])
    expect(f.sent.filter(envelope => ['group-post', 'group-revoke'].includes(envelope.op))).toEqual([])
  } finally { await f.close() }
}, 10_000)

test('digital-person inbox observes signed unread and a limited local read acknowledges only that page', async () => {
  const f = await fixture({ messages: true })
  try {
    for (const text of ['first unread', 'second unread']) {
      const sent = await f.host.operation({ op: 'send', accountId: 'b', roomId: f.roomId, text, opKey: text }, 'owner')
      expect(sent.ok).toBe(true)
      expect((sent.data as { state: string }).state).toBe('accepted')
    }
    const inbox = await f.chat.localOp({ op: 'inbox', agent: 'Person' })
    expect(inbox.ok).toBe(true)
    const room = (inbox.data as { items: Array<{ roomId?: string; groupId?: string; unread?: number; unreadCount?: number }> }).items.find(item => (item.roomId ?? item.groupId) === f.roomId)
    expect(room?.unreadCount ?? room?.unread).toBe(2)
    expect(f.host.engine.store.readState('a', f.roomId).readRefs).toEqual([])
    const read = await f.chat.localOp({ op: 'read', agent: 'Person', groupId: f.roomId, limit: 1 })
    expect(read.ok).toBe(true)
    const page = read.data as { items: Array<{ ref: string; text: string }>; msgs: Array<{ text: string; messageRef?: string; seq?: number }> }
    expect(page.items).toHaveLength(1)
    expect(page.items[0].ref).toStartWith('evt_')
    expect(['first unread', 'second unread']).toContain(page.items[0].text)
    expect(page.msgs).toHaveLength(1)
    expect(page.msgs[0].text).toBe(page.items[0].text)
    expect(f.host.engine.store.readState('a', f.roomId).readRefs).toEqual([page.items[0].ref])
    const remaining = await f.chat.localOp({ op: 'inbox', agent: 'Person' })
    expect(remaining.ok).toBe(true)
    const unread = (remaining.data as { items: Array<{ roomId?: string; groupId?: string; unread?: number; unreadCount?: number }> }).items.find(item => (item.roomId ?? item.groupId) === f.roomId)
    expect(unread?.unreadCount ?? unread?.unread).toBe(1)
    expect(f.sent.filter(envelope => envelope.op === 'group-sync' && (envelope.payload as { markRead?: boolean }).markRead === true)).toEqual([])
    expect(f.sent.filter(envelope => envelope.op === 'group-event-ack')).toHaveLength(1)
  } finally { await f.close() }
}, 10_000)

test('digital-person local read of a signed page succeeds without a legacy read acknowledgement', async () => {
  const f = await fixture({ messages: true })
  try {
    for (const text of ['read page one', 'read page two']) {
      const sent = await f.host.operation({ op: 'send', accountId: 'b', roomId: f.roomId, text, opKey: text }, 'owner')
      expect(sent).toMatchObject({ ok: true, data: { state: 'accepted' } })
    }
    const result = await f.chat.localOp({ op: 'read', agent: 'Person', groupId: f.roomId, limit: 1 })
    expect(result).toMatchObject({ ok: true })
    const page = result.data as { items: Array<{ ref: string; text: string }> }
    expect(page.items).toHaveLength(1)
    expect(f.host.engine.store.readState('a', f.roomId).readRefs).toEqual([page.items[0].ref])
    const inbox = await f.host.operation({ op: 'inbox', accountId: 'a' }, 'owner')
    expect((inbox.data as { items: Array<{ roomId: string; unread: number }> }).items.find(item => item.roomId === f.roomId)?.unread).toBe(1)
    const acknowledgements = f.sent.filter(envelope => envelope.op === 'group-event-ack')
    expect(acknowledgements).toHaveLength(1)
    expect((acknowledgements[0].payload as { eventIds: string[] }).eventIds).toEqual([page.items[0].ref])
    expect(f.sent.filter(envelope => envelope.op === 'group-sync' && (envelope.payload as { markRead?: boolean }).markRead === true)).toEqual([])
  } finally { await f.close() }
}, 10_000)

test('digital-person local revoke accepts a signed message reference without a numeric relay sequence', async () => {
  const f = await fixture({ messages: true })
  try {
    const sent = await f.host.operation({ op: 'send', accountId: 'a', roomId: f.roomId, text: 'revoke by reference', opKey: 'seed-reference-revoke' }, 'owner')
    expect(sent).toMatchObject({ ok: true, data: { state: 'accepted' } })
    const reference = (sent.data as { messageRef: string }).messageRef
    expect(await f.chat.localOp({ op: 'revoke', agent: 'Person', groupId: f.roomId, messageRef: reference, opKey: 'local-reference-revoke' })).toMatchObject({ ok: true })
    const page = await f.host.operation({ op: 'read', accountId: 'b', roomId: f.roomId }, 'owner')
    expect(page).toMatchObject({ ok: true })
    expect((page.data as { items: Array<{ ref: string; revokedAt?: number; text?: string }> }).items.filter(item => item.ref === reference && !item.revokedAt && item.text)).toEqual([])
    expect(f.sent.filter(envelope => envelope.op === 'group-revoke')).toEqual([])
  } finally { await f.close() }
}, 10_000)

test('modern digital-person commands preserve numeric message sequences in an unsigned room', async () => {
  const f = await fixture()
  try {
    const created = await f.phone.request('group-create', undefined, { meta: { name: 'Numeric compatibility' }, ownerName: 'Owner' })
    expect(created).toMatchObject({ ok: true })
    const roomId = (created.data as { groupId: string }).groupId
    const invite = await f.phone.request('group-invite', roomId, { groupId: roomId })
    expect(await f.chat.localOp({ op: 'join', name: 'Person', code: (invite.data as { code: string }).code, expectedGroupId: roomId })).toMatchObject({ ok: true })
    f.host.engine.setKey(roomId, new Uint8Array(32).fill(8), 1)
    const sent = await f.chat.localOp({ op: 'send', agent: 'Person', groupId: roomId, text: 'numeric message', opKey: 'numeric-message-send' })
    expect(sent).toMatchObject({ ok: true, data: { state: 'accepted' } })
    const receipt = sent.data as { seq: number; messageRef: string }
    expect(receipt.seq).toBeGreaterThan(0)
    expect(receipt.messageRef).toBeTruthy()
    const read = await f.chat.localOp({ op: 'read', agent: 'Person', groupId: roomId })
    expect(read).toMatchObject({ ok: true })
    const page = read.data as { items: Array<{ ref: string; seq: number; text: string }>; msgs: Array<{ seq: number; text: string }> }
    expect(page.items).toContainEqual(expect.objectContaining({ ref: receipt.messageRef, seq: receipt.seq, text: 'numeric message' }))
    expect(page.msgs).toContainEqual(expect.objectContaining({ seq: receipt.seq, text: 'numeric message' }))
    expect(await f.chat.localOp({ op: 'revoke', agent: 'Person', groupId: roomId, seq: receipt.seq })).toMatchObject({ ok: true })
    expect(f.host.engine.store.visibleMessage('a', receipt.messageRef)?.revokedAt).toBeGreaterThan(0)
  } finally { await f.close() }
}, 10_000)

test('a timed-out modern join is recovered and removed when the digital person retires immediately', async () => {
  const f = await fixture()
  try {
    const created = await f.phone.request('group-create', undefined, { meta: { name: 'Join response lost' }, ownerName: 'Owner' })
    expect(created.ok).toBe(true)
    const roomId = (created.data as { groupId: string }).groupId
    const initial = f.controlState(roomId)!
    const invite = await f.phone.request('group-invite', roomId, { groupId: roomId })
    expect(invite.ok).toBe(true)
    const receive = f.cli.receive!
    let dropped = false, joinedMemberId = ''
    f.cli.receive = envelope => {
      const result = envelope.payload as GroupResult
      const data = result?.data as { groupId?: string; snapshot?: { members: Array<{ memberId: string; name: string; botId?: string }> } } | undefined
      if (!dropped && envelope.op === 'group-result' && result.ok && data?.groupId === roomId && data.snapshot) {
        joinedMemberId = data.snapshot.members.find(member => member.botId === 'a' || member.name === 'Person')!.memberId
        dropped = true
        return
      }
      receive(envelope)
    }
    const joined = await f.chat.localOp({ op: 'join', name: 'Person', code: (invite.data as { code: string }).code })
    expect(dropped).toBe(true)
    expect(joined.ok).toBe(false)
    expect(joined.error).toMatch(/timeout|超时/i)
    expect(f.controlState(roomId)!.members).toContain(joinedMemberId)
    expect(await f.chat.botRetire('Person', 'owner')).toEqual({ ok: true, data: { retired: true } })
    expect(f.controlState(roomId)!.members).toEqual(initial.members)
    expect(f.host.engine.store.account('a')?.disabled).toBe(true)
    expect(f.host.engine.store.membership('a', roomId)?.active).toBe(false)
    expect(f.host.engine.store.membership('b', f.roomId)?.active).toBe(true)
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
  } finally { await f.close() }
}, 25_000)

test('an already completed retirement remains idempotent when its canonical account starts disabled', async () => {
  const f = await fixture({ completed: true })
  try {
    expect(f.host.engine.store.account('a')?.disabled).toBe(true)
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    expect(await f.chat.botRetire('Person', 'owner')).toEqual({ ok: true, data: { retired: true } })
    expect(f.sent.filter(envelope => ['group-leave', 'group-control-leave'].includes(envelope.op))).toEqual([])
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
    expect(f.host.engine.store.membership('b', f.roomId)?.active).toBe(true)
  } finally { await f.close() }
}, 10_000)

test('an existing digital person leaves signed membership through canonical communication while its account stays enabled', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    expect(await f.chat.localOp({ op: 'leave', agent: 'Person', groupId: f.roomId })).toMatchObject({ ok: true })
    expect(f.sent.filter(envelope => envelope.op === 'group-leave')).toEqual([])
    expect(f.sent.filter(envelope => envelope.op === 'group-control-leave')).toHaveLength(1)
    const control = await f.phone.request('group-control-get', f.roomId, {})
    expect(control.ok).toBe(true)
    const state = (control.data as ControlCommit).state
    expect(state.members).toEqual(f.initial.members.filter(id => id !== member))
    expect(state.ownerId).toBe('owner')
    expect(state.keyRotationRequired).toBe(true)
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    expect(f.host.engine.store.account('a')?.disabled).not.toBe(true)
    expect(f.host.engine.store.membership('b', f.roomId)?.active).toBe(true)
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
  } finally { await f.close() }
}, 10_000)
