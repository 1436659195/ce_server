import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { Hub } from '../src/relay/hub'
import { FrameType, decodeFrame } from '../src/shared/frame'
import { generateKeyPair, open, seal, sharedSecret } from '../src/shared/crypto'
import type { GroupEnvelope, GroupResult, GroupStoredMsg, GroupMember } from '../src/shared/group'

const cleanup: Array<() => void> = []
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f() })
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const wire = (env: GroupEnvelope) => JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(env))) })
class Socket { sent: GroupEnvelope[] = []; receive?: (env: GroupEnvelope) => void; send(data: string) { try { const frame = decodeFrame(new TextEncoder().encode(data)); if (frame.type === FrameType.GroupFrame) { const env = JSON.parse(new TextDecoder().decode(frame.payload)); this.sent.push(env); this.receive?.(env) } } catch {} } }
async function topology(protocol?: 2) {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-engine-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const hub = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json'))
  const cli = new Socket(), phone = new Socket(), keys = generateKeyPair(), groupKey = new Uint8Array(32).fill(7)
  const registration = hub.register('machine', cli)
  expect(hub.joinPhone(registration.sid, registration.token, phone, 'owner')).toBe(true)
  phone.receive = env => {
    if (env.op !== 'group-meta') return
    const ev = env.payload as { event: string; member?: GroupMember }
    if (ev.event === 'member-joined' && ev.member?.pubKey) {
      const eph = generateKeyPair(), slot = Buffer.concat([eph.publicKey, seal(sharedSecret(eph.privateKey, Buffer.from(ev.member.pubKey, 'base64')), groupKey)])
      hub.onMessage(phone, wire({ op: 'group-keyslot-set', groupId: env.groupId, payload: { groupId: env.groupId, memberId: ev.member.memberId, slot: b64(slot) } }))
    }
  }
  const options = { cid: 'machine', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: join(directory, 'messaging'), requestTimeoutMs: 30, sendEnvelope: (env: GroupEnvelope) => hub.onMessage(cli, wire(env)) }
  let engine = new MessengerEngine(options)
  cli.receive = env => engine.onEnvelope(env)
  cleanup.push(() => engine.close())
  engine.createAccount({ id: 'account', name: '普通通信用户', ownerId: 'owner' })
  const token = engine.authority.issue({ accountIds: ['account'], actions: ['manage', 'read', 'send', 'search', 'inbox', 'ack', 'rooms', 'watch'] })
  const ctx = engine.authority.resolve(token, 'account', 'read')
  hub.onMessage(phone, wire({ op: 'group-create', reqId: 'create', payload: { meta: { name: '独立通信', ...(protocol ? { protocol } : {}) }, ownerName: '主人' } }))
  const roomId = ((phone.sent.find(e => e.op === 'group-result' && (e.payload as GroupResult).reqId === 'create')!.payload as GroupResult).data as { groupId: string }).groupId
  const request = (env: GroupEnvelope) => new Promise<GroupResult>((resolve, reject) => {
    const prior = phone.receive
    const timeout = setTimeout(() => { phone.receive = prior; reject(new Error(`phone request timed out: ${env.op}`)) }, 1000)
    phone.receive = reply => {
      prior?.(reply)
      if (reply.op === 'group-result' && (reply.payload as GroupResult).reqId === env.reqId) { clearTimeout(timeout); phone.receive = prior; resolve(reply.payload as GroupResult) }
    }
    hub.onMessage(phone, wire(env))
  })
  const invite = await request({ op: 'group-invite', groupId: roomId, reqId: 'invite', payload: { groupId: roomId } })
  const code = (invite.data as { code: string }).code
  const post = (text: string, opKey: string, application?: unknown) => request({ op: 'group-post', groupId: roomId, reqId: opKey, payload: { ct: b64(seal(groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text, ...(application ? { application } : {}) })))), opKey, readMode: 'explicit' } })
  return { engine, options, cli, phone, hub, groupKey, ctx, roomId, code, post, request, restart() { engine.close(); engine = new MessengerEngine(options); cli.receive = env => engine.onEnvelope(env); return engine } }
}

test('independent account joins, decrypts, searches, sees unread and sends without a Runtime or cwd', async () => {
  const f = await topology()
  await f.engine.join(f.ctx, { code: f.code })
  await f.post('上次部署端口是 8080', 'phone-1')
  const page = await f.engine.read(f.ctx, f.roomId)
  expect(page.items.map(m => m.text)).toEqual(['上次部署端口是 8080'])
  expect((await f.engine.search(f.ctx, { query: '8080' })).items).toHaveLength(1)
  expect((await f.engine.inbox(f.ctx)).items[0].unread).toBe(1)
  const sent = await f.engine.send(f.ctx, { roomId: f.roomId, text: '找到了历史记录', opKey: 'send-1' })
  expect(sent.state).toBe('accepted')
  expect((await f.engine.inbox(f.ctx)).items[0].unread).toBe(1)
  const broadcast = f.phone.sent.filter(e => e.op === 'group-msg').at(-1)!.payload as GroupStoredMsg
  expect(JSON.parse(new TextDecoder().decode(open(f.groupKey, Buffer.from(broadcast.ct, 'base64')))).text).toBe('找到了历史记录')
  await f.engine.ack(f.ctx, { roomId: f.roomId, coverageToken: page.coverageToken })
  expect((await f.engine.inbox(f.ctx)).items[0].unread).toBe(0)
})

test('receipts outside the rejoined seat expire without blocking current receipts or sync', async () => {
  const f = await topology()
  await f.engine.join(f.ctx, { code: f.code })
  await f.post('current', 'visible')
  const key = 'read-pending:account:' + f.roomId
  f.engine.store.saveSetting(key, [{ id: 'old', seqs: [0] }, { id: 'both', seqs: [0, 1] }])
  await f.engine.sync(f.ctx, f.roomId)
  expect(f.engine.store.setting(key)).toHaveLength(0)
  f.engine.store.saveSetting(key, [{ id: 'retry', seqs: [1000] }])
  await f.engine.sync(f.ctx, f.roomId)
  expect(f.engine.store.setting(key)).toHaveLength(1)
  expect((await f.engine.send(f.ctx, { roomId: f.roomId, text: 'reply', opKey: 'new' })).state).toBe('accepted')
})

test('legacy encrypted addressing is distinct from relay editable display metadata', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code }); await f.post('seed', 'addressing-seed')
  const first = (await f.engine.read(f.ctx, f.roomId)).items[0], base = first.transport as GroupStoredMsg
  const encrypted = { kind: 'text', text: 'explicit', mentions: ['real-bot-seat'], replyTo: 'canonical-original', quote: { author: 'Display', text: 'snapshot', messageRef: 'canonical-original' } }
  expect(f.engine.ingest(f.roomId, { ...base, seq: base.seq + 1, opKey: 'encrypted-addressing', mentions: ['relay-forged'], replyTo: 99, ct: b64(seal(f.groupKey, new TextEncoder().encode(JSON.stringify(encrypted)))) })).toBe(true)
  const message = f.engine.store.read('account', f.roomId).items.find(item => item.text === 'explicit')!
  expect(message.mentions).toEqual(['real-bot-seat'])
  expect(message.replyTo).toBe('canonical-original')
  expect(f.engine.store.setting(`message-addressing:${message.ref}`)).toBeUndefined()
  expect(f.engine.ingest(f.roomId, { ...base, seq: base.seq + 2, opKey: 'metadata-only', mentions: ['relay-forged'], replyTo: 99, ct: b64(seal(f.groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text: 'display only' })))) })).toBe(true)
  const legacy = f.engine.store.read('account', f.roomId).items.find(item => item.text === 'display only')!
  expect(legacy.mentions).toEqual(['relay-forged'])
  expect(f.engine.store.setting(`message-addressing:${legacy.ref}`)).toBeUndefined()
})

test('encrypted quote snapshots survive incoming history and restart and are erased by withdrawal', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  const quote = { author: '搭档', text: '原始回复快照' }
  const result = await f.request({ op: 'group-post', groupId: f.roomId, reqId: 'quoted-incoming', payload: { ct: b64(seal(f.groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text: '引用回复', quote })))), opKey: 'quote-incoming', readMode: 'explicit' } })
  expect(result.ok).toBe(true)
  const received = (await f.engine.read(f.ctx, f.roomId)).items[0]
  expect(received.quote).toEqual(quote)
  const restarted = f.restart()
  expect(restarted.store.message(received.ref)?.quote).toEqual(quote)
  restarted.store.revokeMessage(received.ref)
  expect(restarted.store.message(received.ref)?.quote).toBeUndefined()
  expect(restarted.store.events('account').items.some(event => JSON.stringify(event.data).includes(quote.text))).toBe(false)
})

test('independent sends preserve bounded quotes in ciphertext and bind idempotency to the quote', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  const quote = { author: '主人', text: '一个有界引用' }
  const input = { roomId: f.roomId, text: '回复正文', quote, opKey: 'quote-outgoing' }
  expect((await f.engine.send(f.ctx, input)).state).toBe('accepted')
  const broadcast = f.phone.sent.filter(e => e.op === 'group-msg').at(-1)!.payload as GroupStoredMsg
  expect(JSON.parse(new TextDecoder().decode(open(f.groupKey, Buffer.from(broadcast.ct, 'base64')))).quote).toEqual(quote)
  expect(JSON.stringify(broadcast)).not.toContain(quote.text)
  expect(f.engine.store.outbox()[0].message.quote).toEqual(quote)
  await expect(f.engine.send(f.ctx, { ...input, quote: { ...quote, text: '改掉引用' } })).rejects.toThrow('event_conflict')
  for (const invalid of [null, [], { author: '', text: 'x' }, { author: 'a'.repeat(101), text: 'x' }, { author: 'a', text: 'x'.repeat(1001) }]) {
    await expect(f.engine.send(f.ctx, { ...input, opKey: 'invalid-quote', quote: invalid } as any)).rejects.toThrow('invalid_message_quote')
  }
})

test('opaque encrypted application messages survive legacy delivery without becoming chat unread or preview', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  await f.post('保留正常消息预览', 'visible')
  const application = { namespace: 'example.opaque-app', version: 1, payload: { secret: '仅参与者可读', value: 3 } }
  await f.post('', 'application-in', application)
  const page = await f.engine.read(f.ctx, f.roomId)
  expect(page.items.at(-1)?.application).toEqual(application)
  const inbox = (await f.engine.inbox(f.ctx)).items[0]
  expect(inbox.unread).toBe(1)
  expect(inbox.lastMessage?.text).toBe('保留正常消息预览')
  const input = { roomId: f.roomId, text: '', application, opKey: 'application-out' }
  expect((await f.engine.send(f.ctx, input)).state).toBe('accepted')
  const broadcast = f.phone.sent.filter(e => e.op === 'group-msg').at(-1)!.payload as GroupStoredMsg
  expect(JSON.parse(new TextDecoder().decode(open(f.groupKey, Buffer.from(broadcast.ct, 'base64')))).application).toEqual(application)
  expect(JSON.stringify(broadcast)).not.toContain(application.namespace)
  await expect(f.engine.send(f.ctx, { ...input, application: { ...application, payload: { changed: true } } })).rejects.toThrow('event_conflict')
})

test('application messages validate an opaque bounded envelope and do not bypass text limits', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  for (const application of [{ namespace: '', version: 1, payload: {} }, { namespace: 'app', version: -1, payload: {} }, { namespace: 'app', version: 1, payload: undefined }, { namespace: 'app', version: 1, payload: 'x'.repeat(65536) }]) {
    await expect(f.engine.send(f.ctx, { roomId: f.roomId, text: '', application, opKey: `invalid-${application.namespace}-${application.version}` })).rejects.toThrow('invalid_application')
  }
  await expect(f.engine.send(f.ctx, { roomId: f.roomId, text: 'x'.repeat(10001), application: { namespace: 'app', version: 1, payload: {} }, opKey: 'long' })).rejects.toThrow('invalid_message')
})

test('a protocol 2 encrypted application can carry a bounded board snapshot larger than a chat bubble', async () => {
  const f = await topology(2); await f.engine.join(f.ctx, { code: f.code })
  const binding = f.engine.identity('account').groups[f.roomId], ephemeral = generateKeyPair()
  const slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, f.options.publicKey), new Uint8Array(32).fill(8))])
  expect((await f.request({ op: 'group-key-rotate', groupId: f.roomId, reqId: 'rotate', payload: { membershipEpoch: binding.meta!.membershipEpoch, keyEpoch: binding.meta!.keyEpoch! + 1, slots: [{ memberId: binding.memberId, slot: b64(slot) }] } })).ok).toBe(true)
  const application = { namespace: 'example.opaque-app', version: 1, payload: { facts: '核实事实'.repeat(3000) } }
  const receipt = await f.engine.send(f.ctx, { roomId: f.roomId, text: '', application, opKey: 'large-application' })
  expect(receipt).toMatchObject({ state: 'accepted' })
  expect(f.engine.store.message(receipt.messageRef)?.application).toEqual(application)
  const received = f.phone.sent.filter(e => e.op === 'group-msg').at(-1)?.payload as GroupStoredMsg
  expect(received.ct.length).toBeGreaterThan(20000)
  const restarted = f.restart()
  expect(restarted.store.message(receipt.messageRef)?.application).toEqual(application)
})

test('unreadable history is retried separately and does not stall current replies', async () => {
  const f = await topology(2)
  await f.engine.join(f.ctx, { code: f.code })
  const receive = f.cli.receive!
  const delayedEpoch = f.engine.identity('account').groups[f.roomId].meta!.keyEpoch! + 1
  let delayed = 0
  f.cli.receive = env => {
    if (env.op === 'group-keyslot' && (env.payload as { keyEpoch: number }).keyEpoch === delayedEpoch) { delayed++; return }
    receive(env)
  }
  const rotate = async (id: string) => {
    const binding = f.engine.identity('account').groups[f.roomId], pair = generateKeyPair()
    const slot = Buffer.concat([pair.publicKey, seal(sharedSecret(pair.privateKey, f.options.publicKey), id === 'initial' ? f.groupKey : new Uint8Array(32).fill(8))])
    const payload = { membershipEpoch: binding.meta!.membershipEpoch, keyEpoch: binding.meta!.keyEpoch! + 1, slots: [{ memberId: binding.memberId, slot: b64(slot) }] }
    expect((await f.request({ op: 'group-key-rotate', groupId: f.roomId, reqId: id, payload })).ok).toBe(true)
    return payload
  }
  const { membershipEpoch, keyEpoch } = await rotate('initial')
  f.engine.setKey(f.roomId, new Uint8Array(32).fill(9), keyEpoch)
  const payload = { protocol: 2, membershipEpoch, keyEpoch, ct: b64(seal(f.groupKey, new TextEncoder().encode(JSON.stringify({ kind:'text', text:'old reply', sentAt:1 })))), opKey: 'stale-history' }
  expect((await f.request({ op: 'group-post', groupId: f.roomId, reqId: 'old', payload })).ok).toBe(true)
  const send = () => f.engine.send(f.ctx, { roomId: f.roomId, text: 'reply', opKey: 'reply' })
  await expect(send()).rejects.toThrow('invalid_ciphertext')
  await rotate('current')
  expect((await send()).state).toBe('accepted')
  expect(f.engine.store.room(f.roomId)?.incomplete).toBe(true)
  expect(f.engine.store.room(f.roomId)?.gaps).toEqual([{from:1,to:1}])
  expect((await f.engine.read(f.ctx, f.roomId)).items.map(m=>m.text)).toEqual(['reply'])
  expect(delayed).toBeGreaterThan(0)
  f.cli.receive = receive
  await f.engine.sync(f.ctx, f.roomId)
  expect(f.engine.store.room(f.roomId)?.gaps).toEqual([])
  expect((await f.engine.read(f.ctx, f.roomId)).items.map(m=>m.text)).toEqual(['old reply','reply'])
})

test('revoking an application record removes its opaque body from history and durable events', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  await f.post('正常聊天仍作为预览', 'visible-before-revoke')
  const application = { namespace: 'example.opaque-app', version: 1, payload: { privateGoal: '已撤回的协作目标' } }
  await f.post('', 'withdrawn-application', application)
  const message = (await f.engine.read(f.ctx, f.roomId)).items.find(item => item.application)!
  f.engine.store.revokeMessage(message.ref, Date.now())
  expect(f.engine.store.message(message.ref)?.application).toBeUndefined()
  expect(f.engine.store.events('account').items.some(event => JSON.stringify(event.data).includes(application.payload.privateGoal))).toBe(false)
  expect((await f.engine.inbox(f.ctx)).items[0]?.lastMessage?.text).toBe('正常聊天仍作为预览')
})

test('idempotent send keeps the same event; account identity cannot be forged', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code })
  const input = { roomId: f.roomId, text: '只发表一次', opKey: 'stable-op' }
  const first = await f.engine.send(f.ctx, input), second = await f.engine.send(f.ctx, input)
  expect(second).toEqual(first)
  expect(f.phone.sent.filter(e => e.op === 'group-msg')).toHaveLength(1)
  await expect(f.engine.send(f.ctx, { ...input, text: '改变内容' })).rejects.toThrow('event_conflict')
  await expect(f.engine.read({ accountId: 'account', credentialId: f.ctx.credentialId }, f.roomId)).rejects.toThrow('not_authorized')
})

test('persisted history is independent of the model lifecycle and scoped credentials cannot search other rooms', async () => {
  const f = await topology(); await f.engine.join(f.ctx, { code: f.code }); await f.post('保留的历史', 'history')
  const engine = f.restart()
  const token = engine.authority.issue({ accountIds: ['account'], actions: ['read', 'search', 'inbox'], roomIds: ['other-room'] })
  const ctx = engine.authority.resolve(token, 'account', 'search')
  expect((await engine.search(ctx, { query: '保留' })).items).toHaveLength(0)
  const full = engine.authority.issue({ accountIds: ['account'], actions: ['read'] })
  expect((await engine.read(engine.authority.resolve(full, 'account', 'read'), f.roomId)).items[0].text).toBe('保留的历史')
})
