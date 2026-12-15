import { createHash } from 'node:crypto'
import { open } from '../../shared/crypto'
import type { GroupMember, GroupStoredMsg } from '../../shared/group'
import type { AccountContext, MessagingAction, MessagingMessage, SendMessage } from '../../shared/messaging'
import type { MessengerEngine, MessagingRoomBinding } from '../messaging/engine'
import type { AttachmentTransport } from '../messaging/attachment-transport'
import { MessagingRuntimeAdapter, migrateRuntimeHistory } from './messaging-adapter'
import { RuntimeMessagingHistory, isVerifiedSignedMessage } from './messaging-history'
import { RuntimeMessagingOperations } from './messaging-operations'
import { normalizeSignedDelivery } from './signed-delivery'
import { GroupBlackboardService } from './group-blackboard-service'
import { extractGroupTextMentions } from './group-rhythm'
import type { BotRuntimeService } from './service'
import type { RuntimeAttachment, RuntimeBot, RuntimeGroupAddressing, RuntimeInbox, RuntimeReply, RuntimeUpload } from './types'
import { GROUP_COLLABORATION_NAMESPACE, type GroupActor, type GroupCollaborationDelivery, type GroupRoomContext } from '../../shared/group-collaboration'
import { isGroupActivity, isGroupAnnouncement, type GroupActivityEvent, type GroupBlackboardView, type GroupChatPayload } from '../../shared/group-blackboard'
import { groupDigest } from './group-collaboration-store'

/** A client of the communication host. IM never imports or constructs this adapter. */
export interface DigitalPersonMessagingHost {
  engine: MessengerEngine
  prepareIncomingAttachments(accountId: string, roomId: string, message: MessagingMessage): Promise<MessagingMessage>
  encryptAttachment(accountId: string, roomId: string, bytes: Uint8Array, name: string, mime: string, requestId: string): ReturnType<AttachmentTransport['encrypt']>
  importLegacyUploads(records: RuntimeUpload[]): void
  readAttachment?(accountId:string,ownerId:string,ref:Pick<RuntimeAttachment,'id'|'kind'>,offset:number,length:number,roomId?:string):{data:string;bytes:number;totalSize?:number;eof?:boolean}
}
interface Options {
  host: DigitalPersonMessagingHost
  getBot(id: string): RuntimeBot
  active?(id: string): boolean
  publicRole?(id: string): { role: string; description: string } | undefined
  onError?(error: unknown): void
}
const actions: MessagingAction[] = ['inbox', 'rooms', 'read', 'search', 'ack', 'watch', 'send', 'manage']

/** Digital-person permissions, intake and source policies live entirely on this side of IM. */
export class DigitalPersonMessagingBridge {
  private runtime?: BotRuntimeService
  private adapter?: MessagingRuntimeAdapter
  private unsubscribe?: () => void
  private blackboard?: GroupBlackboardService
  private presenceTimer?: ReturnType<typeof setInterval>
  private readonly credentials = new Set<string>()
  private readonly permits = new Set<string>()
  private generation = 0
  constructor(private readonly options: Options) {}
  private get engine(): MessengerEngine { return this.options.host.engine }
  private get service(): BotRuntimeService {
    if (!this.runtime) throw new Error('messaging_runtime_unavailable')
    return this.runtime
  }
  private enabled(accountId: string): boolean {
    try {
      return this.options.getBot(accountId).botId === accountId && this.options.active?.(accountId) !== false && !this.engine.store.setting(`executor-detached:${accountId}`) && !!this.runtime?.enabled(accountId)
    } catch { return false }
  }
  async attach(runtime: BotRuntimeService): Promise<void> {
    await this.close()
    this.runtime = runtime
    for (const account of this.engine.store.accounts().filter(account => !account.disabled)) {
      let bot: RuntimeBot
      try { bot = this.options.getBot(account.id) } catch { continue }
      if (bot.botId !== account.id) continue
      try {
        this.options.host.importLegacyUploads(runtime.store.uploads(account.id))
        const previous = this.engine.store.setting<{ version: number; driver: string; switchedAt: number }>(`messaging-route:${account.id}`)
        if (previous?.version !== 1 || previous.driver !== 'messenger') {
          const migration = migrateRuntimeHistory(runtime.store, this.engine.store, account.id, {
            resolveReplyRef: reply => {
              const binding = this.engine.identity(account.id).groups[reply.groupId]
              return binding ? `msg_${createHash('sha256').update(JSON.stringify([reply.groupId, binding.memberId, `runtime_${reply.id}`])).digest('hex')}` : undefined
            },
          })
          this.engine.store.saveSetting(`messaging-route:${account.id}`, { version: 1, driver: 'messenger', switchedAt: Date.now(), migration })
        }
      } catch (error) { this.options.onError?.(error) }
      for (const roomId of Object.keys(this.engine.identity(account.id).groups)) {
        try { this.refreshMembership(account.id, roomId) } catch (error) { this.options.onError?.(error) }
      }
    }
    this.blackboard = new GroupBlackboardService({ store: runtime.store.groupBlackboard,
      context: (id, roomId) => this.groupContext(id, roomId),
      verifySource: (id, event) => this.verifyActivitySource(id, event),
      send: (id, roomId, payload, opKey) => this.sendGroupApplication(id, roomId, payload, opKey),
      onAnnouncementGraphChanged: (id, roomId, announcement) => {
        try {
          const bot = this.options.getBot(id)
          const relevant = (announcement.graph?.edges ?? []).filter(e => e.fromBotId === id || e.toBotId === id)
          const summary = relevant.length
            ? `群主更新了协作图谱（v${announcement.revision}）：${relevant.map(e => `${e.fromBotId}->${e.toBotId}(${e.permissions.join('/')})`).join('，')}。在入群红线内已自动生效。`
            : `群主更新了协作图谱（v${announcement.revision}）：已清除与本数字人相关的上下级协作边。`
          runtime.store.groupGovernance.recordNotice({ botId: id, roomId, ownerPhoneId: bot.ownerPhoneId, kind: 'graph_updated', summary, revision: announcement.revision })
        } catch { /* Non-blocking owner notice */ }
      } })
    runtime.configureGroupChat({ context: (id, roomId) => this.groupContext(id, roomId),
      verifyGroupObservation: (id, input) => this.verifyGroupObservation(id, input),
      publishActivity: (id, roomId, entry) => this.blackboard!.publishActivity(id, roomId, entry),
      readBlackboard: (id, roomId) => this.readBlackboard(id, roomId) })
    this.unsubscribe = this.engine.subscribe(event => {
      if (event.kind !== 'membership' || !event.roomId || !this.enabled(event.accountId)) return
      try { this.refreshMembership(event.accountId, event.roomId) } catch (error) { this.options.onError?.(error) }
    })
    this.adapter = new MessagingRuntimeAdapter({ engine: this.engine, runtimeStore: runtime.store,
      enabled: id => this.enabled(id),
      dispatch: async (id, message, event) => {
        if (this.guestRoom(id, message.roomId)) return
        if (event.kind === 'revoked') { await this.revokeInput(id, message); return }
        this.refreshMembership(id, message.roomId)
        const prepared = await this.options.host.prepareIncomingAttachments(id, message.roomId, message)
        if (!this.enabled(id)) throw new Error('not_authorized')
        if (this.engine.store.visibleMessage(id, message.ref)?.revokedAt) return
        await this.receive(id, prepared)
      },
      onEvent: (id, event) => { if (event.kind === 'membership' && event.roomId) this.refreshMembership(id, event.roomId) },
      archive: (id, roomId, token, refs) => this.ackCoverage(id, roomId, token, refs, 'backlog_archive'),
      onError: error => this.options.onError?.(error),
    })
    this.adapter.start()
    this.presenceTimer = setInterval(() => { void this.refreshGroupFacts().catch(error => this.options.onError?.(error)) }, 30_000)
    this.presenceTimer.unref?.()
  }
  async close(): Promise<void> {
    this.generation++
    clearInterval(this.presenceTimer); this.presenceTimer = undefined
    this.blackboard = undefined
    this.runtime?.detachGroupChat()
    this.runtime?.detachGroupCollaboration()
    this.runtime = undefined
    for (const token of this.credentials) this.engine.authority.revoke(token)
    this.credentials.clear()
    for (const permit of this.permits) this.engine.revokePermit(permit, { cancelQueued: false })
    this.permits.clear()
    this.unsubscribe?.(); this.unsubscribe = undefined
    const adapter = this.adapter; this.adapter = undefined
    // Intake failures remain persisted and visible to drain callers. Closing only detaches this client.
    try { await adapter?.stop() } catch { /* An interrupted attachment/intake is replayed on attach. */ }
  }
  async drain(accountId?: string): Promise<void> { await this.adapter?.drain(accountId) }

  /** Only authenticated IM bindings decide whether the person still belongs to a room. */
  refreshMembership(accountId: string, roomId: string): void {
    if (this.guestRoom(accountId, roomId)) return
    try { this.registerMembership(accountId, roomId) }
    catch (error) {
      const previous = this.service.store.conversations.get(accountId, roomId)
      if (previous?.active) this.service.registerConversation(accountId, { ...previous, active: false })
      throw error
    }
  }
  private guestRoom(id: string, room: string) {
    const binding = this.engine.identity(id).groups[room]
    return binding?.meta && binding.meta.protocol !== 2 && binding.members?.some(m => m.guest && m.human)
      && room !== this.options.getBot(id).groupId
  }
  private registerMembership(accountId: string, roomId: string): void {
    const runtime = this.service, bot = this.options.getBot(accountId), identity = this.engine.identity(accountId), binding = identity.groups[roomId]
    const old = runtime.store.conversations.get(accountId, roomId)
    if (!binding || binding.active === false || !this.engine.store.membership(accountId, roomId)?.active) {
      if (old?.active) runtime.registerConversation(accountId, { ...old, active: false })
      return
    }
    if (identity.account.ownerId !== bot.ownerPhoneId) throw new Error('not_authorized')
    const mine = binding.members?.find(member => member.memberId === binding.memberId), meta = binding.meta
    // Historical private seats predate botId/ownerPhoneId on the relay member.
    // Their persisted account owner, exact seat, host device and room creator still bind identity.
    const legacyPrivate = roomId === bot.groupId && !binding.signedOnly && !this.engine.store.setting(`signed-room:${roomId}`)
    const botMatches = legacyPrivate ? !mine?.botId || mine.botId === accountId : mine?.botId === accountId
    const ownerMatches = legacyPrivate ? !mine?.ownerPhoneId || mine.ownerPhoneId === bot.ownerPhoneId : mine?.ownerPhoneId === bot.ownerPhoneId
    const isExternalRoom = !!meta?.createdBy && meta.createdBy !== bot.ownerPhoneId
    if (!mine || mine.human || !botMatches || mine.machineId !== this.engine.options.cid || !ownerMatches || !meta?.createdBy) throw new Error('新版群身份或主人不匹配')
    if (isExternalRoom && !binding.members?.some(member => member.human && !member.guest && member.phoneId === bot.ownerPhoneId) && !runtime.store.groupGovernance.get(accountId, roomId)) {
      // External group where the bot's owner hasn't signed a room grant yet: emit a pending_join todo card.
      runtime.requestGroupJoin(accountId, roomId, { roomName: binding.groupName, roomOwnerId: meta.createdBy })
    }
    if (roomId === bot.groupId) {
      runtime.registerConversation(accountId, { id: roomId, botId: accountId, ownerPhoneId: bot.ownerPhoneId, kind: 'dm', name: binding.groupName, epoch: meta.membershipEpoch ?? 1, revision: meta.roleRevision ?? 1, active: true, fromSeq: mine.historyFromSeq ?? 0, roles: [], incomplete: this.engine.store.room(roomId)?.incomplete || meta.keyRotationRequired === true })
      return
    }
    if (meta.protocol !== 2) throw new Error('旧协议群不支持数字人群聊，请使用新版 APP 新建群')
    let rolesReady = true
    const roles = (binding.members ?? []).filter(member => !member.human).map(member => {
      let role = '', description = '', publicReady = true
      if (!member.roleCt && !member.roleRevision) {
        let job: { role: string; description: string } | undefined
        if (member.botId && member.machineId === this.engine.options.cid && member.ownerPhoneId === bot.ownerPhoneId) {
          try {
            const local = this.options.getBot(member.botId), seat = this.engine.identity(member.botId).groups[roomId]
            if (local.botId === member.botId && local.ownerPhoneId === bot.ownerPhoneId && seat?.active !== false && seat?.memberId === member.memberId && this.options.active?.(member.botId) !== false) job = this.options.publicRole?.(member.botId)
          } catch { /* A remote or retired person has no local public onboarding fallback. */ }
        }
        return { botId: member.botId ?? '', memberId: member.memberId, machineId: member.machineId ?? '', name: member.name, role: job?.role ?? '', description: job?.description ?? '', publicReady, revision: 0, roleSource: job ? 'onboarding_public' as const : 'group_role' as const }
      }
      try {
        const keys = this.engine.store.setting<{ current?: number; keys: Record<string, string> }>(`keys:${roomId}`)
        const key = keys?.keys[String(member.roleKeyEpoch ?? meta.keyEpoch ?? keys.current ?? 0)]
        if (!key || !member.roleCt) throw new Error('role_unavailable')
        const plain = JSON.parse(new TextDecoder().decode(open(Buffer.from(key, 'base64'), Buffer.from(member.roleCt, 'base64'))))
        if (typeof plain.role !== 'string' || typeof plain.description !== 'string') throw new Error('invalid_role')
        role = plain.role; description = plain.description
      } catch { rolesReady = false; publicReady = false }
      return { botId: member.botId ?? '', memberId: member.memberId, machineId: member.machineId ?? '', name: member.name, role, description, publicReady, revision: member.roleRevision ?? 0 }
    })
    const memberList = binding.members ?? []
    const commanderIds = Array.isArray(meta.commanderIds) ? meta.commanderIds.filter(id => typeof id === 'string') : []
    const memberOwners = Object.fromEntries(memberList.flatMap(member => {
      const ownerId = member.human ? member.phoneId : member.ownerPhoneId
      return ownerId ? [[member.memberId, ownerId]] : []
    }))
    const memberRoles = Object.fromEntries(memberList.map(member => [
      member.memberId,
      member.human && member.phoneId === meta.createdBy
        ? 'owner' as const
        : member.human && member.phoneId && commanderIds.includes(member.phoneId)
          ? 'commander' as const
          : 'member' as const,
    ]))
    runtime.registerConversation(accountId, { id: roomId, botId: accountId, kind: 'group', name: binding.groupName, ownerPhoneId: bot.ownerPhoneId, roomOwnerId: meta.createdBy, ...(commanderIds.length ? { commanderIds } : {}), epoch: meta.membershipEpoch ?? 1, revision: meta.roleRevision ?? 0, active: true, fromSeq: mine.historyFromSeq ?? Number.MAX_SAFE_INTEGER, roles, rolesReady, members: memberList.map(member => ({ memberId: member.memberId, name: member.name, human: member.human === true, ...(!member.human ? { botId: member.botId, machineId: member.machineId } : {}) })), memberOwners, memberRoles, membersObservedAt: Date.now(), recipientIds: memberList.map(member => member.memberId), incomplete: this.engine.store.room(roomId)?.incomplete || meta.keyRotationRequired === true, windows: mine.membershipWindows })
  }

  private async receive(accountId: string, incoming: MessagingMessage): Promise<void> {
    const runtime = this.service, bot = this.options.getBot(accountId), binding = this.engine.identity(accountId).groups[incoming.roomId]
    if (!binding || binding.active === false || !this.engine.store.membership(accountId, incoming.roomId)?.active) return
    const message = normalizeSignedDelivery(runtime.store, accountId, incoming, { memberId: binding.memberId, members: binding.members, minimumSeq: binding.syncSeq ?? 0 })
    const wire = message.transport as GroupStoredMsg | undefined
    if (!wire?.from) return
    const member = binding.members?.find(member => member.memberId === wire.from.memberId)
    if (!member) throw new Error('message_author_membership_missing')
    const delivery: GroupCollaborationDelivery = { roomId: message.roomId, messageRef: message.ref, actor: this.groupActor(member), membershipEpoch: binding.meta?.membershipEpoch ?? 1, createdAt: message.timestamp, messageText: message.text }
    if (message.application) {
      if (message.application.namespace === GROUP_COLLABORATION_NAMESPACE && message.application.version === 1) {
        if (message.roomId === bot.groupId || wire.membershipEpoch !== delivery.membershipEpoch) return
        const payload = message.application.payload
        if (isGroupActivity(payload) || isGroupAnnouncement(payload)) {
          try { this.blackboard?.receive(accountId,payload,delivery) }
          catch(error){
            if(payload.type==='activity'&&error instanceof Error&&error.message==='group_activity_source_invalid')runtime.store.groupBlackboard.defer(accountId,payload,delivery)
            else this.options.onError?.(error)
          }
        }
        else if (payload && typeof payload === 'object' && (payload as {type?:unknown}).type === 'agent_card') {
          const event = payload as Extract<GroupChatPayload,{type:'agent_card'}>, author = this.groupActor(member)
          if (!author.human && !author.guest && event.roomId === message.roomId && event.membershipEpoch === delivery.membershipEpoch && event.card?.botId === author.botId && event.card.memberId === author.memberId && Number.isSafeInteger(event.card.revision) && event.card.revision > 0 && event.card.expiresAt > Date.now()) runtime.store.groupBoards.saveAgent(message.roomId, event.card)
        }
      }
      return
    }
    const attachments = this.runtimeAttachments(accountId, message)
    this.observe(bot, binding, message, wire, member, attachments)
    if (wire.from.memberId === binding.memberId || (member.human && member.guest)) return
    if (message.roomId === bot.groupId && (!member.human || member.phoneId !== bot.ownerPhoneId)) return
    if (incoming.roomId !== bot.groupId && (binding.meta?.keyRotationRequired || binding.meta?.membershipEpoch !== wire.membershipEpoch && wire.membershipEpoch !== undefined)) throw new Error('群成员或群钥版本变化，消息待核对')
    const existing = runtime.store.inboxByMessageRef(accountId, message.roomId, message.ref) ?? runtime.store.inboxBySeq(accountId, message.roomId, wire.seq)
    if (existing) {
      const ref = existing.sourceMessageRef ?? runtime.store.messagingSourceRef(accountId, existing.id) ?? this.engine.store.resolveAlias({ sourceSystem: 'runtime-inbox', accountId, roomId: message.roomId, legacyId: existing.id })
      if (ref !== message.ref) throw new Error('runtime_message_reference_conflict')
      return
    }
    const missing = message.unavailableAttachments as Array<{ name: string }> | undefined
    const text = message.text + (missing?.length ? `\n[附件暂不可用：${missing.map(file => file.name).join('、')}；尚未读取文件内容]` : '')
    const groupAddressing = incoming.roomId !== bot.groupId ? this.resolveGroupAddressing(accountId, incoming) : undefined
    const quotedTaskBinding = groupAddressing?.quote?.authorBotId === accountId && groupAddressing.quote.taskId
      ? { targetTaskId: groupAddressing.quote.taskId, ...(groupAddressing.quote.questionId ? { questionId: groupAddressing.quote.questionId } : {}) }
      : undefined
    runtime.receive(accountId, { groupId: message.roomId, seq: wire.seq, text, attachments, senderId: member.human ? member.phoneId ?? member.memberId : member.botId ?? member.memberId, author: member.human ? 'human' : 'bot', memberId: member.memberId, createdAt: message.timestamp, conversationEpoch: binding.meta?.membershipEpoch, sourceMessageRef: message.ref, mentioned: !!groupAddressing && (groupAddressing.all || groupAddressing.botIds.includes(accountId) || groupAddressing.quote?.authorBotId === accountId), ...(groupAddressing ? {groupAddressing} : {}), ...(quotedTaskBinding ?? {}) })
  }
  private groupActor(member: GroupMember): GroupActor {
    return { memberId: member.memberId, ownerId: member.human ? member.phoneId ?? '' : member.ownerPhoneId ?? '', human: member.human === true, ...(!member.human ? { botId: member.botId, machineId: member.machineId } : {}), ...(member.guest ? { guest: true } : {}) }
  }
  private groupContext(accountId: string, roomId: string): GroupRoomContext | undefined {
    if (!this.enabled(accountId)) return
    const bot = this.options.getBot(accountId), binding = this.engine.identity(accountId).groups[roomId]
    if (roomId === bot.groupId || !binding || binding.active === false || binding.meta?.protocol !== 2 || binding.meta.keyRotationRequired || !this.engine.store.membership(accountId, roomId)?.active) return
    return { roomId, ownerId: binding.meta.createdBy ?? bot.ownerPhoneId, membershipEpoch: binding.meta.membershipEpoch ?? 1, active: true, members: (binding.members ?? []).map(member => this.groupActor(member)) }
  }
  private async sendGroupApplication(accountId: string, roomId: string, payload: GroupChatPayload, opKey: string): Promise<{messageRef:string;createdAt:number}> {
    const generation=this.generation
    const assertCurrent=()=>{const context=this.groupContext(accountId,roomId);if(generation!==this.generation||!context||context.membershipEpoch!==payload.membershipEpoch)throw new Error('group_membership_unavailable');if(payload.type==='activity'&&!this.verifyActivitySource(accountId,payload))throw new Error('group_activity_source_invalid')}
    assertCurrent()
    const { token, ctx } = this.context(accountId)
    const body:SendMessage={roomId,text:'',application:{namespace:GROUP_COLLABORATION_NAMESPACE,version:1,payload},opKey,permitId:`group-chat:${accountId}:${opKey}`}
    try {
      this.engine.grantPermit(body.permitId!,{accountId,roomId,inputDigest:createHash('sha256').update(JSON.stringify(body)).digest('hex'),expiresAt:Date.now()+30_000},assertCurrent)
      this.permits.add(body.permitId!)
      const receipt = await this.engine.send(ctx, body)
      if (receipt.state !== 'accepted') throw new Error(receipt.error ?? 'group_application_pending')
      assertCurrent()
      this.engine.revokePermit(body.permitId!);this.permits.delete(body.permitId!)
      return {messageRef:receipt.messageRef,createdAt:this.engine.store.message(receipt.messageRef)?.timestamp??Date.now()}
    } finally { this.release(token) }
  }
  private messageActor(message:MessagingMessage,context:GroupRoomContext):GroupActor|undefined {
    const transport=message.transport as {from?:{memberId?:string};authorAccountId?:string}|undefined
    return context.members.find(member=>member.memberId===(message.authorMemberId??transport?.from?.memberId??transport?.authorAccountId))
  }
  private currentMessage(accountId:string,roomId:string,messageRef:string):{message:MessagingMessage;actor:GroupActor;context:GroupRoomContext}|undefined {
    const context=this.groupContext(accountId,roomId),message=this.engine.store.visibleMessage(accountId,messageRef)
    if(!context||!message||message.revokedAt||message.roomId!==roomId)return
    const epoch=(message.transport as {membershipEpoch?:number}|undefined)?.membershipEpoch
    const actor=this.messageActor(message,context)
    if((epoch!==undefined&&epoch>context.membershipEpoch)||!actor||(actor.human&&actor.guest))return
    return {message,actor,context}
  }
  private canonicalQuote(accountId:string,message:MessagingMessage):MessagingMessage|undefined {
    const requested=message.replyTo??message.quote?.messageRef??(message.quote?.seq?`${message.roomId}:${message.quote.seq}`:undefined)
    if(!requested)return
    const ref=new RuntimeMessagingHistory(this.engine.store,this.service.store).resolveMessageRef(accountId,message.roomId,requested)
    if(!ref)return
    const quoted=this.currentMessage(accountId,message.roomId,ref)
    if(!quoted||quoted.message.application||quoted.actor.human||!quoted.actor.botId)return
    // A copied display name has no bearing on the verified author's identity.
    return quoted.message
  }
  private resolveGroupAddressing(accountId:string,message:MessagingMessage):RuntimeGroupAddressing {
    const context=this.groupContext(accountId,message.roomId)
    if(!context)return {botIds:[],all:false}
    const binding=this.engine.identity(accountId).groups[message.roomId]
    const mentions=Array.isArray(message.mentions)?message.mentions.filter(id=>typeof id==='string'):[]
    const textMentions=!message.application&&message.text?extractGroupTextMentions(message.text,binding?.members??[]):{memberIds:[],botIds:[],all:false}
    const botIds=[...new Set([
      ...context.members.filter(member=>!member.human&&!member.guest&&member.botId&&mentions.some(id=>id===member.memberId||id===member.botId)).map(member=>member.botId!),
      ...textMentions.botIds.filter(botId=>context.members.some(member=>!member.human&&!member.guest&&member.botId===botId)),
    ])].sort()
    const result:RuntimeGroupAddressing={botIds,all:mentions.includes('*')||mentions.includes('all')||textMentions.all}
    const quoted=this.canonicalQuote(accountId,message),author=quoted&&this.messageActor(quoted,context)
    if(quoted&&author?.botId){
      const transport=quoted.transport as {opKey?:string}|undefined,opKey=quoted.opKey??transport?.opKey
      const reply=opKey?.startsWith('runtime_')?this.service.store.replyRecord(opKey.slice(8)):undefined
      const actual=reply&&reply.botId===author.botId&&reply.groupId===message.roomId&&reply.text===quoted.text?reply:undefined
      const board=this.service.store.groupBlackboard.activities(message.roomId,context.membershipEpoch).find(entry=>entry.botId===author.botId&&(entry.questionMessageRef===quoted.ref||entry.resultMessageRef===quoted.ref))
      result.quote={messageRef:quoted.ref,authorBotId:author.botId,...(actual?.taskId?{taskId:actual.taskId}:board?{taskId:board.taskId}:{}),...(actual?.questionId?{questionId:actual.questionId}:board?.questionMessageRef===quoted.ref&&board.questionId?{questionId:board.questionId}:{})}
    }
    return result
  }
  /** Verify the actual author and source without prescribing the Router's response. */
  verifyGroupObservation(accountId:string,input:RuntimeInbox):boolean {
    try {
      if(!input.sourceMessageRef||input.botId!==accountId)return false
      const source=this.currentMessage(accountId,input.groupId,input.sourceMessageRef)
      if(!source||source.message.application||source.actor.botId===accountId||source.actor.memberId!==input.memberId||source.message.timestamp!==input.createdAt||(input.conversationEpoch!==undefined&&input.conversationEpoch>source.context.membershipEpoch))return false
      const sender=source.actor.human?source.actor.ownerId:source.actor.botId??source.actor.memberId
      return sender===input.senderId&&input.author===(source.actor.human?'human':'bot')
    }catch{return false}
  }
  private verifyActivitySource(accountId:string,event:GroupActivityEvent):boolean {
    const context=this.groupContext(accountId,event.roomId),member=context?.members.find(member=>member.botId===event.entry.botId&&member.memberId===event.entry.memberId&&!member.human&&!member.guest)
    if(!context||context.membershipEpoch!==event.membershipEpoch||!member)return false
    const source=this.currentMessage(accountId,event.roomId,event.entry.sourceMessageRef)
    if(!source||source.message.application)return false
    for(const ref of [event.entry.questionMessageRef,event.entry.resultMessageRef]){
      if(!ref)continue
      const result=this.currentMessage(accountId,event.roomId,ref)
      if(!result||result.message.application||result.actor.human||result.actor.memberId!==member.memberId||result.actor.botId!==member.botId)return false
    }
    return true
  }
  readBlackboard(accountId:string,roomId:string):GroupBlackboardView {
    const context=this.groupContext(accountId,roomId)
    if(!context)return {activities:[],agents:[]}
    const activities=this.service.store.groupBlackboard.activities(roomId,context.membershipEpoch).filter(entry=>{
      const ref=this.service.store.groupBlackboard.activityMessageRef(roomId,context.membershipEpoch,entry),published=ref&&this.currentMessage(accountId,roomId,ref)
      const event:GroupActivityEvent={type:'activity',roomId,membershipEpoch:context.membershipEpoch,entry}
      return !!published&&!published.actor.human&&published.actor.botId===entry.botId&&published.actor.memberId===entry.memberId&&published.message.application?.namespace===GROUP_COLLABORATION_NAMESPACE&&published.message.application.version===1&&groupDigest(published.message.application.payload)===groupDigest(event)&&this.verifyActivitySource(accountId,event)
    })
    const notice=this.service.store.groupBlackboard.announcement(roomId,context.membershipEpoch),source=notice&&this.currentMessage(accountId,roomId,notice.messageRef)
    const payload=source?.message.application?.payload
    const announcement=notice&&source?.actor.human&&source.actor.ownerId===context.ownerId&&source.actor.memberId===notice.authorMemberId&&source.message.application?.namespace===GROUP_COLLABORATION_NAMESPACE&&source.message.application.version===1&&isGroupAnnouncement(payload)&&groupDigest(payload)===groupDigest(Object.fromEntries(Object.entries(notice).filter(([key])=>!['messageRef','authorMemberId','createdAt'].includes(key))))?notice:undefined
    const agents=this.service.store.groupBoards.agentCards(roomId).filter(card=>card.expiresAt>Date.now()&&context.members.some(member=>!member.human&&!member.guest&&member.memberId===card.memberId&&member.botId===card.botId))
    return {activities,announcement,agents}
  }
  private async refreshGroupFacts():Promise<void> {
    const runtime=this.runtime,blackboard=this.blackboard,generation=this.generation
    if(!runtime||!blackboard)return
    for(const account of this.engine.store.accounts()){
      if(generation!==this.generation)return
      if(!this.enabled(account.id))continue
      await blackboard.flush(account.id)
      for(const roomId of Object.keys(this.engine.identity(account.id).groups)){
        const context=this.groupContext(account.id,roomId),card=runtime.groupAgentCard(account.id,roomId)
        if(!context||!card)continue
        const previous=runtime.store.groupBoards.agent(roomId,account.id)
        if(previous?.revision===card.revision)continue
        await this.sendGroupApplication(account.id,roomId,{type:'agent_card',roomId,membershipEpoch:context.membershipEpoch,card},`agent_${groupDigest([roomId,context.membershipEpoch,account.id,card.revision])}`)
        if(generation!==this.generation)return
        runtime.store.groupBoards.saveAgent(roomId,card)
      }
    }
  }
  private runtimeAttachments(accountId: string, message: MessagingMessage): RuntimeAttachment[] | undefined {
    if (!message.attachments?.length) return
    return message.attachments.map(attachment => {
      const file = attachment as unknown as Omit<RuntimeAttachment, 'mirrors'> & { accountId?: string; mirrors?: Array<{ accountId?: string; botId: string; id: string }> }
      return { id: file.id, kind: file.kind, botId: file.accountId ?? file.botId ?? accountId, name: file.name, mime: file.mime, size: file.size, hash: file.hash, ...(file.mirrors ? { mirrors: file.mirrors.map(mirror => ({ botId: mirror.accountId ?? mirror.botId, id: mirror.id })) } : {}) }
    })
  }
  private observe(bot: RuntimeBot, binding: MessagingRoomBinding, message: MessagingMessage, wire: GroupStoredMsg, member: GroupMember, attachments?: RuntimeAttachment[]): void {
    if (message.roomId === bot.groupId || !binding.meta || wire.membershipEpoch !== binding.meta.membershipEpoch) return
    const source = member.botId === bot.botId && wire.opKey?.startsWith('runtime_') ? this.service.store.replyRecord(wire.opKey.slice(8)) : undefined
    const work = source?.taskId && source.botId === bot.botId && source.groupId === message.roomId && source.text === message.text ? source : undefined
    this.service.observeConversationMessage(bot.botId, { id: `${message.roomId}:${wire.seq}`, botId: bot.botId, conversationId: message.roomId, epoch: wire.membershipEpoch!, seq: wire.seq, senderId: member.phoneId ?? member.botId ?? member.memberId, author: member.human ? 'human' : 'bot', text: message.text, createdAt: message.timestamp, activity: member.human ? 'human' : work ? 'work' : 'autonomous', ...(work ? { workKey: work.taskId, sourceReplyId: work.id } : {}), attachmentIds: attachments?.map(file => file.id), attachments: attachments?.filter(file => file.botId === member.botId) })
  }
  private async revokeInput(accountId: string, message: MessagingMessage): Promise<void> {
    this.service.store.groupBlackboard.revoke(message.roomId,message.ref)
    const seq = isVerifiedSignedMessage(message) ? this.service.store.existingRuntimeSequence(accountId, message.roomId, message.ref) : message.seq
    if (seq !== undefined) this.service.revokeMessage(accountId, message.roomId, seq, message.revokedAt ?? Date.now())
    await this.service.revokeGroupSource(accountId, message.roomId, message.ref)
  }
  async executeTool(accountId: string, outputRoomId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.enabled(accountId)) throw new Error('not_authorized')
    const generation = this.generation
    for (const roomId of Object.keys(this.engine.identity(accountId).groups)) this.refreshMembership(accountId, roomId)
    return new RuntimeMessagingOperations({ engine: this.engine, runtime: this.service.store, getBot: id => this.options.getBot(id), enabled: id => generation === this.generation && this.enabled(id), credentials: this.credentials, refreshMembership: (id, roomId) => this.refreshMembership(id, roomId) }).execute(accountId, outputRoomId, tool, args)
  }
  async history(accountId: string, roomId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.enabled(accountId)) throw new Error('not_authorized')
    this.refreshMembership(accountId, roomId)
    const bot = this.options.getBot(accountId), conversation = this.service.store.conversations.require(accountId, bot.ownerPhoneId, roomId)
    return new RuntimeMessagingHistory(this.engine.store, this.service.store).execute(accountId, roomId, tool, args, { ownerId: bot.ownerPhoneId, audience: this.service.store.conversations.audience(accountId, bot.ownerPhoneId, roomId), epoch: conversation.epoch })
  }
  private context(accountId: string): { ctx: AccountContext; token: string } {
    if (!this.enabled(accountId)) throw new Error('not_authorized')
    const token = this.engine.authority.issue({ accountIds: [accountId], actions, executorId: accountId })
    this.credentials.add(token)
    return { token, ctx: this.engine.authority.resolve(token, accountId, 'read') }
  }
  private async ackCoverage(accountId: string, roomId: string, coverageToken: string, messageRefs: string[], reason: 'context_read' | 'backlog_archive'): Promise<void> {
    const { token, ctx } = this.context(accountId)
    try { await this.engine.ack(ctx, { roomId, coverageToken, messageRefs, reason }) } finally { this.release(token) }
  }
  async ackModelContext(accountId: string, roomId: string, seqs: number[]): Promise<void> {
    const remaining = new Set(seqs), pages = [], sourceRefs = new Map<string, number>()
    for (const seq of seqs) { const input = this.service.store.inboxBySeq(accountId, roomId, seq); if (input?.sourceMessageRef) sourceRefs.set(input.sourceMessageRef, seq) }
    let cursor: string | undefined
    do {
      const page = this.engine.store.read(accountId, roomId, { limit: 200, cursor })
      const refs = page.items.filter(message => sourceRefs.has(message.ref) || !isVerifiedSignedMessage(message) && message.seq !== undefined && remaining.has(message.seq) && !sourceRefs.has(message.ref)).flatMap(message => {
        const seq = sourceRefs.get(message.ref) ?? message.seq!
        const input = this.service.store.inboxBySeq(accountId, roomId, seq)
        if (input?.sourceMessageRef && input.sourceMessageRef !== message.ref) return []
        remaining.delete(seq); return [message.ref]
      })
      if (refs.length) pages.push({ coverageToken: page.coverageToken, refs })
      cursor = page.cursor
    } while (cursor && remaining.size)
    if (remaining.size) throw new Error('context_history_unavailable')
    for (const page of pages) await this.ackCoverage(accountId, roomId, page.coverageToken, page.refs, 'context_read')
  }
  async sendReply(reply: RuntimeReply): Promise<void> {
    const runtime = this.service, bot = this.options.getBot(reply.botId), roomId = reply.groupId
    const generation = this.generation
    const assertCurrent = () => {
      const current = this.options.getBot(reply.botId), binding = this.engine.identity(reply.botId).groups[roomId]
      if (generation !== this.generation || !this.enabled(reply.botId) || current.policyRevision !== reply.policyRevision || !binding || binding.active === false || !this.engine.store.membership(reply.botId, roomId)?.active) throw new Error('回复的权限或接收者已改变')
      this.refreshMembership(reply.botId, roomId)
      if (roomId !== bot.groupId && (binding.meta?.protocol !== 2 || binding.meta.keyRotationRequired)) throw new Error('目标群的成员或群钥已改变')
      const roomOwnerId = binding.meta?.createdBy ?? bot.ownerPhoneId
      const hasOwnerOrRoomOwner = binding.members?.some(member => member.human && !member.guest && (member.phoneId === bot.ownerPhoneId || member.phoneId === roomOwnerId))
      if (runtime.store.settings(bot.botId).communicationMode === 'scoped' && !hasOwnerOrRoomOwner) throw new Error('owner 已不在聊天中')
      if (!runtime.maySend(reply)) throw new Error('回复已因任务状态变化失效')
    }
    const { ctx, token } = this.context(bot.botId)
    try {
      await this.engine.sync(ctx, roomId); assertCurrent()
      const attachments = runtime.replyAttachments(reply).map((attachment, index) => {
        const chunks: Buffer[] = []
        for (let offset = 0; offset < attachment.size;) {
          assertCurrent()
          const part = runtime.readAttachment(bot.botId, bot.ownerPhoneId, attachment, offset, Math.min(262144, attachment.size - offset), roomId, reply.sharingFragmentId)
          if (!part.bytes) throw new Error('attachment_incomplete')
          chunks.push(Buffer.from(part.data, 'base64')); offset += part.bytes
        }
        const bytes = Buffer.concat(chunks)
        if (bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== attachment.hash) throw new Error('attachment_changed')
        return this.options.host.encryptAttachment(bot.botId, roomId, bytes, attachment.name, attachment.mime, `runtime_${reply.id}:${index}`)
      })
      // Only a host-recorded Worker result gains an automatic input quote.
      // Router chat/acknowledgments and other Worker notices keep their own semantics.
      const worker = reply.sourceReplyId ? runtime.store.replyRecord(reply.sourceReplyId) : undefined
      const resultInputId = worker?.author === 'worker' && worker.purpose === 'result'
        && worker.botId === bot.botId && worker.groupId === roomId ? worker.inputId : undefined
      const input = resultInputId ? runtime.store.inbox(resultInputId) : undefined
      const sourceRef = input?.botId === bot.botId && input.groupId === roomId
        ? input.sourceMessageRef ?? runtime.store.messagingSourceRef(bot.botId, input.id) : undefined
      const source = sourceRef ? this.engine.store.visibleMessage(bot.botId, sourceRef) : undefined
      const clean = (text: string, limit: number) => text.replace(/\0/g, '').slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
      const quoted = source?.roomId === roomId && !source.revokedAt && !source.application ? source : undefined
      const snapshot = quoted ? { author: clean(quoted.authorName || input!.memberId || quoted.authorAccountId, 100).trim() || '成员',
        text: clean(quoted.text.trim() || (quoted.attachments?.[0] ? `[附件] ${quoted.attachments[0].name}` : '[消息]'), 1000).trim() || '[消息]', messageRef: quoted.ref } : undefined
      // A durable operation keeps its original request digest across upgrades and retries.
      const opKey = `runtime_${reply.id}`
      const previous = this.engine.store.getOutbox(`out_${createHash('sha256').update(JSON.stringify([bot.botId, roomId, opKey])).digest('hex')}`)
      const quote = previous ? previous.message.quote : snapshot
      const body: SendMessage = { roomId, text: reply.text, format: reply.format ?? 'plain', ...(quote ? { replyTo: quote.messageRef, quote } : {}), ...(attachments.length ? { attachments } : {}), opKey: `runtime_${reply.id}`, permitId: `runtime_${reply.id}` }
      this.engine.grantPermit(body.permitId!, { accountId: bot.botId, roomId, inputDigest: createHash('sha256').update(JSON.stringify(body)).digest('hex'), expiresAt: Date.now() + 30_000 }, assertCurrent)
      this.permits.add(body.permitId!)
      const receipt = await this.engine.send(ctx, body)
      if (receipt.state !== 'accepted') throw new Error(receipt.error ?? '回复等待投递确认')
      this.engine.revokePermit(body.permitId!)
      this.permits.delete(body.permitId!)
      const message = this.engine.store.message(receipt.messageRef)
      if (message) this.engine.store.transaction(() => {
        this.engine.store.addAlias({ sourceSystem: 'runtime-reply', accountId: bot.botId, roomId, legacyId: body.opKey }, receipt.messageRef)
        this.engine.store.addAlias({ sourceSystem: 'runtime-reply-id', accountId: bot.botId, roomId, legacyId: reply.id }, receipt.messageRef)
      })
      runtime.store.transaction(() => {
        runtime.store.saveMessagingSourceRef(bot.botId, reply.id, receipt.messageRef)
        runtime.store.saveMessagingSourceRef(bot.botId, body.opKey, receipt.messageRef)
        if (isVerifiedSignedMessage(message)) runtime.store.runtimeSequenceForMessage(bot.botId, roomId, receipt.messageRef, this.engine.identity(bot.botId).groups[roomId]?.syncSeq ?? 0)
      })
    } finally { this.release(token) }
  }
  async revokeMessage(accountId: string, roomId: string, seq: number): Promise<void> {
    const ref = new RuntimeMessagingHistory(this.engine.store, this.service.store).resolveMessageRef(accountId, roomId, `${roomId}:${seq}`)
    const message = ref && this.engine.store.visibleMessage(accountId, ref)
    if (!message || message.roomId !== roomId || message.authorAccountId !== accountId) throw new Error('群消息撤回目标不可用')
    const { ctx, token } = this.context(accountId)
    try { await this.engine.revoke(ctx, { roomId, messageRef: message.ref, opKey: `runtime-revoke_${createHash('sha256').update(JSON.stringify([accountId, roomId, message.ref])).digest('hex')}` }) }
    finally { this.release(token) }
  }
  private release(token: string): void { this.engine.authority.revoke(token); this.credentials.delete(token) }
}
