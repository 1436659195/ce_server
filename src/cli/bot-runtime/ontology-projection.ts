import { createHash } from 'node:crypto'
import type { MessengerEngine } from '../messaging/engine'
import type { BotRuntimeStore } from './store'
import type { RuntimeBot, RuntimeInbox } from './types'
import type { RuntimeConversation } from './conversations'
import type { AnchorArgs } from './ontology'
import { conversationAudience, seqInConversationWindows } from './conversations'

type Term = { id:string; label:string }
export interface OntologyContext {
  bot: RuntimeBot
  im?: MessengerEngine
  groupId?: string
  owner?: boolean
  ownerForget?: boolean
  capabilities?: Term[]
  projects?: Term[]
}
export interface OntologyNode {
  ref:string; type:string; label:string; version:string; scopeRef?:string; detail?:string
}
export interface OntologyEdge {
  recordId:string; subject:string; predicate:string; object:string
  version:number; summary:string; scopeRef?:string; asOf:number
  status:'active'|'disputed'|'revoked'|'stale'
  kind:'System'|'Event'|'Link'|'Claim'
  origin:'system'|'observed'|'inferred'|'declared'
}

export const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
export const ontologyRef = (botId:string,type:string,key:unknown) => 'n_'+digest([botId,type,key]).slice(0,30)
const vocabulary = ['前端开发','后端开发','测试与验收','文档编写','数据分析','项目协调','视觉设计','运维部署','代码审查','问题排查'].map(label=>({id:label,label}))
const labelOf = (text:string) => text.replace(/[\u0000-\u001f]/g,' ').trim().slice(0,100)
const projectName = (text:string) => text.split(/[\\/]/).filter(Boolean).at(-1) || '项目'

export function projectOntology(store:BotRuntimeStore, ctx:OntologyContext, anchors:RuntimeInbox[]=[],imRefs:string[]=[],review?:AnchorArgs) {
  const {bot,im}=ctx
  const {botId,ownerPhoneId}=bot
  const broad=!!ctx.owner
  if (!botId || !ownerPhoneId || !broad && !ctx.groupId || store.isPurged(botId)) throw Error('not_found')
  const nodes=new Map<string,OntologyNode>()
  const edges=new Map<string,OntologyEdge>()
  const scopes=new Map<string,Set<string>>()
  const subjects=new Map<string,Set<string>>()
  const proofs=new Set<string>()
  const independent=new Map<string,string>()
  const terms=new Set<string>()
  const now=Date.now()
  let partial=false
  const node=(type:string,key:unknown,name:string,version:unknown='1',scopeRef?:string,detail?:string) => {
    const ref=ontologyRef(botId,type,key)
    if (!nodes.has(ref)) nodes.set(ref,{ref,type,label:labelOf(name)||type,version:String(version),...(scopeRef?{scopeRef}:{}),...(detail?{detail:labelOf(detail)}:{})})
    if (scopeRef) {
      const set=scopes.get(ref) ?? new Set<string>()
      set.add(scopeRef)
      scopes.set(ref,set)
    }
    return ref
  }
  const edge=(subject:string,predicate:string,object:string,summary:string,scopeRef?:string,at=0,origin:OntologyEdge['origin']='system')=>{
    const recordId='sys_'+digest([botId,subject,predicate,object,scopeRef]).slice(0,30)
    const version=parseInt(createHash('sha256').update(JSON.stringify([nodes.get(subject)?.version,nodes.get(object)?.version,summary])).digest('hex').slice(0,12),16) || 1
    edges.set(recordId,{recordId,subject,predicate,object,summary,scopeRef,asOf:at||now,kind:'System',origin,status:'active',version})
  }
  const proof=(ref:string,actors:string[],source=ref)=>{
    proofs.add(ref)
    independent.set(ref,source)
    subjects.set(ref,new Set(actors))
  }
  const rootRef=node('DigitalPerson',botId,bot.name,1,undefined,'当前数字人')
  for(const term of ctx.capabilities ?? vocabulary) terms.add(node('Capability',term.id,term.label))
  const imAccount=im?.store.account(botId)
  if(imAccount && (imAccount.disabled || imAccount.ownerId && imAccount.ownerId!==ownerPhoneId)) throw Error('not_found')
  const bindings=imAccount ? im!.identity(botId).groups : undefined
  const conversations=new Map<string,RuntimeConversation>()
  let cursor:string|undefined
  do {
    const page=store.conversations.list(botId,ownerPhoneId,{cursor,limit:20})
    for(const c of page.items) conversations.set(c.id,c)
    cursor=page.nextCursor
  } while(cursor)
  const rooms=new Map<string,string>()
  const members=new Map<string,Map<string,string>>()
  const participant=(room:string,memberId:string)=>members.get(room)?.get(memberId)
  const me=()=>node('Person',['owner',ownerPhoneId],'主人')
  const project=(key:string,name:string)=>{
    const ref=node('Project',key,projectName(name))
    edge(rootRef,'works_on',ref,'参与项目')
    return ref
  }
  if(broad) {
    edge(rootRef,'owned_by',me(),'所属主人')
    const account=node('MessagingAccount',botId,imAccount?.name || bot.name)
    edge(rootRef,'uses_account',account,'使用通讯账号')
    if(imAccount?.deviceId) {
      const device=node('Device',['local',imAccount.deviceId],'主设备')
      edge(rootRef,'hosted_on',device,'由主设备托管')
      edge(account,'registered_on',device,'通信服务所在设备')
    }
    for(const d of bot.computers ?? []) if(d.id) edge(rootRef,'connected_to',node('Device',['remote',d.id],d.label || '工作机'),'已关联工作机')
    for(const p of ctx.projects ?? []) project(p.id,p.label)
  }
  const roomIds=new Set([bot.groupId,...conversations.keys(),...Object.keys(bindings ?? {})])
  for(const id of roomIds) {
    if(!id || !broad && id!==ctx.groupId) continue
    const c=conversations.get(id)
    const b=bindings?.[id]
    if(bindings && !b || b?.active===false || b?.meta?.directClosed || !c && store.conversations.get(botId,id)?.active===false) continue
    if(!c && !b && id!==bot.groupId) continue
    const room=node('Conversation',id,b?.groupName || c?.name || '主人私聊',c?.epoch ?? b?.meta?.membershipEpoch ?? 1)
    rooms.set(id,room)
    members.set(id,new Map())
    edge(rootRef,'participates_in',room,'参与会话',room)
    const roster=b?.members ?? c?.members ?? []
    for(const m of roster) {
      const w='membershipWindows' in m ? m.membershipWindows?.at(-1) : undefined
      if(w?.toSeq!==undefined) continue
      const local=[id,m.memberId,w?.fromSeq ?? ('joinedAt' in m?m.joinedAt:0)]
      const detail=nodes.get(room)!.label
      const own=m.memberId===b?.memberId || !b && m.botId===botId
      const guest='guest' in m && m.guest
      const type=guest ? (b?.meta?.kind==='external-dm'||m.botId ? 'ExternalAgent':'Visitor') : m.human?'Person':m.botId?'DigitalPerson':'ExternalAgent'
      const phone='phoneId' in m ? m.phoneId : undefined
      const ref=own?rootRef : broad && !guest && phone===ownerPhoneId?me():node(type,local,m.name,1,room,detail)
      members.get(id)!.set(m.memberId,ref)
      const link=node('Membership',local,m.name+' · '+detail,w?.epoch ?? 1,room)
      edge(ref,'member_of',room,'会话成员',room)
      edge(ref,'has_membership',link,'成员身份',room)
      edge(link,'in_conversation',room,'成员所在会话',room)
      const role=c?.roles.find(r=>r.memberId===m.memberId && r.publicReady!==false)
      if(role?.role) edge(ref,'declares_role',node('Role',local,role.role,role.revision,room),'公开岗位',room,0,'declared')
    }
  }
  if(!broad && (!ctx.groupId || !rooms.has(ctx.groupId))) throw Error('not_found')
  const usable=(id:string,room:string) => {
    const c=conversations.get(room)
    if(!c) return true
    const audience=conversationAudience(c)
    const policy=store.conversations.policy(botId,id,audience)
    return !policy || store.conversations.canUse(botId,id,audience)
  }
  const inputRefs=new Map<string,string>()
  const addInput=(input:RuntimeInbox,ownerQuote?:string) => {
    const room=rooms.get(input.groupId), c=conversations.get(input.groupId)
    if(!room || input.botId!==botId || input.revokedAt) return
    if(ownerQuote!==undefined) {
      if(!ownerQuote || input.author==='bot' || input.senderId!==ownerPhoneId || !input.text.includes(ownerQuote))return
      const policy=store.conversations.policy(botId,input.id,'owner')
      if(policy && (!policy.valid || !policy.audiences.includes('owner')))return
      if(c && (c.kind==='group' || input.seq>=0) && !seqInConversationWindows(c,input.conversationEpoch,input.sourceSeq??input.seq))return
      if(store.conversations.messageRecord(botId,input.id)?.revoked)return
    } else if(!usable(input.id,input.groupId))return
    if(c && input.conversationEpoch!==undefined && input.conversationEpoch!==c.epoch && !c.windows?.some(w=>w.epoch===input.conversationEpoch && (input.sourceSeq??input.seq)>=w.fromSeq && (w.toSeq===undefined || (input.sourceSeq??input.seq)<=w.toSeq))) return
    const messageRef=input.sourceMessageRef ?? store.messagingSourceRef(botId,input.id)
    const message=messageRef && imAccount ? im!.store.visibleMessage(botId,messageRef):undefined
    if(messageRef && imAccount && (!message || message.revokedAt || message.roomId!==input.groupId)) return
    if(message && ownerQuote && !message.text?.includes(ownerQuote))return
    const author=participant(input.groupId,input.memberId) ?? (broad && input.senderId===ownerPhoneId && input.author!=='bot' ? me():undefined)
    const ref=node('Message',[input.groupId,messageRef || input.id],input.text || '附件消息',digest([input.text,input.createdAt]).slice(0,18),room)
    inputRefs.set(input.id,ref)
    edge(ref,'in_conversation',room,'来自会话',room,input.createdAt)
    if(author) edge(author,'sent',ref,'发出消息',room,input.createdAt)
    proof(ref,[rootRef,...(author?[author]:[])])
    for(const a of input.attachments ?? []) edge(ref,'attached',node('Attachment',[ref,a.id],a.name,1,room),'消息附件',room,input.createdAt)
    return ref
  }
  const recent=review?[]:store.messages(botId,100)
  if(recent.length===100 && broad) partial=true
  for(const row of [...anchors,...recent.reverse()]) addInput(row)
  if(imAccount && im) {
    const recentIM=review ? {items:[],partial:false} : im.store.recentVisibleMessages(botId,broad?undefined:ctx.groupId)
    partial ||= recentIM.partial
    const explicit=imRefs.map(ref=>im.store.visibleMessage(botId,ref))
    for(const message of [...explicit,...recentIM.items]){
      if(!message||message.revokedAt||message.application||message.applicationMessage)continue
      const room=rooms.get(message.roomId)
      if(!room || !message.text?.trim() || nodes.has(ontologyRef(botId,'Message',[message.roomId,message.ref])))continue
      const author=message.authorAccountId===botId?rootRef:participant(message.roomId,message.authorMemberId ?? '')
      const ref=node('Message',[message.roomId,message.ref],message.text,digest([message.text,message.timestamp]).slice(0,18),room)
      edge(ref,'in_conversation',room,'来自会话',room,message.timestamp)
      if(author)edge(author,'sent',ref,'发出消息',room,message.timestamp)
      proof(ref,[rootRef,...(author?[author]:[])])
      inputRefs.set('im:'+message.ref,ref)
    }
  }
  const selected=<T extends {botId:string}>(ids:string[]|undefined,read:(id:string)=>T|undefined)=>
    [...new Set(ids ?? [])].slice(0,32).flatMap(id=>{const row=read(id);return row?.botId===botId?[row]:[]})
  const taskRows=review?selected(review.taskIds,id=>store.task(id)):store.tasks(botId)
  const caseRows=review?selected(taskRows.map(t=>t.caseId),id=>store.case(id)):store.cases(botId)
  const cases=new Map(caseRows.map(c=>[c.id,c]))
  const tasks=new Map<string,string>()
  const links=new Map<string,Set<string>>()
  for(const t of taskRows) {
    const room=rooms.get(t.groupId)
    if(!room || !usable(t.id,t.groupId)) continue
    const inputs=store.taskSourceIds(t).map(id=>store.inbox(id))
    if(inputs.some(row=>!row || row.botId!==botId || row.groupId!==t.groupId || !inputRefs.get(row.id)&&!addInput(row))) continue
    const ref=node('Task',t.id,t.title||t.goal,t.revision,room,t.state)
    tasks.set(t.id,ref)
    edge(rootRef,t.state==='completed'?'completed':'assigned_to_task',ref,t.state==='completed'?'已完成任务':'承担任务',room,t.updatedAt)
    edge(ref,'in_conversation',room,'任务所在会话',room,t.createdAt)
    for(const row of inputs) if(row) edge(ref,'based_on',inputRefs.get(row.id)!,'任务来源',room,t.createdAt)
    const c=cases.get(t.caseId)
    if(c) {
      const caseRef=node('Case',[c.id,t.groupId],broad?c.title:t.title || t.goal,c.revision ?? c.updatedAt,room)
      edge(ref,'part_of',caseRef,'所属事项',room,t.createdAt)
      proof(caseRef,[rootRef])
    }
    if(t.state==='completed') proof(ref,[rootRef])
    for(const e of t.experienceRefs ?? []) {
      const used=links.get(e.experienceId) ?? new Set<string>()
      used.add(ref)
      links.set(e.experienceId,used)
    }
  }
  if(!review)for(const a of store.artifacts(botId)) {
    const task=tasks.get(a.taskId)
    if(!task) continue
    const room=nodes.get(task)!.scopeRef!
    const id=[...rooms].find(([,r])=>r===room)?.[0]
    if(!id || !usable(a.id,id)) continue
    const ref=node('Artifact',a.id,a.title,a.revision,room,a.mime)
    edge(task,'produced',ref,'交付成果',room,a.createdAt)
    if(proofs.has(task)) proof(ref,[rootRef],task)
  }
  if(tasks.size)for(const p of store.peers.list()) {
    if(p.initiatorBotId!==botId && p.helperBotId!==botId) continue
    const room=rooms.get(p.groupId)
    if(!room) continue
    const task=tasks.get(p.initiatorBotId===botId?p.taskId:p.helperTaskId ?? '')
    if(!task) continue
    const peerId=p.initiatorBotId===botId?p.helperBotId:p.initiatorBotId
    const member=(bindings?.[p.groupId]?.members ?? conversations.get(p.groupId)?.members)?.find(m=>m.botId===peerId)
    const peer=member && participant(p.groupId,member.memberId)
    if(!peer) continue
    const ref=node('Delegation',p.id,'协作 · '+nodes.get(task)!.label,p.state,room,p.state)
    edge(task,'delegated',ref,'任务协作',room,p.createdAt)
    edge(peer,'collaborated_on',ref,'协作参与者',room,p.createdAt)
    if(p.state==='completed') proof(ref,[peer,rootRef],task)
  }
  const memories=review?selected(review.memoryIds,id=>store.memory(id)):store.memories(botId)
  const covered=new Set<string>()
  const {hidden}=store.memoryLibrary.resolve(undefined,now,review&&memories.length?store.memories(botId):memories)
  for(const m of memories) {
    const room=rooms.get(m.channel)
    if(!room || !store.memoryLibrary.alive(m,now))continue
    if(hidden.has(m.id)){covered.add(ontologyRef(botId,'Memory',m.id));continue}
    const input=store.inbox(m.source.inboxId)
    if(broad) {
      if(m.senderId!==ownerPhoneId || input && !addInput(input,m.source.quote))continue
      if(!input && !m.source.inboxId.startsWith('owner_manual:') && (m.format===2 || !usable(m.id,m.channel)))continue
    } else if(!input || input.groupId!==m.channel || !store.conversations.policy(botId,m.id) ||
        !usable(m.id,m.channel) || !inputRefs.has(input.id)&&!addInput(input))continue
    const ref=node('Memory',m.id,m.topic || m.prompt,m.version ?? m.updatedAt,room)
    edge(rootRef,'remembers',ref,'有效记忆',room,m.updatedAt)
    edge(ref,'in_conversation',room,'记忆所属会话',room,m.updatedAt)
    if(input) edge(ref,'based_on',inputRefs.get(input.id)!,'记忆来源',room,m.createdAt)
    if(broad && m.scope?.project) edge(ref,'about',project(m.scope.project,m.scope.project),'项目记忆',room,m.updatedAt)
    proof(ref,[rootRef],input ? inputRefs.get(input.id) : ref)
  }
  if(broad) for(const e of review?selected(review.experienceIds,id=>store.experience(id)):store.experiences(botId)) {
    if(e.state!=='active') continue
    const source=tasks.get(e.sourceTaskId)
    if(!source && store.task(e.sourceTaskId)?.botId===botId) continue
    const room=source?nodes.get(source)?.scopeRef:undefined
    const ref=node('Experience',e.id,e.title || e.object || e.goal,e.version ?? e.updatedAt,room)
    edge(rootRef,'learned',ref,'有效经验',room,e.updatedAt)
    if(source) edge(ref,'learned_from',source,'经验来源任务',room,e.createdAt)
    for(const used of links.get(e.id) ?? [])edge(used,'used_experience',ref,'使用经验',nodes.get(used)?.scopeRef)
    if(e.scope?.project) edge(ref,'about',project(e.scope.project,e.scope.project),'项目经验',room,e.updatedAt)
    proof(ref,[rootRef],source ?? ref)
  }
  return {rootRef,nodes,edges,scopes,subjects,proofs,independent,terms,partial,inputRefs,rooms,covered}
}
export type Projection = ReturnType<typeof projectOntology>
