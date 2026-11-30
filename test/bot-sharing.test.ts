import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { SharingStore, type SharingSource, type SharingTarget } from '../src/cli/bot-runtime/sharing'
import { ConversationStore } from '../src/cli/bot-runtime/conversations'

const databases: Database[] = []
afterEach(() => { for (const database of databases.splice(0)) database.close() })
function fixture() {
  const db = new Database(':memory:'); databases.push(db)
  const conversations = new ConversationStore(db, () => false)
  conversations.save({ id: 'group', botId: 'bot', ownerPhoneId: 'owner', kind: 'group', name: '产品群', active: true, epoch: 4, revision: 1, fromSeq: 0, roles: [] })
  const sources = new Map<string, SharingSource>([['private', { ownerPhoneId: 'owner', version: 2, valid: true, text: '采购秘密100元。可分享的页面要求。其他私事。', attachments: [{ id: 'a', name: 'design.txt', mime: 'text/plain', size: 12, hash: 'hash-a' }, { id: 'secret-file', name: 'private.txt', mime: 'text/plain', size: 20, hash: 'hash-secret' }] }]])
  let target: SharingTarget = { ownerPhoneId: 'owner', epoch: 4, active: true, recipientIds: ['member-a', 'member-b'] }
  conversations.source({ id: 'private', botId: 'bot', version: 2, audiences: ['owner'], dependencies: [], valid: true })
  const store = new SharingStore(db, { source: (botId, id) => botId === 'bot' ? sources.get(id) : undefined, target: (botId, id) => botId === 'bot' && id === 'group' ? target : undefined, publishPolicy: policy => conversations.source(policy) })
  const propose = (patch: Record<string, unknown> = {}) => store.propose({ botId: 'bot', id: 'request', sourceId: 'private', sourceVersion: 2, offset: 9, length: 9, targetId: 'group', targetEpoch: 4, recipientIds: ['member-b', 'member-a'], ...patch })
  const approve = (expectedRevision = 1, actorPhoneId = 'owner') => store.control({ botId: 'bot', id: 'request', actorPhoneId, expectedRevision, action: 'approve' })
  const read = (fragmentId: string, patch: Record<string, unknown> = {}) => store.read('bot', fragmentId, { conversationId: 'group', epoch: 4, recipientIds: ['member-a', 'member-b'], ...patch })
  return { store, sources, conversations, propose, approve, read, setTarget: (value: Partial<SharingTarget>) => { target = { ...target, ...value } } }
}
test('model proposal does not grant reading; only owner approval exposes the exact chosen fragment', () => {
  const f = fixture(), pending = f.propose()
  expect(pending.state).toBe('pending')
  expect(() => f.read(pending.fragmentId)).toThrow()
  expect(() => f.approve(1, 'other')).toThrow()
  const approved = f.approve(), fragment = f.read(approved.fragmentId)
  expect(fragment.text).toBe('可分享的页面要求。')
  expect(fragment.attachments).toEqual([])
  expect(JSON.stringify(fragment)).not.toContain('采购秘密')
  expect(JSON.stringify(fragment)).not.toContain('其他私事')
  expect(JSON.stringify(fragment)).not.toContain('sourceId')
  expect(f.conversations.canUse('bot', 'private', 'group@4')).toBe(false)
  expect(f.conversations.canUse('bot', fragment.id, 'group@4')).toBe(true)
})
test('attachment sharing is explicit and source metadata is immutable', () => {
  const f = fixture(); f.propose({ attachmentIds: ['a'] })
  const approved = f.approve()
  expect(f.read(approved.fragmentId).attachments.map(a => a.id)).toEqual(['a'])
  expect(JSON.stringify(f.read(approved.fragmentId))).not.toContain('secret-file')
  f.sources.get('private')!.attachments![0]!.hash = 'changed-file'
  expect(() => f.read(approved.fragmentId)).toThrow()
})
test('source revoke or version change invalidates an already derived group output in the same database', () => {
  const f = fixture(); f.propose(); const approved = f.approve()
  const fragment = f.read(approved.fragmentId), policy = f.conversations.policy('bot', fragment.id)!
  f.conversations.derive('bot', 'outgoing', [{ id: fragment.id, version: policy.version }])
  expect(f.conversations.canUse('bot', 'outgoing', 'group@4')).toBe(true)
  f.sources.get('private')!.valid = false
  f.conversations.source({ id: 'private', botId: 'bot', version: 3, audiences: ['owner'], dependencies: [], valid: false })
  expect(f.conversations.canUse('bot', 'outgoing', 'group@4')).toBe(false)
  expect(() => f.read(fragment.id)).toThrow()
})
test('current target epoch and exact real recipients are checked at approval and every read', () => {
  const f = fixture(); f.propose(); f.setTarget({ recipientIds: ['member-a', 'member-b', 'new-member'] })
  expect(() => f.approve()).toThrow()
  f.setTarget({ recipientIds: ['member-b', 'member-a'] }); const approved = f.approve()
  expect(() => f.read(approved.fragmentId, { recipientIds: ['member-a'] })).toThrow()
  expect(() => f.read(approved.fragmentId, { epoch: 3 })).toThrow()
  f.setTarget({ active: false })
  expect(() => f.read(approved.fragmentId)).toThrow()
})
test('same request retries are idempotent but cannot replace approved text, scope, or recipient set', () => {
  const f = fixture(); const first = f.propose()
  expect(f.propose()).toEqual(first)
  expect(() => f.propose({ length: 10 })).toThrow()
  const approved = f.approve()
  expect(f.approve()).toEqual(approved)
  f.store.control({ botId: 'bot', id: 'request', actorPhoneId: 'owner', expectedRevision: approved.revision, action: 'revoke' })
  expect(() => f.read(approved.fragmentId)).toThrow()
  expect(f.conversations.canUse('bot', approved.fragmentId, 'group@4')).toBe(false)
  expect(() => f.approve()).toThrow()
})
test('unknown, withdrawn, out-of-bounds, split Unicode, or mismatched-owner sources cannot be proposed', () => {
  const f = fixture()
  for (const patch of [{ sourceId: 'missing' }, { sourceVersion: 1 }, { offset: -1 }, { length: 1000 }, { attachmentIds: ['missing'] }, { recipientIds: ['member-a'] }, { targetEpoch: 3 }]) expect(() => f.propose(patch)).toThrow()
  f.sources.get('private')!.text = '😀公开'; expect(() => f.propose({ offset: 1, length: 2 })).toThrow()
  f.sources.get('private')!.valid = false; expect(() => f.propose()).toThrow()
})

test('selected attachment metadata never copies hidden fields and target revocation invalidates derived output', () => {
  const f = fixture(), attachment = f.sources.get('private')!.attachments![0]!
  ;(attachment as unknown as Record<string, unknown>).privateContext = '秘密采购审批全文'
  f.propose({ attachmentIds: ['a'] }); const approved = f.approve()
  const fragment = f.read(approved.fragmentId)
  expect(JSON.stringify(fragment)).not.toContain('秘密采购')
  expect(JSON.stringify(fragment)).not.toContain('privateContext')
  f.conversations.derive('bot', 'public-summary', [{ id: fragment.id, version: fragment.version }])
  const group = f.conversations.get('bot', 'group')!
  f.conversations.save({ ...group, epoch: 5, revision: 2, active: false })
  expect(f.conversations.canUse('bot', 'public-summary', 'group@4')).toBe(false)
})

import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
const storeCleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of storeCleanups.splice(0)) cleanup() })
test('runtime store connects current source policy, exact target recipients, derived invalidation, and permanent purge', () => {
  const directory = mkdtempSync(resolve('.task-unified/sharing-store-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  storeCleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  store.conversations.save({ id: 'dm', botId: 'b', ownerPhoneId: 'owner', kind: 'dm', name: '私聊', active: true, epoch: 1, revision: 1, fromSeq: 0, roles: [], recipientIds: ['owner-member', 'bot-member'] })
  store.conversations.save({ id: 'g', botId: 'b', ownerPhoneId: 'owner', kind: 'group', name: '群', active: true, epoch: 1, revision: 1, fromSeq: 0, roles: [], recipientIds: ['owner-member', 'bot-member', 'other-member'] })
  const message = store.receive({ botId: 'b', groupId: 'dm', conversationEpoch: 1, seq: 1, senderId: 'owner', memberId: 'owner-member', text: '私密价格。公开页面要求。', createdAt: 1 })
  const input = { botId: 'b', id: 'share-runtime', sourceId: message.id, sourceVersion: 1, offset: 5, length: 7, targetId: 'g', targetEpoch: 1, recipientIds: ['owner-member', 'bot-member', 'other-member'] }
  expect(() => store.sharing.propose(input)).toThrow()
  store.conversations.message({ id: 'dm:1', botId: 'b', conversationId: 'dm', epoch: 1, seq: 1, senderId: 'owner', author: 'human', text: message.text, createdAt: 1, activity: 'human' })
  store.conversations.derive('b', message.id, [{ id: 'dm:1', version: 1 }])
  store.conversations.message({ id: 'other-message', botId: 'b', conversationId: 'g', epoch: 1, seq: 2, senderId: 'other-person', author: 'human', text: '别人的私事不能转授', createdAt: 2, activity: 'human' })
  expect(store.conversations.canUse('b', 'other-message', 'owner')).toBe(true)
  expect(() => store.sharing.propose({ ...input, id: 'share-other', sourceId: 'other-message', sourceVersion: 1, offset: 0, length: 5 })).toThrow()
  const pending = store.sharing.propose(input)
  const approved = store.sharing.control({ botId: 'b', id: pending.id, actorPhoneId: 'owner', expectedRevision: 1, action: 'approve' })
  const fragment = store.sharing.read('b', approved.fragmentId, { conversationId: 'g', epoch: 1, recipientIds: input.recipientIds })
  expect(fragment.text).toBe('公开页面要求。')
  store.conversations.derive('b', 'group-result', [{ id: fragment.id, version: fragment.version }])
  expect(store.conversations.canUse('b', 'group-result', 'g@1')).toBe(true)
  store.conversations.revokeMessage('b', 'dm', 1)
  expect(store.conversations.canUse('b', 'group-result', 'g@1')).toBe(false)
  expect(() => store.sharing.read('b', fragment.id, { conversationId: 'g', epoch: 1, recipientIds: input.recipientIds })).toThrow()
  store.purgeBot('b')
  expect(store.sharing.list('b', 'owner')).toEqual([])
})
test('ChatHub sharing control uses the authenticated owner and never caller-supplied actor identity', async () => {
  const { ChatHub } = await import('../src/cli/chat')
  const directory = mkdtempSync(resolve('.task-unified/sharing-rpc-'))
  storeCleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  const hub = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), statePath: join(directory, 'chat.json'), sendEnvelope: () => {} })
  const calls: unknown[][] = []
  ;(hub as any).runtimeBot = () => ({ botId: 'b', ownerPhoneId: 'owner' })
  ;(hub as any).runtime = { sharingControl: async (...args: unknown[]) => { calls.push(args); return { conversationId: 'g' } } }
  const control = { id: 'share', expectedRevision: 1, action: 'approve' as const }
  expect((await hub.botSharingControl('b', 'other', control, 'g')).ok).toBe(false)
  expect(calls).toHaveLength(0)
  expect((await hub.botSharingControl('b', 'owner', control, 'g')).ok).toBe(true)
  expect(calls).toEqual([['b', 'owner', control, 'g']])
})
