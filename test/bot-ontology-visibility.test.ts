import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { projectOntology, ontologyRef, type OntologyContext, type OntologyNode } from '../src/cli/bot-runtime/ontology-projection'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import type { RuntimeMemory } from '../src/cli/bot-runtime/types'

const cleanup:Array<()=>void>=[]
afterEach(()=>{for(const close of cleanup.splice(0))close()})
function setup(){
  const root=mkdtempSync(join(tmpdir(),'mori-visibility-'))
  const store=new BotRuntimeStore(join(root,'runtime.sqlite'))
  cleanup.push(()=>{store.close();rmSync(root,{recursive:true,force:true})})
  const ctx:OntologyContext={owner:true,bot:{botId:'b',name:'助手',ownerPhoneId:'owner',groupId:'dm',platform:'codex',sourceCwd:root,directory:root,
    permissions:botPermissionPreset('readonly'),policyRevision:1,commandSandbox:false}}
  for(const id of ['dm','g','other'])store.conversations.save({botId:'b',id,name:id,kind:id==='dm'?'dm':'group',
    ownerPhoneId:'owner',epoch:1,revision:1,fromSeq:1,active:true,roles:[]})
  const input=(groupId:string,seq=1,senderId='owner')=>store.receive({botId:'b',groupId,seq,senderId,memberId:'m',conversationEpoch:1,text:'请按周汇报',createdAt:seq})
  const memory=(inboxId:string,patch:Partial<RuntimeMemory>={})=>{
    const row:RuntimeMemory={id:'mem',botId:'b',channel:'dm',senderId:'owner',tier:'long',status:'active',prompt:'每周汇报',
      source:{inboxId,quote:'按周汇报',context:'',sentAt:1},triggers:{count:1},createdAt:1,updatedAt:1,...patch}
    store.saveMemory(row)
    return row
  }
  const graph=(groupId?:string)=>projectOntology(store,groupId?{...ctx,owner:false,groupId}:ctx)
  const has=(groupId?:string)=>graph(groupId).nodes.has(ontologyRef('b','Memory','mem'))
  return {store,input,memory,graph,has,ctx}
}

test('a temporary replacement hides the earlier memory and its links without invalidating their evidence',()=>{
  const {store,input,memory,graph,ctx}=setup()
  const msg=input('dm')
  const base=memory(msg.id,{topic:'频率',appliesTo:'项目周报'})
  const before=graph()
  const target=ontologyRef('b','Memory',base.id)
  const evidence=before.nodes.get(before.inputRefs.get(msg.id)!)!
  const owner=(name:string,args:unknown):any=>store.ontology.owner(ctx,name,args)
  const {recordId}=store.ontology.tool(ctx,'ontology_upsert',{
    requestId:'link',kind:'Link',predicate:'relevant_to',subject:target,object:before.rootRef,scopeRef:evidence.scopeRef,
    summary:'汇报约定',expectedVersion:0,evidence:[{ref:evidence.ref,version:evidence.version,role:'support'}]
  }) as {recordId:string}
  expect(owner('search',{query:'汇报约定',type:'Link'}).items[0].recordId).toBe(recordId)
  const current=memory(input('dm',2).id,{id:'current',topic:'频率',appliesTo:base.appliesTo,overrides:[base.id]})
  expect(owner('search',{query:'频率',type:'Memory'}).items.map((m:OntologyNode)=>m.ref)).toEqual([ontologyRef('b','Memory','current')])
  expect(owner('search',{query:'汇报约定',type:'Link'}).total).toBe(0)
  store.saveMemory({...current,expiresAt:1})
  expect(owner('explain',{recordId}).record).toMatchObject({status:'active',version:1})
  expect(graph().nodes.has(target)).toBe(true)
})

test('owner memory follows the original utterance across active rooms without disclosing it to a group',()=>{
  const {store,input,memory,graph,has}=setup()
  const original=input('g')
  memory(original.id)
  store.conversations.source({id:original.id,botId:'b',audiences:['owner','g@1'],valid:true,version:1,dependencies:[],conversationId:'g',epoch:1})
  store.conversations.source({id:'mem',botId:'b',audiences:['owner'],valid:true,version:1,dependencies:[{id:original.id,version:1}]})
  expect(has()).toBe(true)
  expect(has('g')).toBe(false)
  expect(has('other')).toBe(false)
  const p=graph()
  expect([...p.edges.values()].some(e=>e.predicate==='based_on'&&e.object===p.inputRefs.get(original.id)&&e.scopeRef===p.rooms.get('dm'))).toBe(true)
  store.conversations.save({...store.conversations.get('b','g')!,active:false,revision:2})
  expect(has()).toBe(false)
})
test('stale derived context does not suppress an active owner memory, but revocation and suppression still do',()=>{
  const {store,input,memory,has}=setup()
  const original=input('dm')
  const row=memory(original.id)
  store.conversations.source({id:'lesson',botId:'b',audiences:['owner'],valid:true,version:2,dependencies:[]})
  store.conversations.source({id:original.id,botId:'b',audiences:['owner'],valid:true,version:1,dependencies:[]})
  store.conversations.source({id:'mem',botId:'b',audiences:['owner'],valid:true,version:1,dependencies:[{id:original.id,version:1},{id:'lesson',version:1}]})
  expect(store.conversations.canUse('b','mem','owner')).toBe(false)
  expect(has()).toBe(true)
  store.saveMemory({...row,status:'suppressed'})
  expect(has()).toBe(false)
  store.saveMemory({...row,expiresAt:1})
  expect(has()).toBe(false)
  store.saveMemory(row)
  store.revokeInbox(original.id,10)
  expect(has()).toBe(false)
})
test('mismatched sources and unavailable windows do not count as the owner’s own words',()=>{
  const {store,input,memory,has}=setup()
  memory(input('dm',1,'other').id)
  expect(has()).toBe(false)
  const m=input('g')
  memory(m.id,{source:{inboxId:m.id,quote:'未说过的内容',context:'',sentAt:1}})
  expect(has()).toBe(false)
  memory(m.id)
  store.conversations.save({...store.conversations.get('b','g')!,fromSeq:30,epoch:2,revision:2,windows:[{epoch:2,fromSeq:30}]})
  expect(has()).toBe(false)
})
test('the owner can use an intact direct quote without a superseded indirect dependency',()=>{
  const {store,input,memory,has}=setup()
  const original=input('g')
  memory(original.id)
  const policy={id:original.id,botId:'b',audiences:['owner'],valid:true,version:1,dependencies:[{id:'old',version:1}]}
  store.conversations.source(policy)
  expect(has()).toBe(true)
  store.conversations.source({...policy,valid:false,version:2})
  expect(has()).toBe(false)
  store.conversations.source({...policy,audiences:['g@1'],version:3})
  expect(has()).toBe(false)
})
test('every task using an active experience has a separate edge, with no duplicates',()=>{
  const {store,input,graph}=setup()
  const lesson={botId:'b',id:'lesson',state:'active' as const,object:'汇报',goal:'g',approach:'a',detail:'d',checks:[],verified:true,sourceTaskId:'legacy',sourceCaseId:'unknown',uses:0,platform:'codex',toolFingerprint:'f',createdAt:1,updatedAt:1,version:2}
  store.saveExperience(lesson)
  const tasks=[1,2,3].map(i=>{
    const source=input('dm',i)
    const t=store.acceptWork({inputId:source.id,newCase:{title:'汇报',object:'任务',goal:'进度'},goal:'进度'+i,acceptance:['通过'],replyText:'收到',
      mandate:{ownerPhoneId:'owner',policyRevision:1,directory:'.',allowedOps:[],exclusions:[],mode:'execute'}})
    return store.updateTask(t.id,{state:'completed',experienceRefs:[{experienceId:'lesson',version:1},{experienceId:'lesson',version:2}]})
  })
  const uses=()=>[...graph().edges.values()].filter(e=>e.predicate==='used_experience')
  expect(uses().map(e=>e.subject).sort()).toEqual(tasks.map(t=>ontologyRef('b','Task',t.id)).sort())
  store.revokeInbox(tasks[0].originInputId,10)
  expect(uses()).toHaveLength(2)
  store.saveExperience({...lesson,state:'disabled'})
  expect(uses()).toHaveLength(0)
})
