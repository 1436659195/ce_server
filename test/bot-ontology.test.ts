import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { ontologyTurn } from '../src/cli/bot-runtime/ontology-tools'
import type { OntologyContext, OntologyNode } from '../src/cli/bot-runtime/ontology'

const fixtures:Array<()=>void>=[]
afterEach(()=>{for(const close of fixtures.splice(0))close()})
function fixture(){
  const root=mkdtempSync(join(tmpdir(),'mori-ontology-'))
  const file=join(root,'runtime.sqlite')
  let store=new BotRuntimeStore(file)
  const ctx:OntologyContext={owner:true,bot:{botId:'bot',name:'小花',ownerPhoneId:'owner',groupId:'dm',platform:'codex',sourceCwd:'/private',directory:'/private',
    policyRevision:1,commandSandbox:false,permissions:botPermissionPreset('readonly'),computers:[{id:'host',label:'设计机',directory:'/private',directoryAbs:'/private'}]}}
  fixtures.push(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const tool=(name:string,args:unknown,context=ctx):any=>store.ontology.tool(context,'ontology_'+name,args)
  const owner=(name:string,args:unknown,context=ctx):any=>store.ontology.owner(context,name,args)
  const input=(seq:number,groupId='dm')=>store.receive({botId:'bot',groupId,memberId:'m1',senderId:'owner',seq,createdAt:seq,text:'讨论方案'+seq})
  const first=input(1)
  const anchors=store.ontology.anchors(ctx,{messageIds:[first.id]})
  const who=anchors.find(n=>n.type==='DigitalPerson')!
  const msg=anchors.find(n=>n.type==='Message')!
  const write={requestId:'w1',kind:'Event',predicate:'participated_in',subject:who.ref,object:msg.ref,summary:'确认范围',scopeRef:msg.scopeRef,expectedVersion:0,
    evidence:[{ref:msg.ref,version:msg.version,role:'support'}]}
  return {get store(){return store},ctx,owner,tool,write,input,first,who,msg,restart(){store.close();store=new BotRuntimeStore(file)}}
}
test('owner graph spans groups on the first page, can hide messages and jump to a relationship page',()=>{
  const f=fixture()
  for(let i=2;i<20;i++)f.input(i)
  f.tool('upsert',f.write)
  const page=f.owner('graph',{limit:4})
  expect(page.groups.messages).toBeGreaterThan(6)
  expect(Object.values<number>(page.groups).reduce((a,b)=>a+b,0)).toBe(page.totalEdges)
  expect(page.nodes.some((n:OntologyNode)=>n.type==='Message')).toBe(true)
  const hidden=f.owner('graph',{hideMessages:true})
  expect(hidden.nodes.some((n:OntologyNode)=>n.type==='Message')).toBe(false)
  expect(hidden.groups.messages).toBeUndefined()
  expect(hidden.groups.insights).toBe(1)
  expect(hidden.totalEdges).toBe(page.totalEdges-page.groups.messages)
  const event=hidden.edges.find((e:{kind:string})=>e.kind==='Event')
  expect(hidden.nodes.find((n:OntologyNode)=>n.ref===event.object)).toMatchObject({type:'Event',label:f.write.summary,recordId:event.recordId})
  expect(JSON.stringify(hidden)).not.toContain(f.first.text)
  expect(f.owner('explain',{recordId:event.recordId}).object.ref).toBe(f.msg.ref)
  const all=f.owner('graph',{group:'messages'})
  const last=Math.ceil(all.totalEdges/6)
  const tail=f.owner('graph',{group:'messages',page:last,limit:6})
  expect(tail.edges).toEqual(all.edges.slice((last-1)*6))
  expect(tail.nextCursor).toBeUndefined()
  expect(()=>f.owner('graph',{page:0})).toThrow('invalid_request')
  expect(()=>f.owner('graph',{group:'unknown'})).toThrow('invalid_request')
})
test('search resolves a visible relationship, not a raw message or a withdrawn judgment',()=>{
  const f=fixture()
  const {recordId}=f.tool('upsert',{...f.write,summary:'Q617 盘点确认'})
  const find={query:'q617',type:'Event'}
  const hit=f.tool('search',find).items[0]
  expect(hit).toMatchObject({type:'Event',recordId,version:1,ref:recordId,status:'active'})
  expect(f.tool('search',{query:'讨论方案1'}).items[0].recordId).toBe(recordId)
  expect(f.tool('search',{...find,scopeRef:'invalid'}).total).toBe(0)
  expect(f.tool('search',find,{...f.ctx,owner:false,groupId:'dm'}).total).toBe(0)
  expect(f.tool('query',{ref:hit.ref}).items).toMatchObject([{recordId}])
  expect(f.owner('graph',{ref:hit.ref,hideMessages:true}).totalEdges).toBe(1)
  expect(f.owner('search',{query:'讨论方案1',hideMessages:true}).items).toMatchObject([{recordId}])
  expect(f.owner('explain',{recordId,version:hit.version}).evidence[0].ref).toBe(f.msg.ref)
  f.owner('remove',{recordId,requestId:'forget-q617',reason:'owner_forget',expectedVersion:1})
  expect(f.tool('search',find).total).toBe(0)
  expect(f.tool('search',{query:'讨论方案1',type:'Message'}).total).toBe(1)
  expect(()=>f.tool('query',{ref:hit.ref})).toThrow('not_found')
})
test('a large query fits two distinct pages of expanded relationships into one router turn',()=>{
  const f=fixture()
  for(let i=2;i<=50;i++)f.input(i)
  const ref=f.tool('search',{query:'主人',type:'Person'}).items[0].ref
  const ask=ontologyTurn(f.store,f.ctx,'managed',[])
  const read=(cursor?:string)=>ask('ontology_query',{ref,relations:['sent'],limit:50,cursor}) as {items:{recordId:string}[];nextCursor?:string;total:number}
  const first=read(),next=read(first.nextCursor)
  expect(first.total).toBe(50)
  expect(first.items.length).toBeGreaterThan(0)
  expect(first.items.length).toBeLessThan(20)
  expect(next.items.length).toBeGreaterThan(0)
  expect(next.nextCursor).toBeDefined()
  const rows=[...first.items,...next.items]
  expect(new Set(rows.map(e=>e.recordId)).size).toBe(rows.length)
  expect(JSON.stringify(first).length+JSON.stringify(next).length).toBeLessThanOrEqual(12000)
})
test('events use durable per observer CAS, request hashes, evidence, and one replay result',async()=>{
  const f=fixture()
  const results=await Promise.all(Array.from({length:10},async()=>f.tool('upsert',f.write)))
  expect(results.filter(r=>!r.duplicate)).toHaveLength(1)
  const recordId=results[0].recordId
  expect(f.tool('upsert',{...f.write,requestId:'w2'})).toMatchObject({recordId,duplicate:true})
  expect(()=>f.tool('upsert',{...f.write,summary:'修改'})).toThrow('request_mismatch')
  expect(()=>f.tool('upsert',{...f.write,botId:'stranger'})).toThrow('invalid_request')
  const args={...f.write,requestId:'w3',expectedVersion:1,recordId,summary:'更新范围'}
  expect(f.tool('upsert',args)).toMatchObject({recordId,version:2})
  expect(()=>f.tool('upsert',{...args,requestId:'w4'})).toThrow('conflict')
  f.restart()
  expect(f.tool('explain',{recordId}).record).toMatchObject({summary:'更新范围',version:2})
  expect(f.tool('explain',{recordId}).evidence[0]).toMatchObject({role:'support',ref:f.msg.ref})
  expect(()=>f.tool('explain',{recordId},{...f.ctx,owner:false,groupId:'dm'})).toThrow('not_found')
  expect(f.tool('upsert',f.write)).toMatchObject({duplicate:true,version:1,valid:false})
  const other={...f.ctx,bot:{...f.ctx.bot,botId:'other'}}
  expect(()=>f.tool('explain',{recordId},other)).toThrow('not_found')
  expect(()=>f.tool('query',{ref:f.who.ref},other)).toThrow('not_found')
  expect(JSON.stringify(f.owner('graph',{},other))).not.toContain('更新范围')
  expect(()=>f.owner('graph',{},{...f.ctx,owner:false})).toThrow('not_authorized')
})
test('revocation hides old evidence and invalidates stale requests without replaying text',()=>{
  const f=fixture()
  const {recordId}=f.tool('upsert',f.write)
  f.store.revokeInbox(f.first.id,10)
  f.restart()
  expect(()=>f.tool('explain',{recordId,version:1})).toThrow('not_found')
  expect(f.tool('upsert',f.write)).toMatchObject({valid:false,duplicate:true,currentState:'stale'})
  expect(JSON.stringify(f.owner('graph',{}))).not.toContain('确认范围')
  expect(f.store.ontology.export('bot')?.records.at(-1)?.state).toBe('stale')
})
test('owner correction and forgetting cannot rewrite system facts or revive a purged record',()=>{
  const f=fixture()
  const {recordId}=f.tool('upsert',f.write)
  const correction={requestId:'edit',recordId,expectedVersion:1,summary:'复核后的意见'}
  expect(f.owner('correct',correction)).toMatchObject({version:2})
  const system=f.owner('graph',{}).edges.find((e:any)=>e.kind==='System')
  expect(()=>f.owner('correct',{...correction,requestId:'edit-sys',recordId:system.recordId})).toThrow('not_found')
  const remove={requestId:'forget',recordId,expectedVersion:2,reason:'owner_forget'}
  expect(()=>f.tool('remove',remove)).toThrow('owner_required')
  expect(f.owner('remove',remove)).toMatchObject({state:'revoked',version:3})
  expect(()=>f.tool('explain',{recordId})).toThrow('not_found')
  expect(()=>f.tool('upsert',{...f.write,requestId:'retry'})).toThrow('suppressed')
  expect(f.owner('purge',{recordId,requestId:'purge',expectedVersion:3})).toMatchObject({state:'purged'})
  expect(f.owner('purge',{recordId,requestId:'purge',expectedVersion:3})).toMatchObject({state:'purged',duplicate:true})
  expect(f.store.ontology.export('bot')).toMatchObject({records:[],proofs:[],receipts:[],anchors:[]})
  f.restart()
  expect(()=>f.tool('upsert',{...f.write,requestId:'retry'})).toThrow('suppressed')
  f.store.purgeBot('bot')
  expect(f.store.ontology.export('bot')).toBeUndefined()
})
test('conversation scoped namesakes and departed members remain isolated',()=>{
  const f=fixture()
  for(const id of ['g1','g2'])f.store.conversations.save({botId:'bot',id,name:'项目'+id,ownerPhoneId:'owner',kind:'group',roles:[],active:true,epoch:1,revision:1,fromSeq:1,
    members:[{name:'外援',memberId:'helper',human:false},{name:'同事'+id,memberId:'human',human:true}]})
  const candidates=f.tool('search',{query:'外援'}).items
  expect(candidates.filter((n:OntologyNode)=>n.type==='ExternalAgent')).toHaveLength(2)
  expect(candidates[0].ref).not.toBe(candidates[1].ref)
  const limited={...f.ctx,owner:false,groupId:'g1'}
  expect(f.tool('search',{query:'外援',type:'ExternalAgent'},limited).items).toHaveLength(1)
  expect(f.tool('search',{query:'同事g2'},limited).items).toHaveLength(0)
  expect(f.tool('search',{query:'设计机'},limited).items).toHaveLength(0)
  const room=f.store.conversations.get('bot','g1')!
  f.store.conversations.save({...room,active:false,revision:2})
  expect(()=>f.tool('search',{query:'外援'},limited)).toThrow('not_found')
  expect(f.tool('search',{query:'外援',type:'ExternalAgent'}).items).toHaveLength(1)
})
test('real tasks, cases, deliverables and experience support claims and disputes without leaking a path',()=>{
  const f=fixture()
  const task=f.store.acceptWork({inputId:f.first.id,newCase:{title:'前端优化',object:'列表',goal:'不卡顿'},goal:'优化重绘',acceptance:['通过'],replyText:'收到',
    mandate:{ownerPhoneId:'owner',policyRevision:1,directory:'/private',allowedOps:[],exclusions:[],mode:'execute'}})
  f.store.updateTask(task.id,{state:'completed'})
  f.store.saveArtifact({botId:'bot',id:'art',caseId:task.caseId,taskId:task.id,title:'分析结果',mime:'text/plain',path:'/private/report',size:1,hash:'h',revision:1,createdAt:2})
  const taskNode=f.tool('search',{query:'优化重绘'}).items[0],capability=f.tool('search',{query:'前端开发'}).items[0]
  const request={...f.write,kind:'Claim',predicate:'demonstrated',object:capability.ref,summary:'做过一次列表重绘优化',
    evidence:[{ref:taskNode.ref,version:taskNode.version,role:'support'},{ref:f.msg.ref,version:f.msg.version,role:'counter'}]}
  const saved=f.tool('upsert',request)
  expect(saved.state).toBe('disputed')
  expect(f.tool('search',{query:'重绘',type:'Claim'}).items[0]).toMatchObject({recordId:saved.recordId,status:'disputed'})
  expect(f.tool('explain',{recordId:saved.recordId}).evidence).toHaveLength(2)
  const query=f.tool('query',{ref:taskNode.ref,depth:2})
  expect(query.items.some((e:any)=>e.objectNode.type==='Artifact')).toBe(true)
  expect(query.items.some((e:any)=>e.objectNode.type==='Case')).toBe(true)
  expect(JSON.stringify(f.owner('graph',{}))).not.toContain('/private')
  f.store.updateTask(task.id,{revision:2})
  expect(f.tool('search',{query:'重绘',type:'Claim'}).total).toBe(0)
  expect(()=>f.tool('explain',{recordId:saved.recordId})).toThrow('not_found')
})
test('pagination binds observer and version, including experience 80 and disabled links',()=>{
  const f=fixture()
  for(let i=0;i<120;i++)f.store.saveExperience({botId:'bot',id:'e'+i,state:'active',object:'经验'+i,scope:{project:'Mori'},goal:'g',approach:'a',detail:'d',checks:[],verified:true,sourceTaskId:'unknown',sourceCaseId:'unknown',uses:0,platform:'codex',toolFingerprint:'f',createdAt:i,updatedAt:i})
  const first=f.tool('search',{query:'经验',limit:20})
  expect(first.total).toBe(120)
  const next=()=>f.tool('search',{query:'经验',limit:20,cursor:first.nextCursor})
  expect(next().items.length).toBe(20)
  const e=f.tool('search',{query:'经验80'}).items[0]
  const project=f.tool('search',{query:'Mori'}).items[0]
  const request={...f.write,kind:'Link',predicate:'relevant_to',subject:e.ref,object:project.ref}
  const {recordId}=f.tool('upsert',request)
  expect(f.tool('explain',{recordId}).subject.label).toBe('经验80')
  f.store.saveExperience({...f.store.experience('e80')!,state:'disabled'})
  expect(next).toThrow('cursor_invalid')
  expect(()=>f.tool('explain',{recordId})).toThrow('not_found')
})
test('a migrated partition preserves revocations, unresolvable sources go stale, and cross-bot imports fail',()=>{
  const a=fixture(),b=fixture()
  const {recordId}=a.tool('upsert',a.write)
  const data=a.store.ontology.export('bot')!
  expect(()=>b.store.ontology.import('other',data)).toThrow('invalid_ontology_partition')
  b.store.ontology.import('bot',data)
  expect(()=>b.tool('explain',{recordId})).toThrow('not_found')
  expect(b.store.ontology.export('bot')?.records.at(-1)?.state).toBe('stale')
})
test('old review anchors remain verifiable at write time and after a restart',()=>{
  const f=fixture()
  for(let i=2;i<112;i++)f.input(i)
  f.restart()
  const anchors=f.store.ontology.anchors(f.ctx,{messageIds:[f.first.id]})
  expect(anchors.some(a=>a.ref===f.msg.ref)).toBe(true)
  const {recordId}=f.tool('upsert',f.write)
  f.restart()
  expect(f.tool('explain',{recordId}).object.label).toBe('讨论方案1')
  f.store.revokeInbox(f.first.id,1000)
  expect(()=>f.tool('explain',{recordId})).toThrow('not_found')
})
test('IM projection uses only visible bounded messages, refreshes revocation, and never lists unrelated accounts',()=>{
  const f=fixture()
  const im=new MessengerEngine({cid:'pc',privateKey:new Uint8Array(32),publicKey:new Uint8Array(32),directory:join(f.store.path,'..','im'),sendEnvelope(){}})
  fixtures.unshift(()=>im.close())
  for(const id of ['bot','hidden']) {
    im.createAccount({id,ownerId:'owner',name:id,deviceId:'pc'})
    im.importBinding(id,'dm',{memberId:id,groupName:'工作私聊',active:true})
    im.store.putMessage({ref:id+'-reply',roomId:'dm',timestamp:2,authorAccountId:id,text:id+' 已发送'},{accountIds:[id]})
  }
  const ctx={...f.ctx,im}
  const found=f.tool('search',{query:'已发送'},ctx)
  expect(found.total).toBe(1)
  expect(found.items[0].label).toBe('bot 已发送')
  const {ref,version,scopeRef}=found.items[0]
  const {recordId}=f.tool('upsert',{...f.write,object:ref,scopeRef,evidence:[{ref,version,role:'support'}]},ctx)
  for(let i=1;i<=55;i++)im.store.putMessage({ref:'r'+i,roomId:'dm',timestamp:i,authorAccountId:'bot',text:'其他记录'},{accountIds:['bot']})
  expect(im.store.recentVisibleMessages('bot').items).toHaveLength(50)
  expect(f.tool('explain',{recordId},ctx).object.label).toBe('bot 已发送')
  im.store.revokeMessage('bot-reply')
  expect(()=>f.tool('explain',{recordId},ctx)).toThrow('not_found')
})
test('a second SQLite connection invalidates the cached evidence index immediately',()=>{
  const f=fixture()
  const {recordId}=f.tool('upsert',f.write)
  const other=new BotRuntimeStore(f.store.path)
  try{
    expect(f.tool('explain',{recordId}).record.status).toBe('active')
    other.ontology.owner(f.ctx,'remove',{recordId,requestId:'elsewhere',reason:'owner_forget',expectedVersion:1})
    expect(()=>f.tool('explain',{recordId})).toThrow('not_found')
  } finally { other.close() }
})
