import { randomUUID } from 'node:crypto'
import type { GroupActor, GroupAssessment, GroupCollaborationCard, GroupCollaborationCommand, GroupCollaborationDelivery, GroupCollaborationPayload, GroupCollaborationReceipt, GroupPlanningState, GroupRoomContext, GroupSource, GroupWorkBinding, GroupWorkItem, GroupWorkProposal, GroupWorkResult, LiveAgentCard } from '../../shared/group-collaboration'
import { GroupCollaborationStore, groupDigest, type GroupLocalExecution, type GroupPlanningAttempt } from './group-collaboration-store'
import { GroupPlanningError, groupPlanningError, groupPlanningRetryable } from './group-collaboration-errors'

export interface ExecutionStatus {
  state: 'queued' | 'running' | 'completed' | 'failed' | 'blocked' | 'stopped' | 'unknown'
  exited: boolean; unknown: boolean; result?: GroupWorkResult
  /** Durable proof of already completed business work; never grants execution or delivery permission. */
  completed?: boolean
}
export type ExecutionStatusResult = ExecutionStatus
interface ResultReceiptWait {
  executionId:string;botId:string;digest:string;marker:string;attempts:number;binding:GroupWorkBinding;taskId:string;prepared:GroupWorkResult
}
export interface GroupPlanningContext {roomId:string;agents:LiveAgentCard[];constraints:string[]}
export interface GroupCollaborationServiceOptions {
  store: GroupCollaborationStore
  localBotIds(): string[]
  rooms?(botId:string):string[]
  context(botId: string, roomId: string): GroupRoomContext | undefined
  agentCard(botId: string, roomId: string): LiveAgentCard | undefined
  send(botId: string, roomId: string, payload: GroupCollaborationPayload, opKey: string): Promise<void>
  /** Provider owns a bounded inference deadline; settle only after its model session cleanup is confirmed or fails explicitly. */
  plan(botId: string, goal: string, acceptance: string[],context?:GroupPlanningContext): Promise<GroupWorkProposal[]>
  /** Same lifecycle contract as plan: Runtime owns the inference budget and awaits cleanup before this promise settles. */
  evaluate(botId: string, card: GroupCollaborationCard, round: number): Promise<GroupAssessment>
  classify?(botId: string, text: string, cards: GroupCollaborationCard[]): Promise<{ intent: 'discussion' | 'new_goal' | 'append' | 'steer'; cardId?: string; goal?: string }>
  execute(botId: string, card: GroupCollaborationCard, item: GroupWorkItem, phase?:'review'): Promise<{ taskId: string }>
  stop(botId: string, taskId: string, reason: string): Promise<{ exited: boolean; unknown: boolean }>
  executionStatus(botId: string, taskId: string): ExecutionStatus
  prepareResult?(botId:string,card:GroupCollaborationCard,item:GroupWorkItem,result:GroupWorkResult):Promise<GroupWorkResult>
  summarize?(botId:string,card:GroupCollaborationCard):Promise<void>
  append?(botId: string, taskId: string, text: string, source:GroupSource, opId:string): Promise<void>
  now?(): number
  onError?(error: unknown): void
  leaseMs?: number
  evaluationMs?: number
}
export type Options = GroupCollaborationServiceOptions
const terminal = new Set(['completed','cancelled','archived'])
const identifier = (value: unknown): value is string => typeof value==='string'&&value.length>0&&value.length<=200&&!/[\u0000-\u001f]/.test(value)
const text = (value: unknown, max=4000): value is string => typeof value==='string'&&value.trim().length>0&&value.length<=max
const integer = (value:unknown,min=0):value is number=>Number.isSafeInteger(value)&&Number(value)>=min
const strings = (value:unknown,maxItems=20,maxChars=500):value is string[]=>Array.isArray(value)&&value.length<=maxItems&&value.every(v=>text(v,maxChars))
const capabilities = (v:unknown):v is LiveAgentCard['capabilities']=>Array.isArray(v)&&v.length<=3&&v.every(s=>['read','write','execute'].includes(s))
const ownerActions=new Set(['create','confirm','append','steer','retry_plan','retry_assessment','cancel','archive','next_round'])
const itemAction=new Set(['started','heartbeat','result','stopped'])

/** One owner-pinned coordinator sequences each card; every host executes only its own fenced claims. */
export class GroupCollaborationService {
  private readonly locks=new Map<string,Promise<unknown>>()
  private ticking?:Promise<void>
  private readonly executing=new Set<string>()
  private readonly assessing=new Map<string,Promise<void>>()
  private readonly planning=new Map<string,Promise<void>>()
  private readonly sending=new Map<string,Promise<void>>()
  private readonly preparing=new Map<string,Promise<void>>()
  private readonly summarizing=new Map<string,Promise<void>>()
  private readonly deadlines=new Map<ReturnType<typeof setTimeout>,()=>void>()
  private closed=false
  constructor(readonly options:GroupCollaborationServiceOptions){}
  get store():GroupCollaborationStore{return this.options.store}
  private now():number{return this.options.now?.()??Date.now()}
  private lease():number{return this.options.leaseMs??90_000}
  cards(roomId:string):GroupCollaborationCard[]{return this.store.cards(roomId)}
  async close():Promise<void>{this.closed=true;for(const[timer,cancel]of this.deadlines){clearTimeout(timer);cancel()}this.deadlines.clear();await this.ticking?.catch(()=>undefined)}
  /** Delivery hooks have their own watchdog; plan/evaluate deadlines belong exclusively to Runtime. */
  private async bounded<T>(promise:Promise<T>,ms:number):Promise<T>{
    let timer:ReturnType<typeof setTimeout>|undefined
    try{return await Promise.race([promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('group_model_timeout')),ms);timer.unref?.();this.deadlines.set(timer,()=>reject(new Error('group_collaboration_closed')))})])}
    finally{if(timer){clearTimeout(timer);this.deadlines.delete(timer)}}
  }
  private async lock<T>(key:string,fn:()=>Promise<T>):Promise<T>{
    const previous=this.locks.get(key)??Promise.resolve()
    const promise=previous.catch(()=>undefined).then(fn)
    this.locks.set(key,promise)
    try{return await promise}finally{if(this.locks.get(key)===promise)this.locks.delete(key)}
  }
  private context(botId:string,roomId:string):GroupRoomContext{
    const c=this.options.context(botId,roomId)
    if(!c?.active||c.roomId!==roomId||!c.members.some(m=>m.botId===botId&&!m.human&&m.ownerId===c.ownerId)||!c.members.some(m=>m.human&&!m.guest&&m.ownerId===c.ownerId))throw new Error('group_membership_unavailable')
    return c
  }
  private cardContext(card:GroupCollaborationCard):GroupRoomContext{
    for(const botId of this.options.localBotIds()){
      try{const context=this.context(botId,card.roomId);if(context.ownerId===card.ownerId&&context.membershipEpoch===card.membershipEpoch)return context}catch{}
    }
    throw new Error('group_membership_unavailable')
  }
  private actor(context:GroupRoomContext,delivery:GroupCollaborationDelivery):GroupActor{
    const actor=context.members.find(m=>m.memberId===delivery.actor.memberId)
    if(!actor||actor.guest||delivery.actor.guest||actor.human!==delivery.actor.human||actor.ownerId!==delivery.actor.ownerId||actor.botId!==delivery.actor.botId||actor.machineId!==delivery.actor.machineId)throw new Error('actor_mismatch')
    if(actor.ownerId!==context.ownerId)throw new Error('owner_mismatch')
    if(delivery.roomId!==context.roomId||delivery.membershipEpoch!==context.membershipEpoch)throw new Error('membership_epoch_conflict')
    return actor
  }
  private source(delivery:GroupCollaborationDelivery,value:string):GroupSource{return{messageRef:delivery.messageRef,memberId:delivery.actor.memberId,ownerId:delivery.actor.ownerId,createdAt:delivery.createdAt,text:delivery.messageText||value}}
  private sourceRefs(card:GroupCollaborationCard):string[]{return[card.source.messageRef,...(card.confirmation?[card.confirmation.source.messageRef]:[]),...(card.amendments??[]).map(v=>v.source.messageRef)]}
  private revoked(roomId:string,messageRef:string):boolean{return this.store.setting(`revoked-source:${groupDigest([roomId,messageRef])}`)===true}
  async invalidateSource(roomId:string,messageRef:string,localBotId:string):Promise<void>{
    if(!identifier(messageRef))throw new Error('invalid_source_reference')
    this.store.saveSetting(`revoked-source:${groupDigest([roomId,messageRef])}`,true)
    for(const card of this.cards(roomId)){
      if(!this.sourceRefs(card).includes(messageRef)||terminal.has(card.state))continue
      if(this.options.localBotIds().includes(card.coordinatorBotId)){
        await this.lock(`${roomId}:${card.id}`,async()=>{
          const current=this.store.get(roomId,card.id)!
          const next=this.fenceSource(current,messageRef)
          this.save(current,next)
        })
      }else{
        const context=this.options.context(localBotId,roomId),member=context?.members.find(m=>m.botId===localBotId)
        if(member)await this.submit(localBotId,roomId,card.id,{action:'blocker',goalEpoch:card.goalEpoch,membershipEpoch:card.membershipEpoch,opId:`revoked_${groupDigest([roomId,card.id,messageRef])}`,expectedItemRevision:0,blocker:{id:`source-${groupDigest(messageRef).slice(0,24)}`,revision:1,text:'已验证的主人委托或确认消息被撤回，停止旧执行并等待主人重新交办',kind:'veto',authorMemberId:member.memberId,resolved:false,approvalRef:messageRef}})
      }
    }
    await this.reconcileExecutions()
  }
  private fenceSource(card:GroupCollaborationCard,messageRef:string):GroupCollaborationCard{
    const next=structuredClone(card)
    this.preserveExecutions(card)
    next.items=next.items.map(item=>item.state==='completed'?item:{...item,state:'stopping',claimEpoch:item.claimEpoch+1,leaseUntil:this.now(),revision:item.revision+1})
    next.confirmation=undefined;next.state='blocked';next.feasibility='infeasible';next.conclusion='主人委托、变更或确认的原消息已撤回，旧授权失效；请重新交办'
    const id=`source-${groupDigest(messageRef).slice(0,24)}`
    next.blockers=next.blockers.filter(b=>b.id!==id)
    next.blockers.push({id,revision:1,text:'已验证的主人来源消息被撤回，禁止恢复旧执行',kind:'veto',authorMemberId:card.coordinatorMemberId,resolved:false,approvalRef:messageRef})
    return next
  }
  private preserveExecutions(card:GroupCollaborationCard,next?:GroupCollaborationCard):void{
    for(const item of card.items)for(const phase of [undefined,'review'] as const){
      const botId=phase?item.reviewerBotId:item.assigneeBotId
      const local=botId?this.store.execution(this.store.executionId(card.roomId,card.id,item.id,botId,card.goalEpoch,item.claimEpoch,phase)):undefined
      const active=(phase?item.reviewTaskId&&!['passed','failed'].includes(item.reviewState??''):item.taskId&&!item.executionExited)||local?.state==='starting'&&!local.error&&!local.taskId
      if(!active)continue
      const actor=phase?this.cardContext(card).members.find(v=>v.botId===item.reviewerBotId):undefined
      const execution=phase?{...item,taskId:item.reviewTaskId,assigneeBotId:item.reviewerBotId,assigneeMemberId:actor?.memberId,readOnly:true}:item
      this.store.saveSetting(`barrier:${card.roomId}:${card.id}:${item.id}:${card.goalEpoch}:${item.claimEpoch}${phase?':review':''}`,{...execution,goalEpoch:card.goalEpoch,phase})
      if(next)next.blockers.push({id:`stop-${card.goalEpoch}-${item.id}${phase?'-review':''}`,revision:1,text:'等待旧目标执行退出并核对副作用',kind:'unknown_execution',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
    }
  }
  private coordinator(context:GroupRoomContext,targetBotIds?:string[]):GroupActor|undefined{
    const candidates=context.members.filter(m=>!m.human&&!m.guest&&m.botId&&m.ownerId===context.ownerId)
    return targetBotIds?.length===1?candidates.find(m=>m.botId===targetBotIds[0]):candidates.sort((a,b)=>a.memberId.localeCompare(b.memberId))[0]
  }
  private queue(botId:string,roomId:string,payload:GroupCollaborationPayload,key?:string):void{
    const opKey=key??`group_${groupDigest([botId,roomId,payload])}`
    this.store.enqueue({id:groupDigest([botId,roomId,opKey]),botId,roomId,opKey,payload,createdAt:this.now(),attempts:0})
  }
  private publish(card:GroupCollaborationCard,opId?:string):void{this.queue(card.coordinatorBotId,card.roomId,{type:'snapshot',card:structuredClone(card),...(opId?{opId}:{})})}
  private save(previous:GroupCollaborationCard,next:GroupCollaborationCard,opId?:string):GroupCollaborationCard{
    const card={...next,revision:previous.revision+1,updatedAt:this.now()}
    this.assertCardBound(card);this.store.commit(card,previous.revision);this.publish(card,opId);return card
  }
  private assertCardBound(card:GroupCollaborationCard):void{
    if(new TextEncoder().encode(JSON.stringify({namespace:'ce.group.collaboration',version:1,payload:{type:'snapshot',card}})).byteLength>60_000)throw new Error('blackboard_capacity_exceeded')
  }
  private validatePlan(items:GroupWorkProposal[]):GroupWorkItem[]{
    if(!Array.isArray(items)||items.length<1||items.length>12)throw new Error('invalid_plan')
    const ids=new Set<string>()
    for(const item of items){
      if(!identifier(item.id)||ids.has(item.id)||!text(item.title,200)||!text(item.goal,2000)||!capabilities(item.requiredCapabilities)||!strings(item.workspaceTags,10,100)||!strings(item.dependsOn,12,200)||typeof item.readOnly!=='boolean'||item.readOnly&&item.requiredCapabilities.some(c=>c!=='read'))throw new Error('invalid_plan')
      ids.add(item.id)
    }
    for(const item of items)if(item.dependsOn.some(id=>!ids.has(id)||id===item.id))throw new Error('invalid_dependency')
    const visit=(id:string,path:Set<string>)=>{if(path.has(id))throw new Error('dependency_cycle');const next=new Set(path).add(id);for(const child of items.find(i=>i.id===id)!.dependsOn)visit(child,next)}
    for(const id of ids)visit(id,new Set())
    return items.map(v=>({...structuredClone(v),revision:1,state:'unclaimed',claimEpoch:0,reassignments:0}))
  }
  private planningGoal(value:{goal:string;acceptance:string[];constraints:string[]}):string{return groupDigest({goal:value.goal,acceptance:value.acceptance,constraints:value.constraints})}
  private planningState(attempt:GroupPlanningAttempt):GroupPlanningState{
    const {attemptId,goalEpoch,status,errorCode,error,retryable}=attempt
    return {attemptId,goalEpoch,status,...(errorCode?{errorCode}:{}),...(error?{error}:{}),...(retryable!==undefined?{retryable}:{})}
  }
  private steerAttempt(card:GroupCollaborationCard,attemptId:string,originOpId:string,source:GroupSource,retryOf?:string):GroupPlanningAttempt{
    return {attemptId,roomId:card.roomId,cardId:card.id,ownerId:card.ownerId,ownerMemberId:source.memberId,membershipEpoch:card.membershipEpoch,
      coordinatorBotId:card.coordinatorBotId,coordinatorMemberId:card.coordinatorMemberId,origin:'steer',originOpId,rootSource:card.source,source,
      sourceRefs:this.sourceRefs(card),goalEpoch:card.goalEpoch,goal:card.goal,acceptance:[...card.acceptance],constraints:[...card.constraints],goalDigest:this.planningGoal(card),
      status:'pending',createdAt:this.now(),...(retryOf?{retryOf}:{})}
  }
  private planningSafe(card:GroupCollaborationCard):boolean{
    return !card.items.length&&!card.confirmation&&!terminal.has(card.state)&&!this.store.executions().some(e=>e.roomId===card.roomId&&e.cardId===card.id&&e.goalEpoch===card.goalEpoch)
  }
  /** Persisted attempts never turn a stale result or a retry message into new authority. */
  private planningCurrent(attempt:GroupPlanningAttempt,state:'evaluating'|'blocked'='evaluating'):boolean{
    const latest=this.store.planningAttempt(attempt.roomId,attempt.cardId)
    if(!latest||latest.attemptId!==attempt.attemptId||latest.goalEpoch!==attempt.goalEpoch||latest.goalDigest!==attempt.goalDigest||this.closed)return false
    try{
      const context=this.context(attempt.coordinatorBotId,attempt.roomId)
      if(context.ownerId!==attempt.ownerId||context.membershipEpoch!==attempt.membershipEpoch||!context.members.some(m=>m.memberId===attempt.ownerMemberId&&m.human&&!m.guest&&m.ownerId===attempt.ownerId)||!context.members.some(m=>m.memberId===attempt.coordinatorMemberId&&m.botId===attempt.coordinatorBotId&&!m.human&&m.ownerId===attempt.ownerId)||attempt.sourceRefs.some(ref=>this.revoked(attempt.roomId,ref)))return false
      const card=this.store.get(attempt.roomId,attempt.cardId)
      if(attempt.origin==='create'){
        const intent=this.store.intent(attempt.roomId,attempt.cardId)
        return !card&&!!intent&&intent.ownerId===attempt.ownerId&&intent.membershipEpoch===attempt.membershipEpoch&&intent.coordinatorBotId===attempt.coordinatorBotId&&intent.coordinatorMemberId===attempt.coordinatorMemberId&&groupDigest(intent.source)===groupDigest(attempt.rootSource)
      }
      const amendment=card?.amendments?.filter(v=>v.kind==='steer').at(-1)
      return !!card&&card.state===state&&this.planningSafe(card)&&card.goalEpoch===attempt.goalEpoch&&card.ownerId===attempt.ownerId&&card.membershipEpoch===attempt.membershipEpoch&&card.coordinatorBotId===attempt.coordinatorBotId&&card.coordinatorMemberId===attempt.coordinatorMemberId&&this.planningGoal(card)===attempt.goalDigest&&groupDigest(card.source)===groupDigest(attempt.rootSource)&&!!amendment&&amendment.goalEpoch===attempt.goalEpoch&&amendment.opId===attempt.originOpId&&groupDigest(amendment.source)===groupDigest(attempt.source)&&!this.sourceRefs(card).some(ref=>this.revoked(card.roomId,ref))
    }catch{return false}
  }
  private beginPlanning(attempt:GroupPlanningAttempt):GroupPlanningAttempt|undefined{
    if(attempt.status!=='pending'||!this.planningCurrent(attempt))return
    const running={...attempt,status:'running' as const,startedAt:this.now()}
    this.store.savePlanningAttempt(running)
    const card=this.store.get(attempt.roomId,attempt.cardId)
    if(card)this.save(card,{...card,planning:this.planningState(running)})
    return running
  }
  private async runPlanner(attempt:GroupPlanningAttempt,proposals?:GroupWorkProposal[]):Promise<{items:GroupWorkItem[]}|{failure:GroupPlanningError}>{
    try{return {items:this.validatePlan(proposals??await this.options.plan(attempt.coordinatorBotId,attempt.goal,attempt.acceptance,{roomId:attempt.roomId,agents:this.store.agentCards(attempt.roomId),constraints:attempt.constraints}))}}
    catch(error){return {failure:groupPlanningError(error)}}
  }
  private settlePlanning(attempt:GroupPlanningAttempt,failure?:GroupPlanningError):GroupPlanningAttempt{
    const settled:GroupPlanningAttempt={...attempt,status:failure?'failed':'succeeded',finishedAt:this.now(),retryable:!!failure&&groupPlanningRetryable(failure),...(failure?{errorCode:failure.code,error:failure.message}:{})}
    const current=this.store.planningAttempt(attempt.roomId,attempt.cardId)
    if(current?.attemptId===attempt.attemptId&&current.goalEpoch===attempt.goalEpoch&&current.goalDigest===attempt.goalDigest)this.store.savePlanningAttempt(settled)
    return settled
  }
  private failPlanningCard(card:GroupCollaborationCard,attempt:GroupPlanningAttempt,failure:GroupPlanningError):void{
    const settled=this.settlePlanning(attempt,failure),id=`plan-${card.goalEpoch}`
    this.save(card,{...card,state:'blocked',feasibility:'pending',planning:this.planningState(settled),conclusion:failure.message,
      blockers:[...card.blockers.filter(b=>b.id!==id),{id,revision:1,text:failure.message.slice(0,600),kind:'other',authorMemberId:card.coordinatorMemberId,resolved:false}]})
    this.store.saveSetting(`plan:${card.roomId}:${card.id}`,{goalEpoch:card.goalEpoch,pending:false,error:failure.message})
    this.options.onError?.(failure)
  }
  /** Old zero-item cards qualify only with the accepted, exact owner steer and its persisted plan marker. */
  private recoverLegacyPlanning(card:GroupCollaborationCard):GroupPlanningAttempt|undefined{
    if(card.planning||!this.planningSafe(card)||!['blocked','evaluating'].includes(card.state))return
    const legacy=this.store.setting<{goalEpoch:number;pending:boolean;error?:string}>(`plan:${card.roomId}:${card.id}`)
    const amendment=card.amendments?.filter(v=>v.kind==='steer').at(-1)
    if(!legacy||legacy.goalEpoch!==card.goalEpoch||!amendment||amendment.goalEpoch!==card.goalEpoch)return
    const original=this.store.operation(card.roomId,card.id,amendment.source.memberId,amendment.opId)
    if(!original?.receipt.accepted||original.receipt.revision>card.revision)return
    const base={type:'command',action:'steer',opId:amendment.opId,roomId:card.roomId,cardId:card.id,membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch-1,expectedRevision:original.receipt.revision-1,goal:card.goal,acceptance:card.acceptance}
    if(original.digest!==groupDigest({...base,constraints:card.constraints})&&(card.constraints.length>0||original.digest!==groupDigest(base)))return
    const attempt=this.steerAttempt(card,amendment.opId,amendment.opId,amendment.source)
    this.store.savePlanningAttempt(attempt)
    if(!this.planningCurrent(attempt,card.state as 'blocked'|'evaluating')){this.store.removeSetting(`planning-attempt:${card.roomId}:${card.id}`);return}
    this.failPlanningCard(card,attempt,groupPlanningError(new Error(legacy.error??'interrupted_planning')))
    return this.store.planningAttempt(card.roomId,card.id)
  }
  private validateCommand(command:GroupCollaborationCommand):void{
    if(!command||!identifier(command.opId)||!identifier(command.roomId)||!identifier(command.cardId)||!integer(command.membershipEpoch,1)||!integer(command.goalEpoch,1)||!Number.isSafeInteger(command.expectedRevision))throw new Error('invalid_command')
    if(new TextEncoder().encode(JSON.stringify({namespace:'ce.group.collaboration',version:1,payload:command})).byteLength>56_000)throw new Error('invalid_command_size')
    if('phase'in command&&command.phase!==undefined&&command.phase!=='review')throw new Error('invalid_execution_phase')
  }
  async handle(payload:GroupCollaborationPayload,delivery:GroupCollaborationDelivery,localBotId:string):Promise<void>{
    if(this.closed)throw new Error('group_collaboration_closed')
    const context=this.context(localBotId,delivery.roomId),actor=this.actor(context,delivery)
    if(!payload||typeof payload!=='object')throw new Error('invalid_application_payload')
    if(payload.type==='agent_card'){
      const card=payload.card
      if(payload.roomId!==context.roomId||payload.membershipEpoch!==context.membershipEpoch||actor.human||actor.botId!==card?.botId||actor.memberId!==card?.memberId||!identifier(card.botId)||!capabilities(card.capabilities)||!strings(card.workspaceTags,10,100)||!Array.isArray(card.experienceTags)||card.experienceTags.length>20||card.experienceTags.some(t=>!text(t.tag,100)||!integer(t.verifiedUses))||!integer(card.revision,1)||!integer(card.observedAt)||!integer(card.expiresAt)||card.expiresAt<=card.observedAt||card.expiresAt>this.now()+300_000||!integer(card.activeTasks)||!['online','wake','offline'].includes(card.reach)||card.collaborationVersion!==1||!text(card.machineLabel,200)||typeof card.role!=='string'||card.role.length>200||typeof card.description!=='string'||card.description.length>1000)throw new Error('invalid_agent_card')
      this.store.saveAgent(context.roomId,card);return
    }
    if(payload.type==='snapshot'){
      await this.lock(`${context.roomId}:${payload.card?.id}`,async()=>{
        const card=payload.card,intent=card&&this.store.intent(context.roomId,card.id)
        if(!card||!identifier(card.id)||card.roomId!==context.roomId||!card.source||!identifier(card.source.messageRef)||!text(card.source.text)||!integer(card.source.createdAt)||card.ownerId!==context.ownerId||card.membershipEpoch!==context.membershipEpoch)throw new Error('invalid_snapshot')
        this.assertCardBound(card)
        if(!intent){
          if(actor.human||actor.botId!==card.coordinatorBotId||actor.memberId!==card.coordinatorMemberId)throw new Error('coordinator_not_authorized')
          const pending=this.store.settings('pending-snapshot:')
          const id=`pending-snapshot:${groupDigest([card.roomId,card.id,delivery.messageRef,localBotId])}`
          if(pending.length>=100&&!this.store.setting(id))throw new Error('pending_snapshot_capacity')
          this.store.saveSetting(id,{payload,delivery,localBotId,at:this.now()});return
        }
        if(!intent||actor.human||actor.botId!==intent.coordinatorBotId||actor.memberId!==intent.coordinatorMemberId||card.coordinatorBotId!==intent.coordinatorBotId||card.coordinatorMemberId!==intent.coordinatorMemberId||card.ownerId!==intent.ownerId||card.membershipEpoch!==context.membershipEpoch||card.roomId!==context.roomId||groupDigest(card.source)!==groupDigest(intent.source))throw new Error('coordinator_not_authorized')
        if(!integer(card.revision,1)||!integer(card.goalEpoch,1)||card.goalEpoch<(this.store.get(card.roomId,card.id)?.goalEpoch??1)||!Array.isArray(card.items)||card.items.length>12||!Array.isArray(card.facts)||card.facts.length>40||!Array.isArray(card.blockers)||card.blockers.length>30)throw new Error('invalid_snapshot')
        this.assertCardBound(card);this.store.applySnapshot(card)
      });return
    }
    if(payload.type==='receipt'){
      const intent=this.store.intent(context.roomId,payload.cardId)
      if(!intent||actor.human||actor.botId!==intent.coordinatorBotId||actor.memberId!==intent.coordinatorMemberId||payload.coordinatorMemberId!==intent.coordinatorMemberId||payload.roomId!==context.roomId||!identifier(payload.opId)||typeof payload.accepted!=='boolean'||!integer(payload.revision)||payload.error!==undefined&&!text(payload.error,1000))throw new Error('invalid_coordinator_receipt')
      await this.resultReceipt(payload);return
    }
    if(payload.type!=='command')throw new Error('invalid_application_payload')
    this.validateCommand(payload)
    if(payload.roomId!==context.roomId||payload.membershipEpoch!==context.membershipEpoch)throw new Error('membership_epoch_conflict')
    if(ownerActions.has(payload.action)&&!actor.human)throw new Error('owner_required')
    if(payload.action==='sync'&&payload.cardId==='*'){
      if(!actor.human)throw new Error('owner_required')
      for(const card of this.cards(context.roomId))if(card.coordinatorBotId===localBotId&&card.membershipEpoch===context.membershipEpoch)this.publish(card,payload.opId)
      const card=this.options.agentCard(localBotId,context.roomId)
      if(card){this.store.saveAgent(context.roomId,card);this.queue(localBotId,context.roomId,{type:'agent_card',roomId:context.roomId,membershipEpoch:context.membershipEpoch,card},`sync-agent:${payload.opId}:${localBotId}`)}
      return
    }
    await this.lock(`${context.roomId}:${payload.cardId}`,async()=>{
      if(payload.action==='create')await this.create(payload,delivery,context,localBotId)
      else await this.command(payload,delivery,context,localBotId)
    })
    if(payload.action==='create')await this.replayPending(context.roomId,payload.cardId)
    if(payload.action==='steer'||payload.action==='cancel')await this.reconcileExecutions()
    if(payload.action==='steer'||payload.action==='retry_plan')this.schedulePlans()
  }
  private async create(command:Extract<GroupCollaborationCommand,{action:'create'}>,delivery:GroupCollaborationDelivery,context:GroupRoomContext,localBotId:string):Promise<void>{
    if(this.revoked(context.roomId,delivery.messageRef))throw new Error('source_revoked')
    if(!text(command.goal)||!strings(command.acceptance)||!strings(command.constraints??[])||command.expectedRevision!==0||command.goalEpoch!==1)throw new Error('invalid_goal')
    const coordinator=context.members.find(m=>m.botId===command.coordinatorBotId&&m.memberId===command.coordinatorMemberId&&!m.human&&m.ownerId===context.ownerId)
    if(!coordinator)throw new Error('coordinator_not_member')
    // An explicit create is itself the owner source. Only observeHuman constructs a source anchored to another IM event.
    const intent=command.retryOf===undefined?undefined:this.store.intent(command.roomId,command.cardId)
    if(command.retryOf!==undefined&&(!identifier(command.retryOf)||command.retryOf===command.opId||!intent||intent.source.memberId!==delivery.actor.memberId))throw new Error('planning_retry_not_allowed')
    const source=intent?.source??this.source(delivery,command.goal)
    if(this.revoked(context.roomId,source.messageRef))throw new Error('source_revoked')
    if(command.source&&groupDigest(command.source)!==groupDigest(source))throw new Error('source_mismatch')
    this.store.saveIntent({roomId:context.roomId,cardId:command.cardId,ownerId:context.ownerId,membershipEpoch:context.membershipEpoch,coordinatorBotId:command.coordinatorBotId,coordinatorMemberId:command.coordinatorMemberId,source})
    if(localBotId!==coordinator.botId)return
    const digest=groupDigest(command),previous=this.store.operation(command.roomId,command.cardId,delivery.actor.memberId,command.opId)
    if(previous){if(previous.digest!==digest)throw new Error('operation_conflict');this.queue(localBotId,command.roomId,previous.receipt);return}
    const existing=this.store.get(command.roomId,command.cardId)
    if(existing){this.record(command,delivery,existing,false,'card_already_exists');return}
    const goal={goal:command.goal,acceptance:command.acceptance,constraints:command.constraints??[]}
    const interrupted=this.store.planningAttempt(command.roomId,command.cardId)
    if(interrupted?.attemptId===command.opId){
      if(interrupted.origin!=='create'||interrupted.goalDigest!==this.planningGoal(goal))throw new Error('operation_conflict')
      const failure=groupPlanningError(new Error(interrupted.error??'interrupted_planning'))
      this.store.transaction(()=>{this.settlePlanning(interrupted,failure);this.record(command,delivery,undefined,false,failure.message)})
      this.options.onError?.(failure);return
    }
    if(command.retryOf!==undefined){
      const original=this.store.operation(command.roomId,command.cardId,delivery.actor.memberId,command.retryOf)
      if(!original||original.receipt.accepted||!original.receipt.error?.startsWith('plan_failed'))throw new Error('planning_retry_not_allowed')
      if(!groupPlanningRetryable(groupPlanningError(new Error(original.receipt.error))))throw new Error('planning_retry_not_allowed')
      const {retryOf,opId,...goal}=command
      if(original.planningDigest?original.planningDigest!==groupDigest(goal):original.digest!==groupDigest({...goal,opId:retryOf}))throw new Error('planning_retry_conflict')
      this.store.claimPlanningSuccessor(command.roomId,command.cardId,delivery.actor.memberId,retryOf,opId)
    }
    if(this.store.cards(command.roomId).filter(c=>!terminal.has(c.state)).length>=3){this.record(command,delivery,undefined,false,'active_card_limit');return}
    const attempt:GroupPlanningAttempt={...goal,attemptId:command.opId,roomId:command.roomId,cardId:command.cardId,ownerId:context.ownerId,ownerMemberId:source.memberId,membershipEpoch:context.membershipEpoch,
      coordinatorBotId:localBotId,coordinatorMemberId:coordinator.memberId,origin:'create',originOpId:command.opId,rootSource:source,source,sourceRefs:[source.messageRef],goalEpoch:1,goalDigest:this.planningGoal(goal),status:'pending',createdAt:this.now(),...(command.retryOf?{retryOf:command.retryOf}:{})}
    this.store.savePlanningAttempt(attempt)
    const running=this.beginPlanning(attempt)
    if(!running)return
    const result=await this.runPlanner(running,command.items)
    if(this.closed)return
    const failure='failure'in result?result.failure:!this.planningCurrent(running)?new GroupPlanningError('query_unavailable'):undefined
    if(failure){this.store.transaction(()=>{this.settlePlanning(running,failure);this.record(command,delivery,undefined,false,failure.message)});this.options.onError?.(failure);return}
    if(!('items'in result))return
    const now=this.now(),card:GroupCollaborationCard={id:command.cardId,roomId:command.roomId,ownerId:context.ownerId,membershipEpoch:context.membershipEpoch,coordinatorBotId:localBotId,coordinatorMemberId:coordinator.memberId,revision:1,goalEpoch:1,goal:command.goal,acceptance:command.acceptance,constraints:command.constraints??[],source,state:'evaluating',feasibility:'pending',conclusion:'正在收集各成员的能力与可行性评估',summaryMemberId:coordinator.memberId,facts:[],items:result.items,blockers:[],assessments:[],round:1,stallRounds:0,createdAt:now,updatedAt:now,evaluationDeadline:now+(this.options.evaluationMs??60_000),planning:this.planningState({...running,status:'succeeded',retryable:false})}
    this.assertCardBound(card)
    this.store.transaction(()=>{
      if(this.store.cards(command.roomId).filter(c=>!terminal.has(c.state)).length>=3){this.record(command,delivery,undefined,false,'active_card_limit');return}
      this.settlePlanning(running);this.store.commit(card,0);this.publish(card,command.opId);this.record(command,delivery,card,true)
    })
  }
  private record(command:GroupCollaborationCommand,delivery:GroupCollaborationDelivery,card:GroupCollaborationCard|undefined,accepted:boolean,error?:string):GroupCollaborationReceipt{
    const intent=this.store.intent(command.roomId,command.cardId)
    const receipt:GroupCollaborationReceipt={type:'receipt',roomId:command.roomId,cardId:command.cardId,opId:command.opId,accepted,revision:card?.revision??0,coordinatorMemberId:card?.coordinatorMemberId??intent?.coordinatorMemberId??'',...(error?{error}:{})}
    const planningGoal=command.action==='create'?(({opId,retryOf,...goal})=>goal)(command):undefined
    this.store.saveOperation(command.roomId,command.cardId,delivery.actor.memberId,command.opId,groupDigest(command),receipt,planningGoal?groupDigest(planningGoal):undefined)
    this.queue(card?.coordinatorBotId??intent!.coordinatorBotId,command.roomId,receipt)
    return receipt
  }
  private async command(command:GroupCollaborationCommand,delivery:GroupCollaborationDelivery,_context:GroupRoomContext,localBotId:string):Promise<void>{
    const intent=this.store.intent(command.roomId,command.cardId)
    if(!intent)throw new Error('card_intent_missing')
    if(localBotId!==intent.coordinatorBotId)return
    const card=this.store.get(command.roomId,command.cardId)
    if(!card)throw new Error('card_missing')
    const previous=this.store.operation(command.roomId,command.cardId,delivery.actor.memberId,command.opId)
    if(previous){if(previous.digest!==groupDigest(command))throw new Error('operation_conflict');this.queue(localBotId,card.roomId,previous.receipt);return}
    try{
      if(command.goalEpoch!==card.goalEpoch&&command.action!=='stopped')throw new Error('goal_epoch_conflict')
      if(command.action!=='stopped'&&this.sourceRefs(card).some(ref=>this.revoked(card.roomId,ref)))throw new Error('source_revoked')
      if(command.membershipEpoch!==card.membershipEpoch)throw new Error('membership_epoch_conflict')
      const independent=command.action==='fact'||command.action==='blocker'||command.action==='assess'||itemAction.has(command.action)||command.action==='sync'
      if(!independent&&command.expectedRevision!==card.revision)throw new Error('revision_conflict')
      if(command.action==='sync'){this.publish(card,command.opId);this.record(command,delivery,card,true);return}
      if(terminal.has(card.state)&&command.action!=='archive'&&command.action!=='stopped')throw new Error('card_closed')
      let next=structuredClone(card),planningToSave:GroupPlanningAttempt|undefined
      if(command.action==='stopped'){
        const barrier=this.store.settings<GroupWorkItem&{goalEpoch:number;phase?:'review'}>(`barrier:${card.roomId}:${card.id}:`).find(v=>v.value.goalEpoch===command.goalEpoch&&v.value.phase===command.phase&&(!v.value.taskId||v.value.taskId===command.taskId)&&v.value.id===command.itemId&&v.value.assigneeBotId===delivery.actor.botId&&v.value.assigneeMemberId===delivery.actor.memberId&&v.value.claimEpoch===command.claimEpoch)
        if(barrier){
          this.store.saveSetting(barrier.id,{...barrier.value,taskId:command.taskId,executionExited:command.exited,unknownExecution:command.unknown})
          const suffix=command.phase?'-review':''
          next.blockers=next.blockers.map(b=>b.id===`stop-${barrier.value.goalEpoch}-${barrier.value.id}${suffix}`||b.id===`lease-${barrier.value.id}-${barrier.value.claimEpoch}${suffix}`||b.id===`unknown-${barrier.value.id}-${barrier.value.claimEpoch}${suffix}`?{...b,resolved:command.exited&&!command.unknown,revision:b.revision+1}:b)
          const item=next.items.find(v=>v.id===barrier.value.id)
          if(!command.phase&&command.exited&&!command.unknown&&item&&barrier.value.goalEpoch===next.goalEpoch&&item.state==='blocked'&&item.claimEpoch===barrier.value.claimEpoch+1){
            if(command.completed===true){
              item.executionExited=true;item.unknownExecution=false;next.state='blocked';next.conclusion='原执行已经完成，成果尚待交付；禁止自动重复执行已完成的业务操作'
              next.blockers.push({id:`delivery-${item.id}-${barrier.value.claimEpoch}`,revision:1,text:'原执行宿主已证明业务完成并退出，请恢复成果交付，不能把传输失败当作业务失败重新执行',kind:'other',authorMemberId:delivery.actor.memberId,resolved:false,itemId:item.id})
            }else this.reassignSafe(next,item,barrier.value)
          }
          this.store.transaction(()=>{next=this.save(card,next,command.opId);this.record(command,delivery,next,true)});return
        }
        if(command.goalEpoch!==card.goalEpoch)throw new Error('goal_epoch_conflict')
      }
      switch(command.action){
        case 'confirm':{
          if(card.state!=='awaiting_confirmation'||!['all','partial','probe'].includes(command.branch))throw new Error('confirmation_not_ready')
          if(command.branch==='all'&&card.feasibility!=='feasible'||command.branch==='partial'&&card.feasibility!=='partial'||command.branch==='probe'&&card.feasibility!=='needs_spike')throw new Error('branch_not_available')
          next.confirmation={branch:command.branch,source:this.source(delivery,JSON.stringify({action:'confirm',branch:command.branch,cardId:card.id,goalEpoch:card.goalEpoch})),at:this.now()}
          next.state='running'
          if(command.branch==='probe'){
            if(card.round>=2)throw new Error('probe_round_limit')
            next.probePlan=card.probePlan??card.items.map(({id,title,goal,requiredCapabilities,workspaceTags,dependsOn,readOnly})=>({id,title,goal,requiredCapabilities,workspaceTags,dependsOn,readOnly}))
            next.items=next.items.filter(i=>!!i.assigneeBotId).slice(0,1).map(i=>({...i,readOnly:true,requiredCapabilities:['read'],dependsOn:[],claimEpoch:i.claimEpoch+1,goal:`只读查证并报告能否完成：${i.goal}`,state:'claimed'}))
          }
          for(const item of next.items)if(item.assigneeBotId&&item.state!=='completed'){
            const waiting=item.dependsOn.some(id=>next.items.find(v=>v.id===id)?.state!=='completed')
            item.leaseUntil=waiting?undefined:this.now()+this.lease();item.state=waiting?'waiting_dependency':'claimed'
          }
          break
        }
        case 'append':{
          if(!card.items.length&&card.planning&&card.planning.status!=='succeeded')throw new Error('planning_not_ready')
          if(!text(command.text,2000))throw new Error('invalid_append')
          const targets=next.items.filter(i=>!command.itemId||i.id===command.itemId)
          if(command.itemId&&!targets.length)throw new Error('item_missing')
          if(next.constraints.length>=20)throw new Error('constraint_capacity_exceeded')
          next.constraints=[...next.constraints,command.text]
          next.amendments=[...(next.amendments??[]),{opId:command.opId,kind:'append',source:this.source(delivery,command.text),goalEpoch:card.goalEpoch,...(command.itemId?{itemId:command.itemId}:{})}]
          if(next.amendments.length>30)throw new Error('amendment_capacity_exceeded')
          break
        }
        case 'steer':{
          if(!text(command.goal)||!strings(command.acceptance)||!strings(command.constraints??[]))throw new Error('invalid_goal')
          next.goalEpoch++;next.goal=command.goal;next.acceptance=command.acceptance;next.constraints=command.constraints??[];next.confirmation=undefined
          next.amendments=[...(next.amendments??[]),{opId:command.opId,kind:'steer',source:this.source(delivery,command.goal),goalEpoch:next.goalEpoch}]
          next.probePlan=undefined
          if(next.amendments.length>30)throw new Error('amendment_capacity_exceeded')
          next.assessments=[];next.assessmentAttempts=undefined;next.round=1;next.stallRounds=0;next.feasibility='pending';next.state='evaluating';next.conclusion='目标已变更，停止旧认领并重新评估';next.evaluationDeadline=this.now()+(this.options.evaluationMs??60_000)
          // Preserve old execution receipts separately; new work may not bypass an unknown side effect.
          this.preserveExecutions(card,next)
          next.items=[]
          const source=next.amendments.at(-1)!.source
          planningToSave=this.steerAttempt(next,command.opId,command.opId,source)
          next.planning=this.planningState(planningToSave)
          break
        }
        case 'retry_plan':{
          if(!identifier(command.retryOf)||['goal','acceptance','constraints','items'].some(key=>key in command))throw new Error('planning_retry_conflict')
          const failed=this.store.planningAttempt(card.roomId,card.id)
          if(card.state!=='blocked'||!failed||failed.status!=='failed'||failed.retryable!==true||failed.attemptId!==command.retryOf||card.planning?.attemptId!==failed.attemptId||card.planning.status!=='failed'||card.planning.goalEpoch!==card.goalEpoch||delivery.actor.memberId!==failed.ownerMemberId||!this.planningCurrent(failed,'blocked'))throw new Error('planning_retry_not_allowed')
          planningToSave=this.steerAttempt(card,command.opId,failed.originOpId,failed.source,failed.attemptId)
          next.planning=this.planningState(planningToSave);next.state='evaluating';next.feasibility='pending';next.assessments=[];next.confirmation=undefined
          next.conclusion='正在重新生成同一目标的分工，尚未授权执行'
          break
        }
        case 'cancel':
          next.state='cancelled';next.confirmation=undefined;next.conclusion='主人已取消此协作任务'
          this.preserveExecutions(card)
          next.items=next.items.map(i=>i.state==='completed'?i:{...i,state:'stopping',claimEpoch:i.claimEpoch+1,leaseUntil:this.now()});break
        case 'archive':if(!terminal.has(card.state))throw new Error('active_card_cannot_archive');next.state='archived';break
        case 'assess':{
          const a=command.assessment
          if(delivery.actor.human||delivery.actor.botId!==a?.botId||delivery.actor.memberId!==a?.memberId||a.round!==card.round||a.attemptId!==this.assessmentToken(card,a.botId)||!['can_do','need_probe','veto','out_of_scope'].includes(a.decision)||!text(a.reason,1000)||!strings(a.itemIds,12,200)||!strings(a.factIds,40,200)||a.itemIds.some(id=>!card.items.some(i=>i.id===id))||a.factIds.some(id=>!card.facts.some(f=>f.id===id&&f.kind==='verified'))||a.outcome!==undefined&&!['assessed','unavailable'].includes(a.outcome)||a.errorCode!==undefined&&!text(a.errorCode,200)||a.outcome==='unavailable'&&(a.decision!=='need_probe'||a.itemIds.length>0||a.factIds.length>0||!text(a.errorCode,200)))throw new Error('invalid_assessment')
          if(card.state!=='evaluating')throw new Error('assessment_closed')
          next.assessments=next.assessments.filter(v=>!(v.botId===a.botId&&v.round===a.round));next.assessments.push({...a,at:this.now()});break
        }
        case 'next_round':{
          if(!card.items.length||!['evaluating','awaiting_confirmation'].includes(card.state)||card.assessments.some(a=>a.round===card.round&&a.outcome==='unavailable'))throw new Error('assessment_closed')
          if(card.round>=2)throw new Error('discussion_round_limit')
          next.round++;next.assessmentAttempts=undefined;next.state='evaluating';next.evaluationDeadline=this.now()+(this.options.evaluationMs??30_000);next.confirmation=undefined;next.conclusion='仅对未解决分歧再评估一轮';break
        }
        case 'retry_assessment':{
          const unavailable=card.assessments.filter(a=>a.round===card.round&&a.outcome==='unavailable'&&a.errorCode!=='query_cleanup_failed')
          if(card.state!=='evaluating'||!card.items.length||card.confirmation||!unavailable.length)throw new Error('assessment_closed')
          const retryBots=new Set(unavailable.map(a=>a.botId))
          next.assessments=next.assessments.filter(a=>a.round!==card.round||!retryBots.has(a.botId))
          next.assessmentAttempts=Object.fromEntries([...Object.entries(card.assessmentAttempts??{}),...Array.from(retryBots,botId=>[botId,command.opId])]);next.feasibility='pending';next.conclusion='正在重新取得未完成的成员评估，业务讨论轮次保持不变'
          next.evaluationDeadline=this.now()+(this.options.evaluationMs??60_000)
          break
        }
        case 'fact':{
          const fact=command.fact,old=card.facts.find(v=>v.id===fact?.id)
          if(!fact||!identifier(fact.id)||!text(fact.text,600)||!identifier(fact.sourceRef)||fact.authorMemberId!==delivery.actor.memberId||!integer(fact.observedAt)||!['verified','hypothesis'].includes(fact.kind)||!integer(fact.revision,1)||fact.revision!==(old?.revision??0)+1||(command.expectedItemRevision??(old?.revision??0))!==(old?.revision??0))throw new Error('item_revision_conflict')
          if(old&&old.authorMemberId!==delivery.actor.memberId&&!delivery.actor.human)throw new Error('fact_author_required')
          if(!old&&next.facts.length>=40)throw new Error('fact_capacity_exceeded')
          next.facts=next.facts.filter(v=>v.id!==fact.id);next.facts.push(fact);break
        }
        case 'blocker':{
          const b=command.blocker,old=card.blockers.find(v=>v.id===b?.id)
          if(!b||!identifier(b.id)||!text(b.text,600)||b.authorMemberId!==delivery.actor.memberId||!['missing_capability','veto','approval','unknown_execution','offline','other'].includes(b.kind)||typeof b.resolved!=='boolean'||b.revision!==(old?.revision??0)+1||(command.expectedItemRevision??(old?.revision??0))!==(old?.revision??0))throw new Error('item_revision_conflict')
          if(old&&old.authorMemberId!==delivery.actor.memberId&&!delivery.actor.human)throw new Error('blocker_author_required')
          if(!old&&next.blockers.length>=30)throw new Error('blocker_capacity_exceeded')
          if(b.kind==='approval'&&b.resolved&&!delivery.actor.human)throw new Error('owner_required')
          next.blockers=next.blockers.filter(v=>v.id!==b.id);next.blockers.push(b)
          if(!b.resolved&&b.kind==='veto'&&b.id.startsWith('source-')&&b.approvalRef&&this.sourceRefs(card).includes(b.approvalRef)){
            this.store.saveSetting(`revoked-source:${groupDigest([card.roomId,b.approvalRef])}`,true)
            next=this.fenceSource(next,b.approvalRef)
            break
          }
          const blockedItem=b.itemId&&card.items.find(v=>v.id===b.itemId)
          if(!b.resolved&&['veto','missing_capability'].includes(b.kind)&&card.state==='running'&&blockedItem&&blockedItem.assigneeMemberId===delivery.actor.memberId){
            this.preserveExecutions(card,next)
            next.confirmation=undefined;next.feasibility='pending';next.state=card.round<2?'evaluating':'blocked';next.round=Math.min(2,card.round+1);next.assessments=[];next.evaluationDeadline=this.now()+(this.options.evaluationMs??30_000)
            next.items=next.items.map(i=>i.state==='completed'?i:{...i,state:'unclaimed',assigneeBotId:undefined,assigneeMemberId:undefined,taskId:undefined,leaseUntil:undefined,claimEpoch:i.claimEpoch+1,revision:i.revision+1})
            next.conclusion=card.round<2?'执行路线已被核实不可行，保留事实并进行唯一一次改道会审':'再次发现路线不可行，达到改道上限，等待主人决定'
          }
          break
        }
        case 'started':case 'heartbeat':case 'result':case 'stopped':{
          const item=next.items.find(i=>i.id===command.itemId)
          const review=command.phase==='review',taskId=review?item?.reviewTaskId:item?.taskId
          const reviewer=item&&this.reviewer(next,item)
          if(delivery.actor.human||!item||(review?reviewer?.botId!==delivery.actor.botId||reviewer?.memberId!==delivery.actor.memberId||!['pending','running'].includes(item.reviewState??''):item.assigneeBotId!==delivery.actor.botId||item.assigneeMemberId!==delivery.actor.memberId||!!item.reviewState)||item.claimEpoch!==command.claimEpoch||!identifier(command.taskId)||taskId&&taskId!==command.taskId)throw new Error('claim_epoch_conflict')
          if(command.action!=='stopped'&&(!next.confirmation||next.state!=='running'||(item.leaseUntil??0)<=this.now()))throw new Error('claim_expired')
          if(review)item.reviewTaskId=command.taskId;else item.taskId=command.taskId
          item.revision++
          if(command.action==='started'||command.action==='heartbeat'){item.state='running';if(review)item.reviewState='running';item.leaseUntil=this.now()+this.lease()}
          if(command.action==='result'){
            this.validateResult(command.result,review?{...item,readOnly:false}:item,delivery.actor)
            if(review){
              const verdict=command.result.review
              if(!verdict||!['passed','failed'].includes(verdict.decision)||!text(verdict.reason,1000)||!command.result.checks.length||verdict.decision==='passed'&&command.result.accepted!==true)throw new Error('review_verdict_required')
              item.reviewResult=command.result;item.reviewState=verdict.decision;item.leaseUntil=undefined
              if(verdict.decision==='failed'){
                item.state='blocked';next.state='blocked';next.conclusion='独立复核未通过，保留原成果与核查结论，等待主人处理'
                next.blockers.push({id:`review-${item.id}-${item.claimEpoch}`,revision:1,text:`独立复核未通过：${verdict.reason}`.slice(0,600),kind:'other',authorMemberId:delivery.actor.memberId,resolved:false,itemId:item.id})
                break
              }
              item.state='completed'
            }else{
              item.result=command.result;item.executionExited=true;item.unknownExecution=false
              if(item.reviewerBotId&&next.confirmation?.branch!=='probe'){
                if(!this.reviewer(next,item)){item.state='blocked';item.reviewState='failed';next.state='blocked';next.conclusion='原成果已保留，但当前没有满足异构、权限和在线条件的复核人，等待主人处理';next.blockers.push({id:`review-${item.id}-${item.claimEpoch}`,revision:1,text:'已指定的独立复核人当前不可用，不能跳过验收',kind:'offline',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id});break}
                item.reviewState='pending';item.state='running';item.leaseUntil=this.now()+this.lease();next.conclusion='执行成果已提交，等待不同平台成员进行只读复核'
                break
              }
              item.state='completed';item.leaseUntil=undefined
            }
            if(next.items.filter(i=>i.assigneeBotId).every(i=>i.state==='completed')){
              const missing=next.items.some(i=>!i.assigneeBotId)
              next.state=missing?'blocked':next.confirmation?.branch==='probe'?'evaluating':'completed'
              next.conclusion=missing?'可执行部分已完成，仍有条件缺口':next.confirmation?.branch==='probe'?'只读探路已完成，请根据新事实重新评估':'已完成全部认领与交付'
              if(next.confirmation?.branch==='probe'){
                const factId=`probe-${next.goalEpoch}-${item.id}`
                next.facts.push({id:factId,revision:1,text:command.result.summary.slice(0,600),sourceRef:delivery.messageRef,authorMemberId:delivery.actor.memberId,observedAt:this.now(),kind:command.result.checks.length?'verified':'hypothesis'})
                next.items=this.validatePlan(next.probePlan??[]).map(v=>({...v,claimEpoch:item.claimEpoch+1}))
                next.probePlan=undefined;next.confirmation=undefined;next.feasibility='pending';next.round++;next.assessments=[];next.evaluationDeadline=this.now()+(this.options.evaluationMs??30_000)
                next.conclusion='只读探路已完成，保留查证事实，对原目标进行最后一轮会审'
              }
            }
          }
          if(command.action==='stopped'){
            if(review){
              if(!command.exited||command.unknown){
                this.preserveExecutions(card)
                next.blockers.push({id:`unknown-${item.id}-${item.claimEpoch}-review`,revision:1,text:'独立复核进程尚未确认退出，保留旧执行屏障等待核对',kind:'unknown_execution',authorMemberId:delivery.actor.memberId,resolved:false,itemId:item.id})
              }
              item.reviewState='failed';item.state='blocked';next.state='blocked';next.conclusion='独立复核执行已停止，尚未通过验收';item.leaseUntil=undefined;next.blockers.push({id:`review-${item.id}-${item.claimEpoch}`,revision:1,text:'独立复核未完成，禁止将主执行成果标记为已验收',kind:'other',authorMemberId:delivery.actor.memberId,resolved:false,itemId:item.id});break
            }
            item.executionExited=command.exited;item.unknownExecution=command.unknown;item.state=command.exited&&!command.unknown?'stopped':'blocked'
            if(!command.exited||command.unknown){
              next.blockers=next.blockers.filter(b=>b.id!==`unknown-${item.id}-${item.claimEpoch}`)
              next.blockers.push({id:`unknown-${item.id}-${item.claimEpoch}`,revision:1,text:'旧执行状态或副作用未知，禁止自动重复执行，等待核对',kind:'unknown_execution',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
              next.state='blocked'
            }
          }
          break
        }
        default:throw new Error('unsupported_command')
      }
      this.store.transaction(()=>{
        if(planningToSave){
          if(command.action==='retry_plan')this.store.claimPlanningSuccessor(card.roomId,card.id,delivery.actor.memberId,command.retryOf,command.opId)
          this.store.savePlanningAttempt(planningToSave)
          this.store.saveSetting(`plan:${card.roomId}:${card.id}`,{goalEpoch:planningToSave.goalEpoch,pending:true})
        }
        next=this.save(card,next,command.opId);this.record(command,delivery,next,true)
      })
    }catch(error){this.record(command,delivery,this.store.get(card.roomId,card.id),false,error instanceof Error?error.message:'command_failed')}
  }
  private validateResult(result:GroupWorkResult,item:GroupWorkItem,actor:GroupActor):void{
    if(!result||!text(result.summary,4000)||!strings(result.checks,20,500)||!strings(result.limitations,20,500)||!strings(result.factIds,40,200)||!Array.isArray(result.artifacts)||result.artifacts.length>4||result.artifacts.some(a=>!identifier(a.id)||a.accountId!==actor.botId||!text(a.name,500)||!text(a.mime,200)||!integer(a.size)||!(/^[a-f0-9]{64}$/.test(a.hash))||a.messageRef!==undefined&&!identifier(a.messageRef)))throw new Error('invalid_public_result')
    if(item.readOnly&&result.accepted===false)throw new Error('result_not_accepted')
  }
  private reviewer(card:GroupCollaborationCard,item:GroupWorkItem):LiveAgentCard|undefined{
    const executor=this.store.agent(card.roomId,item.assigneeBotId??''),reviewer=this.store.agent(card.roomId,item.reviewerBotId??'')
    return reviewer&&executor&&this.reviewers(card,executor).some(candidate=>candidate.botId===reviewer.botId&&candidate.memberId===reviewer.memberId)?reviewer:undefined
  }
  private reviewers(card:GroupCollaborationCard,executor:LiveAgentCard):LiveAgentCard[]{
    const context=this.cardContext(card)
    return this.store.agentCards(card.roomId).filter(agent=>agent.botId!==executor.botId&&!!agent.platform&&agent.platform!==executor.platform&&agent.collaborationVersion===1&&agent.expiresAt>this.now()&&agent.reach!=='offline'&&agent.capabilities.includes('read')&&context.members.some(member=>!member.human&&!member.guest&&member.botId===agent.botId&&member.memberId===agent.memberId&&member.ownerId===card.ownerId))
  }
  async submit(botId:string,roomId:string,cardId:string,input:Record<string,unknown>&{action:GroupCollaborationCommand['action'];opId?:string}):Promise<void>{
    const card=this.store.get(roomId,cardId),context=this.context(botId,roomId),actor=context.members.find(m=>m.botId===botId)!
    if(!card)throw new Error('card_missing')
    const opId=input.opId??`local_${randomUUID()}`,marker=`submission:${groupDigest([roomId,cardId,botId,opId])}`,bodyDigest=groupDigest(input),previous=this.store.setting<{command:GroupCollaborationCommand;bodyDigest:string}>(marker)
    if(previous&&previous.bodyDigest!==bodyDigest)throw new Error('operation_conflict')
    const command=previous?.command??({...input,type:'command',roomId,cardId,membershipEpoch:input.membershipEpoch??context.membershipEpoch,goalEpoch:input.goalEpoch??card.goalEpoch,expectedRevision:input.expectedRevision??card.revision,opId} as GroupCollaborationCommand)
    if(!previous)this.store.saveSetting(marker,{command,bodyDigest})
    if(this.options.localBotIds().includes(card.coordinatorBotId))await this.handle(command,{roomId,messageRef:`local:${command.opId}`,actor,membershipEpoch:context.membershipEpoch,createdAt:this.now()},card.coordinatorBotId)
    else this.queue(botId,roomId,command)
  }
  async observeHuman(localBotId:string,delivery:GroupCollaborationDelivery,value:string,targetBotIds?:string[]):Promise<boolean>{
    delivery={...delivery,messageText:value}
    const context=this.context(localBotId,delivery.roomId),actor=this.actor(context,delivery)
    if(!actor.human||!text(value))return false
    const coordinator=this.coordinator(context,targetBotIds)
    if(!coordinator?.botId)return false
    const cardId=`auto_${groupDigest([delivery.roomId,delivery.messageRef]).slice(0,32)}`,source=this.source(delivery,value)
    // Every receiver sees the actual source and pins the same potential authority before snapshots arrive.
    this.store.saveIntent({roomId:delivery.roomId,cardId,ownerId:context.ownerId,membershipEpoch:context.membershipEpoch,coordinatorBotId:coordinator.botId,coordinatorMemberId:coordinator.memberId,source})
    if(this.store.get(delivery.roomId,cardId))return true
    if(localBotId!==coordinator.botId){
      // A deterministic shared task-intent classifier result is sent by the coordinator. Other bots keep normal discussion available.
      return false
    }
    if(!this.options.classify)return false
    let classification:Awaited<ReturnType<NonNullable<Options['classify']>>>
    try{classification=await this.options.classify(localBotId,value,this.cards(delivery.roomId).filter(c=>!terminal.has(c.state)))}catch(error){this.options.onError?.(error);return false}
    if(classification.intent==='discussion')return false
    if(classification.intent==='append'||classification.intent==='steer'){
      const card=this.store.get(delivery.roomId,classification.cardId??'')
      if(!card||card.coordinatorBotId!==localBotId)return false
      const common={type:'command',opId:`human_${groupDigest([delivery.messageRef,classification.intent])}`,roomId:delivery.roomId,cardId:card.id,membershipEpoch:context.membershipEpoch,goalEpoch:card.goalEpoch,expectedRevision:card.revision}
      await this.handle((classification.intent==='append'?{...common,action:'append',text:value}:{...common,action:'steer',goal:classification.goal??value,acceptance:card.acceptance}) as GroupCollaborationCommand,delivery,localBotId);return true
    }
    // Do not rewrite original source text with a model summary.
    const cmd:Extract<GroupCollaborationCommand,{action:'create'}>={type:'command',action:'create',opId:`human_${groupDigest([delivery.messageRef,'create'])}`,roomId:delivery.roomId,cardId,membershipEpoch:context.membershipEpoch,goalEpoch:1,expectedRevision:0,goal:value,acceptance:[],coordinatorBotId:coordinator.botId,coordinatorMemberId:coordinator.memberId,source}
    await this.handle(cmd,delivery,localBotId);return true
  }
  isCurrent(binding:GroupWorkBinding,botId:string):boolean{
    try{
      const context=this.context(botId,binding.roomId),card=this.store.get(binding.roomId,binding.cardId),item=card?.items.find(i=>i.id===binding.itemId)
      if(!card||!item)return false
      const roleCurrent=binding.phase==='review'?binding.readOnly&&!!item.result&&item.executionExited===true&&['pending','running'].includes(item.reviewState??'')&&this.reviewer(card,item)?.botId===botId:!item.reviewState&&item.assigneeBotId===botId&&item.readOnly===binding.readOnly&&(!binding.readOnly||item.requiredCapabilities.every(c=>c==='read'))
      return roleCurrent&&!this.sourceRefs(card).some(ref=>this.revoked(card.roomId,ref))&&context.members.some(m=>m.botId===card.coordinatorBotId&&m.memberId===card.coordinatorMemberId&&!m.human&&m.ownerId===card.ownerId)&&context.membershipEpoch===binding.membershipEpoch&&card.membershipEpoch===binding.membershipEpoch&&card.coordinatorBotId===binding.coordinatorBotId&&card.coordinatorMemberId===binding.coordinatorMemberId&&card.goalEpoch===binding.goalEpoch&&card.state==='running'&&!!card.confirmation&&item.claimEpoch===binding.claimEpoch&&(item.leaseUntil??0)>this.now()&&!['completed','blocked','stopping','stopped','waiting_dependency'].includes(item.state)
    }catch{return false}
  }
  tick():Promise<void>{
    if(this.closed)return Promise.resolve()
    if(this.ticking)return this.ticking
    return this.ticking=this.runTick().finally(()=>{this.ticking=undefined})
  }
  private async runTick():Promise<void>{
    for(const card of this.store.cards())if(card.state==='running'&&this.options.localBotIds().includes(card.coordinatorBotId)){
      try{await this.lock(`${card.roomId}:${card.id}`,async()=>{const current=this.store.get(card.roomId,card.id)!;if(current.state==='running')await this.expireClaims(current)})}catch(error){this.options.onError?.(error)}
    }
    await this.reconcileExecutions()
    if(this.options.summarize)for(const card of this.store.cards())if((card.state==='completed'||card.state==='blocked'&&card.confirmation?.branch==='partial'&&card.items.some(i=>i.state==='completed')&&card.items.every(i=>['completed','blocked','stopped'].includes(i.state))&&!card.blockers.some(b=>!b.resolved&&b.kind==='unknown_execution'))&&this.options.localBotIds().includes(card.coordinatorBotId))this.scheduleSummary(card)
    await this.flush()
    await this.replayPending()
    this.schedulePlans()
    // Refresh local hard capability cards before assessments; only this bot may publish its own card.
    const rooms=new Set(this.store.intents().map(v=>v.roomId))
    for(const botId of this.options.localBotIds())for(const roomId of this.options.rooms?.(botId)??[])rooms.add(roomId)
    for(const roomId of rooms)for(const botId of this.options.localBotIds()){
      try{
        const context=this.context(botId,roomId),card=this.options.agentCard(botId,roomId)
        if(!card)continue
        const previous=this.store.agent(roomId,botId)
        if(!previous||groupDigest(previous)!==groupDigest(card)){this.store.saveAgent(roomId,card);this.queue(botId,roomId,{type:'agent_card',roomId,membershipEpoch:context.membershipEpoch,card})}
      }catch(error){this.options.onError?.(error)}
    }
    for(const card of this.store.cards()){
      try{
        for(const botId of this.options.localBotIds()){
          const c=this.options.context(botId,card.roomId)
          if(!c?.active||c.membershipEpoch!==card.membershipEpoch)continue
          if(card.state==='evaluating'&&card.items.length)this.scheduleAssessment(botId,card)
        }
        const current=this.store.get(card.roomId,card.id)!
        if(this.options.localBotIds().includes(current.coordinatorBotId))await this.lock(`${card.roomId}:${card.id}`,async()=>{
          let latest=this.store.get(card.roomId,card.id)!
          if(latest.state==='evaluating')latest=this.conclude(latest)
          if(latest.state==='running')await this.expireClaims(latest)
        })
      }catch(error){this.options.onError?.(error)}
    }
    await this.reconcileExecutions()
    await this.flush()
  }
  private scheduleAssessment(botId:string,card:GroupCollaborationCard):void{
    const id=this.assessmentMarker(botId,card)
    if(this.assessing.has(id)||this.assessing.size>=4||card.assessments.some(a=>a.botId===botId&&a.round===card.round))return
    const job=this.assessLocal(botId,card).catch(error=>{if(!this.closed)this.options.onError?.(error)}).finally(()=>this.assessing.delete(id))
    this.assessing.set(id,job)
  }
  private assessmentToken(card:GroupCollaborationCard,botId:string):string|undefined{return card.assessmentAttempts&&Object.hasOwn(card.assessmentAttempts,botId)?card.assessmentAttempts[botId]:undefined}
  private assessmentMarker(botId:string,card:GroupCollaborationCard):string{const token=this.assessmentToken(card,botId);return `assessment:${card.roomId}:${card.id}:${card.goalEpoch}:${card.round}:${botId}${token?`:${token}`:''}`}
  private schedulePlans():void{
    if(this.closed)return
    for(const card of this.store.cards()){
      const id=`plan:${card.roomId}:${card.id}`
      if(!this.options.localBotIds().includes(card.coordinatorBotId)||this.planning.has(id))continue
      let pending=this.store.planningAttempt(card.roomId,card.id)
      if(!card.planning){pending=this.recoverLegacyPlanning(card);if(!pending)continue}
      if(pending?.status==='running'){
        if(this.planningCurrent(pending))this.store.transaction(()=>this.failPlanningCard(this.store.get(card.roomId,card.id)!,pending!,new GroupPlanningError('query_failed')))
        continue
      }
      if(!pending||pending.status!=='pending'||this.planning.size>=2||!this.planningCurrent(pending))continue
      const attempt=pending
      const job=(async()=>{
        try{
          const running=await this.lock(`${card.roomId}:${card.id}`,async()=>this.store.transaction(()=>this.beginPlanning(attempt)))
          if(!running)return
          const result=await this.runPlanner(running)
          await this.lock(`${card.roomId}:${card.id}`,async()=>{
            if(!this.planningCurrent(running))return
            const current=this.store.get(card.roomId,card.id)
            if(!current)return
            this.store.transaction(()=>{
              if('failure'in result){this.failPlanningCard(current,running,result.failure);return}
              const done=this.settlePlanning(running)
              this.save(current,{...current,items:result.items,planning:this.planningState(done),blockers:current.blockers.filter(b=>b.id!==`plan-${current.goalEpoch}`),conclusion:'正在收集各成员的能力与可行性评估',evaluationDeadline:this.now()+(this.options.evaluationMs??60_000)})
              this.store.saveSetting(id,{goalEpoch:current.goalEpoch,pending:false})
            })
          })
        }catch(error){if(!this.closed)this.options.onError?.(groupPlanningError(error))}
      })().finally(()=>this.planning.delete(id))
      this.planning.set(id,job)
    }
  }
  private async replayPending(roomId?:string,cardId?:string):Promise<void>{
    for(const record of this.store.settings<{payload:Extract<GroupCollaborationPayload,{type:'snapshot'}>;delivery:GroupCollaborationDelivery;localBotId:string;at:number}>('pending-snapshot:')){
      const {payload,delivery,localBotId,at}=record.value
      if(roomId&&payload.card.roomId!==roomId||cardId&&payload.card.id!==cardId)continue
      if(this.now()-at>86_400_000){this.store.removeSetting(record.id);continue}
      if(!this.store.intent(payload.card.roomId,payload.card.id))continue
      try{await this.handle(payload,delivery,localBotId);this.store.removeSetting(record.id)}catch(error){this.store.removeSetting(record.id);this.options.onError?.(error)}
    }
  }
  private async assessLocal(botId:string,card:GroupCollaborationCard):Promise<void>{
    if(card.assessments.some(a=>a.botId===botId&&a.round===card.round)||!this.store.agent(card.roomId,botId))return
    const marker=this.assessmentMarker(botId,card)
    const old=this.store.setting<{state:string;assessment?:GroupAssessment}>(marker)
    if(old?.state==='sent')return
    let assessment=old?.assessment
    if(!assessment){
      try{assessment=await this.options.evaluate(botId,structuredClone(card),card.round)}
      catch(error){if(this.closed)return;const failure=groupPlanningError(error);this.options.onError?.(failure);assessment={botId,memberId:this.store.agent(card.roomId,botId)!.memberId,round:card.round,decision:'need_probe',reason:'评估暂不可用，不能承诺执行',itemIds:[],factIds:[],at:this.now(),outcome:'unavailable',errorCode:failure.code}}
      if(this.closed)return
      const current=this.store.get(card.roomId,card.id)
      if(!current||current.state!=='evaluating'||current.goalEpoch!==card.goalEpoch||current.round!==card.round||this.assessmentToken(current,botId)!==this.assessmentToken(card,botId)||current.membershipEpoch!==card.membershipEpoch||this.sourceRefs(current).some(ref=>this.revoked(card.roomId,ref)))return
      const token=this.assessmentToken(card,botId)
      assessment={...assessment,...(token?{attemptId:token}:{})}
      this.store.saveSetting(marker,{state:'ready',assessment})
    }
    const token=this.assessmentToken(card,botId)
    await this.submit(botId,card.roomId,card.id,{action:'assess',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,assessment,opId:`assess_${groupDigest([card.id,card.goalEpoch,card.round,botId,...(token?[token]:[])])}`})
    if(this.closed)return
    this.store.saveSetting(marker,{state:'sent',assessment})
  }
  private eligible(card:GroupCollaborationCard,item:GroupWorkItem,decision:'can_do'|'need_probe',exclude?:string):LiveAgentCard[]{
    const context=this.cardContext(card),assessments=card.assessments.filter(a=>a.round===card.round&&a.outcome!=='unavailable'&&a.decision===decision&&a.itemIds.includes(item.id))
    return this.store.agentCards(card.roomId).filter(agent=>agent.botId!==exclude&&agent.collaborationVersion===1&&agent.expiresAt>this.now()&&agent.reach!=='offline'&&context.members.some(m=>m.botId===agent.botId&&m.memberId===agent.memberId&&m.ownerId===card.ownerId)&&assessments.some(a=>a.botId===agent.botId&&a.memberId===agent.memberId)&&item.requiredCapabilities.every(c=>agent.capabilities.includes(c))&&item.workspaceTags.every(tag=>agent.workspaceTags.includes(tag)))
  }
  private rank(candidates:LiveAgentCard[],item:GroupWorkItem):LiveAgentCard[]{
    return candidates.sort((a,b)=>this.experienceScore(b,item)-this.experienceScore(a,item)||a.activeTasks-b.activeTasks||a.memberId.localeCompare(b.memberId))
  }
  private experienceScore(agent:LiveAgentCard,item:GroupWorkItem):number{return agent.experienceTags.reduce((sum,t)=>sum+((`${item.title} ${item.goal}`.toLowerCase().includes(t.tag.toLowerCase())||item.workspaceTags.includes(t.tag))?t.verifiedUses:0),0)}
  private conclude(card:GroupCollaborationCard):GroupCollaborationCard{
    if(!card.items.length)return card
    const context=this.cardContext(card),members=context.members.filter(m=>!m.human&&!m.guest&&m.botId&&m.ownerId===card.ownerId)
    const assessments=card.assessments.filter(a=>a.round===card.round)
    if(members.some(m=>!assessments.some(a=>a.botId===m.botId))&&this.now()<card.evaluationDeadline)return card
    const unavailable=assessments.filter(a=>a.outcome==='unavailable'),missing=members.filter(m=>!assessments.some(a=>a.botId===m.botId))
    if(unavailable.length||missing.length){
      const conclusion=unavailable.some(a=>a.errorCode==='query_cleanup_failed')?'成员会审会话关闭尚未确认，等待核对；业务目标仍未判定':'成员会审暂未完成，请重试未完成的评估；业务目标仍未判定'
      const failedIds=new Set([...unavailable.map(a=>a.memberId),...missing.map(m=>m.memberId)])
      const blockers=[...card.blockers.filter(b=>!b.id.startsWith(`assessment-${card.round}-`)),...Array.from(failedIds,memberId=>({id:`assessment-${card.round}-${memberId}`,revision:1,text:'该成员的可行性评估尚未完成，不能据此判定业务目标不可行',kind:'offline' as const,authorMemberId:card.coordinatorMemberId,resolved:false}))]
      if(card.feasibility==='pending'&&card.conclusion===conclusion&&groupDigest(card.blockers)===groupDigest(blockers))return card
      return this.save(card,{...card,feasibility:'pending',conclusion,blockers,confirmation:undefined})
    }
    const next=structuredClone(card),progress=groupDigest([card.facts.filter(f=>f.kind==='verified'),assessments.map(a=>[a.botId,a.decision,a.itemIds,a.factIds])])
    next.stallRounds=progress===card.progressDigest?card.stallRounds+1:0;next.progressDigest=progress
    next.blockers=next.blockers.filter(b=>!b.id.startsWith('cap-')&&!b.id.startsWith('veto-')&&!b.id.startsWith('missing-')&&!b.id.startsWith('assessment-'))
    let possible=0,probe=0
    const probeIds=new Set<string>()
    for(const item of next.items){
      if(item.state==='completed'){possible++;continue}
      const veto=assessments.find(a=>a.decision==='veto'&&a.itemIds.includes(item.id)&&a.factIds.some(id=>card.facts.some(f=>f.id===id&&f.kind==='verified')))
      const unverifiedVeto=assessments.some(a=>a.decision==='veto'&&a.itemIds.includes(item.id)&&!a.factIds.some(id=>card.facts.some(f=>f.id===id&&f.kind==='verified')))
      let candidates=this.rank(this.eligible(card,item,'can_do'),item)
      if(veto){
        next.blockers.push({id:`veto-${item.id}`,revision:1,text:veto.reason,kind:'veto',authorMemberId:veto.memberId,resolved:false,itemId:item.id});candidates=[]
      }
      if(candidates.length&&!unverifiedVeto){
        const best=candidates[0]!,reviewer=this.rank(this.reviewers(card,best),item)[0]
        item.assigneeBotId=best.botId;item.assigneeMemberId=best.memberId;item.reviewerBotId=reviewer?.botId;item.claimReason=candidates.length===1?'唯一满足机器、目录与权限条件':this.experienceScore(best,item)>0?'满足硬条件，优先采用已核实的相关经验；同分按负载选择':'满足硬条件，按负载选择';item.claimEpoch++;item.state='claimed';item.revision++;possible++
      }else{
        const probeItem={...item,readOnly:true,requiredCapabilities:['read'] as LiveAgentCard['capabilities']}
        const probes=!veto&&card.round<2?this.rank([...this.eligible(card,probeItem,'need_probe'),...(unverifiedVeto?this.eligible(card,probeItem,'can_do'):[])],probeItem):[]
        if(probes.length){const best=probes[0]!;item.assigneeBotId=best.botId;item.assigneeMemberId=best.memberId;item.claimReason='条件或经验不足，先进行有边界的只读探路';item.claimEpoch++;item.state='claimed';item.revision++;probe++;probeIds.add(item.id)}
        else{item.assigneeBotId=undefined;item.assigneeMemberId=undefined;item.state='blocked';next.blockers.push({id:`cap-${item.id}`,revision:1,text:'当前群成员缺少可核实的机器、权限、经验或在线评估，不能执行此项',kind:'missing_capability',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})}
      }
    }
    // An executable descendant is only feasible when every prerequisite is executable too.
    for(let pass=0;pass<next.items.length;pass++)for(const item of next.items){
      if(!item.assigneeBotId||item.state==='completed')continue
      const missing=item.dependsOn.filter(id=>{const dependency=next.items.find(v=>v.id===id);return!dependency||dependency.state!=='completed'&&(!dependency.assigneeBotId||probeIds.has(id))})
      if(!missing.length)continue
      item.assigneeBotId=undefined;item.assigneeMemberId=undefined;item.reviewerBotId=undefined;item.state='blocked';item.leaseUntil=undefined;probeIds.delete(item.id)
      next.blockers.push({id:`cap-${item.id}`,revision:1,text:`缺少可执行前置任务：${missing.join('、')}`.slice(0,600),kind:'missing_capability',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
    }
    possible=next.items.filter(i=>i.state==='completed'||i.assigneeBotId&&!probeIds.has(i.id)).length;probe=probeIds.size
    for(const member of members)if(!assessments.some(a=>a.botId===member.botId))next.blockers.push({id:`missing-${member.memberId}`,revision:1,text:'该成员未能在期限内提供可行性评估',kind:'offline',authorMemberId:card.coordinatorMemberId,resolved:false})
    next.feasibility=possible===next.items.length?'feasible':possible>0?'partial':probe>0?'needs_spike':'infeasible'
    if(next.feasibility==='partial')for(const item of next.items)if(probeIds.has(item.id)){
      item.assigneeBotId=undefined;item.assigneeMemberId=undefined;item.state='blocked';next.blockers.push({id:`cap-${item.id}`,revision:1,text:'此项尚未确认可实施，需要只读查证或补齐条件',kind:'missing_capability',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
    }
    const priorExecution=this.store.settings(`barrier:${card.roomId}:${card.id}:`).length>0||card.items.some(i=>!!i.taskId)
    next.state=next.feasibility==='infeasible'?(priorExecution?'blocked':'archived'):'awaiting_confirmation'
    next.conclusion=next.feasibility==='feasible'?'确认可办：已明确唯一执行者与分工，请主人确认开工':next.feasibility==='partial'?'部分可办：可执行部分已有负责人，缺口已列入阻塞，请选择先交付部分或补齐条件':next.feasibility==='needs_spike'?'信息不足：由一位调查人先做只读查证，再核定能否实施':'明确不可办：已核实当前团队条件不足，请补齐列出的条件或改用替代路线'
    if(card.round>=2||next.stallRounds>=2)next.conclusion+='；讨论已达上限，由汇总人收口，不再循环讨论'
    return this.save(card,next)
  }
  private async expireClaims(card:GroupCollaborationCard):Promise<void>{
    let next=structuredClone(card),changed=false
    for(const item of next.items){
      if(item.assigneeBotId&&item.state==='waiting_dependency'){
        if(item.dependsOn.every(id=>next.items.find(v=>v.id===id)?.state==='completed')){item.state='claimed';item.leaseUntil=this.now()+this.lease();item.revision++;changed=true}
        continue
      }
      if(!item.assigneeBotId||!['claimed','queued','running'].includes(item.state)||(item.leaseUntil??0)>this.now())continue
      if(item.reviewState==='pending'||item.reviewState==='running'){
        this.preserveExecutions(card)
        item.state='blocked';item.reviewState='failed';item.claimEpoch++;item.leaseUntil=undefined;item.revision++;changed=true
        next.blockers.push({id:`review-${item.id}-${item.claimEpoch}`,revision:1,text:'独立复核租约已过期，主成果仍保留，禁止重新执行或跳过验收',kind:'offline',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
        continue
      }
      const old=card.items.find(i=>i.id===item.id)!
      const status=old.taskId&&this.options.localBotIds().includes(old.assigneeBotId!)?this.options.executionStatus(old.assigneeBotId!,old.taskId):undefined
      if(status&&(status.completed===true||status.state==='completed'&&!!status.result)&&status.exited&&!status.unknown){
        this.store.saveSetting(`execution-completed:${this.store.executionId(card.roomId,card.id,item.id,item.assigneeBotId!,card.goalEpoch,item.claimEpoch)}`,true)
        item.leaseUntil=this.now()+this.lease();item.state='running';item.revision++;changed=true;continue
      }
      this.store.saveSetting(`barrier:${card.roomId}:${card.id}:${old.id}:${card.goalEpoch}:${old.claimEpoch}`,{...old,goalEpoch:card.goalEpoch})
      item.state='blocked';item.revision++;item.claimEpoch++;item.leaseUntil=undefined;changed=true
      const safe=old.readOnly||old.executionExited===true&&old.unknownExecution!==true||status?.exited===true&&!status.unknown
      if(!safe){item.unknownExecution=true;next.blockers.push({id:`lease-${item.id}-${old.claimEpoch}`,revision:1,text:'执行租约已过期，但无法确认旧执行停止及副作用；暂停并等待核对，禁止重复执行',kind:'unknown_execution',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id});continue}
      if(this.reassignSafe(next,item,old)){}
      else next.blockers.push({id:`lease-${item.id}-${old.claimEpoch}`,revision:1,text:'旧执行已隔离，但没有满足条件的替代人或转派额度已用完',kind:'offline',authorMemberId:card.coordinatorMemberId,resolved:false,itemId:item.id})
    }
    if(changed){if(next.items.every(i=>['completed','blocked'].includes(i.state)))next.state='blocked';this.save(card,next)}
  }
  private reassignSafe(card:GroupCollaborationCard,item:GroupWorkItem,old:GroupWorkItem):boolean{
    const candidates=item.reassignments<1?this.rank(this.eligible(card,old,'can_do',old.assigneeBotId),old):[]
    if(!candidates.length)return false
    const best=candidates[0]!
    const reviewer=this.rank(this.reviewers(card,best),old)[0]
    item.assigneeBotId=best.botId;item.assigneeMemberId=best.memberId;item.reviewerBotId=reviewer?.botId;item.reviewState=undefined;item.reviewTaskId=undefined;item.reviewResult=undefined;item.result=undefined;item.taskId=undefined;item.executionExited=undefined;item.unknownExecution=false;item.state='claimed';item.reassignments++;item.leaseUntil=this.now()+this.lease();item.claimReason='旧认领已隔离，安全转派一次';item.revision++
    if(card.confirmation&&['running','blocked'].includes(card.state))card.state='running'
    return true
  }
  private binding(card:GroupCollaborationCard,item:GroupWorkItem,phase?:'review'):GroupWorkBinding{return{roomId:card.roomId,cardId:card.id,itemId:item.id,goalEpoch:card.goalEpoch,claimEpoch:item.claimEpoch,coordinatorBotId:card.coordinatorBotId,coordinatorMemberId:card.coordinatorMemberId,membershipEpoch:card.membershipEpoch,readOnly:phase?true:item.readOnly,...(phase?{phase}:{})}}
  private currentExecution(card:GroupCollaborationCard,item:GroupWorkItem,botId:string,phase?:'review',taskId?:string,allowStarting=false):boolean{
    if(this.closed||!this.isCurrent(this.binding(card,item,phase),botId))return false
    const current=this.store.get(card.roomId,card.id)?.items.find(v=>v.id===item.id),currentTask=phase?current?.reviewTaskId:current?.taskId
    return taskId===undefined||currentTask===taskId||allowStarting&&!currentTask
  }
  private async deliveryBlocker(botId:string,card:GroupCollaborationCard,item:GroupWorkItem,phase:'review'|undefined,error?:string):Promise<void>{
    if(!this.currentExecution(card,item,botId,phase))return
    const id=`delivery-${card.goalEpoch}-${item.id}-${item.claimEpoch}${phase?'-review':''}`,old=this.store.get(card.roomId,card.id)?.blockers.find(b=>b.id===id)
    if(!error&&!old||old&&old.resolved===!error&&(!error||old.text.endsWith(error.slice(0,450))))return
    const actor=this.context(botId,card.roomId).members.find(m=>m.botId===botId)!
    await this.submit(botId,card.roomId,card.id,{action:'blocker',goalEpoch:card.goalEpoch,membershipEpoch:card.membershipEpoch,opId:`delivery_${groupDigest([card.goalEpoch,item.id,item.claimEpoch,phase,(old?.revision??0)+1,error??'resolved'])}`,expectedItemRevision:old?.revision??0,blocker:{id,revision:(old?.revision??0)+1,text:error?`业务已经执行完成，成果传输暂时失败，正在重试；不会重复执行业务：${error.slice(0,450)}`:'成果传输已恢复',kind:'other',authorMemberId:actor.memberId,resolved:!error,itemId:item.id}})
  }
  private scheduleResult(card:GroupCollaborationCard,item:GroupWorkItem,local:GroupLocalExecution,result:GroupWorkResult):void{
    const digest=groupDigest(result),id=local.id,marker=`result-delivery:${id}`,old=this.store.setting<{attempts:number;digest?:string;retryAt?:number;prepared?:GroupWorkResult}>(marker)
    if(this.closed||local.resultDigest===digest||this.preparing.has(id)||this.preparing.size>=2||(old?.digest===digest?(old.retryAt??0):0)>this.now())return
    const attempts=(old?.attempts??0)+1
    this.store.saveSetting(marker,{state:'pending',digest,attempts,at:this.now()})
    const job=(async()=>{
      try{
        const prepared=old?.digest===digest&&old.prepared?old.prepared:this.options.prepareResult?await this.bounded(this.options.prepareResult(local.botId,card,item,result),30_000):result
        if(!this.currentExecution(card,item,local.botId,local.phase,local.taskId,true))return
        await this.deliveryBlocker(local.botId,card,item,local.phase)
        if(!this.currentExecution(card,item,local.botId,local.phase,local.taskId,true))return
        const opId=`result_${groupDigest([id,digest])}`,wait:ResultReceiptWait={executionId:id,botId:local.botId,digest,marker,attempts,binding:this.binding(card,item,local.phase),taskId:local.taskId!,prepared}
        this.store.saveSetting(`result-receipt:${groupDigest([card.roomId,card.id,opId])}`,wait)
        this.store.saveSetting(marker,{state:'awaiting_ack',digest,attempts,prepared,retryAt:this.now()+10_000})
        await this.submit(local.botId,card.roomId,card.id,{action:'result',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,itemId:item.id,claimEpoch:item.claimEpoch,taskId:local.taskId,phase:local.phase,result:prepared,opId})
        if(this.closed)return
        if(this.options.localBotIds().includes(card.coordinatorBotId)){
          const actor=this.context(local.botId,card.roomId).members.find(m=>m.botId===local.botId)!,receipt=this.store.operation(card.roomId,card.id,actor.memberId,opId)?.receipt
          if(receipt)await this.resultReceipt(receipt)
        }
      }catch(error){
        if(this.closed)return
        const reason=error instanceof Error?error.message:String(error)
        this.store.saveSetting(marker,{state:'failed',digest,attempts,error:reason,retryAt:this.now()+Math.min(attempts*1000,30_000)})
        await this.deliveryBlocker(local.botId,card,item,local.phase,reason)
        this.options.onError?.(error)
      }
    })().catch(error=>{if(!this.closed)this.options.onError?.(error)}).finally(()=>this.preparing.delete(id))
    this.preparing.set(id,job)
  }
  private async resultReceipt(receipt:GroupCollaborationReceipt):Promise<void>{
    const key=`result-receipt:${groupDigest([receipt.roomId,receipt.cardId,receipt.opId])}`,wait=this.store.setting<ResultReceiptWait>(key)
    if(this.closed||!wait||!this.options.localBotIds().includes(wait.botId))return
    const local=this.store.execution(wait.executionId)
    if(receipt.accepted){
      if(local)this.store.saveExecution({...local,resultDigest:wait.digest})
      this.store.saveSetting(wait.marker,{state:'sent',digest:wait.digest,attempts:wait.attempts,at:this.now()});this.store.removeSetting(key)
      return
    }
    const reason=`成果未被协调者接收：${receipt.error??'result_rejected'}`
    this.store.saveSetting(wait.marker,{state:'failed',digest:wait.digest,attempts:wait.attempts,prepared:wait.prepared,error:reason,retryAt:this.now()+Math.min(wait.attempts*1000,30_000)})
    this.store.removeSetting(key)
    const card=this.store.get(receipt.roomId,receipt.cardId),item=card?.items.find(v=>v.id===wait.binding.itemId)
    if(card&&item&&card.goalEpoch===wait.binding.goalEpoch&&item.claimEpoch===wait.binding.claimEpoch)await this.deliveryBlocker(wait.botId,card,item,wait.binding.phase,reason)
    this.options.onError?.(new Error(reason))
  }
  private async summaryBlocker(card:GroupCollaborationCard,error?:string):Promise<void>{
    await this.lock(`${card.roomId}:${card.id}`,async()=>{
      if(this.closed)return
      const current=this.store.get(card.roomId,card.id)
      if(!current||current.goalEpoch!==card.goalEpoch||!['completed','blocked'].includes(current.state))return
      const id=`delivery-summary-${card.goalEpoch}`,old=current.blockers.find(b=>b.id===id)
      if(!old&&!error||old&&old.resolved===!error&&(!error||old.text.endsWith(error.slice(0,450))))return
      const next=structuredClone(current)
      next.blockers=next.blockers.filter(b=>b.id!==id)
      next.blockers.push({id,revision:(old?.revision??0)+1,text:error?`成果汇总交付暂时失败，正在重试：${error.slice(0,450)}`:'成果汇总交付已恢复',kind:'other',authorMemberId:current.coordinatorMemberId,resolved:!error})
      this.save(current,next)
    })
  }
  private scheduleSummary(card:GroupCollaborationCard):void{
    const digest=groupDigest([card.goalEpoch,card.state,card.confirmation,card.items.filter(i=>i.state==='completed').map(i=>[i.id,i.result,i.reviewResult])]),id=`summary-delivery:${card.roomId}:${card.id}:${digest}`,old=this.store.setting<{state:string;attempts:number;retryAt?:number}>(id)
    if(this.closed||!this.options.summarize||old?.state==='sent'||this.summarizing.has(id)||this.summarizing.size>=2||(old?.retryAt??0)>this.now())return
    const attempts=(old?.attempts??0)+1
    this.store.saveSetting(id,{state:'pending',attempts,at:this.now()})
    const job=(async()=>{
      try{
        await this.summaryBlocker(card)
        if(this.closed)return
        const current=this.store.get(card.roomId,card.id)
        if(!current||current.goalEpoch!==card.goalEpoch||current.membershipEpoch!==card.membershipEpoch||current.state!==card.state)return
        await this.bounded(this.options.summarize!(current.coordinatorBotId,current),30_000)
        if(this.closed)return
        const latest=this.store.get(card.roomId,card.id)
        if(latest?.goalEpoch===card.goalEpoch)this.store.saveSetting(id,{state:'sent',attempts,at:this.now()})
      }catch(error){
        if(this.closed)return
        const reason=error instanceof Error?error.message:String(error)
        this.store.saveSetting(id,{state:'failed',attempts,error:reason,retryAt:this.now()+Math.min(attempts*1000,30_000)})
        await this.summaryBlocker(card,reason);this.options.onError?.(error)
      }
    })().catch(error=>{if(!this.closed)this.options.onError?.(error)}).finally(()=>this.summarizing.delete(id))
    this.summarizing.set(id,job)
  }
  private async stopExecution(local:GroupLocalExecution):Promise<void>{
    if(!local.taskId)return
    const marker=`execution-completed:${local.id}`
    let completed=this.store.setting(marker)===true
    try{const status=this.options.executionStatus(local.botId,local.taskId);completed||=(status.completed===true||status.state==='completed'&&!!status.result)&&status.exited&&!status.unknown}catch{}
    if(completed&&!this.closed)this.store.saveSetting(marker,true)
    const stopped=await this.options.stop(local.botId,local.taskId,'群目标、认领或租约已变化，停止旧执行')
    if(this.closed)return
    this.store.saveExecution({...local,state:stopped.exited&&!stopped.unknown?'stopped':'stopping',exited:stopped.exited,unknown:stopped.unknown})
    try{const status=this.options.executionStatus(local.botId,local.taskId);completed||=(status.completed===true||status.state==='completed'&&!!status.result)&&status.exited&&!status.unknown}catch{}
    if(completed)this.store.saveSetting(marker,true)
    if(this.store.get(local.roomId,local.cardId))await this.submit(local.botId,local.roomId,local.cardId,{action:'stopped',goalEpoch:local.goalEpoch,itemId:local.itemId,claimEpoch:local.claimEpoch,taskId:local.taskId,phase:local.phase,exited:stopped.exited,unknown:stopped.unknown,...(completed?{completed:true}:{}),opId:`stopped_${groupDigest([local.id,stopped,completed])}`})
  }
  private async reconcileExecutions():Promise<void>{
    for(const local of this.store.executions()){
      const card=this.store.get(local.roomId,local.cardId),item=card?.items.find(i=>i.id===local.itemId)
      if(card&&item&&local.goalEpoch===card.goalEpoch&&local.claimEpoch===item.claimEpoch&&(item.state==='completed'||!local.phase&&item.executionExited&&item.result||local.phase&&item.reviewResult)){
        if(local.state!=='stopped')this.store.saveExecution({...local,state:'stopped',exited:true,unknown:false})
        continue
      }
      const current=!!card&&!!item&&local.goalEpoch===card.goalEpoch&&local.claimEpoch===item.claimEpoch&&this.isCurrent(this.binding(card,item,local.phase),local.botId)
      if(current||local.state==='stopped'||!local.taskId)continue
      try{
        await this.stopExecution(local)
        if(this.closed)return
      }catch(error){this.options.onError?.(error)}
    }
    for(const card of this.store.cards())for(const item of card.items){
      const phase=item.reviewState==='pending'||item.reviewState==='running'?'review':undefined
      const botId=phase?item.reviewerBotId:item.assigneeBotId
      if(!botId||!this.options.localBotIds().includes(botId)||!this.isCurrent(this.binding(card,item,phase),botId))continue
      const dependencies=item.dependsOn.map(id=>card.items.find(v=>v.id===id))
      if(dependencies.some(v=>!v||v.state!=='completed'))continue
      // A changed goal cannot race an old side-effect execution on any host.
      if(card.blockers.some(b=>!b.resolved&&b.kind==='unknown_execution'))continue
      const id=this.store.executionId(card.roomId,card.id,item.id,botId,card.goalEpoch,item.claimEpoch,phase)
      if(this.executing.has(id))continue
      let local=this.store.execution(id)
      if(!local?.taskId&&local?.error&&((local.attempts??0)>=3||(local.retryAt??0)>this.now()))continue
      if(!local?.taskId){
        this.executing.add(id)
        local=local??{id,roomId:card.roomId,cardId:card.id,itemId:item.id,botId,goalEpoch:card.goalEpoch,claimEpoch:item.claimEpoch,state:'starting',...(phase?{phase}:{})}
        this.store.saveExecution(local)
        try{
          const execution=await this.options.execute(botId,structuredClone(card),structuredClone(item),phase)
          if(!identifier(execution.taskId))throw new Error('invalid_task_id')
          if(this.closed){await this.options.stop(botId,execution.taskId,'群协作服务已关闭，停止迟到的启动结果');return}
          local={...local,state:'started',taskId:execution.taskId,lastHeartbeat:this.now(),error:undefined,retryAt:undefined};this.store.saveExecution(local)
          if(!this.currentExecution(card,item,botId,phase,execution.taskId,true)){await this.stopExecution(local);continue}
          await this.submit(botId,card.roomId,card.id,{action:'started',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,itemId:item.id,claimEpoch:item.claimEpoch,taskId:execution.taskId,phase,opId:`started_${groupDigest(id)}`})
          if(!this.currentExecution(card,item,botId,phase,execution.taskId,true)){await this.stopExecution(local);continue}
        }catch(error){
          if(this.closed)return
          if(!this.currentExecution(card,item,botId,phase))continue
          const reason=error instanceof Error?error.message:'execution_failed',permanent=/not_authorized|source.*(?:mismatch|invalid)|权限|身份|真实|已失效|unsafe|denied|group_work_not_current/.test(reason),attempts=permanent?3:(local.attempts??0)+1
          this.store.saveExecution({...local,error:reason,attempts,retryAt:this.now()+Math.min(attempts*5000,15000)})
          const blockerId=`start-${item.id}-${item.claimEpoch}${phase?'-review':''}`,old=this.store.get(card.roomId,card.id)?.blockers.find(b=>b.id===blockerId)
          await this.submit(botId,card.roomId,card.id,{action:'blocker',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,opId:`start-error_${groupDigest([id,attempts])}`,expectedItemRevision:old?.revision??0,blocker:{id:blockerId,revision:(old?.revision??0)+1,text:`${phase?'复核':'执行'}未启动：${reason}`.slice(0,600),kind:attempts>=3?'missing_capability':'other',authorMemberId:this.context(botId,card.roomId).members.find(m=>m.botId===botId)!.memberId,resolved:false,itemId:item.id}})
          this.options.onError?.(error)
        }finally{this.executing.delete(id)}
      }
      if(!local?.taskId)continue
      for(const amendment of card.amendments??[]){
        if(!this.currentExecution(card,item,botId,phase,local.taskId,true))break
        if(amendment.kind!=='append'||amendment.goalEpoch!==card.goalEpoch||amendment.itemId&&amendment.itemId!==item.id)continue
        const marker=`append-applied:${id}:${amendment.opId}`
        if(this.store.setting(marker))continue
        try{await this.options.append?.(botId,local.taskId,amendment.source.text,amendment.source,amendment.opId);if(this.closed)return;if(this.currentExecution(card,item,botId,phase,local.taskId,true))this.store.saveSetting(marker,true)}catch(error){if(!this.closed)this.options.onError?.(error)}
      }
      if(!this.currentExecution(card,item,botId,phase,local.taskId,true))continue
      let status:ExecutionStatus
      try{status=this.options.executionStatus(botId,local.taskId)}catch(error){this.options.onError?.(error);continue}
      if(status.state==='completed'&&status.result&&status.exited&&!status.unknown){
        this.scheduleResult(card,item,local,status.result)
        if(this.now()-(local.lastHeartbeat??0)>this.lease()/3&&this.currentExecution(card,item,botId,phase,local.taskId,true)){
          await this.submit(botId,card.roomId,card.id,{action:'heartbeat',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,itemId:item.id,claimEpoch:item.claimEpoch,taskId:local.taskId,phase,opId:`heartbeat_${groupDigest([id,Math.floor(this.now()/(this.lease()/3))])}`})
          if(!this.closed)this.store.saveExecution({...this.store.execution(id)??local,lastHeartbeat:this.now()})
        }
      }else if(status.unknown||status.state==='unknown'||status.state==='failed'||status.state==='stopped'){
        const statusDigest=groupDigest([id,status.state,status.exited,status.unknown])
        if(local.lastStatusDigest!==statusDigest){await this.submit(botId,card.roomId,card.id,{action:'stopped',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,itemId:item.id,claimEpoch:item.claimEpoch,taskId:local.taskId,phase,exited:status.exited,unknown:status.unknown,opId:`status_${statusDigest}`});if(!this.closed)this.store.saveExecution({...local,lastStatusDigest:statusDigest})}
      }else if(this.now()-(local.lastHeartbeat??0)>this.lease()/3){
        await this.submit(botId,card.roomId,card.id,{action:'heartbeat',membershipEpoch:card.membershipEpoch,goalEpoch:card.goalEpoch,itemId:item.id,claimEpoch:item.claimEpoch,taskId:local.taskId,phase,opId:`heartbeat_${groupDigest([id,Math.floor(this.now()/(this.lease()/3))])}`});if(!this.closed)this.store.saveExecution({...local,lastHeartbeat:this.now()})
      }
    }
  }
  private async flush():Promise<void>{
    if(this.closed)return
    for(const record of this.store.pending()){
      if(this.sending.size>=4)break
      if(this.sending.has(record.id)||(record.retryAt??0)>this.now())continue
      const job=(async()=>{
        try{
          const context=this.context(record.botId,record.roomId)
          const epoch=record.payload.type==='snapshot'?record.payload.card.membershipEpoch:record.payload.type==='receipt'?context.membershipEpoch:record.payload.membershipEpoch
          if(context.membershipEpoch!==epoch)throw new Error('outbox_membership_epoch_expired')
          await this.options.send(record.botId,record.roomId,record.payload,record.opKey)
          if(!this.closed)this.store.sent(record.id)
        }catch(error){if(!this.closed){this.store.failed(record.id,error instanceof Error?error.message:String(error),this.now()+Math.min((record.attempts+1)*1000,30_000));this.options.onError?.(error)}}
      })().finally(()=>this.sending.delete(record.id))
      this.sending.set(record.id,job)
    }
    await Promise.resolve()
  }
}
