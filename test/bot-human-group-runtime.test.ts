import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {ROUTER_INSTRUCTIONS,ROUTER_TOOLS} from '../src/cli/bot-runtime/router'
import type {RuntimeBot,RuntimeInbox} from '../src/cli/bot-runtime/types'
const cleanups:Array<()=>Promise<void>>=[]

test('completion links the current result after a membership change during execution',async()=>{
 const f=fixture(),task=await f.start()
 const before=f.store.conversations.get('b','g')!
 f.runtime.registerConversation('b',{...before,epoch:3,revision:2})
 const source=f.store.reply({botId:'b',groupId:'g',taskId:task.id,taskRevision:task.revision,inputId:task.originInputId,author:'worker',purpose:'result',text:'已完成。',key:'epoch-result',policyRevision:1})
 f.store.updateTask(task.id,{state:'completed'})
 f.store.presentWorkerReply('b',source.id,['已完成。'],'审核通过')
 const result=f.store.replies('b').find(r=>r.sourceReplyId===source.id)!
 ;(f.runtime as any).opts.sendReply=async(reply:any)=>{f.store.saveMessagingSourceRef('b',reply.id,'actual-result-ref')}
 await BotRuntimeService.prototype.flush.call(f.runtime,'b')
 expect(f.store.replyRecord(result.id)?.state).toBe('sent')
 await (f.runtime as any).syncGroupActivities()
 expect(f.published.at(-1)?.[2]).toMatchObject({state:'completed',resultMessageRef:'actual-result-ref',taskRevision:1,resultDelivery:{state:'accepted'}})
})

test('a delivery change during activity publication is published before synchronization settles',async()=>{
 const f=fixture(),task=await f.start()
 let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve)
 f.runtime.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async(...args:any[])=>{f.published.push(args);if(f.published.length===1)await gate}})
 const first=(f.runtime as any).syncGroupActivities()
 await Bun.sleep(5)
 f.store.updateTask(task.id,{state:'completed'})
 const second=(f.runtime as any).syncGroupActivities()
 release();await Promise.all([first,second])
 expect(f.published.at(-1)?.[2].state).toBe('completed')
})
afterEach(async()=>{for(const fn of cleanups.splice(0))await fn()})
function fixture(){
 const directory=mkdtempSync(join(tmpdir(),'human-group-')),store=new BotRuntimeStore(join(directory,'runtime.sqlite'))
 const bot:RuntimeBot={botId:'b',name:'Bot',groupId:'dm',ownerPhoneId:'owner',directory,sourceCwd:directory,platform:'codex',policyRevision:1,commandSandbox:true,workerAccessMode:'full-access',permissions:{version:1,directory:'.',read:'allow',create:'allow',edit:'allow',delete:'allow',execute:'allow',commanders:'owner',allowedPhoneIds:[]}}
 const runtime=new BotRuntimeService({store,rootDir:directory,getBot:()=>bot,tickMs:100000,sendReply:async()=>{},checkAccess:async()=>{throw Error('no project work in admission tests')},openTools(){throw Error('no project work in admission tests')}})
 ;(runtime as any).pump=async()=>{};(runtime as any).flush=async()=>{};(runtime as any).route=async()=>{}
 store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1})
 runtime.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'群',ownerPhoneId:'owner',roomOwnerId:'owner',commanderIds:['commander-human'],epoch:2,revision:1,active:true,fromSeq:0,roles:[]});runtime.view('b','owner')
 let current=true,seq=0;const published:any[]=[]
 let announcementGraph:any=undefined
 runtime.configureGroupChat({verifyGroupObservation:()=>current,publishActivity:async(...args:any[])=>{published.push(args)},readBlackboard:()=>({activities:[],agents:[],...(announcementGraph?{announcement:{type:'announcement',roomId:'g',membershipEpoch:2,text:'群公告',revision:1,messageRef:'ann-1',authorMemberId:'human',createdAt:1,graph:announcementGraph}}:{})})})
 const input=(extra:Partial<RuntimeInbox>={})=>{const source=store.receive({botId:'b',groupId:'g',seq:++seq,senderId:'owner',memberId:'human',author:'human',text:'自然语言要求',createdAt:seq,conversationEpoch:2,sourceMessageRef:`source-${seq}`,groupAddressing:{botIds:[],all:false},...extra});store.conversations.source({id:source.id,botId:'b',version:1,valid:true,audiences:['owner','g@2'],dependencies:[]});return source}
 const decision=(action='start',extra:Record<string,unknown>={})=>({action,feasibility:'can',replies:[],replyText:'',cancelReplyIds:[],basis:'',policyRevision:1,allowedOps:['read'],acceptance:[],exclusions:[],newCase:{title:'独立事项',object:'对象',goal:'目标'},goal:'本轮工作',delivery:'chat',...extra})
 const decide=(source:RuntimeInbox,d:any)=>(runtime as any).decide([source],d)
 const start=async(extra:Partial<RuntimeInbox>={})=>{const source=input(extra);await decide(source,decision());return store.tasks('b').at(-1)!}
 cleanups.push(async()=>{await runtime.close();store.close();rmSync(directory,{recursive:true,force:true})})
 return{runtime,store,bot,input,decision,decide,start,published,current:(value:boolean)=>current=value,setGraph:(graph:any)=>{announcementGraph=graph}}
}
test('ordinary chat installs no automatic group scheduler',()=>{const f=fixture();f.runtime.configureGroupCollaboration({context:()=>undefined,send:async()=>{},verifySource:()=>false});expect(f.runtime.groups).toBeUndefined()})
for(const groupAddressing of [{botIds:[],all:false},{botIds:['b'],all:false},{botIds:['other'],all:false},{botIds:[],all:true}])test(`Router can start independent work with any addressing hint: ${JSON.stringify(groupAddressing)}`,async()=>{const f=fixture(),task=await f.start({groupAddressing});expect(task.mandate.mode).toBe('execute');expect(task.requesterMemberId).toBe('human');expect((f.runtime as any).taskExecutionCurrent(task)).toBe(true)})
test('delegated human commander and peer bot can trigger work while unauthorized plain human is hard-blocked',async()=>{
 const f=fixture()
 const plainHuman=f.input({author:'human',senderId:'plain-human',memberId:'plain-member'})
 await f.decide(plainHuman,f.decision('reply',{replies:['可以讨论。']}))
 expect(f.store.tasks('b')).toHaveLength(0)
 await expect(f.decide(f.input({author:'human',senderId:'plain-human',memberId:'plain-member'}),f.decision())).rejects.toThrow(/指挥权/)
 const botTask=await f.start({author:'bot',senderId:'other',memberId:'other-member'})
 expect(botTask.requesterMemberId).toBe('other-member')
 expect(f.store.inbox(botTask.originInputId)).toMatchObject({author:'bot',senderId:'other'})
 const humanTask=await f.start({author:'human',senderId:'commander-human',memberId:'commander-member'})
 expect(humanTask.requesterMemberId).toBe('commander-member')
 expect(humanTask.mandate.ownerPhoneId).toBe('owner')
})
test('a valid observed Bot message enters Runtime with its actual author',()=>{const f=fixture(),source=f.runtime.receive('b',{groupId:'g',seq:500,senderId:'other-bot',memberId:'other-member',author:'bot',text:'我的建议',createdAt:500,conversationEpoch:2,sourceMessageRef:'observation'});expect(source).toMatchObject({senderId:'other-bot',author:'bot',state:'pending'})})
test('invalid source or expired membership prevents both a turn and further task execution',async()=>{const f=fixture(),task=await f.start();f.current(false);expect((f.runtime as any).taskExecutionCurrent(task)).toBe(false);await expect(f.decide(f.input(),f.decision())).rejects.toThrow();expect(f.store.tasks('b')).toHaveLength(1)})
test('Router can answer an existing question from a delegated human or peer bot while blocking unauthorized plain human',async()=>{
 const f=fixture(),task=await f.start()
 f.store.updateTask(task.id,{state:'waiting_user',question:{id:'q1',text:'请选',options:[],createdAt:1}})
 await expect(f.decide(f.input({author:'human',senderId:'plain-human',memberId:'plain-member'}),f.decision('answer',{taskId:task.id,expectedRevision:1,questionId:'q1'}))).rejects.toThrow(/指挥权/)
 const source=f.input({author:'bot',senderId:'other',memberId:'other-member'})
 await f.decide(source,f.decision('answer',{taskId:task.id,expectedRevision:1,questionId:'q1'}))
 expect(f.store.task(task.id)).toMatchObject({state:'queued',revision:2})
 expect(f.store.inputs(task.id)[0]).toMatchObject({inboxId:source.id,author:'bot'})
 expect(f.store.tasks('b')).toHaveLength(1)
})
test('a stale task revision still rejects a Router continuation',async()=>{const f=fixture(),task=await f.start();const source=f.input();await expect(f.decide(source,f.decision('append',{taskId:task.id,expectedRevision:5}))).rejects.toThrow(/版本/);expect(f.store.task(task.id)?.revision).toBe(1)})
test('Router stops and resumes an existing task from a peer bot while blocking unauthorized plain human',async()=>{
 const f=fixture(),task=await f.start()
 await expect(f.decide(f.input({author:'human',senderId:'plain-human',memberId:'plain-member'}),f.decision('stop',{taskId:task.id,expectedRevision:1}))).rejects.toThrow(/指挥权/)
 await f.decide(f.input({author:'bot',senderId:'other',memberId:'other-member'}),f.decision('stop',{taskId:task.id,expectedRevision:1}))
 expect(f.store.task(task.id)?.state).toBe('stopped')
 await f.decide(f.input({author:'bot',senderId:'other',memberId:'other-member'}),f.decision('resume',{taskId:task.id,expectedRevision:1}))
 expect(f.store.task(task.id)?.state).toBe('queued')
})
test('ordinary group Worker questions can use the existing Router fact answer mechanism',async()=>{const f=fixture(),task=await f.start();f.store.updateTask(task.id,{state:'waiting_user',question:{id:'q1',text:'请选',options:[],createdAt:1}});const reply=f.store.reply({botId:'b',groupId:'g',taskId:task.id,taskRevision:1,inputId:task.originInputId,author:'worker',purpose:'question',questionId:'q1',text:'请选',key:'question',policyRevision:1});f.store.answerWorkerQuestion('b',reply.id,task.id,1,'q1','历史中已有事实');expect(f.store.task(task.id)).toMatchObject({state:'queued',revision:2})})
test('automation preserves real group sources for peer bots while blocking unauthorized plain human',async()=>{
 const f=fixture()
 const unauthorized=f.input({author:'human',senderId:'plain-human',memberId:'plain-member'})
 await expect((f.runtime as any).automationTool(f.bot,{action:'create',slot:1,definition:{name:'检查',payload:'调查目录',schedule:{kind:'at',at:new Date(Date.now()+60000).toISOString()}}},[unauthorized])).rejects.toThrow(/指挥权/)
 const source=f.input({author:'bot',senderId:'other',memberId:'other-member'})
 const receipt=await (f.runtime as any).automationTool(f.bot,{action:'create',slot:1,definition:{name:'检查',payload:'调查目录',schedule:{kind:'at',at:new Date(Date.now()+60000).toISOString()}}},[source])
 const job=f.store.automations.get('b',receipt.job.id)
 expect(job.source).toMatchObject({groupId:'g',memberId:'other-member',inputIds:[source.id]})
 expect((f.runtime as any).automationAuthorized(job)).toBe(true)
 f.current(false)
 expect((f.runtime as any).automationAuthorized(job)).toBe(false)
})
test('normal task progress is shared without publishing private additions',async()=>{const f=fixture(),task=await f.start();await (f.runtime as any).syncGroupActivities();expect(f.published).toHaveLength(1);expect(f.published[0][2]).toMatchObject({taskId:task.id,state:'running',sourceMessageRef:f.store.inbox(task.originInputId)?.sourceMessageRef});f.store.updateTask(task.id,{summary:'PRIVATE SECRET'});const source=f.store.receive({botId:'b',groupId:'dm',seq:700,senderId:'owner',memberId:'human',author:'human',text:'PRIVATE SECRET',createdAt:700});f.store.acceptInput({inputId:source.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]});await (f.runtime as any).syncGroupActivities();expect(JSON.stringify(f.published)).not.toContain('PRIVATE SECRET')})
for (const [actual, shared] of [['completed','completed'],['stopped','cancelled'],['failed','failed']] as const) test(`public task with private continuation reconciles ${actual} after reconnect without private fields`, async()=>{
 const f=fixture(),task=await f.start();await (f.runtime as any).syncGroupActivities()
 const draft={...f.published[0][2],title:'公开标题',summary:'此前的公开进度'}
 f.store.groupBlackboard.applyActivity({type:'activity',roomId:'g',membershipEpoch:2,entry:{...draft,botId:'b',memberId:'agent',revision:4}}, {roomId:'g',messageRef:'old-running',actor:{memberId:'agent',botId:'b',ownerId:'owner',human:false},membershipEpoch:2,createdAt:1})
 const source=f.store.receive({botId:'b',groupId:'dm',seq:700,senderId:'owner',memberId:'human',author:'human',text:'PRIVATE SECRET',createdAt:700})
 f.store.acceptInput({inputId:source.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]})
 f.store.updateTask(task.id,{state:actual,title:'PRIVATE SECRET',summary:'PRIVATE SECRET',publicSummary:'PRIVATE SECRET',question:{id:'secret-question',text:'PRIVATE SECRET',options:[],createdAt:1}})
 f.runtime.detachGroupChat()
 f.runtime.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async(...args:any[])=>{f.published.push(args)}})
 await (f.runtime as any).syncGroupActivities()
 expect(f.published).toHaveLength(2)
 expect(f.published[1][2]).toMatchObject({taskId:task.id,state:shared,title:'公开标题',summary:actual==='completed'?'任务已完成。':actual==='stopped'?'任务已取消。':'任务执行失败。',sourceMessageRef:draft.sourceMessageRef})
 expect(JSON.stringify(f.published[1])).not.toContain('PRIVATE SECRET')
 expect(f.published[1][2].question).toBeUndefined();expect(f.published[1][2].resultMessageRef).toBeUndefined()
 await (f.runtime as any).syncGroupActivities();expect(f.published).toHaveLength(2)
 expect(f.store.task(task.id)?.state).toBe(actual)
})
test('private continuation never creates a new public task record',async()=>{
 const f=fixture(),task=await f.start(),source=f.store.receive({botId:'b',groupId:'dm',seq:700,senderId:'owner',memberId:'human',author:'human',text:'SECRET',createdAt:700})
 f.store.acceptInput({inputId:source.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]});f.store.updateTask(task.id,{state:'completed'})
 await (f.runtime as any).syncGroupActivities();expect(f.published).toHaveLength(0)
})
test('stopping stays running and recovering reports waiting without declaring cancellation before execution settles',async()=>{
 const f=fixture(),task=await f.start()
 f.store.updateTask(task.id,{state:'stopping'})
 await (f.runtime as any).syncGroupActivities();expect(f.published.at(-1)?.[2].state).toBe('running')
 f.store.updateTask(task.id,{state:'recovering',error:'远程终端清理未确认，请先核对后继续或停止。'})
 await (f.runtime as any).syncGroupActivities();expect(f.published.at(-1)?.[2]).toMatchObject({state:'waiting'})
 expect(f.published.at(-1)?.[2].summary).toContain('核对')
})
test('human commander stopping a recovering group task reconciles unknown runs, stops cleanly, and syncs cancelled; peer bot or unknown tool op cannot silently fake-stop',async()=>{
 const f=fixture(),task=await f.start()
 f.store.saveRun({id:'run_unknown',botId:'b',taskId:task.id,state:'unknown',createdAt:1,updatedAt:1} as any)
 f.store.updateTask(task.id,{state:'recovering',latestRunId:'run_unknown',error:'远程终端清理未确认'})
 // 1) Peer bot cannot auto-confirm stopping a recovering task (must throw instead of falsely replying stopped)
 await expect(f.decide(f.input({author:'bot',senderId:'other',memberId:'other-member',text:'停止吧'}),f.decision('stop',{taskId:task.id,expectedRevision:1}))).rejects.toThrow(/人类核对/)
 expect(f.store.task(task.id)?.state).toBe('recovering')
 // 2) If an unknown tool operation exists, even human stop must throw instead of silently keeping recovering
 f.store.saveOperation({id:'op_unknown',botId:'b',taskId:task.id,runId:'run_unknown',tool:'edit_file',operation:'edit',arguments:{path:'a.ts'},state:'unknown',policyRevision:1,createdAt:1,updatedAt:1} as any)
 await expect(f.decide(f.input({author:'human',senderId:'owner',memberId:'human',text:'停止任务'}),f.decision('stop',{taskId:task.id,expectedRevision:1}))).rejects.toThrow(/逐项核对/)
 expect(f.store.task(task.id)?.state).toBe('recovering')
 // 3) Once no unknown tool ops remain, human commander explicitly saying stop reconciles the unknown run, transitions to stopped, and syncs cancelled to blackboard
 f.store.saveOperation({id:'op_unknown',botId:'b',taskId:task.id,runId:'run_unknown',tool:'edit_file',operation:'edit',arguments:{path:'a.ts'},state:'reconciled',policyRevision:1,createdAt:1,updatedAt:2} as any)
 await f.decide(f.input({author:'human',senderId:'owner',memberId:'human',text:'停止任务吧'}),f.decision('stop',{taskId:task.id,expectedRevision:1}))
 expect(f.store.task(task.id)?.state).toBe('stopped')
 expect(f.store.runs('b').find(r=>r.id==='run_unknown')?.state).toBe('exited')
 await (f.runtime as any).syncGroupActivities()
 expect(f.published.at(-1)?.[2]).toMatchObject({taskId:task.id,state:'cancelled'})
})
test('a new membership epoch is not suppressed by the previous activity fingerprint',async()=>{
 const f=fixture(),task=await f.start();await (f.runtime as any).syncGroupActivities()
 const conversation=f.store.conversations.get('b','g')!
 f.runtime.registerConversation('b',{...conversation,epoch:3,windows:[{epoch:2,fromSeq:0},{epoch:3,fromSeq:0}]})
 await (f.runtime as any).syncGroupActivities();expect(f.published).toHaveLength(2)
 expect(f.published[1][2]).toMatchObject({taskId:task.id,state:'running'})
})
for(const invalid of ['activity-withdrawn','source-invalid'])test(`${invalid} prevents private terminal reconciliation`,async()=>{
 const f=fixture(),task=await f.start();await (f.runtime as any).syncGroupActivities()
 f.store.groupBlackboard.applyActivity({type:'activity',roomId:'g',membershipEpoch:2,entry:{...f.published[0][2],botId:'b',memberId:'agent',revision:1}},{roomId:'g',messageRef:'old-running',actor:{memberId:'agent',botId:'b',ownerId:'owner',human:false},membershipEpoch:2,createdAt:1})
 const source=f.store.receive({botId:'b',groupId:'dm',seq:700,senderId:'owner',memberId:'human',author:'human',text:'SECRET',createdAt:700})
 f.store.acceptInput({inputId:source.id,taskId:task.id,expectedRevision:1,kind:'append',replies:[]});f.store.updateTask(task.id,{state:'completed'})
 if(invalid==='activity-withdrawn')f.store.groupBlackboard.revoke('g','old-running');else f.current(false)
 await (f.runtime as any).syncGroupActivities();expect(f.published).toHaveLength(1)
})
test('Router policy delegates chat and work choices and exposes a readonly shared board',()=>{expect(ROUTER_INSTRUCTIONS).toContain('decides on its own whether to reply, stay silent, start work, or continue existing work');expect(ROUTER_INSTRUCTIONS).not.toContain('requiresOwnerAnswer');expect(JSON.stringify(ROUTER_TOOLS.find(tool=>tool.name==='messages'))).toContain('work_group_board')})

test('a group Bot source starts a real bounded Worker and reads under the digital person policy',async()=>{
 const {writeFileSync,readFileSync}=await import('node:fs')
 const directory=mkdtempSync(join(tmpdir(),'group-worker-policy-')),store=new BotRuntimeStore(join(directory,'runtime.sqlite'))
 writeFileSync(join(directory,'public.txt'),'actual public project data')
 const bot:RuntimeBot={botId:'b',name:'Bot',groupId:'dm',ownerPhoneId:'owner',directory,sourceCwd:directory,platform:'codex',policyRevision:1,commandSandbox:true,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 let invoke:((tool:string,args:Record<string,unknown>)=>Promise<any>)|undefined,finish=()=>{},payload:any,toolMember=''
 const runtime=new BotRuntimeService({store,rootDir:directory,getBot:()=>bot,tickMs:100000,sendReply:async()=>{},checkAccess:async()=>{throw Error('group author is not the tool authority')},openTools:(current,member,authorize)=>{toolMember=member;return{call:async(tool,args)=>{expect(tool).toBe('read_file');const granted=await authorize('read','read public file');expect(granted.directory).toBe(directory);return readFileSync(join(current.directory,String(args.path)),'utf8')},close(){}}},createClient:(role,options)=>{
  expect(role).toBe('worker');const done=new Promise<any>(resolve=>{finish=()=>resolve({id:'turn',status:'completed'})})
  return{initialize:async()=>{},startThread:async options=>{expect(options.tools.some(tool=>tool.name==='work_group_board')).toBe(true);expect(options.tools.some(tool=>tool.name==='work_group_review')).toBe(false);return 'thread'},resumeThread:async id=>id,startTurn:async(threadId,text)=>{payload=JSON.parse(text);invoke=(tool,args)=>options.onToolCall({threadId,turnId:'turn',callId:crypto.randomUUID(),tool,arguments:args});return{threadId,turnId:'turn',done}},steer:async()=>'',interrupt:async()=>finish(),close:async()=>finish()}
 }})
 ;(runtime as any).route=async()=>{}
 cleanups.push(async()=>{await runtime.close();store.close();rmSync(directory,{recursive:true,force:true})})
 store.saveSettings({...store.settings('b'),mode:'router-worker'})
 runtime.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async()=>{},readBlackboard:()=>({activities:[],agents:[],announcement:{type:'announcement',roomId:'g',membershipEpoch:1,text:'公开约定',revision:1,messageRef:'ann-1',authorMemberId:'owner-member',createdAt:1,graph:{version:1,edges:[{fromBotId:'other-bot',toBotId:'b',permissions:['command']}]}}})})
 runtime.registerConversation('b',{id:'g',botId:'b',kind:'group',name:'群',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[]})
 const source=runtime.receive('b',{groupId:'g',seq:1,senderId:'other-bot',memberId:'peer-member',author:'bot',text:'核对公开文件',createdAt:1,conversationEpoch:1,sourceMessageRef:'real-bot-source'})
 await (runtime as any).decide([source],{action:'start',feasibility:'can',replies:[],replyText:'',cancelReplyIds:[],basis:'',policyRevision:1,allowedOps:['read'],acceptance:[],exclusions:[],newCase:{title:'核对',object:'公开文件',goal:'核对'},goal:'核对公开文件',delivery:'chat'})
 for(let i=0;i<200&&!invoke;i++)await Bun.sleep(5)
 expect(invoke).toBeDefined();expect(payload.originalMessage).toMatchObject({author:'bot',senderId:'other-bot',memberId:'peer-member'})
 expect(await invoke!('work_group_board',{})).toMatchObject({announcement:{text:'公开约定'}})
 const receipt=await invoke!('project_read_file',{path:'public.txt'})
 for(let i=0;i<200&&store.operation(receipt.operationId)?.state!=='completed';i++)await Bun.sleep(5)
 expect(store.operation(receipt.operationId)).toMatchObject({state:'completed',result:'actual public project data'});expect(toolMember).toBe('peer-member')
 await expect(invoke!('project_edit_file',{path:'public.txt',old_text:'actual',new_text:'changed'})).rejects.toThrow(/授权范围/)
 expect(readFileSync(join(directory,'public.txt'),'utf8')).toBe('actual public project data')
})
