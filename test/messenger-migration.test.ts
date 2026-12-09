import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { MessengerStore } from '../src/cli/messaging/store'
import { MessengerHistoryMigration } from '../src/cli/messaging/migrations'
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
test('migration checkpoint resumes idempotently and aliases are scoped by account and room', () => {
  const root = mkdtempSync(join(tmpdir(), 'messenger-migrate-')); roots.push(root)
  const store = new MessengerStore({ path: join(root, 'messages.sqlite') })
  store.upsertAccount({ id: 'a', name: 'a', createdAt: 1 })
  const migration = new MessengerHistoryMigration(store, 'legacy-a')
  const records = [1, 2].map(n => ({ accountId: 'a', sourceSystem: 'app', legacyId: 'seq_1', message: { ref: `r${n}:1`, roomId: `r${n}`, seq: 1, timestamp: 1, authorAccountId: 'sender', text: `hello${n}` } }))
  migration.importBatch(records.slice(0, 1), 'page-1')
  migration.importBatch(records, 'done')
  migration.importBatch(records, 'done')
  expect(store.resolveAlias({ sourceSystem: 'app', accountId: 'a', roomId: 'r1', legacyId: 'seq_1' })).toBe('r1:1')
  expect(store.resolveAlias({ sourceSystem: 'app', accountId: 'a', roomId: 'r2', legacyId: 'seq_1' })).toBe('r2:1')
  expect(migration.checkpoint()?.cursor).toBe('done')
  expect(store.read('a', 'r1').items).toHaveLength(1)
  store.close()
})
test('Relay proof enriches a legacy record without changing its stable identity or granting other accounts',()=>{
 const root=mkdtempSync(join(tmpdir(),'messenger-reconcile-'));roots.push(root)
 const store=new MessengerStore({path:join(root,'messages.sqlite')})
 for(const id of ['a','b'])store.upsertAccount({id,name:id,createdAt:1})
 const migration=new MessengerHistoryMigration(store,'legacy')
 migration.importBatch([{accountId:'a',sourceSystem:'runtime-inbox',legacyId:'msg_old',message:{ref:'r:1',roomId:'r',seq:1,timestamp:1,authorAccountId:'owner',authorMemberId:'human-member',text:'exact original'},aliases:[{sourceSystem:'relay',accountId:'a',roomId:'r',legacyId:'r:1'}]}])
 const authoritative={ref:'msg_hash',roomId:'r',seq:1,timestamp:2,authorAccountId:'owner',authorMemberId:'human-member',text:'exact original',keyEpoch:2,transport:{opKey:'phone-op'}}
 const result=store.reconcileLegacyMessage('a','r',1,authoritative)
 expect(result.message.ref).toBe('r:1')
 expect(result.message.keyEpoch).toBe(2)
 expect(result.message.transport).toEqual({opKey:'phone-op'})
 expect(store.read('a','r').items).toHaveLength(1)
 expect(store.read('b','r').items).toHaveLength(0)
 expect(()=>store.reconcileLegacyMessage('a','r',1,authoritative)).not.toThrow()
 store.close()
})
test('a conflicting legacy body is retained with an explicit migration gap',()=>{
 const root=mkdtempSync(join(tmpdir(),'messenger-conflict-'));roots.push(root)
 const store=new MessengerStore({path:join(root,'messages.sqlite')})
 store.upsertAccount({id:'a',name:'a',createdAt:1})
 new MessengerHistoryMigration(store,'legacy').importBatch([{accountId:'a',sourceSystem:'legacy',legacyId:'old',message:{ref:'r:1',roomId:'r',seq:1,timestamp:1,authorAccountId:'owner',text:'original'},aliases:[{sourceSystem:'relay',accountId:'a',roomId:'r',legacyId:'r:1'}]}])
 expect(()=>store.reconcileLegacyMessage('a','r',1,{ref:'hash',roomId:'r',seq:1,timestamp:2,authorAccountId:'owner',text:'different'})).toThrow('migration_conflict')
 expect(store.message('r:1')?.text).toBe('original')
 expect(store.room('r')?.incomplete).toBe(true)
 expect(store.room('r')?.gaps).toEqual([{from:1,to:1}])
 store.close()
})
