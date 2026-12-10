import { isGroupActivity, isGroupAnnouncement, type GroupActivityDraft, type GroupActivityEvent, type GroupAnnouncementEvent, type GroupChatPayload } from '../../shared/group-blackboard'
import type { GroupCollaborationDelivery, GroupRoomContext } from '../../shared/group-collaboration'
import { groupDigest } from './group-collaboration-store'
import { GroupBlackboardStore } from './group-blackboard-store'

interface Options {
  store:GroupBlackboardStore
  context(botId:string,roomId:string):GroupRoomContext|undefined
  verifySource(botId:string,event:GroupActivityEvent):boolean
  send(botId:string,roomId:string,payload:GroupChatPayload,opKey:string):Promise<{messageRef:string;createdAt:number}>
  onAnnouncementGraphChanged?(botId:string,roomId:string,announcement:GroupAnnouncementEvent,previous?:GroupAnnouncementEvent):void
}
/** Receives public facts. There is deliberately no planner, assessment or task executor. */
export class GroupBlackboardService {
  private readonly publishing=new Map<string,Promise<void>>()
  constructor(private readonly options:Options){}
  receive(botId:string,payload:unknown,delivery:GroupCollaborationDelivery):void {
    if(!isGroupActivity(payload)&&!isGroupAnnouncement(payload))throw new Error('invalid_group_chat_payload')
    const context=this.options.context(botId,delivery.roomId)
    const epochValid = payload.type === 'announcement'
      ? payload.membershipEpoch <= (context?.membershipEpoch ?? 0) && delivery.membershipEpoch <= (context?.membershipEpoch ?? 0)
      : payload.membershipEpoch === context?.membershipEpoch && delivery.membershipEpoch === context?.membershipEpoch
    if(!context?.active||payload.roomId!==delivery.roomId||!epochValid)throw new Error('group_membership_changed')
    const author=context.members.find(member=>member.memberId===delivery.actor.memberId)
    if(payload.type==='activity'){
      if(!author||author.human||author.guest||author.botId!==payload.entry.botId||author.memberId!==payload.entry.memberId||delivery.actor.human||delivery.actor.botId!==author.botId)throw new Error('group_activity_author_invalid')
      if(!this.options.verifySource(botId,payload))throw new Error('group_activity_source_invalid')
      this.options.store.applyActivity(payload,delivery)
    }else{
      if(!author?.human||author.guest||author.ownerId!==context.ownerId||!delivery.actor.human||delivery.actor.ownerId!==context.ownerId)throw new Error('group_announcement_author_invalid')
      const previous=this.options.store.announcement(delivery.roomId,context.membershipEpoch)
      this.options.store.applyAnnouncement(payload,delivery)
      if(this.options.onAnnouncementGraphChanged){
        const prevEdges=(previous?.graph?.edges??[]).filter(e=>e.fromBotId===botId||e.toBotId===botId)
        const nextEdges=(payload.graph?.edges??[]).filter(e=>e.fromBotId===botId||e.toBotId===botId)
        if(JSON.stringify(prevEdges)!==JSON.stringify(nextEdges)){
          this.options.onAnnouncementGraphChanged(botId,delivery.roomId,payload,previous)
        }
      }
    }
  }
  publishActivity(botId:string,roomId:string,draft:GroupActivityDraft):Promise<void>{
    const key=JSON.stringify([botId,roomId,draft.taskId]),previous=this.publishing.get(key)??Promise.resolve()
    const operation=previous.catch(()=>{}).then(()=>this.publish(botId,roomId,draft))
    this.publishing.set(key,operation)
    void operation.finally(()=>{if(this.publishing.get(key)===operation)this.publishing.delete(key)}).catch(()=>{})
    return operation
  }
  private async publish(botId:string,roomId:string,draft:GroupActivityDraft):Promise<void>{
    const context=this.options.context(botId,roomId),actor=context?.members.find(member=>member.botId===botId&&!member.human&&!member.guest)
    if(!context?.active||!actor)throw new Error('group_membership_changed')
    const current=this.options.store.activities(roomId,context.membershipEpoch).find(entry=>entry.botId===botId&&entry.taskId===draft.taskId)
    const existing=this.options.store.pending(botId).find(record=>record.roomId===roomId&&record.payload.type==='activity'&&record.payload.membershipEpoch===context.membershipEpoch&&record.payload.entry.taskId===draft.taskId)
    const payload:GroupActivityEvent={type:'activity',roomId,membershipEpoch:context.membershipEpoch,entry:{...draft,botId,memberId:actor.memberId,revision:current?.revision??1}}
    if(!isGroupActivity(payload)||!this.options.verifySource(botId,payload))throw new Error('group_activity_source_invalid')
    if(current&&groupDigest(current)===groupDigest(payload.entry)&&!existing)return
    if(!existing){
      payload.entry.revision=this.options.store.activityRevision(roomId,context.membershipEpoch,botId,draft.taskId)+1
      const id=`activity_${groupDigest([roomId,context.membershipEpoch,botId,draft.taskId,payload.entry.revision])}`
      this.options.store.enqueue({id,opKey:id,botId,roomId,payload})
    }
    await this.flush(botId)
    // If a previous revision was already queued, publish the latest facts after it.
    const latest=this.options.store.activities(roomId,context.membershipEpoch).find(entry=>entry.botId===botId&&entry.taskId===draft.taskId)
    if(latest&&groupDigest({...latest,revision:1})!==groupDigest({...payload.entry,revision:1}))await this.publish(botId,roomId,draft)
  }
  async flush(botId:string):Promise<void>{
    for(const pending of this.options.store.deferred(botId)){
      const context=this.options.context(botId,pending.delivery.roomId)
      if(!context?.active||context.membershipEpoch!==pending.payload.membershipEpoch||this.options.store.revoked(pending.delivery.roomId,pending.delivery.messageRef)){this.options.store.discardDeferred(botId,pending.delivery.messageRef);continue}
      if(!this.options.verifySource(botId,pending.payload))continue
      try{this.receive(botId,pending.payload,pending.delivery)}finally{this.options.store.discardDeferred(botId,pending.delivery.messageRef)}
    }
    for(const pending of this.options.store.pending(botId)){
      const context=this.options.context(botId,pending.roomId),actor=context?.members.find(member=>member.botId===botId&&!member.human&&!member.guest)
      if(!context?.active||!actor||pending.payload.membershipEpoch!==context.membershipEpoch){this.options.store.sent(pending.id);continue}
      if(pending.payload.type==='activity'&&!this.options.verifySource(botId,pending.payload)){this.options.store.sent(pending.id);continue}
      const sent=await this.options.send(botId,pending.roomId,pending.payload,pending.opKey)
      this.receive(botId,pending.payload,{roomId:pending.roomId,messageRef:sent.messageRef,actor,membershipEpoch:context.membershipEpoch,createdAt:sent.createdAt})
      this.options.store.sent(pending.id)
    }
  }
}
