import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'

const roots: string[] = []
const stores: BotRuntimeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
function fixture() {
  const root = mkdtempSync(resolve('.task-unified/fixture-')); roots.push(root)
  const store = new BotRuntimeStore(join(root, 'runtime.sqlite')); stores.push(store)
  return store
}
test('a persistent unified conversation ledger is available on the existing store', () => {
  const store = fixture()
  expect(store).toHaveProperty('conversations')
})
function group(id = 'g1', epoch = 1, fromSeq = 1) {
  return { id, botId: 'a', kind: 'group' as const, ownerPhoneId: 'owner', name: id,
    epoch, revision: epoch, active: true, fromSeq, roles: [
      { botId: 'a', memberId: 'ma', machineId: 'm1', name: '设计师', role: '设计', description: '负责布局', revision: 1 },
      { botId: 'b', memberId: 'mb', machineId: 'm2', name: '测试员', role: '测试', description: '负责验收', revision: 1 },
    ] }
}
test('Top3 is navigation, cold history remains searchable and autonomous messages do not promote it', () => {
  const store = fixture(); expect(store).toHaveProperty('conversations')
  const book = store.conversations
  for (let i = 1; i <= 5; i++) {
    book.save(group(`g${i}`))
    book.message({ id: `m${i}`, botId: 'a', conversationId: `g${i}`, epoch: 1, seq: i,
      senderId: 'owner', author: 'human', text: 'needle', createdAt: i * 100, activity: 'human' })
  }
  book.message({ id: 'auto', botId: 'a', conversationId: 'g1', epoch: 1, seq: 8,
    senderId: 'a', author: 'bot', text: 'hello', createdAt: 9999, activity: 'autonomous' })
  expect(book.list('a', 'owner').items.map(c => c.id)).toEqual(['g5', 'g4', 'g3'])
  expect(book.history('a', 'owner', { conversationId: 'g1', query: 'needle' }).messages.map(m => m.id)).toEqual(['m1'])
  expect(() => book.list('a', 'stranger')).toThrow()
})
test('cursor snapshots are stable during new activity and cannot outlive revocation', () => {
  const store = fixture(); expect(store).toHaveProperty('conversations')
  const book = store.conversations
  for (let i = 1; i <= 4; i++) book.save(group(`g${i}`))
  const first = book.list('a', 'owner', { limit: 2 })
  book.message({ id: 'new', botId: 'a', conversationId: 'g4', seq: 1, epoch: 1, senderId: 'owner', author: 'human', text: 'new', createdAt: 500, activity: 'human' })
  const second = book.list('a', 'owner', { limit: 2, cursor: first.nextCursor })
  expect(new Set([...first.items, ...second.items].map(c => c.id)).size).toBe(4)
  book.save({ ...group('g1', 2), active: false })
  expect(() => book.list('a', 'owner', { limit: 2, cursor: first.nextCursor })).toThrow(/变化|cursor/)
})
test('rejoin does not open absent intervals and edited/deleted messages do not survive in queries', () => {
  const store = fixture(); expect(store).toHaveProperty('conversations')
  const book = store.conversations
  book.save(group())
  book.message({ id: 'old', botId: 'a', conversationId: 'g1', seq: 3, epoch: 1, senderId: 'owner', author: 'human', text: 'old secret', createdAt: 3, activity: 'human' })
  book.save({ ...group('g1', 2), active: false })
  book.save({ ...group('g1', 3, 20), windows: [{ epoch: 1, fromSeq: 1, toSeq: 3 }, { epoch: 3, fromSeq: 20 }] })
  expect(book.history('a', 'owner', { conversationId: 'g1' }).messages.map(m => m.id)).toEqual(['old'])
  expect(() => book.message({ id: 'absent', botId: 'a', conversationId: 'g1', seq: 10, epoch: 2, senderId: 'owner', author: 'human', text: 'absent', createdAt: 10, activity: 'human' })).toThrow()
  book.revokeMessage('a','g1',3)
  expect(book.history('a', 'owner', { conversationId: 'g1' }).messages).toEqual([])
  book.message({ id: 'current', botId: 'a', conversationId: 'g1', seq: 21, epoch: 3, senderId: 'owner', author: 'human', text: 'current', createdAt: 21, activity: 'human' })
  expect(book.history('a', 'owner', { conversationId: 'g1' }).messages.map(m => m.id)).toEqual(['current'])
  book.revokeMessage('a', 'g1', 21)
  expect(book.history('a', 'owner', { conversationId: 'g1' }).messages).toEqual([])
})
test('derived sources inherit every dependency and revoke immediately, while owner knowledge stays unified', () => {
  const store = fixture(); expect(store).toHaveProperty('conversations')
  const book = store.conversations; book.save(group())
  book.source({ id: 'private', botId: 'a', version: 1, audiences: ['owner'], dependencies: [], valid: true })
  book.source({ id: 'public', botId: 'a', version: 1, audiences: ['owner', 'g1@1'], dependencies: [], valid: true })
  book.derive('a', 'summary', [{ id: 'private', version: 1 }, { id: 'public', version: 1 }])
  expect(book.canUse('a', 'summary', 'owner')).toBe(true)
  expect(book.canUse('a', 'summary', 'g1@1')).toBe(false)
  book.source({ id: 'private', botId: 'a', version: 2, audiences: ['owner'], dependencies: [], valid: false })
  expect(book.canUse('a', 'summary', 'owner')).toBe(false)
  expect(book.canUse('b', 'summary', 'owner')).toBe(false)
})
test('history pages preserve unicode continuation, report incomplete sync and do not replay work', () => {
  const store = fixture(); expect(store).toHaveProperty('conversations')
  const book = store.conversations; book.save({ ...group(), incomplete: true })
  book.message({ id: 'long', botId: 'a', conversationId: 'g1', epoch: 1, seq: 1, senderId: 'owner', author: 'human', text: '🐈'.repeat(2000), createdAt: 1, activity: 'human' })
  const page = book.history('a', 'owner', { conversationId: 'g1', maxChars: 1200 })
  expect(page.completeness).toBe('partial')
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(1200)
  expect(page.messages[0].text.length).toBeGreaterThan(0)
  expect(store.tasks('a')).toHaveLength(0)
})
