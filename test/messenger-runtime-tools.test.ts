import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {BotRuntimeService,type RuntimeClientOptions} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import type {RuntimeBot,RuntimeReply} from '../src/cli/bot-runtime/types'
import type {CodexTurn,CodexToolSpec} from '../src/cli/bot-runtime/codex'
import {silentMemoryClient} from './helpers/model-client'
import {routerCall} from './helpers/router-decision'
const names=['msg_inbox','msg_rooms','msg_members','msg_read','msg_search','msg_send','msg_ack','msg_watch','msg_revoke']
async function until(check:()=>boolean){for(let i=0;i<100&&!check();i++)await Bun.sleep(5);expect(check()).toBe(true)}
async function fixture(host?:(tool:string,args:Record<string,unknown>)=>Promise<unknown>,send?:(reply:RuntimeReply)=>Promise<void>,earlyWorkerTurn?:(options:RuntimeClientOptions,threadId:string,turnId:string,turnNumber:number)=>void){
 const directory=mkdtempSync(join(tmpdir(),'runtime-msg-tools-'))
 let store=new BotRuntimeStore(join(directory,'runtime.sqlite'))
 const bot:RuntimeBot={botId:'bot',name:'Bot',groupId:'dm',ownerPhoneId:'owner',sourceCwd:directory,directory,platform:'codex',policyRevision:1,commandSandbox:false,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 store.saveSettings({...store.settings(bot.botId),mode:'router-worker',communicationMode:'scoped',revision:1});store.conversations.save({id:'team',botId:bot.botId,kind:'group',name:'Team',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[{botId:bot.botId,memberId:'member',machineId:'machine',name:'Bot',role:'',description:'',revision:0}],recipientIds:['human','member']})
 const clients=new Map<string,RuntimeClientOptions>(),specs=new Map<string,CodexToolSpec[]>(),turns=new Map<string,number>(),finish=new Map<string,(turn:CodexTurn)=>void>(),sent:RuntimeReply[]=[],calls:Array<{botId:string;roomId:string;tool:string;args:Record<string,unknown>}>=[];let sequence=0
 const runtimeOptions={store,rootDir:directory,tickMs:60000,routerQuietMs:0,getBot:()=>bot,sendReply:async reply=>{if(send)await send(reply);sent.push(reply);store.saveMessagingSourceRef(bot.botId,reply.id,`evt_${reply.id}`)},checkAccess:async()=>({directory,permissions:bot.permissions,revision:bot.policyRevision}),openTools:()=>{throw new Error('unexpected project tool')},communicationTool:async(botId:string,roomId:string,tool:string,args:Record<string,unknown>)=>{calls.push({botId,roomId,tool,args});return host?host(tool,args):{items:[]}},createClient:(role,options)=>{
  if(role==='memory')return silentMemoryClient();clients.set(role,options)
  return{initialize:async()=>{},startThread:async options=>{specs.set(role,options.tools);return`thread-${role}`},resumeThread:async(id,options)=>{if(options.tools)specs.set(role,options.tools);return id},startTurn:async()=>{const n=(turns.get(role)??0)+1;turns.set(role,n);const threadId=`thread-${role}`,turnId=`turn-${role}-${n}`;if(role==='worker')earlyWorkerTurn?.(options,threadId,turnId,n);return{threadId,turnId,done:new Promise<CodexTurn>(resolve=>{finish.set(role,resolve)})}},steer:async()=>'',interrupt:async()=>{finish.get(role)?.({id:'turn',status:'interrupted'})},close:async()=>{finish.get(role)?.({id:'turn',status:'interrupted'})}}
 },purgeSessions:()=>{}} as ConstructorParameters<typeof BotRuntimeService>[0]
 let service=new BotRuntimeService(runtimeOptions)
 const input=await service.receive(bot.botId,{groupId:'dm',seq:1,text:'请查看消息并处理',senderId:'owner',memberId:'human',createdAt:Date.now()});await until(()=>turns.has('router'))
 const call=(tool:string,args:Record<string,unknown>={},role='router')=>clients.get(role)!.onToolCall({threadId:`thread-${role}`,turnId:`turn-${role}-${turns.get(role)}`,callId:`call-${++sequence}`,tool,arguments:args})
 return{get service(){return service},get store(){return store},restart:async()=>{await service.close();store.close();store=new BotRuntimeStore(join(directory,'runtime.sqlite'));runtimeOptions.store=store;service=new BotRuntimeService(runtimeOptions)},bot,sent,calls,specs,input,call,finish,turns,close:async()=>{await service.close();store.close();rmSync(directory,{recursive:true,force:true})}}
}
test('Router discovers nine messaging tools and completes navigation, read, ack, watch, send and revoke through host authority',async()=>{
 let f!:Awaited<ReturnType<typeof fixture>>
 f=await fixture(async tool=>{if(['msg_read','msg_search'].includes(tool)){f.store.conversations.source({id:'source',botId:'bot',version:1,valid:true,audiences:['owner'],dependencies:[]});return{items:[{id:'source',messageRef:'evt_source',roomId:'dm',text:'history'}],coverageToken:'coverage',messageRefs:['evt_source']}}return tool==='msg_ack'?{acked:true,messageRefs:['evt_source']}:tool==='msg_revoke'?{revoked:true,messageRef:'evt_sent'}:{items:[],cursor:'cursor'}})
 try{
  expect(f.specs.get('router')!.map(spec=>spec.name)).toContain('messages')
  expect(await f.call('messages',{})).toEqual(expect.arrayContaining(names.map(action=>expect.objectContaining({action}))))
  for(const tool of ['msg_inbox','msg_rooms','msg_members','msg_read','msg_search','msg_watch'])await f.call(tool,{})
  expect(await f.call('msg_ack',{coverageToken:'coverage',messageRefs:['evt_source']})).toMatchObject({acked:true})
  await f.call('msg_revoke',{messageRef:'evt_sent',opKey:'withdraw'})
  const receipt=await f.call('msg_send',{text:'完成处理。',opKey:'stable'}) as any
  expect(receipt).toMatchObject({state:'accepted',messageRef:expect.stringContaining('evt_')});expect(f.sent).toHaveLength(1);expect(f.sent[0]!.sourceRefs).toContainEqual({id:'source',version:1})
  expect(await f.call('msg_send',{text:'完成处理。',opKey:'stable'})).toEqual(receipt);expect(f.sent).toHaveLength(1)
  await expect(f.call('msg_send',{text:'替换原消息。',opKey:'stable'})).rejects.toThrow(/conflict|一致/)
  await expect(f.call('msg_read',{accountId:'other'})).rejects.toThrow(/身份|authority/)
  expect(f.calls.every(call=>call.botId==='bot'&&call.roomId==='dm')).toBe(true)
 }finally{await f.close()}
})
test('an unconfirmed Runtime send reports queued and private sources cannot be redirected to another room',async()=>{
 const f=await fixture(undefined,async()=>{throw new Error('offline')})
 try{
  expect(await f.call('msg_send',{text:'等待投递。',opKey:'offline'})).toMatchObject({state:'queued'});expect(f.sent).toEqual([])
  await expect(f.call('msg_send',{conversationId:'team',text:'不允许复制私料。',opKey:'cross-room'})).rejects.toThrow(/来源|披露/)
  expect(f.store.replies('bot')).toHaveLength(1)
 }finally{await f.close()}
})
test('an uncertain send keeps its durable identity and can retry from a newly authorized turn',async()=>{
 let offline=true
 const f=await fixture(undefined,async()=>{if(offline)throw new Error('offline')})
 try{
  const first=await f.call('msg_send',{text:'同一投递意图。',opKey:'retry-turn'}) as any;expect(first.state).toBe('queued')
  await f.service.receive('bot',{groupId:'dm',seq:2,text:'重试刚才那条',senderId:'owner',memberId:'human',createdAt:Date.now()});f.finish.get('router')?.({id:'turn-router-1',status:'completed'});await until(()=>(f.turns.get('router')??0)>=2)
  await f.service.flush('bot');expect(f.store.replyRecord(first.replyId)?.state).toBe('pending')
  offline=false
  expect(await f.call('msg_send',{text:'同一投递意图。',opKey:'retry-turn'})).toMatchObject({state:'accepted',replyId:first.replyId});expect(f.sent).toHaveLength(1)
 }finally{await f.close()}
})
test('restart keeps a superseded tool send paused until a fresh turn adopts its durable opKey',async()=>{
 let offline=true
 const f=await fixture(undefined,async()=>{if(offline)throw new Error('no host permit or IM outbox was created')})
 try{
  const outbound={text:'必须由当前轮次确认发送。',opKey:'restart-adoption'},first=await f.call('msg_send',outbound) as any
  expect(first.state).toBe('queued')
  await f.service.receive('bot',{groupId:'dm',seq:2,text:'刚才那条先不要发',senderId:'owner',memberId:'human',createdAt:Date.now()})
  f.finish.get('router')?.({id:'turn-router-1',status:'completed'});await until(()=>(f.turns.get('router')??0)>=2)
  expect(f.service.maySend(f.store.replyRecord(first.replyId)!)).toBe(false)
  await f.restart();offline=false
  expect(f.service.maySend(f.store.replyRecord(first.replyId)!)).toBe(false)
  await f.service.flush('bot');expect(f.sent).toHaveLength(0);expect(f.store.replyRecord(first.replyId)?.state).toBe('pending')
  await f.service.receive('bot',{groupId:'dm',seq:3,text:'现在确认重试刚才那条',senderId:'owner',memberId:'human',createdAt:Date.now()})
  await until(()=>(f.turns.get('router')??0)>=3)
  expect(await f.call('msg_send',outbound)).toMatchObject({state:'accepted',replyId:first.replyId})
  expect(f.sent).toHaveLength(1)
 }finally{await f.close()}
})
test('an ordinary durable outbox reply still recovers after the Runtime store is reopened',async()=>{
 const f=await fixture()
 try{
  const reply=f.store.reply({botId:'bot',groupId:'dm',text:'普通持久发送意图。',key:'ordinary-recovery',author:'router',purpose:'chat',policyRevision:1})
  f.store.markReplyAttempted(reply.id)
  await f.restart();await f.service.flush('bot')
  expect(f.sent).toHaveLength(1);expect(f.sent[0]?.id).toBe(reply.id)
 }finally{await f.close()}
})
test('revoking an unread own outgoing message preserves the active tool receipt and context',async()=>{
 let f!:Awaited<ReturnType<typeof fixture>>
 f=await fixture(async tool=>{if(tool==='msg_revoke'){f.service.revokeMessage('bot','dm',99,Date.now());return{revoked:true,messageRef:'evt_own'}}return{items:[]}})
 try{
  const conversation=f.store.conversations.get('bot','dm')!
  f.store.conversations.message({id:'dm:99',botId:'bot',conversationId:'dm',epoch:conversation.epoch,seq:99,senderId:'bot',author:'bot',text:'own outgoing',createdAt:Date.now(),activity:'system'})
  expect(await f.call('msg_revoke',{messageRef:'evt_own',opKey:'own-revoke'})).toMatchObject({revoked:true})
  expect(f.store.conversations.policy('bot','dm:99')?.valid).toBe(false)
  expect(await f.call('msg_rooms')).toEqual({items:[]})
 }finally{await f.close()}
})
test('revoking an own message already read into the model still invalidates its old context',async()=>{
 let f!:Awaited<ReturnType<typeof fixture>>
 f=await fixture(async tool=>{if(tool==='msg_revoke'){f.service.revokeMessage('bot','dm',99,Date.now());return{revoked:true,messageRef:'evt_read_own'}}return{items:[{id:'dm:99',text:'read own outgoing'}]}})
 try{
  const conversation=f.store.conversations.get('bot','dm')!
  f.store.conversations.message({id:'dm:99',botId:'bot',conversationId:'dm',epoch:conversation.epoch,seq:99,senderId:'bot',author:'bot',text:'read own outgoing',createdAt:Date.now(),activity:'system'})
  await f.call('msg_read',{messageRef:'evt_read_own'})
  await expect(f.call('msg_revoke',{messageRef:'evt_read_own',opKey:'read-own-revoke'})).rejects.toThrow(/失效|改变/)
  await expect(f.call('msg_rooms')).rejects.toThrow()
 }finally{await f.close()}
})
test('a host read resolving after policy change cannot return its body to an old Router turn',async()=>{
 let release!:(value:unknown)=>void
 const f=await fixture(async()=>new Promise(resolve=>{release=resolve}))
 try{const pending=f.call('msg_read',{});await until(()=>!!release);f.bot.policyRevision++;release({items:[{id:'late',text:'secret'}]});await expect(pending).rejects.toThrow(/失效|改变/)}finally{await f.close()}
})
test('an approved exact fragment reuses the delivery already queued by owner approval',async()=>{
 const f=await fixture()
 try{
  const source=f.store.conversations.policy('bot',f.input.id)!
  const proposal=f.store.sharing.propose({botId:'bot',id:'share-msg',sourceId:f.input.id,sourceVersion:source.version,offset:0,length:f.input.text.length,targetId:'team',targetEpoch:1,recipientIds:['human','member']})
  const approved=f.store.sharing.control({botId:'bot',id:proposal.id,actorPhoneId:'owner',expectedRevision:proposal.revision,action:'approve'})
  const original=f.store.reply({botId:'bot',groupId:'team',author:'router',purpose:'chat',text:approved.text,key:`sharing:${approved.fragmentId}:${approved.revision}`,sharingFragmentId:approved.fragmentId,sourceRefs:[{id:approved.fragmentId,version:approved.revision}],policyRevision:1})
  f.store.markReplySent(original.id);f.store.saveMessagingSourceRef('bot',original.id,'evt_shared')
  expect(await f.call('msg_send',{conversationId:'team',text:approved.text,opKey:'share-retry',sharingFragmentId:approved.fragmentId})).toMatchObject({state:'accepted',replyId:original.id,messageRef:'evt_shared'})
  expect(f.store.replies('bot')).toHaveLength(1);expect(f.sent).toEqual([])
  await expect(f.call('msg_send',{conversationId:'team',text:approved.text+'补入私料',opKey:'share-changed',sharingFragmentId:approved.fragmentId})).rejects.toThrow(/准确片段/)
 }finally{await f.close()}
})
test('Worker automatically discovers messaging tools, tracks read sources and sends only to its Router',async()=>{
 let f!:Awaited<ReturnType<typeof fixture>>
 f=await fixture(async()=>{f.store.conversations.source({id:'worker-source',botId:'bot',version:1,valid:true,audiences:['owner'],dependencies:[]});return{items:[{id:'worker-source',text:'worker history',messageRef:'evt_worker'}]}})
 try{
  await f.call('router_decide',routerCall({action:'start',feasibility:'can',replies:[],goal:'核查消息',delivery:'chat',newCase:{title:'核查',object:'消息',goal:'核查'},allowedOps:['read']}));f.finish.get('router')?.({id:'turn-router-1',status:'completed'});await until(()=>f.turns.has('worker'))
  expect(f.specs.get('worker')!.map(spec=>spec.name)).toEqual(expect.arrayContaining(names))
  await f.call('msg_read',{},'worker')
  const result=await f.call('msg_send',{text:'内部核查结论。',opKey:'worker-msg'},'worker') as any
  expect(result.state).toBe('queued_for_router');expect(f.sent.some(reply=>reply.text==='内部核查结论。')).toBe(false)
  const reply=f.store.replyRecord(result.replyId)!;expect(reply.author).toBe('worker');expect(reply.sourceRefs).toContainEqual({id:'worker-source',version:1})
  await expect(f.call('msg_rooms',{token:'admin'},'worker')).rejects.toThrow(/身份|authority/)
  await until(()=>(f.turns.get('router')??0)>=2)
  const delivery=await f.call('msg_send',{text:'核查结论已确认。',opKey:'worker-presentation'}) as any
  expect(delivery.state).toBe('accepted');expect(f.store.replyRecord(result.replyId)?.state).toBe('routed')
  expect(f.sent).toHaveLength(1);expect(f.sent[0]?.sourceReplyId).toBe(result.replyId)
 }finally{await f.close()}
})
test('each Worker model turn gets its own bounded messaging read budget',async()=>{
 const f=await fixture()
 try{
  await f.call('router_decide',routerCall({action:'start',feasibility:'can',replies:[],goal:'分轮核查消息',delivery:'chat',newCase:{title:'核查',object:'消息',goal:'核查'},allowedOps:['read']}))
  f.finish.get('router')?.({id:'turn-router-1',status:'completed'});await until(()=>f.turns.has('worker'))
  for(let read=0;read<8;read++)expect(await f.call('msg_rooms',{},'worker')).toEqual({items:[]})
  await expect(f.call('msg_rooms',{},'worker')).rejects.toThrow(/读取预算/)
  f.finish.get('worker')?.({id:'turn-worker-1',status:'completed'});await until(()=>(f.turns.get('worker')??0)>=2)
  for(let read=0;read<8;read++)expect(await f.call('msg_rooms',{},'worker')).toEqual({items:[]})
  await expect(f.call('msg_rooms',{},'worker')).rejects.toThrow(/读取预算/)
 }finally{await f.close()}
})
test('early Worker messaging calls wait for the new turn handle and old turn calls remain invalid',async()=>{
 const early:Array<Promise<unknown>>=[],old:Array<Promise<unknown>>=[]
 const f=await fixture(undefined,undefined,(options,threadId,turnId,n)=>{
  const current=options.onToolCall({threadId,turnId,callId:`early-${n}`,tool:'msg_rooms',arguments:{}})
  early.push(current);void current.catch(()=>{})
  if(n===2){const stale=options.onToolCall({threadId,turnId:'turn-worker-1',callId:'old-turn-during-start',tool:'msg_rooms',arguments:{}});old.push(stale);void stale.catch(()=>{})}
 })
 try{
  await f.call('router_decide',routerCall({action:'start',feasibility:'can',replies:[],goal:'核查跨轮通信',delivery:'chat',newCase:{title:'核查',object:'消息',goal:'核查'},allowedOps:['read']}))
  f.finish.get('router')?.({id:'turn-router-1',status:'completed'});await until(()=>early.length===1)
  expect(await early[0]).toEqual({items:[]})
  f.finish.get('worker')?.({id:'turn-worker-1',status:'completed'});await until(()=>early.length===2)
  expect(await early[1]).toEqual({items:[]})
  await expect(old[0]).rejects.toThrow(/轮次.*失效/)
  expect(f.calls.filter(call=>call.tool==='msg_rooms')).toHaveLength(2)
 }finally{await f.close()}
})
