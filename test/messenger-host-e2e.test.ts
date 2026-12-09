import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import nacl from 'tweetnacl'
import WebSocket from 'ws'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { decryptBlob, type GroupAttachmentV2 } from '../src/shared/blob-protocol'
import { generateKeyPair, open, seal, sharedSecret } from '../src/shared/crypto'
import { decodeFrame, encodeFrame, FrameType } from '../src/shared/frame'
import type { GroupEnvelope, GroupMember, GroupOp, GroupResult, GroupStoredMsg } from '../src/shared/group'
import type { ConversationSummary, MessagePage, Page, SearchHit, SendReceipt } from '../src/shared/messaging'
import { issueDeviceAuthorization, type DeviceAuthorization } from '../src/shared/messaging-event'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

/** Uses real WebSockets and the same framed group protocol as a paired phone or CE. */
class Peer {
  readonly socket: WebSocket
  readonly registration: Promise<{ sid: string; token: string }>
  readonly received: GroupEnvelope[] = []
  receive?: (envelope: GroupEnvelope) => void
  private sequence = 0
  private readonly pending = new Map<string, { resolve(result: GroupResult): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()

  constructor(url: string) {
    this.socket = new WebSocket(url)
    this.registration = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('peer_registration_timeout')), 3000)
      this.socket.on('error', error => { clearTimeout(timer); reject(error) })
      this.socket.on('message', raw => {
        const bytes = new Uint8Array(raw as Buffer), message = JSON.parse(new TextDecoder().decode(bytes))
        if (message.type === 'registered' || message.type === 'joined') { clearTimeout(timer); resolve(message) }
        if (message.type !== FrameType.GroupFrame) return
        const envelope = JSON.parse(new TextDecoder().decode(decodeFrame(bytes).payload)) as GroupEnvelope
        this.received.push(envelope)
        if (envelope.op === 'group-result') {
          const result = envelope.payload as GroupResult, pending = this.pending.get(result.reqId)
          if (pending) { clearTimeout(pending.timer); this.pending.delete(result.reqId); pending.resolve(result) }
        }
        this.receive?.(envelope)
      })
    })
  }

  send(envelope: GroupEnvelope): void {
    this.socket.send(new TextDecoder().decode(encodeFrame({ type: FrameType.GroupFrame, payload: new TextEncoder().encode(JSON.stringify(envelope)) })))
  }

  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    const reqId = `phone_${++this.sequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`timeout:${op}`)) }, 3000)
      this.pending.set(reqId, { resolve, reject, timer })
      this.send({ op, groupId, payload, reqId })
    })
  }

  async close(): Promise<void> {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new Error('peer_closed')) }
    this.pending.clear()
    if (this.socket.readyState === WebSocket.CLOSED) return
    await new Promise<void>(resolve => { this.socket.once('close', () => resolve()); this.socket.terminate() })
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let count = 0; count < 300 && !check(); count++) await Bun.sleep(10)
  expect(check()).toBe(true)
}

test('standalone MessagingHost uses a real Relay for accounts, E2EE text and files, unread acknowledgements and offline restart recovery', async () => {
  const root = mkdtempSync(join(tmpdir(), 'messenger-host-e2e-'))
  const hub = new Hub(join(root, 'relay.json'), 100, null, join(root, 'groups.json'))
  const relay = createRelayServer(hub)
  await new Promise<void>(resolve => relay.server.listen(0, '127.0.0.1', resolve))
  const url = `ws://127.0.0.1:${(relay.server.address() as { port: number }).port}`
  let cli = new Peer(`${url}/?cid=standalone-host`)
  const registered = await cli.registration
  const phone = new Peer(`${url}/${registered.sid}?token=${registered.token}&phoneId=owner`)
  await phone.registration
  const device = generateKeyPair(), groupKey = new Uint8Array(32).fill(9), directory = join(root, 'messaging')
  const options = { cid: 'standalone-host', directory, privateKey: device.privateKey, publicKey: device.publicKey,
    environment: {}, initialSyncDelayMs: 60_000, syncIntervalMs: 60_000, requestTimeoutMs: 2000,
    sendEnvelope: (envelope: GroupEnvelope) => cli.send(envelope) }
  let host = new MessagingHost(options)
  cli.receive = envelope => host.onEnvelope(envelope)
  const keyslots: Promise<GroupResult>[] = []
  phone.receive = envelope => {
    if (envelope.op !== 'group-meta') return
    const event = envelope.payload as { event: string; member?: GroupMember }
    if (event.event !== 'member-joined' || !event.member?.pubKey) return
    const ephemeral = generateKeyPair()
    const slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, Buffer.from(event.member.pubKey, 'base64')), groupKey)])
    keyslots.push(phone.request('group-keyslot-set', envelope.groupId, { groupId: envelope.groupId, memberId: event.member.memberId, slot: b64(slot) }))
  }
  const call = async <T>(body: Record<string, unknown>): Promise<T> => {
    const result = await host.operation(body, 'owner')
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    return result.data as T
  }

  try {
    const account = await call<{ id: string; ownerId: string; deviceId: string }>({ op: 'accountCreate', accountId: 'ordinary-account', name: '普通通讯账号' })
    expect(account).toMatchObject({ id: 'ordinary-account', ownerId: 'owner', deviceId: 'standalone-host' })
    expect(account).not.toHaveProperty('cwd')
    expect(account).not.toHaveProperty('model')
    const created = await phone.request('group-create', undefined, { meta: { name: '独立通讯验收' }, ownerName: '主人' })
    expect(created.ok).toBe(true)
    const roomId = (created.data as { groupId: string }).groupId
    const invite = await phone.request('group-invite', roomId, { groupId: roomId })
    const joined = await call<{ memberId: string }>({ op: 'join', accountId: account.id, code: (invite.data as { code: string }).code })
    expect((await Promise.all(keyslots)).every(result => result.ok)).toBe(true)
    expect((await call<GroupMember[]>({ op: 'members', accountId: account.id, roomId })).some(member => member.human)).toBe(true)
    const post = (text: string, opKey: string, attachments?: GroupAttachmentV2[]) => phone.request('group-post', roomId, {
      storageVersion: 1, messageClass: attachments?.length ? 'attachment' : 'text', readMode: 'explicit', opKey,
      ct: b64(seal(groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text, ...(attachments ? { attachments } : {}) })))),
    })

    expect((await post('先保存的历史', 'old-message')).ok).toBe(true)
    const owner = nacl.sign.keyPair()
    expect((await phone.request('group-owner-pin', undefined, { signingPublicKey: b64(owner.publicKey) })).ok).toBe(true)
    const custodyKeys = await call<Omit<DeviceAuthorization, 'version' | 'issuedAt' | 'expiresAt' | 'signature'>>({ op: 'custodyDeviceKeys' })
    const certificate = issueDeviceAuthorization({ version: 1, ...custodyKeys, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, owner.secretKey)
    await call({ op: 'custodyDeviceAuthorize', certificate, ownerSigningPublicKey: b64(owner.publicKey) })
    await until(() => hub.custody!.historySources('owner').includes('standalone-host'))
    const migration = await call({ op: 'prepareStorageUpgrade', accountId: account.id, roomId })
    expect((await phone.request('group-storage-capabilities', roomId, { custody: 1, readCoverage: 1 })).ok).toBe(true)
    expect((await phone.request('group-storage-upgrade', roomId, { v: 1, migration })).ok).toBe(true)
    expect((await post('重启后仍要保留的记录 8080', 'saved-message')).ok).toBe(true)

    const firstPage = await call<MessagePage>({ op: 'read', accountId: account.id, roomId })
    expect(firstPage.items.map(message => message.text)).toEqual(['先保存的历史', '重启后仍要保留的记录 8080'])
    expect((await call<Page<SearchHit>>({ op: 'search', accountId: account.id, roomId, query: '8080' })).items).toHaveLength(1)
    expect((await call<Page<ConversationSummary>>({ op: 'inbox', accountId: account.id })).items[0].unread).toBe(2)

    const bytes = Buffer.from('普通账号通过密文文件传输'), hash = createHash('sha256').update(bytes).digest('hex')
    const uploaded = await call<{ id: string; accountId: string }>({ op: 'upload', accountId: account.id, roomId,
      request: { action: 'inline', requestId: 'upload-independent', name: '材料.txt', mime: 'text/plain', size: bytes.length, hash, data: b64(bytes) } })
    expect(uploaded.accountId).toBe(account.id)
    const local = await call<{ data: string }>({ op: 'attachment', accountId: account.id, roomId, attachmentId: uploaded.id })
    expect(Buffer.from(local.data, 'base64')).toEqual(bytes)
    const manifest = host.encryptAttachment(account.id, roomId, bytes, '加密材料.txt', 'text/plain', 'file-message')
    const sent = await call<SendReceipt>({ op: 'send', accountId: account.id, roomId, text: '账号直接回复并附上材料', opKey: 'file-message', attachments: [manifest] })
    expect(sent.state).toBe('accepted')
    await until(() => phone.received.some(envelope => envelope.op === 'group-msg' && (envelope.payload as GroupStoredMsg).from.memberId === joined.memberId))
    const wire = phone.received.filter(envelope => envelope.op === 'group-msg' && (envelope.payload as GroupStoredMsg).from.memberId === joined.memberId).at(-1)!.payload as GroupStoredMsg
    expect(JSON.stringify(wire)).not.toContain('账号直接回复并附上材料')
    expect(JSON.stringify(wire)).not.toContain('加密材料.txt')
    const decrypted = JSON.parse(new TextDecoder().decode(open(groupKey, Buffer.from(wire.ct, 'base64')))) as { text: string; attachments: GroupAttachmentV2[] }
    expect(decrypted.text).toBe('账号直接回复并附上材料')
    expect(decrypted.attachments[0]).toEqual(manifest)
    const replica = await phone.request('vault-read', roomId, { deviceId: manifest.hosts[0].deviceId, token: manifest.access[0].token, offset: 0, length: manifest.cipherSize })
    expect(replica.ok).toBe(true)
    const ciphertext = Buffer.from((replica.data as { data: string }).data, 'base64')
    expect(ciphertext).not.toEqual(bytes)
    expect(Buffer.from(decryptBlob(manifest, ciphertext))).toEqual(bytes)

    expect((await post('手机收到后回传附件', 'phone-file', [manifest])).ok).toBe(true)
    const prepared = await call<MessagePage>({ op: 'read', accountId: account.id, roomId, attachments: 'prepare' })
    const received = prepared.items.find(message => message.opKey === 'phone-file')!.attachments![0] as { id: string; kind: string; accountId: string }
    expect(received.accountId).toBe(account.id)
    expect(Buffer.from((await call<{ data: string }>({ op: 'attachment', accountId: account.id, roomId, attachment: received })).data, 'base64')).toEqual(bytes)
    await call({ op: 'ack', accountId: account.id, roomId, coverageToken: prepared.coverageToken, reason: 'human_read' })
    expect((await call<Page<ConversationSummary>>({ op: 'inbox', accountId: account.id })).items[0].unread).toBe(0)
    expect((await host.operation({ op: 'read', accountId: account.id, roomId }, 'other-owner')).ok).toBe(false)

    host.close()
    cli.receive = undefined
    await cli.close()
    expect((await post('通讯服务断线期间的消息', 'while-offline')).ok).toBe(true)
    cli = new Peer(`${url}/?cid=standalone-host`)
    await cli.registration
    host = new MessagingHost(options)
    cli.receive = envelope => host.onEnvelope(envelope)
    await until(() => hub.custody!.historySources('owner').includes('standalone-host'))
    await host.bootSync()
    const recovered = await call<MessagePage>({ op: 'read', accountId: account.id, roomId })
    expect(recovered.items).toHaveLength(5)
    expect(recovered.items.filter(message => message.opKey === 'while-offline').map(message => message.text)).toEqual(['通讯服务断线期间的消息'])
    expect((await call<Page<ConversationSummary>>({ op: 'inbox', accountId: account.id })).items[0].unread).toBe(1)
    expect((await call<Page<SearchHit>>({ op: 'search', accountId: account.id, roomId, query: '8080' })).items).toHaveLength(1)
    expect(Buffer.from((await call<{ data: string }>({ op: 'attachment', accountId: account.id, roomId, attachment: received })).data, 'base64')).toEqual(bytes)
    await call({ op: 'ack', accountId: account.id, roomId, coverageToken: recovered.coverageToken, reason: 'human_read' })
    expect((await call<Page<ConversationSummary>>({ op: 'inbox', accountId: account.id })).items[0].unread).toBe(0)
    expect(existsSync(join(root, 'runtime.sqlite'))).toBe(false)
    expect(existsSync(join(root, 'chat.json'))).toBe(false)
  } finally {
    host.close()
    await phone.close()
    await cli.close()
    await relay.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 20_000)
