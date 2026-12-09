import { expect, test } from 'bun:test'
import WebSocket from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { CustodyClient } from '../src/cli/messaging/custody-client'
import { generateKeyPair, seal, sharedSecret } from '../src/shared/crypto'
import { encodeFrame, decodeFrame, FrameType } from '../src/shared/frame'
import type { GroupEnvelope, GroupOp, GroupResult, GroupMember } from '../src/shared/group'
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
class Peer {
  readonly socket: WebSocket
  readonly registration: Promise<any>
  receive?: (envelope: GroupEnvelope) => void
  private sequence = 0
  private pending = new Map<string, { resolve(value: GroupResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  constructor(url: string) {
    this.socket = new WebSocket(url); this.socket.on('error', () => {})
    this.registration = new Promise(resolve => this.socket.on('message', raw => {
      const data = new Uint8Array(raw as Buffer), message = JSON.parse(new TextDecoder().decode(data))
      if (message.type === 'registered' || message.type === 'joined') resolve(message)
      if (message.type !== FrameType.GroupFrame) return
      const env = JSON.parse(new TextDecoder().decode(decodeFrame(data).payload)) as GroupEnvelope
      if (env.op === 'group-result') { const result = env.payload as GroupResult, pending = this.pending.get(result.reqId); if (pending) { clearTimeout(pending.timer); this.pending.delete(result.reqId); pending.resolve(result) } }
      this.receive?.(env)
    }))
  }
  send(env: GroupEnvelope): void { this.socket.send(new TextDecoder().decode(encodeFrame({ type: FrameType.GroupFrame, payload: new TextEncoder().encode(JSON.stringify(env)) }))) }
  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    const reqId = `phone_${++this.sequence}`
    return new Promise((resolve, reject) => { const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`timeout: ${op}`)) }, 5000); this.pending.set(reqId, { resolve, reject, timer }); this.send({ op, groupId, payload, reqId }) })
  }
  close(): void { for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error('closed')) }; this.pending.clear(); this.socket.terminate() }
}

test('real Relay, phone encryption and CE without Runtime restore ciphertext history after custody upgrade and restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'messaging-fullstack-')), hub = new Hub(join(root, 'relay.json'), 100, null, join(root, 'groups.json'))
  const relay = createRelayServer(hub)
  await new Promise<void>(resolve => relay.server.listen(0, '127.0.0.1', resolve))
  const base = `ws://127.0.0.1:${(relay.server.address() as { port: number }).port}`, cli = new Peer(`${base}/?cid=CE`), registered = await cli.registration
  const phone = new Peer(`${base}/${registered.sid}?token=${registered.token}&phoneId=owner`); await phone.registration
  const keys = generateKeyPair(), roomKey = new Uint8Array(32).fill(9), directory = join(root, 'ce')
  const options = { cid: 'CE', privateKey: keys.privateKey, publicKey: keys.publicKey, directory, sendEnvelope: (env: GroupEnvelope) => cli.send(env), requestTimeoutMs: 3000 }
  let engine = new MessengerEngine(options), custody = new CustodyClient({ directory, deviceId: 'CE', send: env => cli.send(env), request: (op, room, payload) => engine.request(op, room, payload) })
  cli.receive = env => { custody.onEnvelope(env); engine.onEnvelope(env) }
  const slots: Promise<GroupResult>[] = []
  phone.receive = env => {
    if (env.op !== 'group-meta') return
    const meta = env.payload as { event: string; member?: GroupMember }
    if (meta.event !== 'member-joined' || !meta.member?.pubKey) return
    const ephemeral = generateKeyPair(), slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, Buffer.from(meta.member.pubKey, 'base64')), roomKey)])
    slots.push(phone.request('group-keyslot-set', env.groupId, { groupId: env.groupId, memberId: meta.member.memberId, slot: b64(slot) }))
  }
  try {
    engine.createAccount({ id: 'account', name: '普通账号', ownerId: 'owner' })
    let token = engine.authority.issue({ accountIds: ['account'], actions: ['read', 'send', 'manage', 'inbox', 'ack', 'search'] }), ctx = engine.authority.resolve(token, 'account', 'read')
    const created = await phone.request('group-create', undefined, { meta: { name: '真正的通信' }, ownerName: '主人' }); expect(created.ok).toBe(true)
    const roomId = (created.data as any).groupId
    const invite = await phone.request('group-invite', roomId, { groupId: roomId })
    await engine.join(ctx, { code: (invite.data as any).code }); await Promise.all(slots)
    const post = (text: string, opKey: string) => phone.request('group-post', roomId, { storageVersion: 1, messageClass: 'text', readMode: 'explicit', opKey, ct: b64(seal(roomKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text })))) })
    expect((await post('升级前的历史', 'old')).ok).toBe(true)
    custody.authorizeOwner('owner')
    expect((await phone.request('custody-authorize', undefined, { v: 1 })).ok).toBe(true)
    const migration = await custody.prepareStorageUpgrade('owner', roomId)
    expect((await phone.request('group-storage-capabilities', roomId, { custody: 1, readCoverage: 1 })).ok).toBe(true)
    expect((await phone.request('group-storage-upgrade', roomId, { v: 1, migration })).ok).toBe(true)
    expect((await post('设备持久保存的消息', 'new')).ok).toBe(true)
    expect((await engine.read(ctx, roomId)).items.map(message => message.text)).toEqual(['升级前的历史', '设备持久保存的消息'])
    custody.close(); engine.close()
    engine = new MessengerEngine(options); custody = new CustodyClient({ directory, deviceId: 'CE', send: env => cli.send(env), request: (op, room, payload) => engine.request(op, room, payload) }); custody.authorizeOwner('owner')
    token = engine.authority.issue({ accountIds: ['account'], actions: ['read', 'send', 'manage', 'inbox', 'ack', 'search'] }); ctx = engine.authority.resolve(token, 'account', 'read')
    expect((await engine.read(ctx, roomId)).items.map(message => message.text)).toEqual(['升级前的历史', '设备持久保存的消息'])
    expect((await engine.search(ctx, { roomId, query: '持久保存' })).items).toHaveLength(1)
    expect((await engine.inbox(ctx)).items[0].unread).toBe(2)
    expect((await engine.send(ctx, { roomId, text: '独立通信回复', opKey: 'ce-reply' })).state).toBe('accepted')
    const page = await engine.read(ctx, roomId); await engine.ack(ctx, { roomId, coverageToken: page.coverageToken, reason: 'human_read' })
    expect((await engine.inbox(ctx)).items[0].unread).toBe(0)
  } finally { custody.close(); engine.close(); phone.close(); cli.close(); await relay.close(); rmSync(root, { recursive: true, force: true }) }
}, 15000)
