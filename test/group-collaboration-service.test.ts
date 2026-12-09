import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { GroupCollaborationStore } from '../src/cli/bot-runtime/group-collaboration-store'
import { GroupCollaborationService, type GroupCollaborationServiceOptions } from '../src/cli/bot-runtime/group-collaboration-service'
import { GroupPlanningError } from '../src/cli/bot-runtime/group-collaboration-errors'
import type { GroupActor, GroupCollaborationCommand, GroupCollaborationDelivery, GroupCollaborationPayload, GroupRoomContext, GroupWorkProposal, LiveAgentCard } from '../src/shared/group-collaboration'

const human: GroupActor = { memberId: 'mh', ownerId: 'owner', human: true }
const agents: GroupActor[] = ['a','b','c'].map(v=>({memberId:`m${v}`,botId:v,machineId:`machine-${v}`,ownerId:'owner',human:false}))
const context: GroupRoomContext = { roomId: 'r', ownerId: 'owner', membershipEpoch: 1, active: true, members: [human,...agents] }
const proposal = (id='job', readOnly=false): GroupWorkProposal => ({id,title:id,goal:`do ${id}`,requiredCapabilities:readOnly?['read']:['write'],workspaceTags:[],dependsOn:[],readOnly})
const delivery = (actor=human, ref='owner-message'): GroupCollaborationDelivery => ({roomId:'r',messageRef:ref,actor,membershipEpoch:1,createdAt:100})
const command = (action:string, extra:Record<string,unknown>={}): GroupCollaborationCommand => ({type:'command',opId:`op-${action}`,roomId:'r',cardId:'card',membershipEpoch:1,goalEpoch:1,expectedRevision:0,action,...extra} as GroupCollaborationCommand)
const live = (id:string): LiveAgentCard => ({botId:id,memberId:`m${id}`,platform:id==='b'?'claude':'codex',machineLabel:`machine-${id}`,role:'tester',description:'public',capabilities:['read','write'],workspaceTags:[],reach:'online',activeTasks:id==='a'?2:0,experienceTags:[{tag:'job',verifiedUses:id==='a'?5:1}],revision:1,observedAt:100,expiresAt:200000,collaborationVersion:1})
function fixture(overrides:Partial<GroupCollaborationServiceOptions>={}) {
  const db=new Database(':memory:'),store=new GroupCollaborationStore(db),sent:Array<{bot:string,payload:GroupCollaborationPayload}>=[],executions:string[]=[],stopped:string[]=[]
  let now=100
  const options:GroupCollaborationServiceOptions={store,localBotIds:()=>['a','b','c'],context:()=>context,agentCard:(id)=>live(id),now:()=>now,
    send:async(bot,_room,payload)=>{sent.push({bot,payload})},plan:async()=>[proposal()],
    evaluate:async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:'can_do',reason:'verified',itemIds:card.items.map(v=>v.id),factIds:[],at:now}),
    execute:async(id,_card,item)=>{executions.push(`${id}:${item.id}`);return{taskId:`task-${id}-${item.id}`}},stop:async(_id,task)=>{stopped.push(task);return{exited:true,unknown:false}},
    executionStatus:()=>({state:'running',exited:false,unknown:false}),...overrides}
  const service=new GroupCollaborationService(options)
  return{db,store,service,sent,executions,stopped,options,setNow:(n:number)=>{now=n}}
}
async function create(f:ReturnType<typeof fixture>,extra:Record<string,unknown>={}) {
  await f.service.handle(command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma',...extra}),delivery(),'a')
  for(let i=0;i<3;i++)await f.service.tick()
  return f.store.get('r','card')!
}
async function confirm(f:ReturnType<typeof fixture>,branch='all'){
 const c=f.store.get('r','card')!
 await f.service.handle(command('confirm',{expectedRevision:c.revision,branch}),delivery(human,'confirm'),'a')
 await f.service.tick()
}

describe('group collaboration authority and feasibility',()=>{
 test('a business-rejected public result remains a visible failed delivery and is never marked sent',async()=>{
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'x'.repeat(4001),checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await create(f);await confirm(f);for(let i=0;i<3;i++)await f.service.tick()
  expect(f.store.executions()[0]!.resultDigest).toBeUndefined()
  expect(f.store.settings<{state:string;error?:string}>('result-delivery:')[0]!.value).toMatchObject({state:'failed'})
  expect(f.store.get('r','card')!.blockers.some(b=>b.id.startsWith('delivery-')&&!b.resolved)).toBe(true)
  await f.service.close();f.db.close()
 })
 for(const accepted of [false,true])test(`remote result delivery waits for an authenticated ${accepted?'accepted':'rejected'} coordinator receipt`,async()=>{
  const agentCard=(id:string)=>({...live(id),platform:'same',experienceTags:[{tag:'job',verifiedUses:id==='b'?9:0}]})
  const coordinator=fixture({agentCard});await create(coordinator);await confirm(coordinator)
  const f=fixture({localBotIds:()=>['b'],agentCard,executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'remote output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await f.service.handle(command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(),'b')
  await f.service.handle({type:'snapshot',card:coordinator.store.get('r','card')!},delivery(agents[0]!, 'running-snapshot'),'b')
  for(let i=0;i<4;i++)await f.service.tick()
  const result=f.sent.find(v=>v.payload.type==='command'&&v.payload.action==='result')!.payload as Extract<GroupCollaborationCommand,{action:'result'}>
  expect(f.store.executions()[0]!.resultDigest).toBeUndefined()
  expect(f.store.settings<{state:string}>('result-delivery:')[0]!.value.state).toBe('awaiting_ack')
  const receipt={type:'receipt' as const,roomId:'r',cardId:'card',opId:result.opId,accepted,revision:10,coordinatorMemberId:'ma',...(!accepted?{error:'invalid_public_result'}:{})}
  await expect(f.service.handle(receipt,delivery(agents[2]!, 'forged-ack'),'b')).rejects.toThrow('invalid_coordinator_receipt')
  await f.service.handle(receipt,delivery(agents[0]!, 'real-ack'),'b')
  expect(f.store.settings<{state:string}>('result-delivery:')[0]!.value.state).toBe(accepted?'sent':'failed')
  if(accepted)expect(f.store.executions()[0]!.resultDigest).toBeString()
  else{
    expect(f.store.executions()[0]!.resultDigest).toBeUndefined();await f.service.tick()
    expect(f.sent.some(v=>v.payload.type==='command'&&v.payload.action==='blocker'&&v.payload.blocker.id.startsWith('delivery-'))).toBe(true)
  }
  await coordinator.service.close();coordinator.db.close();await f.service.close();f.db.close()
 })
 for(const slow of ['prepareResult','summarize'] as const)test(`a never-returning ${slow} does not block other claims or owner cancellation`,async()=>{
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),plan:async(_bot,goal)=>[proposal(goal==='other'?'other':'job')],
    [slow]:async()=>new Promise(()=>{}),executionStatus:(_bot,task)=>task.endsWith('-job')?{state:'completed',exited:true,unknown:false,result:{summary:'output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  await create(f)
  await f.service.handle(command('create',{cardId:'other',opId:'other-create',goal:'other',acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(human,'other-create'),'a')
  for(let i=0;i<3;i++)await f.service.tick()
  let other=f.store.get('r','other')!
  await f.service.handle(command('confirm',{cardId:'other',opId:'other-confirm',expectedRevision:other.revision,branch:'all'}),delivery(human,'other-confirm'),'a')
  await f.service.tick()
  await f.service.handle(command('confirm',{expectedRevision:f.store.get('r','card')!.revision,branch:'all'}),delivery(human,'confirm'),'a')
  const outcome=await Promise.race([f.service.tick().then(()=>'maintained'),new Promise(resolve=>setTimeout(()=>resolve('blocked'),50))])
  expect(outcome).toBe('maintained')
  f.setNow(40000);await f.service.tick();other=f.store.get('r','other')!
  expect(other.items[0]!.leaseUntil).toBeGreaterThan(100000)
  await f.service.handle(command('cancel',{cardId:'other',opId:'other-cancel',expectedRevision:other.revision}),delivery(human,'other-cancel'),'a')
  expect(f.stopped).toContain(other.items[0]!.taskId!)
  await f.service.close();f.db.close()
 })
 test('result publication failures remain a delivery blocker and never replay completed write work across a lease',async()=>{
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),prepareResult:async()=>{throw new Error('attachment relay offline')},executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'write was completed',checks:['side effect verified'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await create(f);await confirm(f)
  f.setNow(100000);await f.service.tick();await f.service.tick()
  const c=f.store.get('r','card')!,item=c.items[0]!
  expect(item.reassignments).toBe(0);expect(item.assigneeBotId).toBe('a');expect(f.executions).toEqual(['a:job'])
  expect(c.blockers.some(b=>b.id.startsWith('delivery-')&&!b.resolved)).toBe(true)
  expect(item.leaseUntil).toBeGreaterThan(100000)
  await f.service.close();f.db.close()
 })
 test('an authenticated completed-execution exit proof never reassigns the already finished business operation',async()=>{
  const f=fixture({stop:async()=>({exited:false,unknown:true})});await create(f);await confirm(f)
  const old=f.store.get('r','card')!.items[0]!
  f.setNow(100000);await f.service.tick()
  await f.service.handle(command('stopped',{opId:'completed-exit-proof',itemId:old.id,claimEpoch:old.claimEpoch,taskId:old.taskId,exited:true,unknown:false,completed:true}),delivery(agents[0]!, 'completed-exit-proof'),'a')
  const card=f.store.get('r','card')!,item=card.items[0]!
  expect(item.reassignments).toBe(0);expect(item.state).toBe('blocked')
  expect(card.conclusion).toContain('已完成');expect(card.blockers.some(b=>b.id.startsWith('delivery-')&&!b.resolved)).toBe(true)
  await f.service.close();f.db.close()
 })
 test('durable completion proof survives revoked execution authorization and is captured before stop mutates status',async()=>{
  let finished=true
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),prepareResult:async()=>new Promise(()=>{}),executionStatus:()=>finished?{state:'blocked',exited:true,unknown:false,completed:true}:{state:'stopped',exited:true,unknown:false},stop:async()=>{finished=false;return{exited:true,unknown:false}}})
  await create(f);await confirm(f)
  f.setNow(100000);await f.service.tick()
  expect(f.store.get('r','card')!.items[0]!.reassignments).toBe(0)
  const c=f.store.get('r','card')!
  await f.service.handle(command('steer',{opId:'completed-proof-steer',expectedRevision:c.revision,goal:'new goal',acceptance:[]}),delivery(human,'completed-proof-steer'),'a')
  const stopped=f.store.settings<{command:Extract<GroupCollaborationCommand,{action:'stopped'}>}>('submission:').map(v=>v.value.command).find(v=>v.action==='stopped')!
  expect(stopped.completed).toBe(true)
  await f.service.close();f.db.close()
 })
 test('a deferred old result upload cannot be relabelled as a newly confirmed goal with reused item and claim ids',async()=>{
  let release!:(value:any)=>void,entered!:()=>void,ready=true
  const reached=new Promise<void>(resolve=>{entered=resolve}),uploaded=new Promise<any>(resolve=>{release=resolve})
  const result={summary:'OLD RESULT',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),prepareResult:async()=>{entered();return uploaded},executionStatus:()=>ready?{state:'completed',exited:true,unknown:false,result}:{state:'running',exited:false,unknown:false}})
  await create(f);const c=f.store.get('r','card')!
  await f.service.handle(command('confirm',{expectedRevision:c.revision,branch:'all'}),delivery(human,'confirm'),'a')
  const oldService=f.service,oldTick=oldService.tick();await reached;ready=false
  // A replacement service continues authenticated IM commands while the old callback is still pending.
  f.service=new GroupCollaborationService(f.options)
  await f.service.handle(command('steer',{opId:'upload-steer',expectedRevision:f.store.get('r','card')!.revision,goal:'new goal',acceptance:[]}),delivery(human,'upload-steer'),'a')
  for(let i=0;i<4;i++)await f.service.tick()
  const replacement=f.store.get('r','card')!
  await f.service.handle(command('confirm',{goalEpoch:2,opId:'new-upload-confirm',expectedRevision:replacement.revision,branch:'all'}),delivery(human,'new-upload-confirm'),'a')
  expect(f.store.get('r','card')!.items[0]!.taskId).toBeUndefined()
  release(result);await oldTick
  expect(f.store.get('r','card')!.goalEpoch).toBe(2)
  expect(f.store.get('r','card')!.items[0]!.result).toBeUndefined()
  expect(f.store.get('r','card')!.state).toBe('running')
  await oldService.close();await f.service.close();f.db.close()
 })
 test('an execution that starts after steering is stopped using its original goal and cannot claim the replacement item',async()=>{
  let release!:(value:{taskId:string})=>void,entered!:()=>void,first=true
  const reached=new Promise<void>(resolve=>{entered=resolve}),started=new Promise<{taskId:string}>(resolve=>{release=resolve})
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),execute:async()=>{if(first){first=false;entered();return started}return{taskId:'new-task'}}})
  await create(f);const c=f.store.get('r','card')!
  await f.service.handle(command('confirm',{expectedRevision:c.revision,branch:'all'}),delivery(human,'confirm'),'a')
  const oldService=f.service,oldTick=oldService.tick();await reached
  f.service=new GroupCollaborationService(f.options)
  await f.service.handle(command('steer',{opId:'start-steer',expectedRevision:f.store.get('r','card')!.revision,goal:'new goal',acceptance:[]}),delivery(human,'start-steer'),'a')
  expect(f.store.get('r','card')!.blockers.some(b=>!b.resolved&&b.kind==='unknown_execution')).toBe(true)
  for(let i=0;i<4;i++)await f.service.tick()
  const replacement=f.store.get('r','card')!
  await f.service.handle(command('confirm',{goalEpoch:2,opId:'new-start-confirm',expectedRevision:replacement.revision,branch:'all'}),delivery(human,'new-start-confirm'),'a')
  release({taskId:'late-old-task'});await oldTick
  expect(f.stopped).toContain('late-old-task')
  expect(f.store.get('r','card')!.items[0]!.taskId).not.toBe('late-old-task')
  expect(f.store.get('r','card')!.blockers.filter(b=>!b.resolved&&b.kind==='unknown_execution')).toEqual([])
  await oldService.close();await f.service.close();f.db.close()
 })
 test('an old stop command without an original execution barrier cannot stop a reused new-goal claim',async()=>{
  const f=fixture();await create(f)
  const c=f.store.get('r','card')!
  await f.service.handle(command('steer',{opId:'no-start-steer',expectedRevision:c.revision,goal:'new goal',acceptance:[]}),delivery(human,'no-start-steer'),'a')
  for(let i=0;i<4;i++)await f.service.tick()
  const replacement=f.store.get('r','card')!
  await f.service.handle(command('confirm',{goalEpoch:2,opId:'stop-new-confirm',expectedRevision:replacement.revision,branch:'all'}),delivery(human,'stop-new-confirm'),'a')
  const item=f.store.get('r','card')!.items[0]!
  await f.service.handle(command('stopped',{opId:'old-no-barrier',goalEpoch:1,itemId:item.id,claimEpoch:item.claimEpoch,taskId:'old-task',exited:true,unknown:false}),delivery(agents.find(v=>v.botId===item.assigneeBotId)!, 'old-no-barrier'),'a')
  expect(f.store.get('r','card')!.items[0]!.state).toBe('claimed')
  await f.service.close();f.db.close()
 })
 test('an independent readonly reviewer can verify published results from another workspace',async()=>{
  const calls:Array<{bot:string;phase?:string}>=[]
  const f=fixture({plan:async()=>[{...proposal(),workspaceTags:['workspace:a']}],agentCard:id=>({...live(id),workspaceTags:[`workspace:${id}`],...(id==='b'?{capabilities:['read']}:{} )}),evaluate:async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:id==='a'?'can_do':'out_of_scope',reason:'执行目录各自隔离，异构成员仍可复核公开交付',itemIds:id==='a'?card.items.map(item=>item.id):[],factIds:[],at:100}),execute:async(bot,_card,_item,phase)=>{calls.push({bot,phase});return{taskId:`task-${bot}`}},executionStatus:bot=>bot==='a'?{state:'completed',exited:true,unknown:false,result:{summary:'published output',checks:['actual check'],limitations:[],artifacts:[],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  const card=await create(f)
  expect(card.items[0]?.assigneeBotId).toBe('a');expect(card.items[0]?.reviewerBotId).toBe('b')
  await confirm(f);await f.service.tick();await f.service.tick()
  expect(calls).toEqual([{bot:'a',phase:undefined},{bot:'b',phase:'review'}])
  expect(f.store.get('r','card')?.state).toBe('running')
  await f.service.close();f.db.close()
 })
 test('completed coordinator cards retry the durable summary hook after temporary failure',async()=>{
  let attempts=0
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),summarize:async()=>{attempts++;if(attempts===1)throw new Error('temporary summary outage')},executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'done',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await create(f);await confirm(f);await f.service.tick();f.setNow(2000);await f.service.tick();await f.service.tick()
  expect(attempts).toBeGreaterThanOrEqual(2)
  await f.service.close();f.db.close()
 })
 test('a settled partial delivery invokes the summary hook with its remaining blockers',async()=>{
  const summaries:string[]=[]
  const f=fixture({plan:async()=>[proposal(),{...proposal('missing'),requiredCapabilities:['execute']}],agentCard:id=>({...live(id),platform:'same'}),summarize:async(_bot,card)=>{summaries.push(card.state)},executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'partial output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await create(f);await confirm(f,'partial');await f.service.tick()
  expect(f.store.get('r','card')!.state).toBe('blocked');expect(summaries).toContain('blocked')
  await f.service.close();f.db.close()
 })
 test('artifact preparation retries before committing the public result',async()=>{
  let attempts=0
  const f=fixture({agentCard:id=>({...live(id),platform:'same'}),prepareResult:async(_bot,_card,_item,result)=>{attempts++;if(attempts===1)throw new Error('upload outage');return{...result,summary:'encrypted artifact published'}},executionStatus:()=>({state:'completed',exited:true,unknown:false,result:{summary:'local output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}})})
  await create(f);await confirm(f)
  await f.service.tick();f.setNow(2000);await f.service.tick();await f.service.tick()
  expect(f.store.get('r','card')!.items[0]!.result?.summary).toBe('encrypted artifact published')
  expect(attempts).toBe(2)
  await f.service.close();f.db.close()
 })
 test('steering during independent review waits for the reviewer exit proof',async()=>{
  let reviewExit=false
  const f=fixture({stop:async(_bot,task)=>({exited:task.startsWith('task-b')?reviewExit:true,unknown:!reviewExit&&task.startsWith('task-b')}),executionStatus:(bot)=>bot==='a'?{state:'completed',exited:true,unknown:false,result:{summary:'output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  await create(f);await confirm(f);await f.service.tick();await f.service.tick()
  const before=f.store.get('r','card')!
  expect(before.items[0]!.reviewState).toBe('running')
  await f.service.handle(command('steer',{opId:'review-steer',expectedRevision:before.revision,goal:'new goal',acceptance:[]}),delivery(human,'review-steer'),'a')
  expect(f.store.get('r','card')!.blockers.some(b=>!b.resolved&&b.kind==='unknown_execution')).toBe(true)
  reviewExit=true;await f.service.tick();await f.service.tick()
  expect(f.store.get('r','card')!.blockers.filter(b=>!b.resolved&&b.kind==='unknown_execution')).toEqual([])
  await f.service.close();f.db.close()
 })
 test('an unknown reviewer exit stays fenced across a later goal change until its old proof arrives',async()=>{
  let lost=false,exited=false
  const f=fixture({stop:async()=>({exited,unknown:!exited}),executionStatus:(bot)=>bot==='a'?{state:'completed',exited:true,unknown:false,result:{summary:'output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}:lost?{state:'unknown',exited:false,unknown:true}:{state:'running',exited:false,unknown:false}})
  await create(f);await confirm(f);await f.service.tick();lost=true;await f.service.tick()
  let c=f.store.get('r','card')!
  expect(c.blockers.some(b=>!b.resolved&&b.kind==='unknown_execution')).toBe(true)
  await f.service.handle(command('steer',{opId:'lost-review-steer',expectedRevision:c.revision,goal:'new goal',acceptance:[]}),delivery(human,'lost-review-steer'),'a')
  exited=true;await f.service.tick();await f.service.tick();c=f.store.get('r','card')!
  expect(c.blockers.filter(b=>!b.resolved&&b.kind==='unknown_execution')).toEqual([])
  await f.service.close();f.db.close()
 })
 test('heterogeneous review runs as a separate read-only task before releasing dependent work',async()=>{
  const calls:Array<{bot:string,item:string,phase?:string}>=[]
  const states=new Map<string,ReturnType<GroupCollaborationServiceOptions['executionStatus']>>()
  const f=fixture({plan:async()=>[proposal('job'),{...proposal('next'),dependsOn:['job']}],execute:async(bot,_card,item,phase)=>{const taskId=`${bot}:${item.id}:${phase??'execute'}`;calls.push({bot,item:item.id,phase});return{taskId}},executionStatus:(_bot,task)=>states.get(task)??{state:'running',exited:false,unknown:false}})
  await create(f);await confirm(f)
  const main=f.store.get('r','card')!.items[0]!
  states.set(main.taskId!,{state:'completed',exited:true,unknown:false,result:{summary:'primary output',checks:['primary check'],limitations:[],artifacts:[],factIds:[],accepted:true}})
  await f.service.tick();await f.service.tick()
  let item=f.store.get('r','card')!.items[0]!
  expect(item.state).toBe('running');expect(item.reviewState).toBe('running')
  expect(calls).toEqual([{bot:'a',item:'job',phase:undefined},{bot:'b',item:'job',phase:'review'}])
  const reviewBinding={roomId:'r',cardId:'card',itemId:item.id,goalEpoch:1,claimEpoch:item.claimEpoch,coordinatorBotId:'a',coordinatorMemberId:'ma',membershipEpoch:1,readOnly:true,phase:'review' as const}
  expect(f.service.isCurrent(reviewBinding,'b')).toBe(true);expect(f.service.isCurrent(reviewBinding,'a')).toBe(false)
  await f.service.handle(command('result',{opId:'forged-review',expectedRevision:-1,itemId:item.id,claimEpoch:item.claimEpoch,taskId:item.reviewTaskId,phase:'review',result:{summary:'self-approved',checks:['check'],limitations:[],artifacts:[],factIds:[],accepted:true,review:{decision:'passed',reason:'self'}}}),delivery(agents[0]!, 'forged-review'),'a')
  expect(f.store.get('r','card')!.items[0]!.reviewState).toBe('running')
  states.set(item.reviewTaskId!,{state:'completed',exited:true,unknown:false,result:{summary:'independent verified output',checks:['read original output and verify acceptance'],limitations:[],artifacts:[],factIds:[],accepted:true,review:{decision:'passed',reason:'acceptance met'}}})
  await f.service.tick();await f.service.tick()
  item=f.store.get('r','card')!.items[0]!
  expect(item.state).toBe('completed');expect(item.reviewState).toBe('passed');expect(item.result?.summary).toBe('primary output')
  expect(calls.at(-1)?.item).toBe('next')
  await f.service.close();f.db.close()
 })
 test('a failed independent review blocks delivery and a missing verdict cannot pass',async()=>{
  let status:ReturnType<GroupCollaborationServiceOptions['executionStatus']>={state:'running',exited:false,unknown:false}
  const f=fixture({executionStatus:()=>status});await create(f);await confirm(f)
  status={state:'completed',exited:true,unknown:false,result:{summary:'output',checks:['check'],limitations:[],artifacts:[],factIds:[],accepted:true}}
  await f.service.tick();await f.service.tick()
  let item=f.store.get('r','card')!.items[0]!
  expect(item.reviewState).toBe('running')
  await f.service.tick()
  expect(f.store.get('r','card')!.items[0]!.state).not.toBe('completed')
  status={state:'completed',exited:true,unknown:false,result:{summary:'reject output',checks:['acceptance mismatch verified'],limitations:[],artifacts:[],factIds:[],accepted:false,review:{decision:'failed',reason:'acceptance mismatch'}}}
  await f.service.tick();item=f.store.get('r','card')!.items[0]!
  expect(item.reviewState).toBe('failed');expect(item.state).toBe('blocked');expect(f.store.get('r','card')!.state).toBe('blocked')
  expect(f.store.get('r','card')!.blockers.some(b=>b.id.startsWith('review-')&&!b.resolved)).toBe(true)
  await f.service.close();f.db.close()
 })
 test('a review lease expiry preserves the primary output and never reruns the primary side effects',async()=>{
  const f=fixture({executionStatus:(bot)=>bot==='a'?{state:'completed',exited:true,unknown:false,result:{summary:'output',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  await create(f);await confirm(f);await f.service.tick();await f.service.tick()
  expect(f.executions).toEqual(['a:job','b:job'])
  f.setNow(100000);await f.service.tick()
  const item=f.store.get('r','card')!.items[0]!
  expect(item.state).toBe('blocked');expect(item.reviewState).toBe('failed');expect(item.result?.summary).toBe('output')
  expect(item.reassignments).toBe(0);expect(f.executions).toEqual(['a:job','b:job'])
  await f.service.close();f.db.close()
 })
 test('a confirmed replacement claim selects an independent reviewer for its new executor',async()=>{
  const f=fixture({plan:async()=>[proposal('job',true)]});await create(f);await confirm(f)
  const old=f.store.get('r','card')!.items[0]!
  f.setNow(100000);await f.service.tick()
  const item=f.store.get('r','card')!.items[0]!
  expect(item.assigneeBotId).not.toBe(old.assigneeBotId)
  expect(item.reviewerBotId).not.toBe(item.assigneeBotId)
  expect(live(item.reviewerBotId!).platform).not.toBe(live(item.assigneeBotId!).platform)
  await f.service.close();f.db.close()
 })
 test('read-only steering accepts old exit proof and permits the newly confirmed goal',async()=>{
  const f=fixture({plan:async()=>[proposal('job',true)]});await create(f);await confirm(f)
  let c=f.store.get('r','card')!
  await f.service.handle(command('steer',{opId:'read-steer',expectedRevision:c.revision,goal:'new goal',acceptance:[]}),delivery(human,'read-steer'),'a')
  for(let i=0;i<4;i++)await f.service.tick()
  c=f.store.get('r','card')!
  expect(c.blockers.filter(b=>b.kind==='unknown_execution'&&!b.resolved)).toEqual([])
  await f.service.handle(command('confirm',{opId:'new-confirm',goalEpoch:2,expectedRevision:c.revision,branch:'all'}),delivery(human,'new-confirm'),'a')
  await f.service.tick()
  expect(f.executions).toHaveLength(2)
  await f.service.close();f.db.close()
 })
 test('dependency gaps propagate transitively while an independent task can still run',async()=>{
  const f=fixture({plan:async()=>[{...proposal('unavailable'),requiredCapabilities:['execute']},{...proposal('child'),dependsOn:['unavailable']},{...proposal('grandchild'),dependsOn:['child']},proposal('independent')]})
  const c=await create(f)
  expect(c.feasibility).toBe('partial')
  expect(c.items.filter(i=>i.assigneeBotId).map(i=>i.id)).toEqual(['independent'])
  expect(c.blockers.filter(b=>b.itemId==='child'||b.itemId==='grandchild')).toHaveLength(2)
  await confirm(f,'partial')
  expect(f.executions.map(v=>v.split(':')[1])).toEqual(['independent'])
  await f.service.close();f.db.close()
 })
 test('a plan with only unavailable prerequisites and their descendants closes infeasible',async()=>{
  const f=fixture({plan:async()=>[{...proposal('unavailable'),requiredCapabilities:['execute']},{...proposal('child'),dependsOn:['unavailable']}]})
  const c=await create(f)
  expect(c.feasibility).toBe('infeasible');expect(c.state).toBe('archived')
  await f.service.close();f.db.close()
 })
 test('a waiting dependency has no lease until its prerequisite completes after the lease duration',async()=>{
  const f=fixture({plan:async()=>[proposal('one'),{...proposal('two'),dependsOn:['one']}],agentCard:id=>({...live(id),platform:'same'})})
  await create(f);await confirm(f)
  const original=f.store.get('r','card')!.items.map(i=>i.assigneeBotId)
  expect(f.store.get('r','card')!.items[1]!.leaseUntil).toBeUndefined()
  for(const n of [40000,80000,120000]){f.setNow(n);await f.service.tick()}
  let c=f.store.get('r','card')!,one=c.items[0]!,two=c.items[1]!
  expect(two.state).toBe('waiting_dependency');expect(two.reassignments).toBe(0)
  expect(c.blockers.filter(b=>!b.resolved&&b.kind==='unknown_execution')).toEqual([])
  await f.service.handle(command('result',{opId:'long-one',expectedRevision:-1,itemId:one.id,claimEpoch:one.claimEpoch,taskId:one.taskId,result:{summary:'done',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}),delivery(agents.find(v=>v.botId===one.assigneeBotId)!, 'long-done'),'a')
  await f.service.tick();c=f.store.get('r','card')!;two=c.items[1]!
  expect(two.assigneeBotId).toBe(original[1]);expect(two.leaseUntil).toBeGreaterThan(120000)
  expect(f.executions).toEqual([`${original[0]}:one`,`${original[1]}:two`])
  await f.service.close();f.db.close()
 })
 test('a second inconclusive assessment closes explicitly instead of offering another forbidden probe',async()=>{
  const f=fixture({evaluate:async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:'need_probe',reason:'unknown',itemIds:card.items.map(i=>i.id),factIds:[],at:100})})
  await create(f);const c=f.store.get('r','card')!
  await f.service.handle(command('next_round',{expectedRevision:c.revision}),delivery(human,'last-round'),'a')
  for(let i=0;i<3;i++)await f.service.tick()
  const last=f.store.get('r','card')!
  expect(last.feasibility).toBe('infeasible');expect(last.state).toBe('archived');expect(last.conclusion).toContain('讨论已达上限')
  await f.service.close();f.db.close()
 })
 test('room-wide owner sync replays cards and refreshes capabilities without a cached card id',async()=>{
  const f=fixture();await create(f)
  f.sent.length=0
  await f.service.handle(command('sync',{cardId:'*',opId:'room-sync'}),delivery(human,'room-sync'),'a')
  for(let i=0;i<4;i++)await f.service.tick()
  expect(f.sent.some(v=>v.payload.type==='snapshot'&&v.payload.card.id==='card'&&v.payload.opId==='room-sync')).toBe(true)
  expect(f.sent.some(v=>v.payload.type==='agent_card'&&v.payload.card.botId==='a')).toBe(true)
  await expect(f.service.handle(command('sync',{cardId:'*',opId:'bot-sync'}),delivery(agents[0]!),'a')).rejects.toThrow('owner_required')
  await f.service.close();f.db.close()
 })
 test('an unverified model veto requests investigation while a sourced hard veto closes the plan',async()=>{
  const evaluate:GroupCollaborationServiceOptions['evaluate']=async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:id==='b'?'veto':'can_do',reason:'claimed limitation',itemIds:card.items.map(i=>i.id),factIds:card.facts.filter(v=>v.kind==='verified').map(v=>v.id),at:100})
  const f=fixture({evaluate});expect((await create(f)).feasibility).toBe('needs_spike')
  await f.service.close();f.db.close()
  const g=fixture({evaluate})
  await g.service.handle(command('create',{goal:'job',acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(),'a')
  await g.service.handle(command('fact',{opId:'hard-fact',expectedRevision:-1,expectedItemRevision:0,fact:{id:'hard',revision:1,text:'verified capability cannot support required operation',sourceRef:'verification',authorMemberId:'ma',observedAt:100,kind:'verified'}}),delivery(agents[0]!, 'verification'),'a')
  for(let i=0;i<3;i++)await g.service.tick()
  expect(g.store.get('r','card')!.feasibility).toBe('infeasible')
  await g.service.close();g.db.close()
 })
 test('owner creation pins authority; stranger command and unanchored snapshot cannot create work',async()=>{
  const f=fixture()
  await expect(f.service.handle(command('create',{goal:'job',acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(agents[1]!), 'a')).rejects.toThrow('owner_required')
  const c=await create(f)
  expect(c.coordinatorBotId).toBe('a')
  await expect(f.service.handle({type:'snapshot',card:{...c,revision:c.revision+1,coordinatorMemberId:'mb'}},delivery(agents[1]!), 'a')).rejects.toThrow('coordinator')
  expect(f.executions).toEqual([])
  f.db.close()
 })
 test('assessment chooses actual capabilities then verified experience, and owner confirms before work',async()=>{
  const f=fixture(),c=await create(f)
  expect(c.feasibility).toBe('feasible')
  expect(c.items[0]?.assigneeBotId).toBe('a')
  expect(c.items[0]?.reviewerBotId).toBe('b')
  expect(f.executions).toEqual([])
  await confirm(f)
  expect(f.executions).toEqual(['a:job'])
  for(let i=0;i<3;i++)await f.service.tick()
  expect(f.executions).toEqual(['a:job'])
  f.db.close()
 })
 test('hard capability gaps cannot be voted away; partial branch only runs possible work',async()=>{
  const f=fixture({plan:async()=>[proposal(),{...proposal('deploy'),requiredCapabilities:['execute']}]})
  const c=await create(f)
  expect(c.feasibility).toBe('partial')
  await confirm(f,'partial')
  expect(f.executions).toEqual(['a:job'])
  expect(f.store.get('r','card')?.blockers.some(v=>v.itemId==='deploy')).toBe(true)
  f.db.close()
 })
 test('zero experience can probe read-only, while missing hard access is infeasible',async()=>{
  const f=fixture({evaluate:async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:'need_probe',reason:'investigate first',itemIds:card.items.map(v=>v.id),factIds:[],at:100})})
  expect((await create(f)).feasibility).toBe('needs_spike')
  await confirm(f,'probe')
  expect(f.store.get('r','card')?.items.every(v=>v.readOnly&&v.requiredCapabilities.every(p=>p==='read'))).toBe(true)
  f.db.close()
  const g=fixture({agentCard:id=>({...live(id),capabilities:[]})})
  expect((await create(g)).feasibility).toBe('infeasible')
  g.db.close()
 })
 test('stale commands return persisted rejection and replay is idempotent',async()=>{
  const f=fixture();await create(f)
  const stale=command('confirm',{expectedRevision:1,branch:'all'})
  await f.service.handle(stale,delivery(human,'stale'),'a')
  await f.service.handle(stale,delivery(human,'stale'),'a')
  await f.service.tick()
  expect(f.executions).toEqual([])
  expect(f.sent.filter(v=>v.payload.type==='receipt'&&v.payload.opId===stale.opId).at(-1)?.payload).toMatchObject({accepted:false,error:'revision_conflict'})
  f.db.close()
 })
 test('unknown write execution blocks reassignment even after lease expires',async()=>{
  const f=fixture({executionStatus:()=>({state:'unknown',exited:false,unknown:true}),stop:async()=>({exited:false,unknown:true})})
  await create(f);await confirm(f);f.setNow(200000);await f.service.tick()
  const c=f.store.get('r','card')!
  expect(c.items[0]?.reassignments).toBe(0)
  expect(c.blockers.some(v=>v.kind==='unknown_execution')).toBe(true)
  expect(f.executions).toEqual(['a:job'])
  f.db.close()
 })
 test('steering fences old work and rejects late results without corrupting facts',async()=>{
  const f=fixture();await create(f);await confirm(f)
  const before=f.store.get('r','card')!,item=before.items[0]!
  await f.service.handle(command('steer',{opId:'steer',expectedRevision:before.revision,goal:'new goal',acceptance:['new']}),delivery(human,'steer'),'a')
  expect(f.store.get('r','card')?.goalEpoch).toBe(2)
  expect(f.service.isCurrent({roomId:'r',cardId:'card',itemId:item.id,goalEpoch:1,claimEpoch:item.claimEpoch,coordinatorBotId:'a',coordinatorMemberId:'ma',membershipEpoch:1,readOnly:false},'a')).toBe(false)
  await f.service.handle(command('result',{opId:'late',expectedRevision:-1,itemId:item.id,claimEpoch:item.claimEpoch,taskId:item.taskId,result:{summary:'old',checks:[],limitations:[],artifacts:[],factIds:[]}}),delivery(agents[0]!, 'late'),'a')
  expect(f.store.get('r','card')?.items.some(v=>v.result?.summary==='old')).toBe(false)
  expect(f.stopped.length).toBeGreaterThan(0)
  f.db.close()
 })
 test('independent facts merge with item CAS and dependencies wait for completed prerequisites',async()=>{
  const f=fixture({plan:async()=>[proposal('one'),{...proposal('two'),dependsOn:['one']}],agentCard:id=>({...live(id),platform:'same'})});await create(f)
  let c=f.store.get('r','card')!
  for(const id of ['f1','f2'])await f.service.handle(command('fact',{opId:id,expectedRevision:1,expectedItemRevision:0,fact:{id,revision:1,text:id,sourceRef:`source-${id}`,authorMemberId:'ma',observedAt:100,kind:'verified'}}),delivery(agents[0]!, id),'a')
  expect(f.store.get('r','card')?.facts.map(v=>v.id)).toEqual(['f1','f2'])
  await confirm(f)
  const assignee=f.store.get('r','card')!.items[0]!.assigneeBotId!
  expect(f.executions).toEqual([`${assignee}:one`])
  c=f.store.get('r','card')!;const one=c.items[0]!
  await f.service.handle(command('result',{opId:'done-one',expectedRevision:-1,itemId:'one',claimEpoch:one.claimEpoch,taskId:one.taskId,result:{summary:'done',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}),delivery(agents.find(a=>a.botId===assignee)!, 'done'),'a')
  await f.service.tick()
  expect(f.executions).toEqual([`${assignee}:one`,`${assignee}:two`])
  f.db.close()
 })
 test('natural discussion falls through, owner task opens one deterministic card',async()=>{
  const f=fixture({classify:async(_id,text)=>({intent:text==='hello'?'discussion':'new_goal'})})
  expect(await f.service.observeHuman('a',delivery(human,'chat'),'hello')).toBe(false)
  expect(await f.service.observeHuman('a',delivery(human,'natural'),'please fix')).toBe(true)
  expect(await f.service.observeHuman('b',delivery(human,'natural'),'please fix')).toBe(true)
  expect(f.service.cards('r')).toHaveLength(1)
  f.db.close()
 })
 test('remote supplement is applied once to an already running task from its real owner source',async()=>{
  const appends:Array<{text:string,ref:string,id:string}>=[]
  const f=fixture({append:async(_bot,_task,text,source,opId)=>{appends.push({text,ref:source.messageRef,id:opId})}})
  await create(f);await confirm(f)
  const c=f.store.get('r','card')!
  await f.service.handle(command('append',{opId:'add',expectedRevision:c.revision,text:'also check export'}),delivery(human,'owner-supplement'),'a')
  await f.service.tick();await f.service.tick()
  expect(appends).toEqual([{text:'also check export',ref:'owner-supplement',id:'add'}])
  expect(f.store.get('r','card')?.amendments?.[0]?.source.memberId).toBe('mh')
  f.db.close()
 })
 test('probe keeps original plan and returns to one final assessment round',async()=>{
  const f=fixture({plan:async()=>[proposal('job'),proposal('later')],evaluate:async(id,card,round)=>({botId:id,memberId:`m${id}`,round,decision:round===1?'need_probe':'can_do',reason:'investigate',itemIds:card.items.map(v=>v.id),factIds:[],at:100})})
  await create(f);await confirm(f,'probe')
  let c=f.store.get('r','card')!,item=c.items[0]!
  expect(c.probePlan).toHaveLength(2)
  await f.service.handle(command('result',{opId:'probe-done',expectedRevision:-1,itemId:item.id,claimEpoch:item.claimEpoch,taskId:item.taskId,result:{summary:'environment verified',checks:['read environment'],limitations:[],artifacts:[],factIds:[],accepted:true}}),delivery(agents.find(a=>a.botId===item.assigneeBotId)!, 'probe-result'),'a')
  for(let i=0;i<3;i++)await f.service.tick()
  c=f.store.get('r','card')!
  expect(c.round).toBe(2)
  expect(c.items.map(v=>v.id)).toEqual(['job','later'])
  expect(c.facts.some(v=>v.text==='environment verified'&&v.kind==='verified')).toBe(true)
  expect(c.feasibility).toBe('feasible')
  expect(c.confirmation).toBeUndefined()
  f.db.close()
 })
 test('blocked write claim becomes safely recoverable only after its original executor proves exit',async()=>{
  const f=fixture({localBotIds:()=>['a'],executionStatus:()=>({state:'running',exited:false,unknown:false})})
  await f.service.handle(command('create',{goal:'job',acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(),'a')
  for(const agent of agents)await f.service.handle({type:'agent_card',roomId:'r',membershipEpoch:1,card:live(agent.botId!)},delivery(agent), 'a')
  for(const agent of agents)await f.service.handle(command('assess',{opId:`assessment-${agent.botId}`,expectedRevision:-1,assessment:{botId:agent.botId,memberId:agent.memberId,round:1,decision:'can_do',reason:'yes',itemIds:['job'],factIds:[],at:100}}),delivery(agent),'a')
  await f.service.tick();await confirm(f)
  const before=f.store.get('r','card')!,old=before.items[0]!
  f.setNow(100000);await f.service.tick()
  const fenced=f.store.get('r','card')!
  expect(fenced.items[0]?.claimEpoch).toBeGreaterThan(old.claimEpoch)
  // The actual executor supplies its old task/claim identity; a late ordinary result stays invalid.
  await f.service.handle(command('stopped',{opId:'proof-exit',expectedRevision:-1,itemId:old.id,claimEpoch:old.claimEpoch,taskId:old.taskId,exited:true,unknown:false}),delivery(agents[0]!, 'exit'),'a')
  const recovered=f.store.get('r','card')!
  expect(recovered.items[0]?.reassignments).toBe(1)
  expect(recovered.items[0]?.assigneeBotId).not.toBe('a')
  f.db.close()
 })
 test('membership or coordinator removal immediately fences existing execution',async()=>{
  let membership=context
  const f=fixture({context:()=>membership});await create(f);await confirm(f)
  const c=f.store.get('r','card')!,item=c.items[0]!
  membership={...context,membershipEpoch:2,members:context.members.filter(m=>m.botId!=='a')}
  expect(f.service.isCurrent({roomId:'r',cardId:c.id,itemId:item.id,goalEpoch:c.goalEpoch,claimEpoch:item.claimEpoch,coordinatorBotId:c.coordinatorBotId,coordinatorMemberId:c.coordinatorMemberId,membershipEpoch:1,readOnly:false},item.assigneeBotId!)).toBe(false)
  await f.service.tick()
  expect(f.stopped).toHaveLength(1)
  f.db.close()
 })
 test('second discussion round always terminates and cannot be restarted indefinitely',async()=>{
  const f=fixture();await create(f)
  let c=f.store.get('r','card')!
  await f.service.handle(command('next_round',{opId:'round-two',expectedRevision:c.revision}),delivery(human,'round-two'),'a')
  for(let i=0;i<3;i++)await f.service.tick();c=f.store.get('r','card')!
  expect(c.round).toBe(2)
  expect(c.conclusion).toContain('讨论已达上限')
  await f.service.handle(command('next_round',{opId:'round-three',expectedRevision:c.revision}),delivery(human,'round-three'),'a')
  expect(f.store.get('r','card')?.round).toBe(2)
  expect(f.store.operation('r','card','mh','round-three')?.receipt.error).toBe('discussion_round_limit')
  f.db.close()
 })
 test('capability discovery works before any card or owner intent exists',async()=>{
  const f=fixture({rooms:()=>['r']})
  await f.service.tick()
  expect(f.sent.filter(v=>v.payload.type==='agent_card').map(v=>v.bot).sort()).toEqual(['a','b','c'])
  expect(f.store.cards()).toEqual([])
  f.db.close()
 })
 test('out-of-scope members end with an explicit infeasible conclusion',async()=>{
  const f=fixture({evaluate:async(id,_card,round)=>({botId:id,memberId:`m${id}`,round,decision:'out_of_scope',reason:'not my area',itemIds:[],factIds:[],at:100})})
  const c=await create(f)
  expect(c.feasibility).toBe('infeasible')
  expect(c.state).toBe('archived')
  expect(c.conclusion).toContain('明确不可办')
  f.db.close()
 })
 test('out-of-order snapshots wait durably for their authenticated owner creation intent',async()=>{
  const coordinator=fixture();const card=await create(coordinator)
  const receiver=fixture({localBotIds:()=>['b']})
  await receiver.service.handle({type:'snapshot',card},delivery(agents[0]!, 'early-snapshot'),'b')
  expect(receiver.store.get('r','card')).toBeUndefined()
  // Simulate a restart before the owner's create message replays.
  const restarted=new GroupCollaborationService(receiver.options)
  await restarted.handle(command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(),'b')
  await restarted.tick()
  expect(receiver.store.get('r','card')?.revision).toBe(card.revision)
  coordinator.db.close();receiver.db.close()
 })
 test('UTF-8 application size is bounded even when a board has many Chinese facts',async()=>{
  const f=fixture();await create(f)
  for(let i=0;i<40;i++)await f.service.handle(command('fact',{opId:`long-${i}`,expectedRevision:-1,expectedItemRevision:0,fact:{id:`f${i}`,revision:1,text:'事'.repeat(600),sourceRef:`source-${i}`,authorMemberId:'ma',observedAt:100,kind:'verified'}}),delivery(agents[0]!, `fact-${i}`),'a')
  expect(f.store.get('r','card')!.facts.length).toBeLessThan(40)
  expect(f.store.operation('r','card','ma','long-39')?.receipt.error).toBe('blackboard_capacity_exceeded')
  expect(f.store.pending().filter(v=>v.payload.type==='snapshot').every(v=>new TextEncoder().encode(JSON.stringify({namespace:'ce.group.collaboration',version:1,payload:v.payload})).byteLength<=60000)).toBe(true)
  f.db.close()
 })
 test('read-only lease loss is fenced and reassigned once without replaying the old result',async()=>{
  const f=fixture({plan:async()=>[proposal('job',true)]});await create(f);await confirm(f)
  const old=f.store.get('r','card')!.items[0]!
  f.setNow(100000);await f.service.tick()
  const c=f.store.get('r','card')!,item=c.items[0]!
  expect(item.reassignments).toBe(1)
  expect(item.assigneeBotId).not.toBe(old.assigneeBotId)
  expect(f.executions).toHaveLength(2)
  await f.service.handle(command('result',{opId:'old-read-result',expectedRevision:-1,itemId:old.id,claimEpoch:old.claimEpoch,taskId:old.taskId,result:{summary:'stale',checks:[],limitations:[],artifacts:[],factIds:[]}}),delivery(agents[0]!, 'old-read'),'a')
  expect(f.store.get('r','card')?.items[0]?.result).toBeUndefined()
  f.db.close()
 })
 test('three isolated active cards are allowed and the fourth gets an explicit receipt',async()=>{
  const f=fixture()
  for(let i=0;i<4;i++)await f.service.handle(command('create',{opId:`create-${i}`,cardId:`c${i}`,goal:`job ${i}`,acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(human,`create-${i}`),'a')
  expect(f.store.cards()).toHaveLength(3)
  expect(f.store.operation('r','c3','mh','create-3')?.receipt.error).toBe('active_card_limit')
  expect(f.store.cards().map(c=>c.goal)).toEqual(['job 0','job 1','job 2'])
  f.db.close()
 })
 test('independent hosts exchange authority commands, execute remotely, recover and attach the result once',async()=>{
  const room={...context,members:context.members.filter(m=>m.botId!=='c')}
  const wire:Array<{from:string;payload:GroupCollaborationPayload}>=[]
  let finished=false
  const a=fixture({localBotIds:()=>['a'],context:id=>id==='a'?room:undefined,agentCard:id=>({...live(id),experienceTags:[{tag:'job',verifiedUses:1}]}),send:async(from,_room,payload)=>{wire.push({from,payload})},executionStatus:()=>finished?{state:'completed',exited:true,unknown:false,result:{summary:'verified remote output',checks:['read and checked output'],limitations:[],artifacts:[],factIds:[],accepted:true,review:{decision:'passed',reason:'matches acceptance'}}}:{state:'running',exited:false,unknown:false}})
  const b=fixture({localBotIds:()=>['b'],context:id=>id==='b'?room:undefined,agentCard:id=>({...live(id),experienceTags:[{tag:'job',verifiedUses:9}]}),send:async(from,_room,payload)=>{wire.push({from,payload})},executionStatus:()=>finished?{state:'completed',exited:true,unknown:false,result:{summary:'remote verified result',checks:['passed'],limitations:[],artifacts:[{id:'artifact',accountId:'b',name:'report.txt',mime:'text/plain',size:1,hash:'a'.repeat(64)}],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  const peers=[{id:'a',f:a},{id:'b',f:b}]
  let seq=0
  async function settle(rounds=8){
    for(let i=0;i<rounds;i++){
      for(const p of peers)await p.f.service.tick()
      while(wire.length){const event=wire.shift()!,actor=agents.find(v=>v.botId===event.from)!;for(const p of peers)await p.f.service.handle(event.payload,delivery(actor,`wire-${++seq}`),p.id)}
    }
  }
  const ownerCreate=command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'b',coordinatorMemberId:'mb'})
  await a.service.handle(ownerCreate,delivery(),'a');await b.service.handle(ownerCreate,delivery(),'b')
  await settle()
  expect(a.store.get('r','card')?.items[0]?.assigneeBotId).toBe('b')
  const ownerConfirm=command('confirm',{expectedRevision:a.store.get('r','card')!.revision,branch:'all'})
  await a.service.handle(ownerConfirm,delivery(human,'confirm'),'a');await b.service.handle(ownerConfirm,delivery(human,'confirm'),'b')
  await settle()
  expect(a.executions).toEqual([]);expect(b.executions).toEqual(['b:job'])
  b.service=new GroupCollaborationService(b.options)
  await settle(2)
  expect(b.executions).toEqual(['b:job'])
  finished=true;await settle()
  expect(a.store.get('r','card')?.state).toBe('completed')
  expect(a.executions).toEqual(['a:job']);expect(a.store.get('r','card')?.items[0]?.reviewState).toBe('passed')
  expect(a.store.get('r','card')?.items[0]?.result?.artifacts[0]?.accountId).toBe('b')
  expect(b.store.get('r','card')?.items[0]?.result?.summary).toBe('remote verified result')
  a.db.close();b.db.close()
 })
 test('partial confirmation never executes a teammate who only offered a probe',async()=>{
  const f=fixture({plan:async()=>[proposal('ready'),proposal('uncertain')],evaluate:async(id,_card,round)=>({botId:id,memberId:`m${id}`,round,decision:id==='a'?'can_do':'need_probe',reason:'scoped',itemIds:id==='a'?['ready']:['uncertain'],factIds:[],at:100})})
  const c=await create(f)
  expect(c.feasibility).toBe('partial')
  expect(c.items.find(i=>i.id==='uncertain')?.assigneeBotId).toBeUndefined()
  await confirm(f,'partial')
  expect(f.executions).toEqual(['a:ready'])
  f.db.close()
 })
 test('execution discovering an infeasible route fences old work and re-evaluates at most once',async()=>{
  const f=fixture();await create(f);await confirm(f)
  const c=f.store.get('r','card')!,item=c.items[0]!
  await f.service.handle(command('blocker',{opId:'route-failed',expectedRevision:-1,expectedItemRevision:0,blocker:{id:'route',revision:1,text:'verified tool is unavailable',kind:'missing_capability',authorMemberId:item.assigneeMemberId,resolved:false,itemId:item.id}}),delivery(agents.find(a=>a.botId===item.assigneeBotId)!, 'route'),'a')
  expect(f.store.get('r','card')?.round).toBe(2)
  expect(f.store.get('r','card')?.confirmation).toBeUndefined()
  expect(f.store.get('r','card')?.items[0]?.claimEpoch).toBeGreaterThan(item.claimEpoch)
  await f.service.tick()
  expect(f.stopped).toHaveLength(1)
  expect(f.store.get('r','card')?.round).toBe(2)
  f.db.close()
 })
 test('completed output waits for real worker exit before releasing a dependent task',async()=>{
  let exited=false
  const f=fixture({plan:async()=>[proposal('one'),{...proposal('two'),dependsOn:['one']}],agentCard:id=>({...live(id),platform:'same'}),executionStatus:(_bot,task)=>task.endsWith('-one')?{state:'completed',exited,unknown:false,result:{summary:'done',checks:['pass'],limitations:[],artifacts:[],factIds:[],accepted:true}}:{state:'running',exited:false,unknown:false}})
  await create(f);await confirm(f);await f.service.tick()
  expect(f.store.get('r','card')?.items[0]?.state).toBe('running')
  expect(f.executions).toHaveLength(1)
  exited=true;await f.service.tick();await f.service.tick()
  expect(f.store.get('r','card')?.items[0]?.state).toBe('completed')
  expect(f.executions).toHaveLength(2)
  f.db.close()
 })
 test('an indefinitely slow assessment does not block existing execution maintenance or cancellation',async()=>{
  let slow=false
  const f=fixture({evaluate:async(id,card,round)=>slow?new Promise(()=>{}):({botId:id,memberId:`m${id}`,round,decision:'can_do',reason:'yes',itemIds:card.items.map(i=>i.id),factIds:[],at:100})})
  await create(f);await confirm(f);slow=true
  await f.service.handle(command('create',{cardId:'slow',opId:'slow-create',goal:'slow job',acceptance:[],coordinatorBotId:'a',coordinatorMemberId:'ma'}),delivery(human,'slow-create'),'a')
  f.setNow(40000)
  const result=await Promise.race([f.service.tick().then(()=>'maintained'),new Promise(resolve=>setTimeout(()=>resolve('blocked'),50))])
  expect(result).toBe('maintained')
  expect(f.store.get('r','card')!.items[0]!.leaseUntil).toBeGreaterThan(100000)
  const current=f.store.get('r','card')!
  await f.service.handle(command('cancel',{expectedRevision:current.revision}),delivery(human,'cancel'),'a')
  expect(f.stopped.length).toBeGreaterThan(0)
  await f.service.close();f.db.close()
 })
 test('withdrawn owner authorization is fenced immediately and survives replay',async()=>{
  const f=fixture();await create(f);await confirm(f)
  const before=f.store.get('r','card')!,item=before.items[0]!
  await f.service.invalidateSource('r','confirm','a')
  expect(f.store.get('r','card')?.state).toBe('blocked')
  expect(f.store.get('r','card')?.confirmation).toBeUndefined()
  expect(f.stopped).toHaveLength(1)
  expect(f.service.isCurrent({roomId:'r',cardId:'card',itemId:item.id,goalEpoch:before.goalEpoch,claimEpoch:item.claimEpoch,coordinatorBotId:'a',coordinatorMemberId:'ma',membershipEpoch:1,readOnly:false},'a')).toBe(false)
  const current=f.store.get('r','card')!
  await f.service.handle(command('confirm',{opId:'replayed-confirm',branch:'all',expectedRevision:current.revision}),delivery(human,'confirm'),'a')
  expect(f.executions).toHaveLength(1)
  f.db.close()
 })
 test('natural language steering keeps real original words while the plan uses a full interpreted goal',async()=>{
  const f=fixture({classify:async()=>({intent:'steer',cardId:'card',goal:'original goal plus a full export'})})
  await create(f);await confirm(f)
  await f.service.observeHuman('a',delivery(human,'natural-steer'),'also add export')
  const c=f.store.get('r','card')!
  expect(c.goal).toBe('original goal plus a full export')
  expect(c.amendments?.at(-1)?.source.text).toBe('also add export')
  expect(c.amendments?.at(-1)?.source.messageRef).toBe('natural-steer')
  await f.service.close();f.db.close()
 })
 test('stable local opId retries preserve the original command revision',async()=>{
  const f=fixture();await create(f)
  const fact={id:'stable',revision:1,text:'real',sourceRef:'source-real',authorMemberId:'ma',observedAt:100,kind:'verified'}
  await f.service.submit('a','r','card',{action:'fact',opId:'same-op',fact,expectedItemRevision:0})
  const revision=f.store.get('r','card')!.revision
  await f.service.submit('a','r','card',{action:'fact',opId:'same-op',fact,expectedItemRevision:0})
  expect(f.store.get('r','card')?.revision).toBe(revision)
  await expect(f.service.submit('a','r','card',{action:'fact',opId:'same-op',fact:{...fact,text:'different'},expectedItemRevision:0})).rejects.toThrow('operation_conflict')
  f.db.close()
 })
})

test('an explicit new planning attempt preserves the original verified goal and duplicate retries never execute twice',async()=>{
 let plans=0,fail=true
 const f=fixture({plan:async()=>{plans++;if(fail)throw new Error('plan_failed：旧版会审失败');return[proposal()]}})
 const original=command('create',{goal:'job',acceptance:['tests'],constraints:['original boundary'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 await f.service.handle(original,delivery(),'a')
 await f.service.handle(original,delivery(),'a')
 expect(plans).toBe(1);expect(f.store.get('r','card')).toBeUndefined()
 fail=false
 const retry={...original,opId:'retry-one',retryOf:original.opId} as GroupCollaborationCommand
 const second={...retry,opId:'retry-two'}
 await Promise.all([f.service.handle(retry,delivery(human,'retry-one'),'a'),f.service.handle(second,delivery(human,'retry-two'),'a')])
 expect(plans).toBe(2)
 expect(f.store.get('r','card')?.source.messageRef).toBe('owner-message')
 expect(f.store.get('r','card')?.constraints).toEqual(['original boundary'])
 expect(f.executions).toEqual([])
 await f.service.handle(retry,delivery(human,'retry-one'),'a')
 expect(plans).toBe(2)
 await f.service.close();f.db.close()
})

test('planning retries reject goal changes, non-planning failures and revoked original sources',async()=>{
 const f=fixture({plan:async()=>{throw new Error('plan_failed：旧版会审失败')}})
 const original=command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 await f.service.handle(original,delivery(),'a')
 await expect(f.service.handle({...original,opId:'changed',retryOf:original.opId,goal:'different'} as any,delivery(human,'changed'),'a')).rejects.toThrow('planning_retry_conflict')
 f.store.saveOperation('r','card','mh','other-failure','other',{type:'receipt',roomId:'r',cardId:'card',opId:'other-failure',accepted:false,revision:0,coordinatorMemberId:'ma',error:'active_card_limit'})
 await expect(f.service.handle({...original,opId:'bad-retry',retryOf:'other-failure'} as any,delivery(human,'bad-retry'),'a')).rejects.toThrow('planning_retry_not_allowed')
 await f.service.invalidateSource('r','owner-message','a')
 await expect(f.service.handle({...original,opId:'revoked-retry',retryOf:original.opId} as any,delivery(human,'revoked-retry'),'a')).rejects.toThrow('source_revoked')
 await f.service.close();f.db.close()
})

test('public planning errors never include raw provider data and retain a safe local cause',async()=>{
 const cause=new Error('private-model-output'),errors:unknown[]=[]
 const f=fixture({plan:async()=>{throw cause},onError:error=>errors.push(error)})
 await create(f)
 const receipt=f.store.operation('r','card','mh','op-create')!.receipt
 expect(receipt.error).toContain('plan_failed[query_failed]')
 expect(receipt.error).not.toContain(cause.message)
 expect((errors[0] as Error).cause).toBe(cause)
 await f.service.close();f.db.close()
})


test('multiple retries of one failed attempt consume only one new model round even when that round fails',async()=>{
 let plans=0
 const f=fixture({plan:async()=>{plans++;throw new Error('model unavailable')}})
 const original=command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 await f.service.handle(original,delivery(),'a')
 const retry={...original,opId:'retry-failed',retryOf:original.opId} as GroupCollaborationCommand
 const outcomes=await Promise.allSettled([f.service.handle(retry,delivery(human,'retry-failed'),'a'),f.service.handle({...retry,opId:'racing-retry'},delivery(human,'racing-retry'),'a')])
 expect(plans).toBe(2)
 expect(outcomes[1].status).toBe('rejected')
 if(outcomes[1].status==='rejected')expect(outcomes[1].reason.message).toBe('planning_retry_superseded')
 await f.service.handle({...original,opId:'retry-next',retryOf:retry.opId} as any,delivery(human,'retry-next'),'a')
 expect(plans).toBe(3)
 await f.service.close();f.db.close()
})

test('a planning retry cannot restart a card after confirmed work has already begun',async()=>{
 let plans=0,fail=true
 const f=fixture({plan:async()=>{plans++;if(fail)throw new Error('unavailable');return[proposal()]}})
 const original=command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 await f.service.handle(original,delivery(),'a');fail=false
 const retry={...original,opId:'retry-created',retryOf:original.opId} as GroupCollaborationCommand
 await f.service.handle(retry,delivery(human,'retry-created'),'a')
 for(let i=0;i<3;i++)await f.service.tick()
 await confirm(f)
 const before=f.store.get('r','card')!
 expect(f.executions).toEqual(['a:job'])
 await f.service.handle({...original,opId:'retry-after-execution',retryOf:retry.opId} as any,delivery(human,'retry-after-execution'),'a')
 expect(f.store.get('r','card')).toEqual(before)
 expect(f.executions).toEqual(['a:job']);expect(plans).toBe(2)
 expect(f.store.operation('r','card','mh','retry-after-execution')?.receipt.error).toBe('card_already_exists')
 await f.service.close();f.db.close()
})

async function settlePlanning(f:ReturnType<typeof fixture>){
 for(let i=0;i<6;i++){await f.service.tick();await new Promise(resolve=>setTimeout(resolve,0))}
}
async function failedSteering(f:ReturnType<typeof fixture>){
 const before=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'steer-plan',expectedRevision:before.revision,goal:'new goal',acceptance:['new tests'],constraints:['new boundary']}),delivery(human,'steer-source'),'a')
 await settlePlanning(f)
 return f.store.get('r','card')!
}

test('steer planning failure is a safe retryable attempt and retry keeps the same verified goal epoch',async()=>{
 let calls=0,fail=false
 const f=fixture({plan:async()=>{calls++;if(fail)throw new Error('private provider prompt token');return[proposal('new')]}})
 await create(f);fail=true
 const failed=await failedSteering(f),planning=(failed as any).planning
 expect(failed.state).toBe('blocked');expect(failed.feasibility).toBe('pending')
 expect(planning).toMatchObject({attemptId:'steer-plan',goalEpoch:2,status:'failed',errorCode:'query_failed',retryable:true})
 expect(JSON.stringify(failed)).not.toContain('private provider prompt token')
 expect(failed.conclusion).toContain('plan_failed[query_failed]')
 fail=false
 const retry=command('retry_plan',{opId:'plan-retry',goalEpoch:2,expectedRevision:failed.revision,retryOf:planning.attemptId})
 await f.service.handle(retry,delivery(human,'retry-source'),'a');await settlePlanning(f)
 const ready=f.store.get('r','card')!
 expect(calls).toBe(3);expect(ready.goalEpoch).toBe(2);expect(ready.goal).toBe('new goal')
 expect(ready.acceptance).toEqual(['new tests']);expect(ready.constraints).toEqual(['new boundary'])
 expect(ready.source.messageRef).toBe('owner-message');expect(ready.amendments).toEqual(failed.amendments)
 expect((ready as any).planning).toMatchObject({attemptId:'plan-retry',goalEpoch:2,status:'succeeded'})
 expect(ready.items).toHaveLength(1);expect(ready.confirmation).toBeUndefined();expect(f.executions).toEqual([])
 await f.service.handle(retry,delivery(human,'retry-source'),'a');await settlePlanning(f)
 expect(calls).toBe(3);expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('one failed planning attempt permits only one successor even when competing retries arrive together',async()=>{
 let fail=false,calls=0
 const f=fixture({plan:async()=>{calls++;if(fail)throw new Error('group_model_timeout');return[proposal()]}})
 await create(f);fail=true
 let card=await failedSteering(f)
 expect((card as any).planning?.errorCode).toBe('query_timeout')
 const retry=command('retry_plan',{opId:'retry-one',goalEpoch:2,expectedRevision:card.revision,retryOf:'steer-plan'})
 await Promise.all([f.service.handle(retry,delivery(human,'retry-one'),'a'),f.service.handle({...retry,opId:'retry-two'} as any,delivery(human,'retry-two'),'a')])
 await settlePlanning(f);expect(calls).toBe(3)
 card=f.store.get('r','card')!
 expect((card as any).planning).toMatchObject({attemptId:'retry-one',status:'failed'})
 await f.service.handle(command('retry_plan',{opId:'retry-next',goalEpoch:2,expectedRevision:card.revision,retryOf:'retry-one'}),delivery(human,'retry-next'),'a')
 await settlePlanning(f);expect(calls).toBe(4)
 expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('planning retry rejects bots, stale epochs, changed content and revoked verified sources',async()=>{
 let fail=false,calls=0
 const f=fixture({plan:async()=>{calls++;if(fail)throw new Error('offline');return[proposal()]}})
 await create(f);fail=true
 const failed=await failedSteering(f)
 const retry=command('retry_plan',{opId:'unsafe-retry',goalEpoch:2,expectedRevision:failed.revision,retryOf:'steer-plan'})
 await expect(f.service.handle(retry,delivery(agents[0]!, 'bot-retry'),'a')).rejects.toThrow('owner_required')
 await f.service.handle({...retry,opId:'old-epoch',goalEpoch:1} as any,delivery(human,'old-epoch'),'a')
 expect(f.store.operation('r','card','mh','old-epoch')?.receipt.accepted).toBe(false)
 const changed={...failed,revision:failed.revision+1,goal:'silently changed goal'}
 f.store.commit(changed,failed.revision)
 await f.service.handle({...retry,opId:'changed-goal',expectedRevision:changed.revision} as any,delivery(human,'changed-goal'),'a')
 expect(f.store.operation('r','card','mh','changed-goal')?.receipt.accepted).toBe(false)
 await f.service.invalidateSource('r','steer-source','a')
 const revoked=f.store.get('r','card')!
 await f.service.handle({...retry,opId:'revoked-retry',expectedRevision:revoked.revision} as any,delivery(human,'revoked-retry'),'a')
 expect(f.store.operation('r','card','mh','revoked-retry')?.receipt.accepted).toBe(false)
 await settlePlanning(f);expect(calls).toBe(2);expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('a late planning result cannot replace a newer goal or revive cancelled work',async()=>{
 let release:((items:GroupWorkProposal[])=>void)|undefined,calls=0
 const f=fixture({plan:async()=>{calls++;return calls===2?new Promise(resolve=>{release=resolve}):[proposal('latest')]}})
 await create(f)
 const c=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'slow-steer',expectedRevision:c.revision,goal:'slow',acceptance:[]}),delivery(human,'slow-source'),'a')
 await f.service.tick();expect(release).toBeFunction()
 let current=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'newer-steer',goalEpoch:2,expectedRevision:current.revision,goal:'newest',acceptance:[]}),delivery(human,'newest-source'),'a')
 release!([proposal('obsolete')]);await settlePlanning(f)
 current=f.store.get('r','card')!
 expect(current.goalEpoch).toBe(3);expect(current.goal).toBe('newest');expect(current.items[0]?.id).toBe('latest')
 expect((current as any).planning?.attemptId).toBe('newer-steer');expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('legacy steer planning failures recover only from the matching accepted owner amendment and persisted plan',async()=>{
 let fail=false,calls=0
 const f=fixture({plan:async()=>{calls++;if(fail)throw new Error('old timeout');return[proposal()]}})
 await create(f);fail=true
 const failed=await failedSteering(f)
 const legacy={...failed,revision:failed.revision+1,feasibility:'infeasible' as const,planning:undefined,conclusion:'新目标计划生成失败：group_model_timeout'}
 f.store.commit(legacy,failed.revision)
 f.store.removeSetting('planning-attempt:r:card')
 f.store.saveSetting('plan:r:card',{goalEpoch:2,pending:false,error:'group_model_timeout'})
 await settlePlanning(f)
 const recovered=f.store.get('r','card')!
 expect((recovered as any).planning).toMatchObject({attemptId:'steer-plan',goalEpoch:2,status:'failed',errorCode:'query_timeout',retryable:true})
 expect(recovered.feasibility).toBe('pending');expect(JSON.stringify(recovered)).not.toContain('group_model_timeout')
 fail=false
 await f.service.handle(command('retry_plan',{opId:'legacy-retry',goalEpoch:2,expectedRevision:recovered.revision,retryOf:'steer-plan'}),delivery(human,'legacy-retry'),'a')
 await settlePlanning(f);expect(calls).toBe(3);expect(f.store.get('r','card')!.goalEpoch).toBe(2);expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('a restarted running planning attempt becomes a visible recoverable failure without another model call',async()=>{
 let release:((items:GroupWorkProposal[])=>void)|undefined,calls=0
 const f=fixture({plan:async()=>{calls++;return calls===2?new Promise(resolve=>{release=resolve}):[proposal()]}})
 await create(f);const before=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'interrupted-steer',expectedRevision:before.revision,goal:'new',acceptance:[]}),delivery(human,'interrupt-source'),'a')
 await f.service.tick()
 await f.service.close()
 const restarted=new GroupCollaborationService(f.options)
 for(let i=0;i<3;i++)await restarted.tick()
 expect((f.store.get('r','card') as any).planning).toMatchObject({attemptId:'interrupted-steer',status:'failed',retryable:true})
 expect(calls).toBe(2);expect(f.executions).toEqual([])
 release!([proposal('late')]);await new Promise(resolve=>setTimeout(resolve,0))
 expect((f.store.get('r','card') as any).planning.status).toBe('failed')
 await restarted.close();f.db.close()
})

test('unconfirmed model cleanup cannot be retried into additional planning sessions',async()=>{
 let fail=false,calls=0
 const f=fixture({plan:async()=>{calls++;if(fail)throw new GroupPlanningError('query_cleanup_failed',new Error('private cleanup details'));return[proposal()]}})
 await create(f);fail=true
 const failed=await failedSteering(f)
 expect((failed as any).planning).toMatchObject({status:'failed',errorCode:'query_cleanup_failed',retryable:false})
 await f.service.handle(command('retry_plan',{opId:'cleanup-retry',goalEpoch:2,expectedRevision:failed.revision,retryOf:'steer-plan'}),delivery(human,'cleanup-retry'),'a')
 await settlePlanning(f);expect(calls).toBe(2)
 expect(f.store.operation('r','card','mh','cleanup-retry')?.receipt.accepted).toBe(false)
 expect(JSON.stringify(f.store.get('r','card'))).not.toContain('private cleanup details')
 await f.service.close();f.db.close()
})

test('successful plan retry clears only its failure and preserves the original unknown-execution barrier',async()=>{
 let fail=false
 const f=fixture({plan:async()=>{if(fail)throw new Error('offline');return[proposal()]},stop:async()=>({exited:false,unknown:true})})
 await create(f);await confirm(f);expect(f.executions).toHaveLength(1)
 fail=true;const failed=await failedSteering(f)
 expect(failed.blockers.some(b=>b.kind==='unknown_execution'&&!b.resolved)).toBe(true)
 expect(f.store.settings('barrier:r:card:')).toHaveLength(1)
 fail=false
 await f.service.handle(command('retry_plan',{opId:'barrier-retry',goalEpoch:2,expectedRevision:failed.revision,retryOf:'steer-plan'}),delivery(human,'barrier-retry'),'a')
 await settlePlanning(f);const ready=f.store.get('r','card')!
 expect(ready.blockers.some(b=>b.id==='plan-2')).toBe(false)
 expect(ready.blockers.some(b=>b.kind==='unknown_execution'&&!b.resolved)).toBe(true)
 expect(f.store.settings('barrier:r:card:')).toHaveLength(1)
 expect(ready.confirmation).toBeUndefined();expect(f.executions).toHaveLength(1)
 await f.service.close();f.db.close()
})

for(const invalid of ['missing_marker','stale_marker','missing_amendment','rejected_origin','changed_goal','revoked_source','executed_epoch','changed_membership'] as const)test(`legacy recovery rejects ${invalid}`,async()=>{
 let fail=false,calls=0
 const f=fixture({plan:async()=>{calls++;if(fail)throw new Error('offline');return[proposal()]}})
 await create(f);fail=true
 const failed=await failedSteering(f)
 const legacy={...failed,revision:failed.revision+1,planning:undefined}
 if(invalid==='missing_amendment')legacy.amendments=[]
 if(invalid==='changed_goal')legacy.goal='unverified goal'
 f.store.commit(legacy,failed.revision);f.store.removeSetting('planning-attempt:r:card')
 f.store.saveSetting('plan:r:card',{goalEpoch:invalid==='stale_marker'?1:2,pending:false,error:'group_model_timeout'})
 if(invalid==='missing_marker')f.store.removeSetting('plan:r:card')
 if(invalid==='rejected_origin'){
  const op=f.store.operation('r','card','mh','steer-plan')!
  f.store.saveOperation('r','card','mh','steer-plan',op.digest,{...op.receipt,accepted:false})
 }
 if(invalid==='revoked_source')await f.service.invalidateSource('r','steer-source','a')
 if(invalid==='executed_epoch')f.store.saveExecution({id:'already-ran',roomId:'r',cardId:'card',itemId:'old',botId:'a',goalEpoch:2,claimEpoch:1,state:'stopped',exited:true})
 if(invalid==='changed_membership')f.options.context=()=>({...context,membershipEpoch:2})
 await settlePlanning(f)
 expect(f.store.get('r','card')!.planning).toBeUndefined();expect(f.store.planningAttempt('r','card')).toBeUndefined()
 expect(calls).toBe(2);expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('a late failed attempt cannot overwrite the successful planning state of a newer goal',async()=>{
 let rejectPlan:((error:Error)=>void)|undefined,calls=0
 const f=fixture({plan:async()=>{calls++;return calls===2?new Promise((_,reject)=>{rejectPlan=reject}):[proposal('current')]}})
 await create(f);const first=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'old-attempt',expectedRevision:first.revision,goal:'old',acceptance:[]}),delivery(human,'old-source'),'a')
 await f.service.tick();const old=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'current-attempt',goalEpoch:2,expectedRevision:old.revision,goal:'current',acceptance:[]}),delivery(human,'current-source'),'a')
 rejectPlan!(new Error('private late failure'));await settlePlanning(f)
 const current=f.store.get('r','card')!
 expect(current.goalEpoch).toBe(3);expect(current.planning).toMatchObject({attemptId:'current-attempt',status:'succeeded'})
 expect(current.items[0]?.id).toBe('current');expect(JSON.stringify(current)).not.toContain('private late failure')
 expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('cancellation fences a late planning response and never exposes an executable retry',async()=>{
 let release:((items:GroupWorkProposal[])=>void)|undefined,calls=0
 const f=fixture({plan:async()=>{calls++;return calls===2?new Promise(resolve=>{release=resolve}):[proposal()]}})
 await create(f);const c=f.store.get('r','card')!
 await f.service.handle(command('steer',{opId:'cancelled-plan',expectedRevision:c.revision,goal:'new',acceptance:[]}),delivery(human,'cancel-plan-source'),'a')
 await f.service.tick();let current=f.store.get('r','card')!
 await f.service.handle(command('cancel',{goalEpoch:2,expectedRevision:current.revision}),delivery(human,'cancel-source'),'a')
 release!([proposal('late')]);await settlePlanning(f);current=f.store.get('r','card')!
 expect(current.state).toBe('cancelled');expect(current.items).toEqual([]);expect(f.executions).toEqual([])
 await f.service.handle(command('retry_plan',{opId:'cancel-retry',goalEpoch:2,expectedRevision:current.revision,retryOf:'cancelled-plan'}),delivery(human,'cancel-retry'),'a')
 expect(f.store.operation('r','card','mh','cancel-retry')?.receipt.accepted).toBe(false);expect(calls).toBe(2)
 await f.service.close();f.db.close()
})

test('create retry uses the same cleanup gate as steer without creating a card or another session',async()=>{
 let calls=0
 const f=fixture({plan:async()=>{calls++;throw new GroupPlanningError('query_cleanup_failed')}})
 const original=command('create',{goal:'job',acceptance:['tests'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 await f.service.handle(original,delivery(),'a')
 await expect(f.service.handle({...original,opId:'unsafe-cleanup-create',retryOf:original.opId} as any,delivery(human,'unsafe-cleanup-create'),'a')).rejects.toThrow('planning_retry_not_allowed')
 expect(calls).toBe(1);expect(f.store.get('r','card')).toBeUndefined();expect(f.executions).toEqual([])
 await f.service.close();f.db.close()
})

test('unfinished zero-item planning cannot consume an assessment round or silently mutate its constraints',async()=>{
 let fail=false
 const f=fixture({plan:async()=>{if(fail)throw new Error('offline');return[proposal()]}})
 await create(f);fail=true
 const failed=await failedSteering(f)
 await f.service.handle(command('append',{opId:'append-during-plan',goalEpoch:2,expectedRevision:failed.revision,text:'new requirement'}),delivery(human,'append-during-plan'),'a')
 expect(f.store.operation('r','card','mh','append-during-plan')?.receipt.accepted).toBe(false)
 expect(f.store.get('r','card')!.constraints).toEqual(failed.constraints)
 const pending={...failed,revision:failed.revision+1,state:'evaluating' as const}
 f.store.commit(pending,failed.revision)
 await f.service.handle(command('next_round',{opId:'round-without-plan',goalEpoch:2,expectedRevision:pending.revision}),delivery(human,'round-without-plan'),'a')
 expect(f.store.operation('r','card','mh','round-without-plan')?.receipt.accepted).toBe(false)
 expect(f.store.get('r','card')!.round).toBe(1)
 await f.service.close();f.db.close()
})

test('an interrupted initial create requires an explicit planning successor instead of silently rerunning its original delivery',async()=>{
 let calls=0,release!:()=>void
 const f=fixture({plan:async()=>{calls++;if(calls===1)await new Promise<void>(resolve=>{release=resolve});return[proposal()]}})
 const original=command('create',{goal:'job',acceptance:['tests'],constraints:['original'],coordinatorBotId:'a',coordinatorMemberId:'ma'})
 const old=f.service.handle(original,delivery(),'a')
 await Promise.resolve();await Promise.resolve()
 expect(f.store.planningAttempt('r','card')?.status).toBe('running')
 await f.service.close();const restarted=new GroupCollaborationService(f.options)
 try{
  await restarted.handle(original,delivery(),'a')
  expect(calls).toBe(1);expect(f.store.get('r','card')).toBeUndefined()
  expect(f.store.operation('r','card','mh',original.opId)?.receipt.error).toContain('plan_failed[query_failed]')
  await restarted.handle({...original,opId:'explicit-create-retry',retryOf:original.opId} as any,delivery(human,'explicit-create-retry'),'a')
  expect(calls).toBe(2);expect(f.store.get('r','card')?.source.messageRef).toBe('owner-message')
  expect(f.store.get('r','card')?.constraints).toEqual(['original']);expect(f.executions).toEqual([])
 }finally{release();await old;await restarted.close();f.db.close()}
})
