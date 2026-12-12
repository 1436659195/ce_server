import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '../src/shared/crypto'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { RuntimeMessagingOperations } from '../src/cli/bot-runtime/messaging-operations'

const cleanups: Array<() => void> = []
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'runtime-im-ops-')), keys = generateKeyPair()
  let engine!: MessengerEngine, detached = false, held: (() => void) | undefined
  const members = [{ memberId: 'me', name: 'Assistant', botId: 'a', machineId: 'host', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }, { memberId: 'human', name: 'Owner', human: true, phoneId: 'owner', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }]
  engine = new MessengerEngine({ directory: root, cid: 'host', privateKey: keys.privateKey, publicKey: keys.publicKey, sendEnvelope: env => {
    const respond = () => engine.onEnvelope({ op: 'group-result', payload: { reqId: env.reqId!, ok: true, data: { members, msgs: [], seq: 0, messengerApiVersion: 1 } } })
    if (held) { const capture = held; held = respond; capture() } else queueMicrotask(respond)
  } })
  const runtime = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  engine.importIdentity({ account: { id: 'a', ownerId: 'owner', name: 'Assistant', createdAt: 1 }, groups: Object.fromEntries(['dm', 'group'].map(id => [id, { memberId: 'me', groupName: id, active: true, messengerApiVersion: 1, members }])) })
  for (const id of ['dm', 'group']) {
    engine.setKey(id, new Uint8Array(32).fill(7))
    runtime.conversations.save({ id, botId: 'a', kind: id === 'dm' ? 'dm' : 'group', ownerPhoneId: 'owner', name: id, active: true, epoch: 1, revision: 1, fromSeq: 0, roles: [], recipientIds: ['me', 'human'] })
  }
  const bot = { botId: 'a', ownerPhoneId: 'owner', groupId: 'dm', policyRevision: 1 }
  const operations = new RuntimeMessagingOperations({ engine, runtime, getBot: () => bot, enabled: () => !detached })
  cleanups.push(() => { engine.close(); runtime.close(); rmSync(root, { recursive: true, force: true }) })
  return { engine, runtime, operations, detach() { detached = true; engine.store.saveSetting('executor-detached:a', true); engine.authority.revokeExecutor('a') },
    holdSync() { let entered!: () => void; const waiting = new Promise<void>(resolve => { entered = resolve }); held = entered; return { waiting, release() { const respond = held; held = undefined; respond?.() } } },
    message(ref: string, text: string, roomId = 'group') { engine.store.putMessage({ ref, roomId, timestamp: Number(ref.split(':').at(-1)) || 1, authorAccountId: 'owner', text }, { accountIds: ['a'] }) },
    call(tool: string, args: Record<string, unknown> = {}, output = 'dm') { return operations.execute('a', output, tool, args) as Promise<any> },
  }
}

test('the package exposes unread/history using bound identity and only acknowledges disclosed references', async () => {
  const f = fixture(); f.message('group:1', 'visible hello'); f.message('group:2', 'hidden old source')
  const input = f.runtime.receive({ botId: 'a', groupId: 'group', seq: 2, senderId: 'owner', memberId: 'human', text: 'hidden old source', createdAt: 2, sourceMessageRef: 'group:2' })
  f.runtime.conversations.source({ id: input.id, botId: 'a', version: 1, valid: false, audiences: ['owner'], dependencies: [] })
  const inbox = await f.call('msg_inbox', { unread: true })
  expect(inbox.items.find((room: any) => room.roomId === 'group').unread).toBe(2)
  expect(JSON.stringify(inbox)).not.toContain('visible hello')
  const page = await f.call('msg_read', { conversationId: 'group', limit: 10 })
  expect(page.items.map((item: any) => item.messageRef)).toEqual(['group:1'])
  expect(page.items[0].id).toBeDefined(); expect(page.coverageToken).toBeDefined()
  expect(JSON.stringify(page)).not.toContain('hidden old source')
  await expect(f.call('msg_ack', { conversationId: 'group', coverageToken: page.coverageToken, messageRefs: ['group:2'] })).rejects.toThrow('invalid_coverage')
  expect((await f.call('msg_ack', { conversationId: 'group', coverageToken: page.coverageToken })).messageRefs).toEqual(['group:1'])
  expect(f.engine.store.readState('a', 'group').readRefs).toEqual(['group:1'])
})

test('group navigation and events cannot reveal another conversation or raw control data', async () => {
  const f = fixture(); f.message('dm:1', 'PRIVATE SECRET', 'dm'); f.message('group:1', 'public')
  f.runtime.saveSettings({ ...f.runtime.settings('a'), communicationMode: 'scoped' } as any)
  f.engine.store.appendEvent('a', 'connection', 'group', undefined, { token: 'SECRET TOKEN', key: 'SECRET KEY' })
  expect((await f.call('msg_rooms', {}, 'group')).items.map((room: any) => room.roomId)).toEqual(['group'])
  await expect(f.call('msg_read', { conversationId: 'dm' }, 'group')).rejects.toThrow('not_authorized')
  await expect(f.call('msg_inbox', { accountId: 'someone' })).rejects.toThrow('identity_is_host_bound')
  const events = await f.call('msg_watch', { limit: 20 }, 'group')
  expect(JSON.stringify(events)).not.toContain('PRIVATE SECRET'); expect(JSON.stringify(events)).not.toContain('SECRET TOKEN'); expect(JSON.stringify(events)).not.toContain('SECRET KEY')
  expect(events.items.every((event: any) => event.roomId === 'group')).toBe(true)
})

test('open by default lets a group discover joined rooms, read another room and acknowledge only that coverage', async () => {
  const f = fixture(); f.message('dm:1', 'owner-only reply', 'dm')
  f.runtime.conversations.source({ id: 'dm:1', botId: 'a', version: 1, valid: true, audiences: ['owner'], dependencies: [] })
  expect((await f.call('msg_rooms', {}, 'group')).items.map((room: any) => room.roomId).sort()).toEqual(['dm', 'group'])
  const page = await f.call('msg_read', { conversationId: 'dm' }, 'group')
  expect(page.items.map((item: any) => item.text)).toEqual(['owner-only reply'])
  await expect(f.call('msg_ack', { conversationId: 'group', coverageToken: page.coverageToken, messageRefs: ['dm:1'] }, 'group')).rejects.toThrow('invalid_coverage')
  await f.call('msg_ack', { conversationId: 'dm', coverageToken: page.coverageToken, messageRefs: ['dm:1'] }, 'group')
  expect(f.engine.store.readState('a', 'dm').readRefs).toEqual(['dm:1'])
  f.engine.store.revokeMessage('dm:1', Date.now())
  expect((await f.call('msg_read', { conversationId: 'dm' }, 'group')).items).toHaveLength(0)
  await expect(f.call('msg_read', { conversationId: 'dm', accountId: 'someone' }, 'group')).rejects.toThrow('identity_is_host_bound')
  f.runtime.saveSettings({ ...f.runtime.settings('a'), communicationMode: 'scoped' } as any)
  await expect(f.call('msg_read', { conversationId: 'dm' }, 'group')).rejects.toThrow('not_authorized')
})

test('open navigation and event pages exclude stale bindings after actual membership ends', async () => {
  const f = fixture(); f.message('group:1', 'left room')
  f.engine.store.setMembership({ accountId: 'a', roomId: 'group', memberId: 'me', active: false })
  expect((await f.call('msg_rooms')).items.map((room: any) => room.roomId)).not.toContain('group')
  expect((await f.call('msg_watch', { limit: 20 })).items.some((event: any) => event.roomId === 'group')).toBe(false)
  await expect(f.call('msg_read', { conversationId: 'group' })).rejects.toThrow('not_authorized')
})

test('msg_read resolves a real Relay sequence without consuming a polluted numeric Runtime alias',async()=>{
 const f=fixture(),roomId='group',ref='actual-relay-message',oldRef='old-migrated-reply'
 f.engine.store.putMessage({ref:oldRef,roomId,timestamp:1,authorAccountId:'a',text:'old reply'},{accountIds:['a']})
 f.engine.store.putMessage({ref,roomId,seq:38,timestamp:2,authorAccountId:'owner',text:'actual Relay sequence 38'},{accountIds:['a'],aliases:[{sourceSystem:'relay',accountId:'a',roomId,legacyId:`${roomId}:38`}]})
 f.runtime.saveMessagingSourceRef('a',`${roomId}:38`,oldRef)
 const read=await f.call('msg_read',{conversationId:roomId,messageId:`${roomId}:38`})
 expect(read.items.map((item:any)=>item.messageRef)).toEqual([ref])
 expect(f.runtime.messagingSourceRef('a',`${roomId}:38`)).toBe(oldRef)
})

test('numeric reads reject distinct proven Relay and signed-local candidates and accept an exact reference',async()=>{
 const f=fixture(),roomId='group',signedRef='evt_signed_message'
 f.engine.store.putMessage({ref:signedRef,roomId,timestamp:1,authorAccountId:'owner',text:'signed content',signedEventDigest:'verified-signed-digest',transport:{version:1,eventId:signedRef,roomId}},{accountIds:['a']})
 const seq=f.runtime.runtimeSequenceForMessage('a',roomId,signedRef)
 const relayRef=`${roomId}:${seq}`
 f.engine.store.putMessage({ref:relayRef,roomId,seq,timestamp:2,authorAccountId:'owner',text:'legacy content'},{accountIds:['a'],aliases:[{sourceSystem:'relay',accountId:'a',roomId,legacyId:`${roomId}:${seq}`}]})
 await expect(f.call('msg_read',{conversationId:roomId,messageId:`${roomId}:${seq}`})).rejects.toThrow('ambiguous_message_reference')
 expect((await f.call('msg_read',{conversationId:roomId,messageRef:relayRef})).items[0].messageRef).toBe(relayRef)
 expect((await f.call('msg_read',{conversationId:roomId,messageRef:signedRef})).items[0].messageRef).toBe(signedRef)
})

test('a paused read loses executor access before returning and its old coverage cannot survive unbinding', async () => {
  const f = fixture(); f.message('group:1', 'hello')
  const page = await f.call('msg_read', { conversationId: 'group' })
  const held = f.holdSync(), pending = f.call('msg_read', { conversationId: 'group' })
  await held.waiting; f.detach(); held.release()
  await expect(pending).rejects.toThrow('not_authorized')
  await expect(f.call('msg_ack', { conversationId: 'group', coverageToken: page.coverageToken })).rejects.toThrow('not_authorized')
  expect(f.engine.store.visibleMessage('a', 'group:1')?.text).toBe('hello')
})

test('switching to scoped mode invalidates an in-flight cross-room read before disclosure', async () => {
  const f = fixture(); f.message('dm:1', 'pending private reply', 'dm')
  const held = f.holdSync(), pending = f.call('msg_read', { conversationId: 'dm' }, 'group')
  await held.waiting
  f.runtime.saveSettings({ ...f.runtime.settings('a'), communicationMode: 'scoped' } as any)
  held.release()
  await expect(pending).rejects.toThrow('not_authorized')
})

test('history pages stay inside the model budget even with long attachment metadata and retain continuation', async () => {
  const f = fixture()
  for (let i = 1; i <= 3; i++) f.engine.store.putMessage({ ref: `large:${i}`, roomId: 'group', timestamp: i, authorAccountId: 'owner', text: 'long text '.repeat(1000), attachments: Array.from({ length: 4 }, (_, n) => ({ id: `upload-${n}`, kind: 'upload' as const, botId: 'a', name: 'file'.repeat(50), mime: 'application/pdf', size: 32, hash: 'h'.repeat(64) })) }, { accountIds: ['a'] })
  const first = await f.call('msg_read', { conversationId: 'group', maxChars: 2000, limit: 3 })
  expect(JSON.stringify(first).length).toBeLessThanOrEqual(2000)
  expect(first.items[0].text.length).toBeGreaterThan(0)
  expect(first.cursor).toBeDefined()
  const next = await f.call('msg_read', { conversationId: 'group', maxChars: 2000, limit: 3, cursor: first.cursor })
  expect(next.items[0].messageRef).not.toBe(first.items[0].messageRef)
})

test('an owner reading a current group message does not make its original group lose access', async () => {
  const f = fixture()
  f.engine.store.putMessage({ ref: 'group:public', roomId: 'group', timestamp: 1, authorAccountId: 'colleague', text: 'shared group text', transport: { membershipEpoch: 1 } }, { accountIds: ['a'] })
  expect((await f.call('msg_read', { conversationId: 'group' })).items).toHaveLength(1)
  const group = await f.call('msg_read', {}, 'group')
  expect(group.items.map((item: any) => item.messageRef)).toEqual(['group:public'])
})
