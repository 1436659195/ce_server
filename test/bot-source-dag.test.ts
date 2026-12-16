import { test,expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { ConversationStore } from '../src/cli/bot-runtime/conversations'
import policies from './fixtures/source-dag-20261201.json'

test('mixed same-room epochs derive the same disclosure decision as every original source',()=>{
 const db=new Database(':memory:'),book=new ConversationStore(db,()=>false)
 book.save({id:'g',botId:'b',ownerPhoneId:'owner',kind:'group',name:'g',epoch:5,revision:1,active:true,fromSeq:0,roles:[]})
 for(const [id,audiences] of [['old',['owner','g@4']],['new',['owner','g@5']],['dm',['owner']],['other',['owner','other@5']]] as const)
  book.source({id,botId:'b',version:1,valid:true,audiences:[...audiences],dependencies:[]})
 for(const ids of [['old','new'],['new','old']]){
  const p=book.derive('b','reply_mixed',ids.map(id=>({id,version:1})))
  expect(p.dependencies).toHaveLength(2)
  expect(book.canUse('b',p.id,'g@5')).toBe(true)
  expect(book.canUse('b',p.id,'g@4')).toBe(false)
  for(const restricted of ['dm','other']){
   book.derive('b','restricted',[...p.dependencies,{id:restricted,version:1}])
   expect(book.canUse('b','restricted','g@5')).toBe(false)
  }
 }
 book.source({...book.policy('b','old')!,valid:false,version:2})
 expect(book.canUse('b','reply_mixed','g@5')).toBe(false)
 db.close()
})

test('source disclosure checks the same participation window as reading a message',()=>{
 const db=new Database(':memory:'),book=new ConversationStore(db,()=>false)
 book.save({id:'g',botId:'b',ownerPhoneId:'owner',kind:'group',name:'g',epoch:4,revision:1,active:true,fromSeq:10,roles:[]})
 book.message({id:'old',botId:'b',conversationId:'g',epoch:4,seq:12,senderId:'owner',author:'human',text:'old',createdAt:1,activity:'human'})
 book.save({...book.get('b','g')!,epoch:5,revision:2,fromSeq:30,windows:[{epoch:5,fromSeq:30}]})
 expect(book.canUse('b','old','g@5')).toBe(false)
 expect(()=>book.read('b','owner','old')).toThrow()
 db.close()
})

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
test('one batch checks shared leaves once and still verifies every referenced version',()=>{
 const db=new Database(':memory:')
 const reads=new Map<string,number>()
 const store=new ConversationStore(db,()=>false,(_,id)=>{reads.set(id,(reads.get(id)??0)+1);return true})
 const base={botId:'b',version:1,valid:true,audiences:['owner']}
 store.source({...base,id:'leaf',dependencies:[]})
 for(const id of ['a','b','stale'])store.source({...base,id,dependencies:[{id:'leaf',version:id==='stale'?2:1}]})
 const current=store.checkSources('b','owner')
 expect(current('a',1)).toBe(true)
 expect(current('a',2)).toBe(false)
 expect(current('stale')).toBe(false)
 expect(current('b')).toBe(true)
 expect(reads.get('leaf')).toBe(1)
 store.source({...base,id:'leaf',valid:false,dependencies:[]})
 expect(current('a')).toBe(false)
 db.close()
})
test('invalidation checks cannot authorize disclosure of a shared leaf in the same batch',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 const base={botId:'b',version:1,valid:true,audiences:['g@1'],dependencies:[]}
 store.source({...base,id:'private',audiences:['owner']})
 const refs=[{id:'private',version:1}]
 store.source({...base,id:'verified',invalidationRefs:refs})
 store.source({...base,id:'restricted',dependencies:refs})
 const current=store.checkSources('b','g@1')
 expect(current('verified')).toBe(true)
 expect(current('restricted')).toBe(false)
 expect(current('private')).toBe(false)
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

test('citing an intermediate product flattens to its original sources and keeps the answer identical',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 // 原始消息:一条私密、一条可公开。派生回复的受众是两者交集,只剩 owner。
 store.source({id:'msg_private',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[]})
 store.source({id:'msg_public', botId:'b',version:1,valid:true,audiences:['owner','g@1'],dependencies:[]})
 store.derive('b','reply_a',[{id:'msg_private',version:1},{id:'msg_public',version:1}])
 // 新回复引用 reply_a:应扁平化成两条原始消息,图保持一层,而不是 reply_a → msg 的嵌套。
 const derived=store.derive('b','reply_b',[{id:'reply_a',version:1}])
 expect(derived.dependencies.map(d=>d.id).sort()).toEqual(['msg_private','msg_public'])
 expect(derived.audiences).toEqual(['owner'])
 expect(store.canUse('b','reply_b','owner')).toBe(true)
 expect(store.canUse('b','reply_b','g@1')).toBe(false)
 // 底层来源撤回,扁平引用它的记录同样失效。
 store.source({id:'msg_private',botId:'b',version:2,valid:false,audiences:[],dependencies:[]})
 expect(store.canUse('b','reply_b','owner')).toBe(false)
 db.close()
})

test('a stale or mismatched intermediate stays a leaf so flattening cannot launder it',()=>{
 const db=new Database(':memory:'),store=new ConversationStore(db,()=>false)
 store.source({id:'msg_x',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[]})
 store.derive('b','reply_a',[{id:'msg_x',version:1}])
 // 引用 reply_a 的旧版本:不能展开成仍然有效的 msg_x,否则等于洗白。
 const derived=store.derive('b','reply_b',[{id:'reply_a',version:0}])
 expect(derived.dependencies.map(d=>d.id)).toEqual(['reply_a'])
 expect(derived.valid).toBe(false)
 db.close()
})
