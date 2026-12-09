import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot, RuntimeReply } from '../src/cli/bot-runtime/types'
const MINUTE=60_000
const cleanup: Array<() => Promise<void>>=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f()})
async function until(f:()=>boolean){for(let i=0;i<300&&!f();i++)await Bun.sleep(5);expect(f()).toBe(true)}
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'ce-proactive-runtime-')),store=new BotRuntimeStore(join(root,'db'))
 const bot:RuntimeBot={botId:'b',name:'小林',ownerPhoneId:'o',groupId:'dm',directory:root,sourceCwd:root,platform:'codex',policyRevision:1,commandSandbox:false,permissions:{version:1,directory:'.',read:'allow',create:'allow',edit:'allow',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1})
 let now=Date.parse('2026-11-28T02:00:00Z'),seq=0,retired=false
 let delivery:Promise<void>|undefined,releaseDelivery:(()=>void)|undefined
 const sent:RuntimeReply[]=[],turns:Array<{context:any;call:(tool:string,args:Record<string,unknown>)=>Promise<any>;decide:(args:Record<string,unknown>)=>Promise<any>;finish:(text?:string)=>void}>=[]
 const service=new BotRuntimeService({store,rootDir:root,tickMs:3_600_000,routerQuietMs:0,bubbleGapMs:0,automationNow:()=>now,getBot:()=>{if(retired)throw Error('Bot 未配置 owner 权限或已注销');return bot},sendReply:async r=>{if(r.proactiveRunId)await delivery;sent.push(r)},purgeSessions:async()=>{},checkAccess:async()=>{throw Error('no worker')},openTools:()=>{throw Error('no worker')},createClient:(role,opts)=>{
  let resolve:((v:CodexTurn)=>void)|undefined
  return{initialize:async()=>{},startThread:async()=>role,resumeThread:async id=>id,startTurn:async(threadId,text)=>{
   const turnId=crypto.randomUUID(),done=new Promise<CodexTurn>(r=>{resolve=r}),finish=(text='')=>resolve!({id:turnId,status:'completed',items:[{type:'agentMessage',text}]})
   const call=(tool:string,args:Record<string,unknown>)=>opts.onToolCall({threadId,turnId,callId:crypto.randomUUID(),tool,arguments:args})
   if(role==='router')turns.push({context:text.startsWith('{')?JSON.parse(text):text,call,decide:args=>call('router_decide',{decision:{action:'reply'},feasibility:'can',replies:[],...args}),finish});else finish()
   return{threadId,turnId,done}
  },steer:async()=>'',interrupt:async()=>{},close:async()=>{resolve?.({id:'closed',status:'interrupted'})}}
 }})
 cleanup.push(async()=>{releaseDelivery?.();await service.close();store.close();rmSync(root,{recursive:true,force:true})})
 return{service,store,bot,sent,turns,now:()=>now,advance:(n:number)=>{now+=n},blockDelivery:()=>{delivery=new Promise<void>(resolve=>{releaseDelivery=resolve});return()=>releaseDelivery!()},retire:()=>{retired=true},routing:()=>(service as any).routerBusy.get('b') as Promise<void>|undefined,send:(text:string)=>service.receive('b',{groupId:'dm',seq:++seq,senderId:'o',memberId:'m',text,createdAt:now}),enable:()=>service.configure('b','o',store.settings('b').revision,{proactive:{enabled:true,timezone:'Asia/Shanghai',expectedRevision:store.proactive.get(bot).revision,requestId:'enable'}})}
}
test('idle planning and due review use real Router without manufacturing user messages or automation',async()=>{
 const f=fixture();await f.enable();const input=f.send('日志问题帮我看一下');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['先检查这处报错。']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 f.advance(10*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 const plan=f.turns[1];expect(plan.context.trigger).toBe('proactive_contact');expect(plan.context.proactiveTrigger.kind).toBe('plan');expect(plan.context.currentMessages).toEqual([])
 expect(plan.context.instruction).toContain('quiet for at least 10 minutes')
 expect(plan.context.instruction).toContain('call router_decide')
 expect(plan.context.instruction).toContain('replies=[]')
 await expect(plan.call('automation',{action:'list'})).rejects.toThrow()
 await plan.decide({proactive:{kind:'schedule',at:new Date(f.now()+30*MINUTE).toISOString(),expiresAt:new Date(f.now()+90*MINUTE).toISOString(),topic:'日志排查',approach:'问解决情况',reason:'用户提供了日志',refs:[{kind:'message',id:input.id}]}});plan.finish();await Bun.sleep(0)
 await until(()=>f.service.view('b','o').proactive?.decision==='scheduled')
 f.advance(30*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===3)
 const due=f.turns[2];expect(due.context.proactiveTrigger.kind).toBe('review')
 expect(due.context.instruction).toContain('scheduled proactive contact is due')
 expect(due.context.instruction).toContain('already resolved')
 expect(due.context.instruction).toContain('send')
 await due.decide({proactive:{kind:'send'},replies:['日志里的问题后来解决了吗？']});due.finish();await until(()=>f.sent.length===2)
 expect(f.store.messages('b')).toHaveLength(1);expect(f.store.automations.jobs('b')).toHaveLength(0)
 expect(f.service.view('b','o').proactive?.decision).toBe('waiting_reply')
})
test('a prose-only planning turn is nudged with the same explicit contact task and can commit silently',async()=>{
 const f=fixture();await f.enable();f.send('安装命令已经收到，谢谢');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['好。']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 expect(f.turns[0].context.instruction).toBeUndefined()
 f.advance(10*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 f.turns[1].finish('当前没有需要主动跟进的新事项。');await until(()=>f.turns.length===3)
 const nudge=f.turns[2];expect(nudge.context).toContain('主动联系决定')
 expect(nudge.context).toContain('call router_decide')
 expect(nudge.context).toContain('replies=[]')
 expect(nudge.context).toContain('wait_user')
 await nudge.decide({proactive:{kind:'wait_user',reason:'安装命令已经交付，等待新问题'}});nudge.finish()
 await until(()=>f.service.view('b','o').proactive?.decision==='review_at')
 expect(f.sent).toHaveLength(1);expect(f.store.messages('b')).toHaveLength(1)
 expect(f.store.automations.jobs('b')).toHaveLength(0)
 expect(f.store.proactive.get(f.bot).failures).toBe(0)
})
test('owner settings round-trip optional contact hours and advertise their capability',async()=>{
 const f=fixture(),hours={start:'22:30',end:'06:15'}
 const view=await f.service.configure('b','o',f.store.settings('b').revision,{proactive:{enabled:true,timezone:'Asia/Shanghai',hours,expectedRevision:0,requestId:'hours'}})
 expect(view.capabilities.proactiveContactHours).toBe(1)
 expect(view.proactive?.hours).toEqual(hours)
 await expect(f.service.configure('b','stranger',0,{proactive:{enabled:true,hours:null,expectedRevision:1,requestId:'other'}})).rejects.toThrow(/owner/)
 const cleared=await f.service.configure('b','o',f.store.settings('b').revision,{proactive:{enabled:true,hours:null,expectedRevision:view.proactive!.revision,requestId:'all-day'}})
 expect(cleared.proactive?.hours).toBeUndefined()
 expect(cleared.proactive?.enabled).toBe(true)
})
test('normal owner disable is durable while user reminders remain enabled',async()=>{
 const f=fixture();await f.enable();const input=f.send('半小时后提醒我开会，以后不要主动找我');await until(()=>f.turns.length===1)
 const receipt=await f.turns[0].call('automation',{action:'create',slot:1,definition:{name:'开会',payload:'提醒开会',schedule:{kind:'at',at:new Date(f.now()+30*MINUTE).toISOString()}}})
 await f.turns[0].decide({proactiveControl:{action:'disable',sourceInboxId:input.id,quote:'以后不要主动找我'},replies:['好，主动联系已关闭，会议提醒已设好。']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 expect(f.service.view('b','o').proactive?.enabled).toBe(false)
 expect(f.store.automations.get('b',receipt.job.id).status).toBe('enabled')
 f.advance(MINUTE);f.send('刚才那条日志是什么情况？');await until(()=>f.turns.length===2)
 await f.turns[1].decide({replies:['日志显示请求超时。']});f.turns[1].finish();await until(()=>f.sent.length===2);await f.service.flush('b')
 expect(f.service.view('b','o').proactive?.enabled).toBe(false)
 f.advance(29*MINUTE);f.service.pollProactive();await Bun.sleep(20);expect(f.turns).toHaveLength(2)
 await f.service.pollAutomations();await until(()=>f.turns.length===3)
 expect(f.turns[2].context.trigger).toBe('automation_event')
 expect(f.turns[2].context.automationEvent.jobId).toBe(receipt.job.id)
 await f.turns[2].decide({replies:['到开会时间了。']});f.turns[2].finish();await until(()=>f.sent.length===3);await f.service.flush('b')
 expect(f.sent[2].automationOccurrenceId).toBeDefined();expect(f.sent[2].proactiveRunId).toBeUndefined()
 expect(f.service.view('b','o').proactive?.enabled).toBe(false)
})
test('a new real message supersedes a stale proactive inference before it can send',async()=>{
 const f=fixture();await f.enable();f.send('刚才的错误再看看');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['我看到了。']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 f.advance(10*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 f.send('已经解决，不用问了')
 expect(await f.turns[1].decide({proactive:{kind:'wait_user',reason:'等用户'},replies:[]})).toMatchObject({superseded:true})
 f.turns[1].finish();await until(()=>f.turns.length===3)
 expect(f.turns[2].context.trigger).toBe('user_messages');expect(f.sent).toHaveLength(1)
})
test('retiring during autonomous inference settles routing and permanently purges its state',async()=>{
 const f=fixture();await f.enable();f.send('日志发来了');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['我看到了。']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 f.advance(10*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 const routing=f.routing()!;expect(routing).toBeDefined()
 const settled=routing.then(()=>({ok:true}),error=>({error:String(error)}))
 f.retire();await expect(f.service.purgeBot('b',{platform:'codex'})).resolves.toBeUndefined()
 expect(await settled).toEqual({ok:true});expect(f.store.isPurged('b')).toBe(true)
 expect(f.store.enabledBots()).toEqual([]);expect(f.store.proactive.due(f.now()+24*60*MINUTE)).toEqual([])
 expect(f.store.messages('b')).toEqual([]);expect(f.store.pendingReplies('b')).toEqual([])
})
test('revoking contact evidence during due inference releases the durable lease',async()=>{
 const f=fixture();await f.enable();const input=f.send('日志问题还在排查');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['先检查这处报错。'],proactive:{kind:'schedule',at:new Date(f.now()+30*MINUTE).toISOString(),expiresAt:new Date(f.now()+90*MINUTE).toISOString(),topic:'日志排查',approach:'问结果',reason:'用户仍在排查',refs:[{kind:'message',id:input.id}]}})
 f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 f.advance(30*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 const routing=f.routing()!;f.store.revokeInbox(input.id,f.now())
 expect(await f.turns[1].decide({proactive:{kind:'wait_user',reason:'原始依据撤回'}})).toMatchObject({superseded:true})
 f.turns[1].finish();await expect(routing).resolves.toBeUndefined()
 expect(f.store.proactive.get(f.bot).lease).toBeUndefined();expect(f.sent).toHaveLength(1)
 f.send('我重新发一下日志');await until(()=>f.turns.length===3)
 expect(f.turns[2].context.trigger).toBe('user_messages')
 await f.turns[2].decide({replies:['好的，发过来吧。']});f.turns[2].finish();await until(()=>f.sent.length===2)
})
test('a late delivery receipt clears uncertainty after a new owner conversation',async()=>{
 const f=fixture();await f.enable();const input=f.send('日志问题还在排查');await until(()=>f.turns.length===1)
 await f.turns[0].decide({replies:['先检查报错。'],proactive:{kind:'schedule',at:new Date(f.now()+30*MINUTE).toISOString(),expiresAt:new Date(f.now()+90*MINUTE).toISOString(),topic:'日志排查',approach:'问结果',reason:'日志待确认',refs:[{kind:'message',id:input.id}]}})
 f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 const release=f.blockDelivery();f.advance(30*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===2)
 await f.turns[1].decide({proactive:{kind:'send'},replies:['日志里的问题解决了吗？']});f.turns[1].finish()
 await until(()=>f.store.pendingReplies('b').some(r=>!!r.proactiveRunId&&r.attemptedAt!==undefined))
 f.send('已经解决了，我们聊聊别的');await until(()=>f.turns.length===3)
 await f.turns[2].decide({replies:['好，你想聊什么？']});f.turns[2].finish()
 release();await until(()=>f.sent.length===3);await f.service.flush('b')
 expect(f.service.view('b','o').proactive?.decision).toBe('unplanned')
 f.advance(4*60*MINUTE);f.service.pollProactive();await until(()=>f.turns.length===4)
 expect(f.turns[3].context.proactiveTrigger.kind).toBe('plan')
 await f.turns[3].decide({proactive:{kind:'wait_user',reason:'等待新话题'}});f.turns[3].finish()
})

test('expression state is accepted with the action, decays and is removed by retirement',async()=>{
 const f=fixture();await f.enable();f.send('今天终于处理完了');await until(()=>f.turns.length===1)
 const expression={emotion:'relieved',intensity:0.8,reason:'这一轮工作完成'}
 await f.turns[0].decide({expression,replies:['终于可以松口气了😮‍💨']});f.turns[0].finish();await until(()=>f.sent.length===1);await f.service.flush('b')
 f.advance(60*MINUTE);f.send('现在怎么样');await until(()=>f.turns.length===2)
 expect(Object.keys(f.turns[1].context.expression).sort()).toEqual(['emotion','intensity','reason','updatedAt'])
 expect(f.turns[1].context.expression.emotion).toBe('relieved')
 expect(f.turns[1].context.expression.intensity).toBeCloseTo(0.4)
 expect(f.turns[1].context.localTime).toContain('Asia/Shanghai')
 expect(f.turns[1].context.roleContext.ref).toMatchObject({kind:'context',id:'b',version:1})
 await expect(f.turns[1].decide({expression:{...expression,intensity:2}})).rejects.toThrow()
 await f.turns[1].decide({replies:['好多啦。']});f.turns[1].finish();await until(()=>f.sent.length===2);await f.service.flush('b')
 f.advance(12*60*MINUTE);f.send('早');await until(()=>f.turns.length===3)
 expect(f.turns[2].context.expression.emotion).toBe('neutral')
 await f.turns[2].decide({expression:{emotion:'curious',intensity:0.5,reason:'想聊新话题'}});f.turns[2].finish();await f.service.flush('b')
 await f.service.purgeBot('b')
 const db=new (require('bun:sqlite').Database)(f.store.path)
 try{expect(db.query('SELECT count(*) n FROM controls WHERE bot_id=?').get('b').n).toBe(0)}finally{db.close()}
})
