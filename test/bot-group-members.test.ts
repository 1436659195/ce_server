import { test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { ROUTER_TOOLS } from '../src/cli/bot-runtime/router'
import { silentMemoryClient } from './helpers/model-client'
import { routerCall } from './helpers/router-decision'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn() })
async function until(fn: () => boolean) { for (let n=0;n<200&&!fn();n++) await Bun.sleep(5); expect(fn()).toBe(true) }
function fixture(args: Record<string,unknown> = {}) {
 // 用系统临时目录:指到仓库外的 .task-* 临时目录会让干净 clone 上直接 ENOENT。
 const dir=mkdtempSync(join(tmpdir(),'ce-group-members-'))
 const store=new BotRuntimeStore(join(dir,'db.sqlite'))
 const bot: RuntimeBot={botId:'b',name:'B',groupId:'dm',ownerPhoneId:'owner',sourceCwd:dir,directory:dir,platform:'codex',policyRevision:1,commandSandbox:true,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 const results: any[]=[]; const errors:string[]=[]; const toolSets:string[][]=[]
 const service=new BotRuntimeService({rootDir:dir,store,getBot:()=>bot,sendReply:async()=>{},checkAccess:async()=>{throw Error('no worker')},openTools:()=>{throw Error('no worker')},tickMs:5,routerQuietMs:0,routerMaxWaitMs:0,createClient:(_role,options)=>{
  if(_role==='memory') return silentMemoryClient()
  let gate=false
  return { initialize:async()=>{}, startThread:async p=>{gate=p.tools.length===0;toolSets.push(p.tools.map(t=>t.name));return 'thread'},resumeThread:async id=>id,
   startTurn:async(threadId,_text)=>{const turnId=String(Date.now());const done=Promise.resolve().then(async()=>{
    if(gate)return {id:turnId,status:'completed',items:[{type:'agentMessage',text:'{"decision":"relevant"}'}]}
    try { results.push(await options.onToolCall({threadId,turnId,callId:'query',tool:'group_members',arguments:args})) } catch(e) { errors.push((e as Error).message) }
    await options.onToolCall({threadId,turnId,callId:'decision',tool:'router_decide',arguments:routerCall({action:'reply',replyText:'已核对公开资料。'})})
    return {id:turnId,status:'completed'}
   });return {threadId,turnId,done}},steer:async()=>'',interrupt:async()=>{},close:async()=>{} }
 }})
 store.saveSettings({...store.settings('b'),mode:'router-worker',profile:'PRIVATE PROFILE SECRET',revision:1})
 const register=(id='g',patch:Record<string,unknown>={})=>service.registerConversation('b',{id,botId:'b',kind:'group',name:id,ownerPhoneId:'owner',epoch:1,revision:0,active:true,fromSeq:0,rolesReady:true,roles:[{botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'',description:'',revision:0}],members:[{memberId:'human',name:'Owner',human:true,phoneId:'SECRET PHONE'}, {memberId:'mb',name:'B',botId:'b',machineId:'machine',human:false,privateProfile:'DO NOT DISCLOSE'}],...patch} as any)
 service.configureGroupChat({verifyGroupObservation:(_botId,input)=>input.author==='human'&&input.senderId==='owner'&&input.memberId==='human'&&input.sourceMessageRef===`fixture:${input.groupId}:${input.seq}`,publishActivity:async()=>{}})
 register();register('other')
 const send=async(groupId='g')=>{const seq=Date.now();const m=service.receive('b',{groupId,seq,sourceMessageRef:`fixture:${groupId}:${seq}`,author:'human',text:'查看成员资料',senderId:'owner',memberId:'human',createdAt:Date.now(),mentioned:true});await until(()=>store.inbox(m.id)?.state==='routed')}
 cleanups.push(async()=>{await service.close();store.close();rmSync(dir,{recursive:true,force:true})})
 return {store,service,register,send,results,errors,toolSets}
}
test('Router exposes independent member tool alongside chat history',()=>{
 expect(ROUTER_TOOLS.map(t=>t.name)).toContain('group_members');expect(ROUTER_TOOLS.map(t=>t.name)).toContain('chat_read')
})
test('current group query returns humans and public Bot fields without private identity or profile',async()=>{
 const f=fixture();await f.send();expect(f.errors).toEqual([]);expect(f.results[0]).toMatchObject({conversationId:'g',members:[{memberId:'human',human:true},{memberId:'mb',botId:'b',role:'',description:'',roleStatus:'unset',descriptionStatus:'unset'}],completeness:'complete'})
 expect(JSON.stringify(f.results)).not.toContain('SECRET');expect(JSON.stringify(f.results)).not.toContain('DO NOT DISCLOSE');expect(f.toolSets.some(s=>s.length===0)).toBe(false);expect(f.toolSets.some(s=>s.includes('group_members')&&s.includes('chat_search'))).toBe(true)
 const source=f.store.conversations.policy('b',f.results[0].id)!;expect(source.audiences).toContain('g@1');expect(source.audiences).not.toContain('other@1')
})
test('owner DM can explicitly query a joined group, group cannot query another group',async()=>{
 const dm=fixture({conversationId:'other'});await dm.send('dm');expect(dm.errors).toEqual([]);expect(dm.results[0].conversationId).toBe('other')
 const group=fixture({conversationId:'other'});await group.send();expect(group.results).toEqual([]);expect(group.errors.join()).toContain('当前群')
})
test('unknown, inactive, removed self, and mismatched owner groups deny access',async()=>{
 for(const patch of [null,{active:false},{roles:[]},{ownerPhoneId:'stranger'}]) {
  const f=fixture({conversationId:'target'});if(patch) {if(patch.ownerPhoneId) {f.store.conversations.save({id:'target',botId:'b',kind:'group',name:'hidden',ownerPhoneId:'stranger',epoch:1,revision:0,active:true,fromSeq:0,roles:[]})}else f.register('target',patch)}
  await f.send('dm');expect(f.results).toEqual([]);expect(f.errors.length).toBeGreaterThan(0)
 }
})
test('unavailable roles do not pretend to be unset, old roster is partial, invalid paging rejects',async()=>{
 const a=fixture();a.register('g',{rolesReady:false});await a.send('dm'); // DM must choose an explicit group
 expect(a.results).toEqual([])
 const b=fixture({conversationId:'g'});b.register('g',{rolesReady:false,members:undefined});await b.send('dm');expect(b.results[0]).toMatchObject({completeness:'partial',members:[{roleStatus:'unavailable',descriptionStatus:'unavailable'}]})
 const c=fixture({offset:-1});await c.send();expect(c.results).toEqual([]);expect(c.errors.length).toBe(1)
})
test('member source invalidates on role edit and membership removal',async()=>{
 const f=fixture();await f.send();const id=f.results[0].id;const v=f.store.conversations.policy('b',id)!.version
 f.register('g',{revision:1,roles:[{botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'QA',description:'公开测试',revision:1}]});expect(f.store.conversations.policy('b',id)!.version).toBeGreaterThan(v)
 f.register('g',{epoch:2,revision:1,active:false});expect(f.store.conversations.canUse('b',id,'owner')).toBe(false)
})

test('member filter and bounded pagination report current versions',async()=>{
 const f=fixture({offset:1,limit:1});await f.send();expect(f.results[0]).toMatchObject({membershipEpoch:1,roleRevision:0,total:2,members:[{memberId:'mb'}],hasMore:false})
 const exact=fixture({memberId:'human'});await exact.send();expect(exact.results[0].members).toEqual([{memberId:'human',name:'Owner',human:true}])
 const missing=fixture({memberId:'absent'});await missing.send();expect(missing.results[0]).toMatchObject({total:0,members:[],hasMore:false})
})
test('heartbeat observation does not invalidate unchanged member source, changed name does',()=>{
 const f=fixture();const id='group-members:g';const v=f.store.conversations.policy('b',id)!.version
 f.register('g',{membersObservedAt:123});expect(f.store.conversations.policy('b',id)!.version).toBe(v)
 f.register('g',{name:'renamed'});expect(f.store.conversations.policy('b',id)!.version).toBe(v+1)
})
test('public group data cannot be reused into another group through source derivation',async()=>{
 const f=fixture({conversationId:'other'});await f.send('dm');const id=f.results[0].id;const p=f.store.conversations.policy('b',id)!
 f.store.conversations.derive('b','derived-member-summary',[{id,version:p.version}])
 expect(f.store.conversations.canUse('b','derived-member-summary','owner')).toBe(true)
 expect(f.store.conversations.canUse('b','derived-member-summary','other@1')).toBe(true)
 expect(f.store.conversations.canUse('b','derived-member-summary','g@1')).toBe(false)
 f.register('other',{epoch:2,active:false});expect(f.store.conversations.canUse('b','derived-member-summary','owner')).toBe(false)
})
test('member snapshot and its source version commit together or roll back together',()=>{
 const f=fixture();const original=f.store.conversations.source.bind(f.store.conversations)
 try {
  f.store.conversations.source=()=>{throw new Error('source storage unavailable')}
  expect(()=>f.register('g',{revision:1})).toThrow('source storage unavailable')
  expect(f.store.conversations.get('b','g')!.revision).toBe(0)
 }finally{f.store.conversations.source=original}
})

test('mixed public slots return configured duties despite unavailable peer',async()=>{
 const f=fixture({conversationId:'g'})
 f.register('g',{rolesReady:false,roles:[
  {botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'开发负责人',description:'负责平台开发',revision:1,publicReady:true},
  {botId:'bad',memberId:'bad-seat',machineId:'machine',name:'Bad',role:'',description:'',revision:1,publicReady:false}],
  members:[{memberId:'mb',name:'B',human:false,botId:'b',machineId:'machine'},{memberId:'bad-seat',name:'Bad',human:false,botId:'bad',machineId:'machine'}]})
 await f.send('dm')
 expect(f.results[0]).toMatchObject({completeness:'partial',members:[
  {role:'开发负责人',description:'负责平台开发',roleStatus:'set',descriptionStatus:'set'},
  {role:'',description:'',roleStatus:'unavailable',descriptionStatus:'unavailable'}]})
})
test('missing roster role is partial and empty fields remain independent',async()=>{
 const f=fixture()
 f.register('g',{roles:[{botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'',description:'公开职责',revision:1}],members:[{memberId:'mb',name:'B',human:false,botId:'b',machineId:'machine'},{memberId:'missing',name:'Missing',human:false,botId:'missing'}]})
 await f.send()
 expect(f.results[0]).toMatchObject({completeness:'partial',members:[{roleStatus:'unset',descriptionStatus:'set',description:'公开职责'},{roleStatus:'unavailable'}]})
})

test('formal Router returns whitelisted public onboarding role and duties with provenance',async()=>{
 const f=fixture()
 f.register('g',{roles:[{botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'项目负责人',description:'平台开发',publicReady:true,roleSource:'onboarding_public',revision:0}]})
 await f.send()
 expect(f.errors).toEqual([])
 expect(f.results[0].members[1]).toMatchObject({role:'项目负责人',description:'平台开发',roleStatus:'set',descriptionStatus:'set',roleSource:'onboarding_public'})
 expect(JSON.stringify(f.results)).not.toContain('PRIVATE')
 const id=f.results[0].id,source=f.store.conversations.policy('b',id)!
 f.store.conversations.derive('b','job-summary',[{id,version:source.version}])
 f.register('g',{roles:[{botId:'b',memberId:'mb',machineId:'machine',name:'B',role:'项目负责人',description:'维护平台',publicReady:true,roleSource:'onboarding_public',revision:0}]})
 expect(f.store.conversations.policy('b',id)!.version).toBeGreaterThan(source.version)
 expect(f.store.conversations.canUse('b','job-summary','g@1')).toBe(false)
 expect(f.store.conversations.canUse('b',id,'other@1')).toBe(false)
})
