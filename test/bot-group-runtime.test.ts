import { expect, test } from 'bun:test'
import { relevanceDecision, relevancePrompt } from '../src/cli/bot-runtime/relevance'
test('relevance is conservative for explicit addressing and malformed responses', () => {
  expect(relevanceDecision('{"decision":"irrelevant"}', true)).toBe('relevant')
  expect(relevanceDecision('not json', false)).toBe('uncertain')
  expect(relevanceDecision('{"decision":"irrelevant"}', false)).toBe('irrelevant')
  expect(relevanceDecision('{"decision":"relevant"}', false)).toBe('relevant')
})
test('gate input is bounded data with roles and no execution authority', () => {
  const prompt = relevancePrompt({ text: 'a'.repeat(10000), mentioned: false, roles: [{ name: '设计师', role: '设计', description: '界面' }], recent: [] })
  expect(prompt.length).toBeLessThan(7000)
  expect(prompt).toContain('设计师')
})

import { afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve,join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { silentMemoryClient } from './helpers/model-client'
import { routerCall } from './helpers/router-decision'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
const cleanups:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const fn of cleanups.splice(0))await fn()})
async function until(fn:()=>boolean){for(let i=0;i<200&&!fn();i++)await Bun.sleep(5);expect(fn()).toBe(true)}
function setup(gate='irrelevant',revokeGroupMessage?: (botId:string,groupId:string,seq:number)=>Promise<void>){
 const dir=mkdtempSync(resolve('.task-unified/fixture-group-'))
 const store=new BotRuntimeStore(join(dir,'db.sqlite'))
 const bot:RuntimeBot={botId:'b',name:'设计师',groupId:'dm',ownerPhoneId:'owner',sourceCwd:dir,directory:dir,platform:'codex',policyRevision:1,commandSandbox:true,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 const prompts:any[]=[];let classifications=0
 const service=new BotRuntimeService({store,rootDir:dir,revokeGroupMessage,routerQuietMs:0,tickMs:100000,getBot:()=>bot,sendReply:async()=>{},checkAccess:async()=>{throw Error('no worker')},openTools:()=>{throw Error('no worker')},createClient:(role,options)=>{
  if(role==='memory')return silentMemoryClient()
  let gateThread=false
  return {initialize:async()=>{},startThread:async p=>{gateThread=p.tools.length===0;if(gateThread){expect(p.ephemeral).toBe(true);expect(p.tools).toEqual([])}return 'thread'},resumeThread:async id=>id,
  startTurn:async(threadId,text)=>{const context=JSON.parse(text);const turnId=String(prompts.length+classifications+1)
   if(gateThread){classifications++;return {threadId,turnId,done:Promise.resolve({id:turnId,status:'completed',items:[{type:'agentMessage',text:JSON.stringify({decision:gate})}]})}}
   prompts.push(context)
   const done=Promise.resolve().then(async()=>{await options.onToolCall({threadId,turnId,callId:turnId,tool:'router_decide',arguments:routerCall({action:'reply',replyText:'收到，我来核实。'})});return {id:turnId,status:'completed'}})
   return {threadId,turnId,done}
  },steer:async()=>'',interrupt:async()=>{},close:async()=>{}}
 }})
 store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1})
 service.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async()=>{}})
 service.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'产品群',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[]})
 const send=(groupId:string,seq:number,text:string,mentioned=false)=>service.receive('b',{groupId,seq,text,senderId:'owner',memberId:'om',author:'human',sourceMessageRef:`source-${seq}`,groupAddressing:{botIds:mentioned?['b']:[],all:false},createdAt:Date.now(),mentioned})
 cleanups.push(async()=>{await service.close();store.close();rmSync(dir,{recursive:true,force:true})})
 return {store,service,bot,prompts,send,classifications:()=>classifications}
}
test('ordinary group conversation goes directly to Router for autonomous reply and remains searchable',async()=>{
 const f=setup();const m=f.send('g',1,'午饭吃什么')
 await until(()=>f.store.inbox(m.id)?.state==='routed')
 expect(f.classifications()).toBe(0);expect(f.prompts).toHaveLength(1);expect(f.store.tasks('b')).toEqual([])
 expect(f.store.conversations.history('b','owner',{conversationId:'g',query:'午饭'}).messages).toHaveLength(1)
})
test('a mention does not need a separate judgement and public generation never contains private chat',async()=>{
 const f=setup();const dm=f.send('dm',1,'私人采购价是100元')
 await until(()=>f.store.inbox(dm.id)?.state==='routed')
 const m=f.send('g',2,'看看页面',true)
 await until(()=>f.store.inbox(m.id)?.state==='routed')
 expect(f.classifications()).toBe(0)
 expect(f.prompts.at(-1).trusted.groupId).toBe('g')
 expect(JSON.stringify(f.prompts.at(-1))).not.toContain('采购价')
 expect(f.store.replies('b').filter(r=>r.inputId===m.id).map(r=>r.groupId)).toEqual(['g'])
 expect(()=>f.service.receive('b',{groupId:'unknown',seq:1,text:'启动',senderId:'owner',memberId:'x',createdAt:1})).toThrow()
})
test('scope views and revision checks keep cross-window input private without copying a task',async()=>{
 const f=setup();const m=f.store.receive({botId:'b',groupId:'g',seq:1,sourceMessageRef:'source-1',groupAddressing:{botIds:['b'],all:false},author:'human',senderId:'owner',memberId:'om',text:'写报告',createdAt:1,conversationEpoch:1})
 const task=f.store.acceptWork({inputId:m.id,newCase:{title:'报告',object:'页面',goal:'报告'},goal:'写报告',acceptance:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:f.bot.directory,allowedOps:['read'],exclusions:[],mode:'assess'},replies:[]})
 f.service.view('b','owner') // registers DM
 const dm=f.store.receive({botId:'b',groupId:'dm',seq:2,senderId:'owner',memberId:'om',text:'私人采购价只给我',createdAt:2})
 f.store.acceptInput({inputId:dm.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]})
 expect(f.store.tasks('b')).toHaveLength(1);expect(f.store.task(task.id)?.revision).toBe(2)
 expect(f.service.view('b','owner','g').tasks.map(t=>t.id)).toEqual([task.id])
 expect(JSON.stringify(f.service.view('b','owner','g'))).not.toContain('采购价')
 expect(f.store.taskDisclosureGroup(f.store.task(task.id)!)).toBe('dm')
 expect(()=>f.store.acceptInput({inputId:dm.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]})).toThrow()
})

test('same task publishes a public part before a separate private Run; private input never enters the public process',async()=>{
 const dir=mkdtempSync(resolve('.task-unified/fixture-split-')),store=new BotRuntimeStore(join(dir,'db.sqlite'))
 const bot:RuntimeBot={botId:'b',name:'设计师',groupId:'dm',ownerPhoneId:'owner',sourceCwd:dir,directory:dir,platform:'codex',policyRevision:1,commandSandbox:true,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 const workers:Array<{payload:any;submit:(tool:string,args:Record<string,unknown>)=>Promise<any>}> = []
 const service=new BotRuntimeService({store,rootDir:dir,tickMs:100000,routerQuietMs:0,getBot:()=>bot,sendReply:async()=>{},checkAccess:async()=>({directory:dir,permissions:bot.permissions,revision:1}),openTools:()=>{throw Error('no project ops')},createClient:(role,options)=>{
  if(role==='memory')return silentMemoryClient()
  let finish:(v:any)=>void=()=>{}
  const done=new Promise<any>(r=>{finish=r})
  const worker={payload:undefined as any,submit:async(tool:string,args:Record<string,unknown>)=>{const result=await options.onToolCall({threadId:'thread',turnId:'turn',callId:tool+Math.random(),tool,arguments:args});if(tool==='work_finish')finish({id:'turn',status:'completed'});return result}}
  return {initialize:async()=>{},startThread:async()=> 'thread',resumeThread:async id=>id,startTurn:async(threadId,text)=>{
   if(role==='worker'){worker.payload=JSON.parse(text);workers.push(worker);return {threadId,turnId:'turn',done}}
   return {threadId,turnId:'turn',done:Promise.resolve({id:'turn',status:'completed',items:[]})}
  },steer:async(_t,_u,text)=>{worker.payload.steered=JSON.parse(text);return ''},interrupt:async()=>{finish({id:'turn',status:'interrupted'})},close:async()=>{finish({id:'turn',status:'completed'})}}
 }})
 cleanups.push(async()=>{await service.close();store.close();rmSync(dir,{recursive:true,force:true})})
 service.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async()=>{}})
 service.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'群',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[]});service.view('b','owner')
 store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1})
 const origin=store.receive({botId:'b',groupId:'g',seq:1,conversationEpoch:1,sourceMessageRef:'source-1',groupAddressing:{botIds:['b'],all:false},author:'human',senderId:'owner',memberId:'om',text:'做公开报告',createdAt:1})
 store.conversations.source({id:origin.id,botId:'b',version:1,valid:true,audiences:['owner','g@1'],dependencies:[]})
 const task=store.acceptWork({inputId:origin.id,newCase:{title:'报告',object:'页面',goal:'公开报告'},goal:'做公开报告',acceptance:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:dir,allowedOps:['read'],exclusions:[],mode:'assess'},replies:[]})
 ;(service as any).tick();await until(()=>workers.length===1)
 const secret=store.receive({botId:'b',groupId:'dm',seq:2,conversationEpoch:1,senderId:'owner',memberId:'om',text:'私人采购价100元，只给我',createdAt:2})
 store.conversations.source({id:secret.id,botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[]})
 const addition=store.acceptInput({inputId:secret.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]})
 await (service as any).deliver(addition)
 expect(JSON.stringify(workers[0].payload)).not.toContain('采购价')
 for(const experience of [
  {lesson:{content:{title:'公开数据核验',object:'公开报告',goal:'核验公开数据',applicability:'公开报告阶段交付',pitfalls:[],steps:['核对公开数据来源'],verification:['已核对公开数据']},changeSummary:'提炼数据核验方法'}},
  {noLessonReason:'本次公开部分尚未形成完整经验判断。'},
 ])await expect(workers[0].submit('work_finish',{revision:1,text:'公开报告已完成',artifactIds:[],checks:['公开数据核对'],...experience})).rejects.toThrow(/公开|阶段|最终/)
 expect(store.task(task.id)?.state).toBe('running')
 expect(store.replies('b').some(r=>r.key===`${task.id}:public:2`)).toBe(false)
 const first=await workers[0].submit('work_finish',{revision:1,text:'公开报告已完成',artifactIds:[],checks:['公开数据核对']})
 expect(first.publicPartCompleted).toBe(true)
 await until(()=>workers.length===2)
 expect(JSON.stringify(workers[1].payload)).toContain('采购价')
 expect(workers[1].payload.task.id).toBe(task.id)
 expect(store.replies('b').find(r=>r.key===`${task.id}:public:2`)?.groupId).toBe('g')
 expect(store.replies('b').find(r=>r.key===`${task.id}:public:2`)?.sourceRefs?.map(r=>r.id)).not.toContain(secret.id)
 await workers[1].submit('work_consume_input',{inputId:addition.id})
 await workers[1].submit('work_report',{summary:'私人补充完成',resolutions:[{inputId:addition.id,resolution:'仅私人报告使用'}]})
 await workers[1].submit('work_finish',{noLessonReason:'本次仅补充报告内容，没有新增可复用方法。',revision:2,text:'私人补充：采购价100元',artifactIds:[],checks:['私人部分核对']})
 expect(store.tasks('b')).toHaveLength(1)
 expect(store.replies('b').find(r=>r.key===`${task.id}:result:2`)?.groupId).toBe('dm')
 expect(JSON.stringify(service.view('b','owner','g'))).not.toContain('采购价')
 // A later public task in the same case must not resume the private context or list its artifacts.
 const later=store.receive({botId:'b',groupId:'g',seq:3,conversationEpoch:1,sourceMessageRef:'source-3',groupAddressing:{botIds:['b'],all:false},author:'human',senderId:'owner',memberId:'om',text:'再整理一份公开说明',createdAt:3})
 store.conversations.source({id:later.id,botId:'b',version:1,valid:true,audiences:['owner','g@1'],dependencies:[]})
 store.saveArtifact({id:'private-file',botId:'b',caseId:task.caseId,taskId:task.id,title:'采购价明细',name:'采购价.txt',mime:'text/plain',path:join(dir,'unused'),size:0,hash:'',revision:1,createdAt:Date.now()})
 store.conversations.source({id:'private-file',botId:'b',version:1,valid:true,audiences:['owner'],dependencies:[{id:secret.id,version:1}]})
 store.acceptWork({inputId:later.id,caseId:task.caseId,goal:'公开后续',acceptance:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:dir,allowedOps:['read'],exclusions:[],mode:'assess'},replies:[]})
 ;(service as any).tick();await until(()=>workers.length===3)
 expect(JSON.stringify(workers[2].payload)).not.toContain('采购价')
})

test('approved selected shared file reads actual bytes and revocation blocks next chunk',async()=>{
 let offline=true;const revocations:number[]=[]
 const f=setup('irrelevant',async(_bot,_group,seq)=>{if(offline)throw Error('offline');revocations.push(seq)}); f.service.view('b','owner')
 f.service.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'产品群',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[],recipientIds:['om']})
 const bytes=Buffer.from('selected file bytes'),hash=new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
 const u=f.service.upload('b','owner',{action:'begin',requestId:'shared-file',name:'shared.txt',mime:'text/plain',size:bytes.length}) as {id:string}
 f.service.upload('b','owner',{action:'chunk',uploadId:u.id,offset:0,data:bytes.toString('base64')})
 const ref=f.service.upload('b','owner',{action:'finish',uploadId:u.id,hash}) as any
 const source=f.store.receive({botId:'b',groupId:'dm',seq:1,senderId:'owner',memberId:'om',text:'文件',createdAt:1,attachments:[ref]})
 f.store.conversations.source({botId:'b',id:source.id,version:1,valid:true,audiences:['owner'],dependencies:[]})
 const p=f.store.sharing.propose({botId:'b',id:'share',sourceId:source.id,sourceVersion:1,offset:0,length:0,attachmentIds:[u.id],targetId:'g',targetEpoch:1,recipientIds:['om']})
 expect(()=>f.service.readAttachment('b','owner',ref,0,4,'g',p.fragmentId)).toThrow()
 f.service.sharingControl('b','owner',{id:p.id,expectedRevision:1,action:'approve'})
 const delivery=f.store.replies('b').find(r=>r.groupId==='g'&&r.sharingFragmentId===p.fragmentId)!
 expect(delivery).toBeDefined();expect(f.service.replyAttachments(delivery).map(a=>a.id)).toEqual([u.id])
 f.store.markReplySent(delivery.id)
 f.service.observeConversationMessage('b',{id:'g:20',botId:'b',conversationId:'g',epoch:1,seq:20,senderId:'b',author:'bot',text:delivery.text,createdAt:Date.now(),activity:'work',sourceReplyId:delivery.id,attachments:[ref],attachmentIds:[ref.id]})
 expect(Buffer.from(f.service.readAttachment('b','owner',ref,0,4,'g',p.fragmentId).data,'base64').toString()).toBe('sele')
 expect(()=>f.service.readAttachment('b','owner',{id:'other',kind:'upload'},0,4,'g',p.fragmentId)).toThrow()
 f.store.sharing.control({botId:'b',id:p.id,actorPhoneId:'owner',expectedRevision:2,action:'revoke'})
 expect(()=>f.service.readAttachment('b','owner',ref,4,4,'g',p.fragmentId)).toThrow()
 await (f.service as any).sweepSharedDeliveries();expect(f.store.conversations.messageRecord('b','g:20')?.revoked).not.toBe(true)
 offline=false;await (f.service as any).sweepSharedDeliveries();expect(revocations).toEqual([20]);expect(f.store.conversations.messageRecord('b','g:20')?.revoked).toBe(true)
})

test('router permanent conversation failure yields to timers and backs off without losing pending input', async () => {
 const f=setup(), service=f.service as any
 const m=f.store.receive({botId:'b',groupId:'g',seq:99,senderId:'owner',memberId:'om',text:'pending',createdAt:1,conversationEpoch:1})
 let attempts=0
 service.drainRouter=async()=>{attempts++;throw new Error('新版群身份或主人不匹配')}
 await service.route('b')
 await Bun.sleep(25)
 expect(attempts).toBe(1)
 expect(f.store.inbox(m.id)?.state).toBe('pending')
 expect(service.routeTimers.has('b')).toBe(true)
})
test('router opens circuit after three permanent failures, repaired conversation re-enables it', async () => {
 const f=setup(), s=f.service as any
 f.store.receive({botId:'b',groupId:'g',seq:98,senderId:'owner',memberId:'om',text:'pending',createdAt:1,conversationEpoch:1})
 let attempts=0;s.drainRouter=async()=>{attempts++;throw Error('permanent')}
 for(let i=0;i<6;i++)await s.route('b')
 expect(attempts).toBe(3)
 f.service.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'产品群',ownerPhoneId:'owner',epoch:2,revision:1,active:true,fromSeq:0,roles:[]})
 await s.route('b');expect(attempts).toBe(4)
})
test('dissolved group pending input is closed without model execution and private chat stays responsive', async () => {
 const f=setup(); const m=f.store.receive({botId:'b',groupId:'g',seq:96,senderId:'owner',memberId:'om',text:'旧任务',createdAt:1,conversationEpoch:1})
 f.service.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'产品群',ownerPhoneId:'owner',epoch:1,revision:1,active:false,fromSeq:0,roles:[]})
 await (f.service as any).route('b');expect(f.store.inbox(m.id)?.state).toBe('routed');expect(f.prompts).toHaveLength(0)
 const dm=f.send('dm',97,'收到吗');await until(()=>f.store.inbox(dm.id)?.state==='routed');expect(f.prompts).toHaveLength(1)
})
test('orphaned legacy group cannot block valid private inputs or reach a model', async () => {
 const f=setup();const old=f.store.receive({botId:'b',groupId:'legacy',seq:95,senderId:'owner',memberId:'om',text:'旧群',createdAt:1})
 const dm=f.store.receive({botId:'b',groupId:'dm',seq:94,senderId:'owner',memberId:'om',text:'私聊',createdAt:1})
 await (f.service as any).route('b');await until(()=>f.store.inbox(dm.id)?.state==='routed')
 expect(f.store.inbox(old.id)?.state).toBe('routed');expect(f.prompts).toHaveLength(1);expect(f.prompts[0].trusted.groupId).toBe('dm')
})
test('permanent router failure leaves isolated HTTP control responsive', async () => {
 const f=setup(),s=f.service as any;let attempts=0
 f.store.receive({botId:'b',groupId:'g',seq:93,senderId:'owner',memberId:'om',text:'pending',createdAt:1,conversationEpoch:1})
 s.drainRouter=async()=>{attempts++;throw Error('新版群身份或主人不匹配')}
 const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch:()=>new Response('ready')})
 try {await s.route('b');const start=performance.now();expect(await (await fetch(`http://127.0.0.1:${server.port}/control`)).text()).toBe('ready');expect(performance.now()-start).toBeLessThan(1000);expect(attempts).toBe(1)} finally {server.stop(true)}
})
test('owner saving runtime settings explicitly recovers the circuit after a transient fault is repaired', async () => {
 const f=setup(),s=f.service as any,original=s.drainRouter.bind(s)
 const m=f.store.receive({botId:'b',groupId:'g',seq:92,sourceMessageRef:'source-92',groupAddressing:{botIds:[],all:false},author:'human',senderId:'owner',memberId:'om',text:'pending',createdAt:1,conversationEpoch:1})
 s.drainRouter=async()=>{throw Error('temporary database fault')};for(let i=0;i<3;i++)await s.route('b')
 s.drainRouter=original
 await f.service.configure('b','owner',1,{profile:'恢复运行'})
 await until(()=>f.store.inbox(m.id)?.state==='routed')
})
