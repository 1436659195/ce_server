import { test,expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { ConversationStore } from '../src/cli/bot-runtime/conversations'
import policies from './fixtures/source-dag-20261201.json'

test('actual failure source DAG validates with bounded SQLite reads without changing the answer',()=>{
 const db=new Database(':memory:');const store=new ConversationStore(db,()=>false)
 for(const p of policies){if(p.conversationId)store.save({id:p.conversationId,botId:p.botId,ownerPhoneId:'owner',kind:'dm',name:'fixture',epoch:p.epoch!,revision:1,active:true,fromSeq:0,roles:[]});store.source(p as any)}
 let reads=0,total=0;const original=store.policy.bind(store)
 store.policy=(b,i)=>{total++;if(++reads>1000)throw Error('unbounded source DAG expansion');return original(b,i)}
 // Original pre-fix algorithm on this same anonymized graph: 71/71 allowed (20.147s).
 for(const p of policies){reads=0;expect(store.canUse(p.botId,p.id,'owner')).toBe(true)}
 // Entire real graph: request-local snapshots must load each node at most once per root.
 expect(total).toBeLessThan(6000)
 db.close()
})
test('DAG memo is request-local and never hides revocation, cycles, version changes or membership changes',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 store.save({id:'g',botId:'b',ownerPhoneId:'owner',kind:'group',name:'g',epoch:1,revision:1,active:true,fromSeq:0,roles:[]})
 store.source({id:'leaf',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[],conversationId:'g',epoch:1})
 store.derive('b','root',[{id:'leaf',version:1}]);expect(store.canUse('b','root','owner')).toBe(true)
 store.source({...store.policy('b','leaf')!,valid:false});expect(store.canUse('b','root','owner')).toBe(false)
 store.source({...store.policy('b','leaf')!,valid:true,version:2});expect(store.canUse('b','root','owner')).toBe(false)
 store.derive('b','root',[{id:'leaf',version:2}]);expect(store.canUse('b','root','owner')).toBe(true)
 store.save({...store.get('b','g')!,active:false});expect(store.canUse('b','root','owner')).toBe(false)
 store.source({id:'cycle',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[{id:'cycle',version:1}]});expect(store.canUse('b','cycle','owner')).toBe(false)
 // Invalidation checks currentness, not disclosure: private provenance may validate a public approved fragment.
 store.source({id:'private',botId:'a',version:1,valid:true,audiences:['owner'],dependencies:[]})
 store.source({id:'public',botId:'b',version:1,valid:true,audiences:['g@1'],dependencies:[],invalidationRefs:[{id:'private',botId:'a',version:1}]})
 expect(store.canUse('b','public','g@1')).toBe(true)
 store.source({...store.policy('a','private')!,version:2});expect(store.canUse('b','public','g@1')).toBe(false)
 db.close()
})
test('depth boundary remains fail-closed even when a shorter shared path was memoized',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 for(let i=0;i<=65;i++)store.source({id:String(i),botId:'b',version:1,valid:true,audiences:['owner'],dependencies:i?[{id:String(i-1),version:1}]:[]})
 expect(store.canUse('b','64','owner')).toBe(true)
 expect(store.canUse('b','65','owner')).toBe(false)
 store.source({id:'shared',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[{id:'0',version:1},{id:'65',version:1}]})
 expect(store.canUse('b','shared','owner')).toBe(false)
 db.close()
})
test('a very wide dependency graph has a total work bound and is denied rather than skipping checks',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 const dependencies=[] as {id:string;version:number}[]
 for(let i=0;i<17000;i++){const id=String(i);store.source({id,botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[]});dependencies.push({id,version:1})}
 store.source({id:'root',botId:'b',version:1,valid:true,audiences:['owner'],dependencies})
 let reads=0;const original=store.policy.bind(store);store.policy=(b,i)=>{reads++;return original(b,i)}
 expect(store.canUse('b','root','owner')).toBe(false);expect(reads).toBeLessThanOrEqual(16384)
 db.close()
})
