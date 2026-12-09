import { createHash } from 'node:crypto'
import type { MessagingAttachment, MessagingMessage } from '../../shared/messaging'
import type { GroupArtifactRef, GroupCollaborationCard, GroupRoomContext, GroupWorkItem, GroupWorkResult } from '../../shared/group-collaboration'
import type { MessengerEngine } from '../messaging/engine'
import { isBlindAttachment } from '../messaging/attachment-transport'

export const GROUP_ASSET_NAMESPACE = 'ce.group.collaboration.assets'
export interface ResolvedGroupArtifact { bytes: Uint8Array; name: string; mime: string; hash: string; size: number; messageRef: string }
interface Options {
  engine: MessengerEngine
  context(botId: string, roomId: string): GroupRoomContext | undefined
  assertCurrent(botId: string, card: GroupCollaborationCard, item: GroupWorkItem, mode: 'publish' | 'read'): void
  readLocal(botId: string, roomId: string, ref: GroupArtifactRef): Uint8Array | Promise<Uint8Array>
  encrypt(botId: string, roomId: string, bytes: Uint8Array, name: string, mime: string, opKey: string): MessagingAttachment
  prepare(botId: string, roomId: string, message: MessagingMessage): Promise<MessagingMessage>
  readReceived(botId: string, roomId: string, attachment: MessagingAttachment): Uint8Array | Promise<Uint8Array>
}
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const identity = (ref: GroupArtifactRef) => JSON.stringify([ref.id, ref.accountId, ref.name, ref.mime, ref.hash, ref.size])
const valid = (ref: GroupArtifactRef) => ref && typeof ref.id === 'string' && ref.id.length > 0 && ref.id.length <= 200 && typeof ref.accountId === 'string' && typeof ref.name === 'string' && ref.name.length <= 500 && typeof ref.mime === 'string' && ref.mime.length <= 200 && /^[a-f0-9]{64}$/.test(ref.hash) && Number.isSafeInteger(ref.size) && ref.size >= 0 && ref.size <= 10 * 1024 * 1024

/** Public, accepted task files use the same encrypted IM blob path as ordinary attachments. */
export class GroupCollaborationAssets {
  constructor(private readonly options: Options) {}
  private assert(botId: string, card: GroupCollaborationCard, item: GroupWorkItem, mode: 'publish' | 'read') {
    this.options.assertCurrent(botId, card, item, mode)
    const room = this.options.context(botId, card.roomId)
    if (!room?.active || room.ownerId !== card.ownerId || room.membershipEpoch !== card.membershipEpoch || !room.members.some(member => member.botId === botId && member.ownerId === card.ownerId && !member.human && !member.guest)) throw new Error('group_asset_scope_changed')
    if (mode === 'publish' && botId !== item.assigneeBotId) throw new Error('group_asset_author_mismatch')
    return room
  }
  async publish(botId: string, card: GroupCollaborationCard, item: GroupWorkItem, result: GroupWorkResult): Promise<GroupWorkResult> {
    this.assert(botId, card, item, 'publish')
    if (result.accepted !== true || result.artifacts.length > 4 || result.artifacts.some(ref => !valid(ref) || ref.accountId !== botId)) throw new Error('group_asset_result_invalid')
    if (!result.artifacts.length) return result
    const token = this.options.engine.authority.issue({ accountIds: [botId], actions: ['send', 'read'] })
    try {
      const ctx = this.options.engine.authority.resolve(token, botId, 'read'), artifacts: GroupArtifactRef[] = []
      for (const ref of result.artifacts) {
        const bytes = await this.options.readLocal(botId, card.roomId, ref)
        if (bytes.length !== ref.size || digest(bytes) !== ref.hash) throw new Error('group_asset_changed')
        this.assert(botId, card, item, 'publish')
        const { messageRef: _oldMessageRef, ...artifact } = ref
        const payload = { roomId: card.roomId, cardId: card.id, itemId: item.id, goalEpoch: card.goalEpoch, claimEpoch: item.claimEpoch, membershipEpoch: card.membershipEpoch, artifact }
        const opKey = `group_asset_${digest(new TextEncoder().encode(JSON.stringify(payload)))}`
        const encrypted = this.options.encrypt(botId, card.roomId, bytes, ref.name, ref.mime, opKey)
        const body = { roomId: card.roomId, text: '', application: { namespace: GROUP_ASSET_NAMESPACE, version: 1, payload }, attachments: [encrypted], opKey, permitId: opKey }
        this.options.engine.grantPermit?.(opKey, { accountId: botId, roomId: card.roomId, inputDigest: digest(new TextEncoder().encode(JSON.stringify(body))), expiresAt: Date.now() + 30_000 }, () => { this.assert(botId, card, item, 'publish') })
        try {
          const receipt = await this.options.engine.send(ctx, body)
          if (receipt.state !== 'accepted') throw new Error(receipt.error ?? 'group_asset_pending')
          this.assert(botId, card, item, 'publish')
          artifacts.push({ ...artifact, messageRef: receipt.messageRef })
        } finally { this.options.engine.revokePermit?.(opKey) }
      }
      return { ...result, artifacts }
    } finally { this.options.engine.authority.revoke(token) }
  }
  async resolve(botId: string, card: GroupCollaborationCard, item: GroupWorkItem, ref: GroupArtifactRef): Promise<ResolvedGroupArtifact> {
    this.assert(botId, card, item, 'read')
    if (!valid(ref) || !ref.messageRef || ref.accountId !== item.assigneeBotId || !item.result?.accepted || !item.result.artifacts.some(artifact => identity(artifact) === identity(ref) && artifact.messageRef === ref.messageRef)) throw new Error('group_asset_reference_invalid')
    const token = this.options.engine.authority.issue({ accountIds: [botId], actions: ['read'] })
    try {
      const ctx = this.options.engine.authority.resolve(token, botId, 'read')
      await this.options.engine.sync(ctx, card.roomId)
      const room = this.assert(botId, card, item, 'read'), message = this.options.engine.store.visibleMessage(botId, ref.messageRef)
      const sender = room.members.find(member => member.botId === item.assigneeBotId && member.ownerId === card.ownerId && !member.human && !member.guest)
      const application = message?.application, payload = application?.payload as Record<string, unknown> | undefined
      const epoch = message?.membershipEpoch ?? (message?.transport as { membershipEpoch?: number } | undefined)?.membershipEpoch
      if (!message || message.revokedAt || message.roomId !== card.roomId || message.authorMemberId !== sender?.memberId || epoch !== card.membershipEpoch || application?.namespace !== GROUP_ASSET_NAMESPACE || application.version !== 1 || !payload || payload.roomId !== card.roomId || payload.cardId !== card.id || payload.itemId !== item.id || payload.goalEpoch !== card.goalEpoch || payload.claimEpoch !== item.claimEpoch || payload.membershipEpoch !== card.membershipEpoch || !payload.artifact || identity(payload.artifact as GroupArtifactRef) !== identity(ref) || message.attachments?.length !== 1) throw new Error('group_asset_source_invalid')
      const prepared = await this.options.prepare(botId, card.roomId, message)
      const attachment = prepared.attachments?.[0]
      if (!attachment || isBlindAttachment(attachment) || prepared.unavailableAttachments || prepared.attachments?.length !== 1 || attachment.hash !== ref.hash || attachment.size !== ref.size || attachment.name !== ref.name || attachment.mime !== ref.mime) throw new Error('group_asset_unavailable')
      const bytes = await this.options.readReceived(botId, card.roomId, attachment)
      this.assert(botId, card, item, 'read')
      if (this.options.engine.store.visibleMessage(botId, ref.messageRef)?.revokedAt || bytes.length !== ref.size || digest(bytes) !== ref.hash) throw new Error('group_asset_changed')
      return { bytes, name: ref.name, mime: ref.mime, hash: ref.hash, size: ref.size, messageRef: ref.messageRef }
    } finally { this.options.engine.authority.revoke(token) }
  }
}
