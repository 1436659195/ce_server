import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessengerStore } from '../src/cli/messaging/store'
import type { MessagingMessage } from '../src/shared/messaging'
const roots: string[] = []
const stores: MessengerStore[] = []
afterEach(() => { for (const s of stores.splice(0)) s.close(); for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'messenger-store-')); roots.push(root)
  const store = new MessengerStore({ path: join(root, 'messaging.sqlite') }); stores.push(store)
  for (const id of ['a', 'b']) store.upsertAccount({ id, name: id, createdAt: 1 })
  store.upsertRoom({ id: 'r', name: 'room' })
  return { root, store }
}
function msg(seq: number, text = `body-${seq}`): MessagingMessage { return { ref: `m${seq}`, roomId: 'r', seq, timestamp: seq, authorAccountId: 'sender', text } }
describe('encrypted message facts', () => {
  test('visibility, search and sparse acknowledgments do not implicitly read messages', () => {
    const { store } = fixture()
    for (let seq = 1; seq <= 5; seq++) store.putMessage(msg(seq), { accountIds: ['a'] })
    expect(store.read('b', 'r').items).toEqual([])
    expect(store.search('b', { query: 'body' }).items).toEqual([])
    const page = store.read('a', 'r', { limit: 2 })
    expect(page.items.map(m => m.ref)).toEqual(['m1', 'm2'])
    store.search('a', { query: 'body' })
    expect(store.inbox('a').items[0].unread).toBe(5)
    store.ack('a', { roomId: 'r', coverageToken: page.coverageToken, messageRefs: ['m2'] })
    expect(store.inbox('a').items[0].unread).toBe(4)
    expect(store.readState('a', 'r').readRefs).toEqual(['m2'])
    expect(() => store.ack('b', { roomId: 'r', coverageToken: page.coverageToken })).toThrow('invalid_coverage')
  })
  test('pagination remains stable when late events arrive and cursors are scoped', () => {
    const { store } = fixture()
    for (let seq = 2; seq <= 4; seq++) store.putMessage(msg(seq), { accountIds: ['a'] })
    const page = store.read('a', 'r', { limit: 2 })
    store.putMessage(msg(1), { accountIds: ['a'] })
    expect(store.read('a', 'r', { limit: 2, cursor: page.cursor }).items.map(m => m.ref)).toEqual(['m4'])
    expect(() => store.read('b', 'r', { cursor: page.cursor })).toThrow('invalid_cursor')
    expect(store.inbox('a').items[0].unread).toBe(4)
  })
  test('membership windows, revocation and durable restart preserve isolation', () => {
    const { root, store } = fixture()
    store.setMembership({ accountId: 'a', roomId: 'r', memberId: 'ma', fromSeq: 2, toSeq: 3 })
    for (let seq = 1; seq <= 4; seq++) store.putMessage(msg(seq, 'needle-secret'), { accountIds: ['a'] })
    expect(store.read('a', 'r').items.map(m => m.ref)).toEqual(['m2', 'm3'])
    store.revokeMessage('m2', 100)
    expect(store.search('a', { query: 'needle-secret' }).items.map(m => m.ref)).toEqual(['m3'])
    store.close()
    const reopened = new MessengerStore({ path: join(root, 'messaging.sqlite') }); stores.push(reopened)
    expect(reopened.read('a', 'r').items.find(m => m.ref === 'm2')?.text).toBe('')
    reopened.close()
    expect(readFileSync(join(root, 'messaging.sqlite')).includes(Buffer.from('needle-secret'))).toBe(false)
  })
  test('message and replay event commit together and idempotent retries do not duplicate', () => {
    const { store } = fixture()
    store.putMessage(msg(1), { accountIds: ['a'] })
    store.putMessage(msg(1), { accountIds: ['a'] })
    expect(store.events('a').items).toHaveLength(1)
    expect(store.read('a', 'r').items).toHaveLength(1)
    expect(() => store.putMessage({ ...msg(1), text: 'changed' }, { accountIds: ['a'] })).toThrow('event_conflict')
    store.putMessage({ ...msg(2), opKey: 'op' }, { accountIds: ['a'] })
    store.enqueueOutbox({ id: 'o', accountId: 'a', roomId: 'r', opKey: 'op', message: msg(2), state: 'queued', createdAt: 1 })
    expect(store.enqueueOutbox({ id: 'other', accountId: 'a', roomId: 'r', opKey: 'op', message: msg(2), state: 'queued', createdAt: 2 }).id).toBe('o')
  })
})

test('revocation from a repeated transport event redacts history and replay payloads', () => {
  const { store } = fixture()
  const original=msg(1,'do-not-replay-after-revoke')
  store.putMessage(original,{accountIds:['a']})
  expect(() => store.putMessage({...original,revokedAt:5},{accountIds:['a']})).not.toThrow()
  expect(store.read('a','r').items[0].text).toBe('')
  expect(JSON.stringify(store.events('a').items)).not.toContain('do-not-replay-after-revoke')
})
test('a decoder upgrade may recover a missing quote only from the same ciphertext and unchanged message facts', () => {
  const { store } = fixture()
  for (const [index, field] of ['ct', 'ciphertext'].entries()) {
    const original = { ...msg(index + 1), transport: { [field]: 'authenticated-same-ciphertext' } }
    const quote = { author: '搭档', text: '旧解析器未保留的引用' }
    store.putMessage(original, { accountIds: ['a'] })
    expect(() => store.putMessage({ ...original, quote, text: 'changed' }, { accountIds: ['a'] })).toThrow('event_conflict')
    expect(() => store.putMessage({ ...original, quote, transport: { [field]: 'different-ciphertext' } }, { accountIds: ['a'] })).toThrow('event_conflict')
    expect(() => store.putMessage({ ...original, quote }, { accountIds: ['a'] })).not.toThrow()
    expect(store.message(original.ref)?.quote).toEqual(quote)
    expect(() => store.putMessage({ ...original, quote: { ...quote, text: 'changed quote' } }, { accountIds: ['a'] })).toThrow('event_conflict')
    store.revokeMessage(original.ref)
    store.putMessage({ ...original, quote }, { accountIds: ['a'] })
    expect(store.message(original.ref)?.quote).toBeUndefined()
  }
  store.putMessage(msg(3), { accountIds: ['a'] })
  expect(() => store.putMessage({ ...msg(3), quote: { author: 'a', text: 'no transport proof' } }, { accountIds: ['a'] })).toThrow('event_conflict')
})
test('expired coverage and invented message refs cannot advance read state', () => {
  const root=mkdtempSync(join(tmpdir(),'messenger-clock-'));roots.push(root)
  let now=100
  const store=new MessengerStore({path:join(root,'db'),now:()=>now});stores.push(store)
  store.upsertAccount({id:'a',name:'a',createdAt:1})
  store.putMessage(msg(1),{accountIds:['a']})
  const page=store.read('a','r')
  expect(()=>store.ack('a',{roomId:'r',coverageToken:page.coverageToken,messageRefs:['not-returned']})).toThrow('invalid_coverage')
  now+=60*60_000+1
  expect(()=>store.ack('a',{roomId:'r',coverageToken:page.coverageToken})).toThrow('invalid_coverage')
  expect(store.inbox('a').items[0].unread).toBe(1)
})
test('equivalent object field order is not an event conflict',()=>{
 const {store}=fixture()
 const original=msg(1)
 store.putMessage(original,{accountIds:['a']})
 expect(()=>store.putMessage({text:original.text,authorAccountId:original.authorAccountId,timestamp:original.timestamp,seq:original.seq,roomId:original.roomId,ref:original.ref},{accountIds:['a']})).not.toThrow()
})
test('read frontier never skips declared synchronization gaps',()=>{
  const {store}=fixture()
  store.upsertRoom({id:'r',name:'room',incomplete:true,gaps:[{from:2,to:2}]})
  for(const seq of [1,3])store.putMessage(msg(seq),{accountIds:['a']})
  const page=store.read('a','r')
  store.ack('a',{roomId:'r',coverageToken:page.coverageToken})
  expect(store.readState('a','r').contiguousSeq).toBe(1)
})
test('trimmed event logs require resynchronization rather than silently missing notifications',()=>{
  const {store}=fixture()
  store.putMessage(msg(1),{accountIds:['a']})
  const cursor=store.events('a').items[0].cursor
  store.pruneEvents('a',cursor)
  expect(()=>store.events('a','0')).toThrow('resync_required')
  expect(store.events('a',cursor).items).toEqual([])
})
