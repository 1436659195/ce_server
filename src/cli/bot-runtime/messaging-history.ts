import { createHash, randomBytes } from 'node:crypto'
import type { MessagingMessage } from '../../shared/messaging'
import type { MessengerStore } from '../messaging/store'
import type { BotRuntimeStore } from './store'
import type { GroupMember } from '../../shared/group'
interface Scope { ownerId: string; audience: string; epoch: number }
interface Snapshot { accountId: string; roomId: string; digest: string; refs: string[]; expiresAt: number }
/** The digest is written only after Messenger verifies the signed event's committed proof. */
export function isVerifiedSignedMessage(message: MessagingMessage | undefined): boolean {
  const event = message?.transport as { version?: number; eventId?: string; roomId?: string } | undefined
  return !!message?.signedEventDigest && event?.version === 1 && event.eventId === message.ref && event.roomId === message.roomId
}
/** IM is the history source; Runtime still decides whether a source can be disclosed. */
export class RuntimeMessagingHistory {
  constructor(private readonly im: MessengerStore, private readonly runtime: BotRuntimeStore) {}
  resolveMessageRef(accountId: string, roomId: string, requested: string): string | undefined {
    const suffix = requested.startsWith(`${roomId}:`) ? requested.slice(roomId.length + 1) : ''
    if (/^[1-9]\d*$/.test(suffix)) {
      const seq = Number(suffix)
      if (!Number.isSafeInteger(seq)) return
      const relayRef = this.im.resolveAlias({ sourceSystem: 'relay', accountId, roomId, legacyId: requested })
      const relay = relayRef ? this.im.visibleMessage(accountId, relayRef) : this.im.visibleMessage(accountId, requested)
      const provenRelay = relay?.roomId === roomId && relay.seq === seq && !isVerifiedSignedMessage(relay) ? relay.ref : undefined
      const localRef = this.runtime.runtimeMessageRefForSequence(accountId, roomId, seq)
      const signed = localRef ? this.im.visibleMessage(accountId, localRef) : undefined
      const provenSigned = signed?.roomId === roomId && isVerifiedSignedMessage(signed) ? signed.ref : undefined
      if (provenRelay && provenSigned && provenRelay !== provenSigned) throw new Error('ambiguous_message_reference: use messageRef')
      return provenRelay ?? provenSigned
    }
    return this.runtime.messagingSourceRef(accountId, requested) ?? this.im.resolveAlias({ sourceSystem: 'runtime-inbox', accountId, roomId, legacyId: requested }) ?? this.im.resolveAlias({ sourceSystem: 'runtime-reply-id', accountId, roomId, legacyId: requested }) ?? requested
  }
  sourceId(accountId: string, message: MessagingMessage, scope: Scope): string | undefined {
    const account = this.im.account(accountId)
    if (message.application || !account || account.disabled || account.ownerId !== scope.ownerId || !this.im.membership(accountId, message.roomId)?.active || message.revokedAt) return
    return this.source(accountId, message, scope)
  }
  private source(accountId: string, message: MessagingMessage, scope: Scope): string | undefined {
    if (this.runtime.settings(accountId).communicationMode !== 'scoped') scope = { ...scope, audience: 'owner' }
    const candidate = message.seq === undefined ? undefined : this.runtime.inboxBySeq(accountId, message.roomId, message.seq)
    const candidateRef = candidate && (candidate.sourceMessageRef ?? this.runtime.messagingSourceRef(accountId, candidate.id) ?? this.im.resolveAlias({ sourceSystem: 'runtime-inbox', accountId, roomId: message.roomId, legacyId: candidate.id }))
    const relayRef = message.seq === undefined ? undefined : this.im.resolveAlias({ sourceSystem: 'relay', accountId, roomId: message.roomId, legacyId: `${message.roomId}:${message.seq}` })
    const input = this.runtime.inboxByMessageRef(accountId, message.roomId, message.ref) ?? (candidate && (candidateRef === message.ref || !candidateRef && relayRef === message.ref) ? candidate : undefined)
    const replyId = message.opKey?.startsWith('runtime_') ? message.opKey.slice(8) : undefined
    // Legacy refs without an opKey are themselves room:seq; keep their source
    // policies separate from numeric aliases left by the old migration.
    const nativeNumericRef = message.seq !== undefined && message.ref === `${message.roomId}:${message.seq}`
    const id = input?.id ?? replyId ?? (nativeNumericRef ? `im-message:${Buffer.from(message.ref).toString('base64url')}` : message.ref)
    const conversations = this.runtime.conversations
    const signed = isVerifiedSignedMessage(message)
    const seq = signed ? this.runtime.existingRuntimeSequence(accountId, message.roomId, message.ref) : message.seq
    const numericId = seq === undefined ? undefined : `${message.roomId}:${seq}`
    const numericRef = numericId ? this.runtime.messagingSourceRef(accountId, numericId) : undefined
    const record = numericId ? conversations.messageRecord(accountId, numericId) : undefined
    const recordMatches = record?.conversationId === message.roomId && (record.sourceReplyId ? record.sourceReplyId === replyId : record.senderId === message.authorAccountId || record.senderId === message.authorMemberId)
    const localRef = seq === undefined ? undefined : this.runtime.runtimeMessageRefForSequence(accountId, message.roomId, seq)
    const localMessage = localRef ? this.im.visibleMessage(accountId, localRef) : undefined
    const otherRelay = numericId ? this.im.resolveAlias({ sourceSystem: 'relay', accountId, roomId: message.roomId, legacyId: numericId }) : undefined
    const ambiguous = isVerifiedSignedMessage(localMessage) && otherRelay && localRef !== otherRelay
    const proven = signed ? localRef === message.ref : relayRef === message.ref
    const stablePolicy = conversations.policy(accountId, id)
    if (!stablePolicy && recordMatches && ambiguous) return
    const old = stablePolicy ?? (numericId && proven && !ambiguous && (recordMatches || !numericRef || numericRef === message.ref) ? conversations.policy(accountId, numericId) : undefined)
    if (old) {
      if (!conversations.canUse(accountId, old.id, scope.audience)) return
      if (!conversations.policy(accountId, id)) conversations.derive(accountId, id, [{ id: old.id, version: old.version }])
    } else {
      const wire = message.transport as { membershipEpoch?: number } | undefined
      if (scope.audience !== 'owner' && wire?.membershipEpoch !== scope.epoch) return
      const original = conversations.get(accountId, message.roomId)
      const group = original?.active && original.ownerPhoneId === scope.ownerId && original.kind === 'group' && wire?.membershipEpoch === original.epoch ? original : undefined
      const audience = group ? conversations.audience(accountId, scope.ownerId, group.id) : scope.audience
      conversations.source({ id, botId: accountId, version: 1, valid: true, dependencies: [], audiences: audience === 'owner' ? ['owner'] : ['owner', audience], ...(audience !== 'owner' ? { conversationId: message.roomId, epoch: group?.epoch ?? scope.epoch } : {}) })
    }
    if (id !== message.ref) this.runtime.saveMessagingSourceRef(accountId, id, message.ref)
    return id
  }
  async execute(accountId: string, roomId: string, tool: string, args: Record<string, unknown>, scope: Scope): Promise<unknown> {
    const account = this.im.account(accountId), membership = this.im.membership(accountId, roomId)
    if (!account || account.disabled || account.ownerId !== scope.ownerId) throw new Error('not_authorized')
    if (!membership?.active) throw new Error('not_member')
    const author = (message: MessagingMessage) => {
      const transport=message.transport as {authorAccountId?:string;from?:{memberId?:string;human?:boolean;phoneId?:string}}|undefined
      if(isVerifiedSignedMessage(message)){
        const memberId=transport?.authorAccountId,binding=this.im.setting<Record<string,{memberId:string;members?:GroupMember[]}>>(`bindings:${accountId}`)?.[message.roomId]
        const member=binding?.members?.find(member=>member.memberId===memberId)
        if(!memberId||message.authorMemberId&&message.authorMemberId!==memberId)return 'unknown'
        if(memberId===binding?.memberId)return 'router'
        if(member?.human)return member.phoneId===scope.ownerId?'owner':'human'
        if(member&&(!member.human||member.botId))return 'bot'
        // An authenticated intake preserves historical authorship after a member leaves.
        const input=this.runtime.inboxByMessageRef(accountId,message.roomId,message.ref)
        if(input?.memberId===memberId&&input.senderId===message.authorAccountId){
          if(input.author==='human')return input.senderId===scope.ownerId?'owner':'human'
          if(input.author==='bot')return 'bot'
        }
        return 'unknown'
      }
      if (message.authorAccountId === accountId) return 'router'
      const from = transport?.from
      if (message.authorAccountId === scope.ownerId || from?.phoneId === scope.ownerId) return 'owner'
      return from?.human ? 'human' : 'bot'
    }
    const authorInfo=(message:MessagingMessage)=>({author:author(message),authorAccountId:message.authorAccountId,authorMemberId:isVerifiedSignedMessage(message)?(message.transport as {authorAccountId?:string}).authorAccountId:message.authorMemberId??(message.transport as {from?:{memberId?:string}}|undefined)?.from?.memberId,authorName:message.authorName})
    const maxChars = Math.max(512, Math.min(16000, Number(args.maxChars ?? 3600)))
    const visible = (message: MessagingMessage | undefined) => message && !message.application && message.roomId === roomId && !message.revokedAt && this.source(accountId, message, scope)
    if (tool === 'chat_read') {
      const requested = String(args.messageId ?? ''), ref = this.resolveMessageRef(accountId, roomId, requested)
      const message = ref ? this.im.visibleMessage(accountId, ref) : undefined, id = visible(message)
      if (!id || !message) return { error: '消息不存在、已撤回或来源已失效' }
      const offset = Number(args.offset ?? 0), length = Math.min(2400, Number(args.length ?? 1600), maxChars - 400)
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > message.text.length || !Number.isSafeInteger(length) || length < 1) throw new Error('invalid_range')
      const text = this.slice(message.text, offset, length)
      return { id, messageRef: message.ref, ...authorInfo(message), text, offset, nextOffset: offset + text.length, hasMore: offset + text.length < message.text.length, textLength: message.text.length }
    }
    if (tool !== 'chat_recent' && tool !== 'chat_search') throw new Error('unsupported_history_operation')
    const time = (value: unknown): number | undefined => { if (value === undefined) return; const at = typeof value === 'string' ? Date.parse(value) : Number(value); if (!Number.isFinite(at)) throw new Error('invalid_time'); return at }
    const from = time(args.from), to = time(args.to), query = String(args.query ?? '').toLocaleLowerCase(), order = args.order ?? 'desc'
    if (order !== 'asc' && order !== 'desc' || from !== undefined && to !== undefined && from > to || args.author !== undefined && !['owner', 'router'].includes(String(args.author))) throw new Error('invalid_history_filter')
    const limit = Math.min(20, Number(args.limit ?? 5))
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('invalid_limit')
    const digest = createHash('sha256').update(JSON.stringify([accountId, roomId, from, to, query, order, args.author, scope.audience, scope.epoch])).digest('hex')
    let refs: string[], offset = 0, snapshotId: string
    if (args.cursor !== undefined) {
      const cursor = /^([a-f0-9]{48}):(\d+)$/.exec(String(args.cursor))
      if (!cursor) throw new Error('invalid_cursor')
      snapshotId = cursor[1]; offset = Number(cursor[2])
      const snapshot = this.im.setting<Snapshot>(`runtime-history:${snapshotId}`)
      if (!snapshot || snapshot.expiresAt <= Date.now() || snapshot.accountId !== accountId || snapshot.roomId !== roomId || snapshot.digest !== digest || offset > snapshot.refs.length) throw new Error('invalid_cursor')
      refs = snapshot.refs
    } else {
      const messages: MessagingMessage[] = []; let cursor: string | undefined
      do { const page = this.im.read(accountId, roomId, { limit: 200, cursor }); messages.push(...page.items); cursor = page.cursor } while (cursor)
      const filtered = messages.filter(message => !message.application && !message.revokedAt && (from === undefined || message.timestamp >= from) && (to === undefined || message.timestamp <= to) && (!args.author || author(message) === args.author) && (!query || message.text.toLocaleLowerCase().includes(query) || message.attachments?.some(file => file.name.toLocaleLowerCase().includes(query))))
      filtered.sort((a,b) => a.timestamp-b.timestamp || a.ref.localeCompare(b.ref)); if (order === 'desc') filtered.reverse()
      refs = filtered.map(message => message.ref); snapshotId = randomBytes(24).toString('hex')
      this.im.saveSetting(`runtime-history:${snapshotId}`, { accountId, roomId, digest, refs, expiresAt: Date.now() + 3600_000 } satisfies Snapshot)
    }
    const messages: unknown[] = []
    while (offset < refs.length && messages.length < limit) {
      const message = this.im.visibleMessage(accountId, refs[offset]), id = visible(message)
      if (!message || !id) { offset++; continue }
      const text = this.slice(message.text, 0, Math.min(1600, Math.max(64, maxChars - JSON.stringify(messages).length - 700)))
      const entry = { id, messageRef: message.ref, ...authorInfo(message), createdAt: message.timestamp, text, textLength: message.text.length, truncated: text.length < message.text.length, nextOffset: text.length, attachmentCount: message.attachments?.length ?? 0 }
      if (messages.length && JSON.stringify([...messages, entry]).length > maxChars - 200) break
      messages.push(entry); offset++
    }
    const room = this.im.room(roomId)
    return { messages, hasMore: offset < refs.length, ...(offset < refs.length ? { nextCursor: `${snapshotId}:${offset}` } : {}), incomplete: room?.incomplete ?? false, gaps: room?.gaps }
  }
  private slice(text: string, offset: number, length: number): string { let end = Math.min(text.length, offset + length); if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '')) end--; return text.slice(offset, end) }
}
