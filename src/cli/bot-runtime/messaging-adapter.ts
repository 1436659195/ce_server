import type { MessengerEvent, MessagingMessage } from '../../shared/messaging'
import type { MessengerStore } from '../messaging/store'
import { MessengerHistoryMigration, type LegacyMessageImport } from '../messaging/migrations'
import type { BotRuntimeStore } from './store'
import type { RuntimeReply } from './types'
import { isVerifiedSignedMessage } from './messaging-history'
interface MessagingEventSource { store: MessengerStore; subscribe(listener: (event: MessengerEvent) => void): () => void }
interface Options {
  engine: MessagingEventSource
  runtimeStore: BotRuntimeStore
  enabled?: (accountId: string) => boolean
  dispatch(accountId: string, message: MessagingMessage, event: MessengerEvent): void | Promise<void>
  onEvent?: (accountId: string, event: MessengerEvent) => void | Promise<void>
  onError?: (error: unknown) => void
  archive?(accountId:string,roomId:string,coverageToken:string,messageRefs:string[]):Promise<void>
}
/** IM -> durable Runtime intake -> idempotent Runtime receive. No await spans a SQLite transaction. */
export class MessagingRuntimeAdapter {
  private unsubscribe?: () => void
  private active?: Promise<void>
  private stopped=false
  constructor(private readonly opts: Options) {}
  start(): void {
    if(this.unsubscribe)return
    this.stopped=false
    this.unsubscribe=this.opts.engine.subscribe(()=>{void this.drain().catch(error=>this.opts.onError?.(error))})
    void this.drain().catch(error=>this.opts.onError?.(error))
  }
  async stop(): Promise<void> { this.stopped=true;this.unsubscribe?.();this.unsubscribe=undefined;await this.active }
  close(): Promise<void> { return this.stop() }
  drain(accountId?: string): Promise<void> {
    if(this.active)return this.active.then(()=>this.drain(accountId))
    if(this.stopped)return Promise.resolve()
    const running=this.sweep(accountId)
    this.active=running
    return running.finally(()=>{if(this.active===running)this.active=undefined})
  }
  private async sweep(selected?: string): Promise<void> {
    const {store}=this.opts.engine
    let firstError: unknown
    const recordError = (error: unknown) => {
      if (firstError === undefined) firstError = error
      else this.opts.onError?.(error)
    }
    for(const account of store.accounts()) {
      if(this.stopped)return
      if(selected&&account.id!==selected||account.disabled||this.opts.enabled&&!this.opts.enabled(account.id))continue
      try {
        let after=this.opts.runtimeStore.messagingCursor(account.id)
        while(!this.stopped) {
          const page=store.events(account.id,after,200)
          for(const event of page.items) {
            if(this.stopped||this.opts.enabled&&!this.opts.enabled(account.id))break
            const message=event.messageRef?store.visibleMessage(account.id,event.messageRef):undefined
            this.opts.runtimeStore.stageMessagingEvent(account.id,event,message)
            after=event.cursor
          }
          if(!page.cursor||after!==page.cursor)break
        }
        const withheld=await this.prepareRecovery(account.id)
        const blockedRooms=new Set<string>()
        // Runtime owns this durable queue. Failures stay isolated per (account, room) so one broken room
        // never blocks private chats, other groups, or sibling accounts on the same machine.
        for(const queued of this.opts.runtimeStore.messagingPending(account.id)) {
          if(this.stopped||this.opts.enabled&&!this.opts.enabled(account.id))break
          const event=queued.event
          const message=event.messageRef?store.visibleMessage(account.id,event.messageRef):queued.message
          const roomId=message?.roomId??event.roomId
          if(roomId&&blockedRooms.has(roomId))continue
          if(message&&!message.application&&withheld.has(message.roomId)&&event.kind==='message')continue
          try {
            if(message&&(event.kind==='message'||event.kind==='revoked'))await this.opts.dispatch(account.id,message,event)
            else await this.opts.onEvent?.(account.id,event)
            this.opts.runtimeStore.finishMessagingEvent(account.id,event.id)
            store.confirmDelivery(`runtime:${account.id}`,event.cursor)
          } catch(error) {
            if(roomId)blockedRooms.add(roomId)
            recordError(error)
          }
        }
      } catch(error) {
        recordError(error)
      }
    }
    if(firstError !== undefined) throw firstError
  }
  /** Freeze the focus before the first await. A later arrival never changes an already selected recovery batch. */
  private async prepareRecovery(accountId:string):Promise<Set<string>> {
    const store=this.opts.engine.store,account=store.account(accountId)!,pending=this.opts.runtimeStore.messagingPending(accountId),withheld=new Set<string>()
    const byRoom=new Map<string,typeof pending>()
    for(const queued of pending)if(queued.event.kind==='message'&&queued.event.messageRef){
      const message=store.visibleMessage(accountId,queued.event.messageRef)
      if(!message||message.revokedAt)continue
      // Application records are durable control traffic, with their own idempotent consumer.
      // They must never enter a model's bounded chat recovery window.
      if(message.application){
        if(queued.recovery==='archive')this.opts.runtimeStore.setMessagingRecovery(accountId,[queued.event.id],'focus')
        continue
      }
      if(queued.recovery)continue
      const items=byRoom.get(message.roomId)??[];items.push({...queued,message});byRoom.set(message.roomId,items)
    }
    for(const [roomId,queued] of byRoom) {
      if(queued.length<=20)continue
      const room=store.room(roomId)
      if(!room||room.incomplete||room.gaps?.length){withheld.add(roomId);continue}
      const member=store.membership(accountId,roomId),identities=new Set([accountId,account.name,member?.memberId].filter((id):id is string=>!!id))
      const quotesMe=(message:MessagingMessage):boolean=>{
        const targetRef=message.replyTo??message.quote?.messageRef??(message.quote?.seq!==undefined?`${roomId}:${message.quote.seq}`:undefined)
        if(!targetRef)return false
        const resolved=store.visibleMessage(accountId,targetRef)??(()=>{
          const alias=store.resolveAlias({sourceSystem:'relay',accountId,roomId,legacyId:targetRef})
          return alias?store.visibleMessage(accountId,alias):undefined
        })()
        if(!resolved||resolved.roomId!==roomId)return false
        const transport=resolved.transport as {from?:{memberId?:string;botId?:string};authorAccountId?:string}|undefined
        return [resolved.authorAccountId,resolved.authorMemberId,transport?.from?.memberId,transport?.from?.botId,transport?.authorAccountId].some(id=>typeof id==='string'&&identities.has(id))
      }
      const sorted=[...queued].sort((a,b)=>(a.message!.seq??Number.MAX_SAFE_INTEGER)-(b.message!.seq??Number.MAX_SAFE_INTEGER)||a.message!.timestamp-b.message!.timestamp||a.message!.ref.localeCompare(b.message!.ref))
      const focus=new Set(sorted.slice(-20).map(item=>item.event.id))
      for(const item of sorted){
        const msg=item.message!
        if(msg.mentions?.some(id=>id==='*'||id==='all'||identities.has(id))||quotesMe(msg))focus.add(item.event.id)
      }
      this.opts.runtimeStore.transaction(()=>{
        this.opts.runtimeStore.setMessagingRecovery(accountId,sorted.filter(item=>focus.has(item.event.id)).map(item=>item.event.id),'focus')
        this.opts.runtimeStore.setMessagingRecovery(accountId,sorted.filter(item=>!focus.has(item.event.id)).map(item=>item.event.id),'archive')
      })
    }
    const archive=this.opts.runtimeStore.messagingPending(accountId).filter(item=>item.recovery==='archive')
    const rooms=[...new Set(archive.flatMap(item=>item.event.roomId?[item.event.roomId]:[]))]
    for(const roomId of rooms) {
      const room=store.room(roomId)
      if(!room||room.incomplete||room.gaps?.length){withheld.add(roomId);continue}
      const items=archive.filter(item=>item.event.roomId===roomId),refs=new Set(items.map(item=>item.event.messageRef!))
      let cursor:string|undefined
      do{
        const page=store.read(accountId,roomId,{limit:200,cursor}),covered=page.items.filter(message=>refs.has(message.ref)).map(message=>message.ref)
        if(covered.length){
          if(this.opts.archive)await this.opts.archive(accountId,roomId,page.coverageToken,covered)
          else store.ack(accountId,{roomId,coverageToken:page.coverageToken,messageRefs:covered,reason:'backlog_archive'})
          for(const item of items)if(covered.includes(item.event.messageRef!))this.opts.runtimeStore.finishMessagingEvent(accountId,item.event.id)
        }
        cursor=page.cursor
      }while(cursor)
      // Revoked/unavailable messages need no reading acknowledgement and never start a model turn.
      for(const item of items)if(!store.visibleMessage(accountId,item.event.messageRef!)||store.visibleMessage(accountId,item.event.messageRef!)?.revokedAt)this.opts.runtimeStore.finishMessagingEvent(accountId,item.event.id)
    }
    return withheld
  }
}
export interface RuntimeHistoryMigrationOptions { resolveReplyRef?: (reply: RuntimeReply) => string | undefined; authorMemberId?: string }
/** Re-running after the old writer is fenced catches state changes/new rows; source policies remain untouched. */
export function migrateRuntimeHistory(runtime: BotRuntimeStore, store: MessengerStore, accountId: string, options: RuntimeHistoryMigrationOptions = {}): { imported: number; unresolvedReplies: number } {
  const snapshot=runtime.exportMessagingHistory(accountId)
  const records:LegacyMessageImport[]=[]
  for(const input of snapshot.inbox) {
    const ref=input.sourceMessageRef??store.resolveAlias({sourceSystem:'relay',accountId,roomId:input.groupId,legacyId:`${input.groupId}:${input.seq}`})??`${input.groupId}:${input.seq}`
    const existing=store.message(ref)
    // Runtime's numeric alias for a signed event is never a Relay sequence.
    // Keep the authoritative IM fact and only attach the Runtime source alias.
    if(input.sourceMessageRef&&!existing)continue
    records.push({accountId,sourceSystem:'runtime-inbox',legacyId:input.id,origin:'inbox',message:existing??{ref,roomId:input.groupId,seq:input.seq,timestamp:input.createdAt,authorAccountId:input.senderId,authorMemberId:input.memberId,text:input.text,attachments:input.attachments,keyEpoch:undefined,revokedAt:input.revokedAt},aliases:input.sourceMessageRef?[]:[{sourceSystem:'relay',accountId,roomId:input.groupId,legacyId:`${input.groupId}:${input.seq}`} ]})
  }
  let unresolvedReplies=0
  const acceptedReplies=store.outbox(accountId,['accepted']),replySources:Array<{id:string;roomId:string;ref:string}>=[]
  for(const reply of snapshot.replies) {
    const opKey=`runtime_${reply.id}`
    const alias={sourceSystem:'runtime-reply',accountId,roomId:reply.groupId,legacyId:opKey}
    const accepted=acceptedReplies.find(item=>item.roomId===reply.groupId&&item.opKey===opKey)
    const resolved=accepted?.message.ref??store.resolveAlias(alias)??options.resolveReplyRef?.(reply)
    if(!resolved)unresolvedReplies++
    const ref=resolved??opKey, existing=store.message(ref)
    records.push({accountId,sourceSystem:'runtime-reply',legacyId:opKey,origin:'router',state:'sent',message:existing??accepted?.message??{ref,roomId:reply.groupId,timestamp:reply.sentAt??reply.createdAt,authorAccountId:accountId,authorMemberId:options.authorMemberId,text:reply.text,opKey,legacy:true},aliases:[{sourceSystem:'runtime-reply-id',accountId,roomId:reply.groupId,legacyId:reply.id}]})
    replySources.push({id:reply.id,roomId:reply.groupId,ref})
  }
  const migration=new MessengerHistoryMigration(store,`runtime:${accountId}`)
  migration.importBatch(records,'snapshot-complete')
  runtime.transaction(()=>{
    for(const record of records)runtime.saveMessagingSourceRef(accountId,record.legacyId,record.message.ref)
    for(const reply of replySources){
      runtime.saveMessagingSourceRef(accountId,reply.id,reply.ref)
      if(isVerifiedSignedMessage(store.message(reply.ref)))runtime.runtimeSequenceForMessage(accountId,reply.roomId,reply.ref)
    }
  })
  return {imported:records.length,unresolvedReplies}
}
