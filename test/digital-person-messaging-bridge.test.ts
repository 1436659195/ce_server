import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DigitalPersonMessagingBridge } from '../src/cli/bot-runtime/messaging-bridge'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { BlobService, SqliteBlobStore } from '../src/cli/messaging/blob-service'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { generateKeyPair, open } from '../src/shared/crypto'
import { parseMessageQuote, type GroupMember, type GroupStoredMsg } from '../src/shared/group'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import type { MessagingMessage } from '../src/shared/messaging'
import { createHash } from 'node:crypto'
import { GROUP_COLLABORATION_NAMESPACE } from '../src/shared/group-collaboration'
import type { GroupActivityEvent } from '../src/shared/group-blackboard'

async function fixture(options: { pendingMembers?: boolean; legacyPrivateSeat?: boolean; prepare?: (message: MessagingMessage) => Promise<MessagingMessage> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'digital-person-im-')), keys = generateKeyPair()
  const engine = new MessengerEngine({ cid: 'machine', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: root, sendEnvelope() { throw new Error('unexpected network') } })
  const bot: RuntimeBot = { botId: 'person', name: 'Person', groupId: options.legacyPrivateSeat ? 'project' : 'private', ownerPhoneId: 'owner', sourceCwd: root, directory: root, permissions: botPermissionPreset('readonly'), policyRevision: 1, platform: 'codex', commandSandbox: true }
  const owner: GroupMember = { memberId: 'owner-seat', phoneId: 'owner', name: 'Owner', human: true, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  const mine: GroupMember = { memberId: 'person-seat', botId: bot.botId, machineId: 'machine', ownerPhoneId: 'owner', name: bot.name, human: false, joinedAt: 1, lastSeenAt: 1, readUpTo: 0, historyFromSeq: 0 }
  if (options.legacyPrivateSeat) { delete mine.botId; delete mine.ownerPhoneId }
  const meta = { name: 'Project', createdBy: 'owner', createdAt: 1, protocol: 2 as const, membershipEpoch: 1, keyEpoch: 1 }
  engine.importIdentity({ account: { id: bot.botId, name: bot.name, ownerId: 'owner', deviceId: 'machine', createdAt: 1 }, groups: { project: { memberId: mine.memberId, groupName: meta.name, meta, members: options.pendingMembers ? undefined : [owner, mine], active: true } } })
  engine.setKey('project', new Uint8Array(32).fill(7), 1)
  const store = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  const blobStore = new SqliteBlobStore(join(root, 'blobs.sqlite')), blobs = new BlobService(root, blobStore)
  store.saveSettings({ ...store.settings(bot.botId), mode: 'router-worker', revision: 1 })
  let active = true
  const bridge = new DigitalPersonMessagingBridge({ host: { engine, importLegacyUploads: records => { blobStore.importLegacyUploads(records) }, prepareIncomingAttachments: async (_accountId, _roomId, message) => options.prepare ? options.prepare(message) : message, encryptAttachment() { throw new Error('unexpected attachment') } }, getBot: () => bot, active: () => active })
  const runtime = new BotRuntimeService({ blobService: blobs, store, rootDir: root, tickMs: 60_000, routerQuietMs: 60_000, routerMaxWaitMs: 60_000, getBot: () => bot, sendReply: reply => bridge.sendReply(reply), checkAccess: async () => { throw new Error('unexpected project access') }, openTools() { throw new Error('unexpected tool') }, createClient() { throw new Error('unexpected model') }, purgeSessions() {} })
  await bridge.attach(runtime)
  const add = (seq: number, from = owner, epoch = 1, attachments?: MessagingMessage['attachments'], extra: Partial<MessagingMessage> = {}) => {
    const wire: GroupStoredMsg = { seq, ts: seq, protocol: 2, membershipEpoch: epoch, keyEpoch: 1, from: { memberId: from.memberId, name: from.name, human: from.human, guest: from.guest }, ct: '' }
    engine.store.putMessage({ ref: `project:${seq}`, roomId: 'project', seq, timestamp: seq, authorAccountId: from.phoneId ?? from.botId ?? from.memberId, authorMemberId: from.memberId, text: `message ${seq}`, transport: wire, attachments, ...extra }, { accountIds: [bot.botId], aliases: [{ sourceSystem: 'relay', accountId: bot.botId, roomId: 'project', legacyId: `project:${seq}` }] })
  }
  return { bot, owner, mine, meta, engine, store, blobs, runtime, bridge, add, setActive(value: boolean) { active = value }, close: async () => { await bridge.close(); await runtime.close(); engine.close(); store.close(); blobStore.close(); rmSync(root, { recursive: true, force: true }) } }
}

function botOnlyTransport(f: Awaited<ReturnType<typeof fixture>>) {
  const identity = f.engine.identity(f.bot.botId), members = [f.mine, { ...f.mine, memberId: 'colleague-seat', botId: 'colleague', name: 'Colleague' }], posted: unknown[] = []
  f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members } } })
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posted.push(envelope)
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members, msgs: [], seq: 0 } : { seq: 1 } } })
  })
  return posted
}

for (const communicationMode of ['open', 'scoped'] as const) test(`${communicationMode} communication in a bot-only group preserves its mode contract`, async () => {
  const f = await fixture(), posted = botOnlyTransport(f)
  try {
    f.store.saveSettings({ ...f.store.settings(f.bot.botId), communicationMode })
    f.bridge.refreshMembership(f.bot.botId, 'project')
    expect(f.engine.store.membership(f.bot.botId, 'project')?.active).toBe(true)
    expect(f.engine.identity(f.bot.botId).groups.project!.members!.every(member => !member.human)).toBe(true)
    const reply = f.store.reply({ botId: f.bot.botId, groupId: 'project', author: 'router', purpose: 'chat', text: 'Hello colleagues', key: 'bot-only-greeting', policyRevision: f.bot.policyRevision })
    if (communicationMode === 'scoped') {
      await expect(f.bridge.sendReply(reply)).rejects.toThrow('owner 已不在聊天中')
      expect(posted).toHaveLength(0)
    } else {
      await f.bridge.sendReply(reply)
      expect(posted).toHaveLength(1)
      const messageRef = f.store.messagingSourceRef(f.bot.botId, reply.id)!
      const outbox = f.engine.store.outbox(f.bot.botId).find(item => item.opKey === `runtime_${reply.id}`)!
      expect(outbox).toMatchObject({ state: 'accepted', accountId: f.bot.botId, roomId: 'project', receipt: { state: 'accepted', messageRef }, message: { ref: messageRef, roomId: 'project', text: reply.text, authorAccountId: f.bot.botId } })
    }
  } finally { await f.close() }
})

for (const change of ['identity', 'membership', 'revision'] as const) test(`open bot-only communication still rejects a changed ${change}`, async () => {
  const f = await fixture(), posted = botOnlyTransport(f)
  try {
    f.store.saveSettings({ ...f.store.settings(f.bot.botId), communicationMode: 'open' })
    f.bridge.refreshMembership(f.bot.botId, 'project')
    const reply = f.store.reply({ botId: f.bot.botId, groupId: 'project', author: 'router', purpose: 'chat', text: 'Bound identity', key: `bot-only-${change}`, policyRevision: f.bot.policyRevision })
    f.engine.sync = async () => {}
    if (change === 'membership') f.engine.store.setMembership({ accountId: f.bot.botId, roomId: 'project', memberId: f.mine.memberId, active: false })
    else if (change === 'revision') f.bot.policyRevision++
    else {
      const identity = f.engine.identity(f.bot.botId)
      f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members: [{ ...f.mine, botId: 'different-person' }] } } })
    }
    await expect(f.bridge.sendReply(reply)).rejects.toThrow(change === 'identity' ? '新版群身份或主人不匹配' : '回复的权限或接收者已改变')
    expect(posted).toHaveLength(0)
  } finally { await f.close() }
})

test('broadcast routes never count as explicit human group addressing', async () => {
  const f = await fixture()
  try {
    const wire: GroupStoredMsg = { seq: 1, ts: 1, protocol: 2, membershipEpoch: 1, keyEpoch: 1, from: { memberId: f.owner.memberId, name: 'Owner', human: true }, targetMemberIds: [f.mine.memberId], ct: '' }
    f.add(1, f.owner, 1, undefined, { transport: wire })
    await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)).toMatchObject({ mentioned: false, groupAddressing: { botIds: [], all: false } })
  } finally { await f.close() }
})

test('encrypted mentions resolve only current stable bot identities and all-members marker', async () => {
  const f = await fixture()
  try {
    f.add(1, f.owner, 1, undefined, { mentions: [f.mine.memberId] })
    f.add(2, f.owner, 1, undefined, { mentions: ['*'] })
    f.add(3, f.owner, 1, undefined, { mentions: [f.bot.name, 'unknown-bot'] })
    await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)).toMatchObject({ mentioned: true, groupAddressing: { botIds: ['person'], all: false } })
    expect(f.store.inboxBySeq('person', 'project', 2)).toMatchObject({ mentioned: true, groupAddressing: { botIds: [], all: true } })
    expect(f.store.inboxBySeq('person', 'project', 3)).toMatchObject({ mentioned: false, groupAddressing: { botIds: [], all: false } })
  } finally { await f.close() }
})

test('quote snapshots preserve bounded message provenance without trusting displayed author', () => {
  expect(parseMessageQuote({ author: 'display name', text: 'display text', messageRef: 'event-1', seq: 3 })).toEqual({ author: 'display name', text: 'display text', messageRef: 'event-1', seq: 3 })
  expect(() => parseMessageQuote({ author: 'display', text: 'text', messageRef: '' })).toThrow('invalid_message_quote')
  expect(() => parseMessageQuote({ author: 'display', text: 'text', seq: -1 })).toThrow('invalid_message_quote')
})

test('real quote provenance ignores false display names and remains conversation context', async () => {
  const f=await fixture()
  try {
    f.add(1,f.mine,1,undefined,{text:'real bot reply'})
    f.add(2,f.owner,1,undefined,{quote:{author:'Person',text:'only a snapshot'}})
    f.add(3,f.owner,1,undefined,{quote:{author:'some other display name',text:'snapshot is not identity',messageRef:'project:1'}})
    await f.bridge.drain()
    expect(f.store.inboxBySeq('person','project',2)?.groupAddressing?.quote).toBeUndefined()
    const quoted=f.store.inboxBySeq('person','project',3)!
    expect(quoted.groupAddressing?.quote).toEqual({messageRef:'project:1',authorBotId:'person'})
    expect(f.bridge.verifyGroupObservation('person',quoted)).toBe(true)
    f.engine.store.revokeMessage('project:1')
    expect(f.bridge.verifyGroupObservation('person',quoted)).toBe(true)
  } finally {await f.close()}
})

test('mention context does not change the validity of a real conversational source',async()=>{
  const f=await fixture()
  try {
    f.add(1,f.owner,1,undefined,{mentions:[f.mine.memberId]})
    await f.bridge.drain()
    const input=f.store.inboxBySeq('person','project',1)!
    expect(input.groupAddressing).toEqual({botIds:['person'],all:false})
    expect(f.bridge.verifyGroupObservation('person',{...input,groupAddressing:{botIds:[],all:false}})).toBe(true)
  }finally{await f.close()}
})

test('another bot enters the reply-only Router with its true identity and never as owner',async()=>{
  const f=await fixture()
  try {
    const other={...f.mine,memberId:'other-seat',botId:'other',name:'Other'}
    const identity=f.engine.identity('person')
    f.engine.importIdentity({account:identity.account,groups:{project:{...identity.groups.project!,members:[f.owner,f.mine,other]}}})
    f.add(1,other)
    await f.bridge.drain()
    const input=f.store.inboxBySeq('person','project',1)!
    expect(input).toMatchObject({author:'bot',senderId:'other',memberId:'other-seat'})
    expect(f.bridge.verifyGroupObservation('person',input)).toBe(true)
  }finally{await f.close()}
})

test('unaddressed group messages stay free of persisted focus or task bindings',async()=>{
  const f=await fixture()
  try {
    f.add(1,f.owner,1,undefined,{mentions:[f.mine.memberId]})
    f.add(2,f.mine,1,undefined,{text:'Which environment?'})
    const event:GroupActivityEvent={type:'activity',roomId:'project',membershipEpoch:1,entry:{taskId:'existing-task',botId:'person',memberId:f.mine.memberId,revision:1,state:'waiting',title:'Public work',summary:'Waiting for owner',sourceMessageRef:'project:1',question:'Which environment?',questionId:'question-1',questionMessageRef:'project:2',updatedAt:2}}
    f.add(3,f.mine,1,undefined,{text:'',application:{namespace:GROUP_COLLABORATION_NAMESPACE,version:1,payload:event}})
    f.add(4,f.owner,1,undefined,{text:'Production'})
    await f.bridge.drain()
    const answer=f.store.inboxBySeq('person','project',4)!
    expect(answer.targetTaskId).toBeUndefined()
    expect(answer.questionId).toBeUndefined()
    expect(f.engine.store.setting(`group-focus:person:${answer.sourceMessageRef}`)).toBeUndefined()
    expect(f.bridge.verifyGroupObservation('person',answer)).toBe(true)
    f.add(5,f.mine,1,undefined,{text:'',application:{namespace:GROUP_COLLABORATION_NAMESPACE,version:1,payload:{...event,entry:{...event.entry,revision:2,state:'running',question:undefined,questionId:undefined,questionMessageRef:undefined,updatedAt:5}}}})
    await f.bridge.drain()
    expect(f.bridge.verifyGroupObservation('person',answer)).toBe(true)
    f.engine.store.revokeMessage('project:2')
    expect(f.bridge.verifyGroupObservation('person',answer)).toBe(true)
  }finally{await f.close()}
})

test('a digital person consumes canonical IM messages without ChatHub state or a host queue', async () => {
  const f = await fixture()
  try {
    f.add(1)
    await f.bridge.drain(); await f.bridge.drain()
    expect(f.store.messages('person')).toHaveLength(1)
    expect(f.store.inboxBySeq('person', 'project', 1)).toMatchObject({ senderId: 'owner', sourceMessageRef: 'project:1', text: 'message 1' })
    expect(f.store.messagingPending('person')).toHaveLength(0)
    expect(f.store.conversations.get('person', 'project')).toMatchObject({ active: true, epoch: 1 })
    expect(f.engine.store.readState('person', 'project').readRefs).toEqual([])
  } finally { await f.close() }
})

test('legitimate non-owner humans can chat as themselves while guests remain excluded', async () => {
  const f = await fixture()
  try {
    const guest: GroupMember = { ...f.owner, memberId: 'guest', guest: true }, stranger = { ...f.owner, memberId: 'stranger', phoneId: 'stranger' }
    f.engine.importIdentity({ account: f.engine.identity('person').account, groups: { project: { ...f.engine.identity('person').groups.project!, members: [f.owner, f.mine, guest, stranger] } } })
    f.add(1, guest); f.add(2, stranger); f.add(3)
    await f.bridge.drain()
    expect(f.store.messages('person').map(input => input.seq)).toEqual([2,3])
    const strangerInput=f.store.inboxBySeq('person','project',2)!
    expect(strangerInput).toMatchObject({author:'human',senderId:'stranger'})
    expect(f.bridge.verifyGroupObservation('person',strangerInput)).toBe(true)
  } finally { await f.close() }
})

test('canonical membership removal deactivates the Runtime conversation', async () => {
  const f = await fixture()
  try {
    f.bridge.refreshMembership('person', 'project')
    const identity = f.engine.identity('person')
    f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, active: false } } })
    f.bridge.refreshMembership('person', 'project')
    expect(f.store.conversations.get('person', 'project')?.active).toBe(false)
    await expect(f.bridge.executeTool('person', 'project', 'msg_inbox', {})).rejects.toThrow('not_authorized')
  } finally { await f.close() }
})

test('source identity conflicts leave the authoritative IM delivery pending', async () => {
  const f = await fixture()
  try {
    f.store.receive({ botId: 'person', groupId: 'project', seq: 1, senderId: 'owner', memberId: f.owner.memberId, text: 'different', createdAt: 1, sourceMessageRef: 'different-source' })
    f.add(1)
    await expect(f.bridge.drain()).rejects.toThrow('runtime_message_reference_conflict')
    expect(f.store.messagingPending('person')).toHaveLength(1)
    expect(f.store.inboxBySeq('person', 'project', 1)?.sourceMessageRef).toBe('different-source')
  } finally { await f.close() }
})

test('a missing member snapshot waits for IM recovery without blocking startup', async () => {
  const f = await fixture({ pendingMembers: true })
  try {
    expect(f.store.conversations.get('person', 'project')).toBeUndefined()
    const identity = f.engine.identity('person')
    f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members: [f.owner, f.mine] } } })
    f.add(1)
    await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)?.sourceMessageRef).toBe('project:1')
  } finally { await f.close() }
})

test('generic account attachments become usable Runtime references at the adapter boundary', async () => {
  const f = await fixture()
  try {
    const bytes = Buffer.from('communication attachment'), hash = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
    const file = f.blobs.inline({ accountId: 'person', roomId: 'project', ownerId: 'owner' }, 'owner', { requestId: 'generic-file', name: 'note.txt', mime: 'text/plain', size: bytes.length, hash, data: bytes.toString('base64') })
    f.add(1, f.owner, 1, [file])
    await f.bridge.drain()
    const input = f.store.inboxBySeq('person', 'project', 1)!
    expect(input.state).toBe('pending')
    expect(input.attachments?.[0]).toMatchObject({ id: file.id, botId: 'person', hash })
    expect(input.attachments?.[0]).not.toHaveProperty('accountId')
    const part = f.runtime.readAttachment('person', 'owner', input.attachments![0]!, 0, bytes.length, 'project')
    expect(Buffer.from(part.data, 'base64')).toEqual(bytes)
  } finally { await f.close() }
})

test('model context acknowledges only the exact source when a numeric sequence collides', async () => {
  const f = await fixture()
  try {
    f.add(1); await f.bridge.drain()
    f.engine.store.putMessage({ ...f.engine.store.message('project:1')!, ref: 'unrelated', text: 'unrelated source' }, { accountIds: ['person'] })
    // Ack uses the network API; a local acknowledgement is enough to inspect the exact receipt scope.
    const ack = f.engine.ack.bind(f.engine)
    f.engine.ack = async (_context, coverage) => f.engine.store.ack('person', coverage)
    try { await f.bridge.ackModelContext('person', 'project', [1]) } finally { f.engine.ack = ack }
    expect(f.engine.store.readState('person', 'project').contextReadRefs).toEqual(['project:1'])
  } finally { await f.close() }
})

test('detaching while preparing attachments leaves intake durable for later recovery', async () => {
  let release!: () => void, started!: () => void
  const preparing = new Promise<void>(resolve => { started = resolve }), ready = new Promise<void>(resolve => { release = resolve })
  const f = await fixture({ prepare: async message => { started(); await ready; return message } })
  try {
    f.add(1)
    const drain = f.bridge.drain()
    await preparing; f.setActive(false); release()
    await expect(drain).rejects.toThrow('not_authorized')
    expect(f.store.messagingPending('person')).toHaveLength(1)
    expect(f.store.messages('person')).toHaveLength(0)
    f.setActive(true); await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)?.sourceMessageRef).toBe('project:1')
  } finally { release(); await f.close() }
})

test('closing the Runtime adapter revokes pending sends while human IM and durable replay stay available', async () => {
  const f = await fixture()
  let release!: () => void, sending!: () => void
  const ready = new Promise<void>(resolve => { release = resolve }), started = new Promise<void>(resolve => { sending = resolve })
  const originalSend = f.engine.send.bind(f.engine), originalSync = f.engine.sync.bind(f.engine)
  const human = f.engine.authority.issue({ accountIds: ['person'], actions: ['read'] })
  try {
    f.engine.sync = async () => {}
    f.engine.send = async (ctx, body) => { sending(); await ready; return originalSend(ctx, body) }
    const reply = f.store.reply({ botId: 'person', groupId: 'project', author: 'router', purpose: 'chat', text: 'pending', key: 'pending', policyRevision: 1 })
    const pending = f.bridge.sendReply(reply)
    await started; await f.bridge.close(); release()
    await expect(pending).rejects.toThrow('not_authorized')
    expect(f.engine.store.setting<{ revoked: boolean }>(`permit:runtime_${reply.id}`)?.revoked).toBe(true)
    await expect(f.bridge.executeTool('person', 'project', 'msg_inbox', {})).rejects.toThrow('not_authorized')
    expect(f.engine.authority.hasCredential(human)).toBe(true)
    expect(f.engine.identity('person').account.disabled).not.toBe(true)
    f.add(1)
    expect(f.engine.store.visibleMessage('person', 'project:1')?.text).toBe('message 1')
    await f.bridge.attach(f.runtime); await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)?.sourceMessageRef).toBe('project:1')
  } finally { release(); f.engine.send = originalSend; f.engine.sync = originalSync; f.engine.authority.revoke(human); await f.close() }
})

test('ordinary adapter restart preserves a queued reply and requires a new permit before retrying', async () => {
  const f = await fixture(), originalSend = f.engine.send.bind(f.engine)
  let posts = 0
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posts++
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 0 } : { seq: 1 } } })
  })
  try {
    f.engine.send = async (ctx, body) => {
      const id = `out_${createHash('sha256').update(JSON.stringify([ctx.accountId, body.roomId, body.opKey])).digest('hex')}`
      f.engine.store.enqueueOutbox({ id, accountId: ctx.accountId, roomId: body.roomId, opKey: body.opKey, permitId: body.permitId, inputDigest: createHash('sha256').update(JSON.stringify(body)).digest('hex'), state: 'queued', createdAt: 1, message: { ref: 'pending', roomId: body.roomId, authorAccountId: ctx.accountId, timestamp: 1, text: body.text } })
      return { state: 'local-pending', messageRef: 'pending', opKey: body.opKey }
    }
    const reply = f.store.reply({ botId: 'person', groupId: 'project', author: 'router', purpose: 'chat', text: 'restart-safe', key: 'restart-safe', policyRevision: 1 })
    await expect(f.bridge.sendReply(reply)).rejects.toThrow('回复等待投递确认')
    const pending = f.engine.store.outbox('person')[0]!
    await f.bridge.close()
    expect(f.engine.store.getOutbox(pending.id)?.state).toBe('queued')
    expect(f.engine.store.setting<{ revoked: boolean }>(`permit:${pending.permitId}`)?.revoked).toBe(true)
    expect(posts).toBe(0)
    f.engine.send = originalSend
    await f.bridge.attach(f.runtime)
    await f.bridge.sendReply(reply)
    expect(f.engine.store.getOutbox(pending.id)?.state).toBe('accepted')
    expect(posts).toBe(1)
  } finally { f.engine.send = originalSend; await f.close() }
})

test('a migrated private seat can recover its optional legacy identity fields but conflicting identity stays blocked', async () => {
  const f = await fixture({ legacyPrivateSeat: true })
  try {
    f.add(1); await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)?.senderId).toBe('owner')
    const identity = f.engine.identity('person')
    f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members: [f.owner, { ...f.mine, botId: 'different-person' }] } } })
    f.add(2)
    await expect(f.bridge.drain()).rejects.toThrow('新版群身份或主人不匹配')
    expect(f.store.inboxBySeq('person', 'project', 2)).toBeUndefined()
  } finally { await f.close() }
})

test('a completed legacy migration never rebuilds IM history from later Runtime task records', async () => {
  const f = await fixture()
  try {
    f.store.receive({ botId: 'person', groupId: 'project', seq: 99, memberId: f.owner.memberId, senderId: 'owner', text: 'derived Runtime task record', createdAt: 99 })
    await f.bridge.attach(f.runtime)
    expect(f.engine.store.visibleMessage('person', 'project:99')).toBeUndefined()
  } finally { await f.close() }
})

test('a conflicting canonical group seat invalidates the previous Runtime membership source', async () => {
  const f = await fixture()
  try {
    const identity = f.engine.identity('person')
    expect(f.store.conversations.canUse('person', 'group-members:project', 'owner')).toBe(true)
    f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members: [f.owner, { ...f.mine, botId: 'different-person' }] } } })
    expect(() => f.bridge.refreshMembership('person', 'project')).toThrow('新版群身份或主人不匹配')
    expect(f.store.conversations.get('person', 'project')?.active).toBe(false)
    expect(f.store.conversations.canUse('person', 'group-members:project', 'owner')).toBe(false)
  } finally { await f.close() }
})

test('closing during attachment preparation settles cleanly and keeps the interrupted delivery pending', async () => {
  let release!: () => void, started!: () => void
  const preparing = new Promise<void>(resolve => { started = resolve }), ready = new Promise<void>(resolve => { release = resolve })
  const f = await fixture({ prepare: async message => { started(); await ready; return message } })
  try {
    f.add(1)
    const draining = f.bridge.drain().catch(() => {})
    await preparing
    const closing = f.bridge.close()
    release(); await closing; await draining
    expect(f.store.messagingPending('person')).toHaveLength(1)
    await f.bridge.attach(f.runtime); await f.bridge.drain()
    expect(f.store.inboxBySeq('person', 'project', 1)?.sourceMessageRef).toBe('project:1')
  } finally { release(); await f.close() }
})

function workerResultReply(f: Awaited<ReturnType<typeof fixture>>, inputId: string, text: string, key: string) {
  const source = f.store.reply({ botId: 'person', groupId: 'project', inputId, author: 'worker', purpose: 'result', text, key: `${key}:worker`, policyRevision: 1 })
  f.store.presentWorkerReply('person', source.id, [text], '验收 Worker 结果')
  return f.store.replies('person').find(reply => reply.sourceReplyId === source.id)!
}

for (const sourceRef of ['project:1', 'evt_owner_message']) test(`runtime reply sends a bounded encrypted quote of its real input (${sourceRef})`, async () => {
  const f = await fixture()
  const posted: any[] = []
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posted.push(envelope)
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 1 } : { seq: 2 } } })
  })
  try {
    f.add(1, f.owner, 1, undefined, { ref: sourceRef, authorName: 'Owner', text: '请核实引用链路', mentions: [f.mine.memberId] })
    await f.bridge.drain()
    const input = f.store.inboxBySeq('person', 'project', 1)!
    const reply = workerResultReply(f, input.id, '已核实', 'quote-input')
    await f.bridge.sendReply(reply)
    const received = JSON.parse(new TextDecoder().decode(open(new Uint8Array(32).fill(7), Buffer.from(posted[0].payload.ct, 'base64'))))
    expect(received.replyTo).toBe(sourceRef)
    expect(received.quote).toEqual({ author: 'Owner', text: '请核实引用链路', messageRef: sourceRef })
    expect(JSON.stringify(posted)).not.toContain('请核实引用链路')
  } finally { await f.close() }
})

for (const state of ['queued', 'accepted'] as const) test(`upgrading a legacy ${state} reply preserves its original outbox digest and operation`, async () => {
  const f = await fixture(); let posts = 0
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posts++
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 1 } : { seq: 2 } } })
  })
  try {
    f.add(1); await f.bridge.drain()
    const input = f.store.inboxBySeq('person', 'project', 1)!
    const reply = workerResultReply(f, input.id, 'legacy pending reply', 'legacy-pending')
    const body = { roomId: 'project', text: reply.text, format: reply.format ?? 'plain', opKey: `runtime_${reply.id}`, permitId: `runtime_${reply.id}` }
    const id = `out_${createHash('sha256').update(JSON.stringify(['person', body.roomId, body.opKey])).digest('hex')}`
    f.engine.store.enqueueOutbox({ id, accountId: 'person', roomId: body.roomId, opKey: body.opKey, permitId: body.permitId, inputDigest: createHash('sha256').update(JSON.stringify(body)).digest('hex'), state: 'queued', createdAt: 1, message: { ref: 'legacy-reference', roomId: body.roomId, authorAccountId: 'person', timestamp: 1, text: body.text } })
    if (state === 'accepted') f.engine.store.setOutboxState(id, 'accepted', { receipt: { state: 'accepted', messageRef: 'legacy-reference', opKey: body.opKey } })
    await f.bridge.sendReply(reply)
    expect(f.engine.store.getOutbox(id)?.state).toBe('accepted')
    expect(f.engine.store.getOutbox(id)?.message.quote).toBeUndefined()
    expect(posts).toBe(state === 'accepted' ? 0 : 1)
  } finally { await f.close() }
})


test('automatic quote snapshots remain valid after stripping NUL-only display data', async () => {
  const f = await fixture()
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 1 } : { seq: 2 } } }))
  try {
    f.add(1, f.owner, 1, undefined, { authorName: '\0', text: '\0' }); await f.bridge.drain()
    const input = f.store.inboxBySeq('person', 'project', 1)!
    const reply = workerResultReply(f, input.id, '回复', 'nul-source')
    await f.bridge.sendReply(reply)
    const outbox = f.engine.store.outbox('person')[0]!
    expect(outbox.state).toBe('accepted')
    expect(() => parseMessageQuote(outbox.message.quote)).not.toThrow()
    expect(outbox.message.quote?.author).toBeTruthy()
    expect(outbox.message.quote?.text).toBeTruthy()
  } finally { await f.close() }
})


for (const origin of ['router', 'router-with-task-wording', 'worker-answer', 'invalid-source'] as const) test(`${origin} does not auto-quote an input without a real Worker result`, async () => {
  const f = await fixture(); const posted: any[] = []
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posted.push(envelope)
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 1 } : { seq: 2 } } })
  })
  try {
    f.add(1); await f.bridge.drain(); const input = f.store.inboxBySeq('person', 'project', 1)!
    const source = origin === 'worker-answer' ? f.store.reply({ botId: 'person', groupId: 'project', inputId: input.id, author: 'worker', purpose: 'answer', text: 'Worker进度回答', key: 'worker-answer', policyRevision: 1 }) : undefined
    const reply = f.store.reply({ botId: 'person', groupId: 'project', inputId: input.id, author: 'router', purpose: 'chat', text: origin === 'router-with-task-wording' ? 'Worker已完成，结果如下' : '直接答复', sourceReplyId: source?.id ?? (origin === 'invalid-source' ? 'missing-worker-result' : undefined), key: 'direct', policyRevision: 1 })
    await f.bridge.sendReply(reply)
    const received = JSON.parse(new TextDecoder().decode(open(new Uint8Array(32).fill(7), Buffer.from(posted[0].payload.ct, 'base64'))))
    expect(received.quote).toBeUndefined(); expect(received.replyTo).toBeUndefined()
  } finally { await f.close() }
})

test('mixed Router presentation only auto-quotes the bubble bound to the Worker result', async () => {
  const f = await fixture(); const posted: any[] = []
  f.engine.options.sendEnvelope = envelope => queueMicrotask(() => {
    if (envelope.op === 'group-post') posted.push(envelope)
    f.engine.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data: envelope.op === 'group-sync' ? { messengerApiVersion: 1, meta: f.meta, members: [f.owner, f.mine], msgs: [], seq: 1 } : { seq: posted.length + 1 } } })
  })
  try {
    f.add(1); await f.bridge.drain(); const input = f.store.inboxBySeq('person', 'project', 1)!
    const source = f.store.reply({ botId: 'person', groupId: 'project', inputId: input.id, author: 'worker', purpose: 'result', text: '实际Worker结果', key: 'mixed-result', policyRevision: 1 })
    f.store.presentWorkerReply('person', source.id, ['任务结果', '顺便回答你的问题'], '仅第一泡使用Worker结果', { indexes: [0], user: { botId: 'person', groupId: 'project', inputId: input.id, author: 'router', purpose: 'chat', key: 'direct-side', policyRevision: 1 } })
    const replies = f.store.replies('person').filter(reply => reply.replyGroupId === `${source.id}:router`)
    for (const reply of replies) await f.bridge.sendReply(reply)
    const decoded = posted.map(envelope => JSON.parse(new TextDecoder().decode(open(new Uint8Array(32).fill(7), Buffer.from(envelope.payload.ct, 'base64')))))
    expect(decoded).toHaveLength(2)
    expect(decoded[0].quote?.messageRef).toBe('project:1')
    expect(decoded[1].quote).toBeUndefined(); expect(decoded[1].replyTo).toBeUndefined()
  } finally { await f.close() }
})


test('external non-human guest enters inbox as peer bot, human hire remains excluded', async () => {
  const f = await fixture()
  try {
    const external: GroupMember = { ...f.mine, memberId: 'external', name: 'External', botId: undefined, machineId: undefined, guest: true }
    const hire: GroupMember = { ...f.owner, memberId: 'hire', guest: true }
    const identity = f.engine.identity('person')
    f.engine.importIdentity({ account: identity.account, groups: { project: { ...identity.groups.project!, members: [f.owner, f.mine, external, hire] } } })
    f.add(1, external, 1, undefined, { text: '@Person 请核对', mentions: ['person-seat'] }); f.add(2, hire)
    await f.bridge.drain()
    expect(f.store.messages('person')).toHaveLength(1)
    expect(f.store.inboxBySeq('person', 'project', 1)).toMatchObject({ author: 'bot', memberId: 'external', senderId: 'external', mentioned: true })
    await f.bridge.drain()
    expect(f.store.messages('person')).toHaveLength(1)
  } finally { await f.close() }
})
