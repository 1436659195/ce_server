import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import type { SourcePolicy } from './conversations'

export interface SharingAttachment { id: string; name: string; mime: string; size: number; hash: string }
export interface SharingSource {
  ownerPhoneId: string
  version: number
  valid: boolean
  text: string
  attachments?: SharingAttachment[]
}
export interface SharingTarget { ownerPhoneId: string; epoch: number; active: boolean; recipientIds: string[] }
export type SharingPolicy = SourcePolicy & { invalidationRefs: Array<{ botId: string; id: string; version: number }> }
export interface SharingBindings {
  /** Source validity includes the host's current read permission, not just a cached message body. */
  source(botId: string, sourceId: string): SharingSource | undefined
  target(botId: string, conversationId: string): SharingTarget | undefined
  /** Runs in the same SQLite transaction, including invalidation and owner revocation. */
  publishPolicy(policy: SharingPolicy): void
  now?(): number
}
export interface SharingRequest {
  botId: string; id: string; sourceId: string; sourceVersion: number
  offset: number; length: number; attachmentIds?: string[]
  targetId: string; targetEpoch: number; recipientIds: string[]
}
export interface SharingProposal extends SharingRequest {
  ownerPhoneId: string; fragmentId: string; sourceDigest: string; requestDigest: string
  text: string; attachments: SharingAttachment[]
  state: 'pending' | 'approved' | 'rejected' | 'revoked' | 'invalidated'
  revision: number; approvalRevision?: number; createdAt: number; updatedAt: number
}
export interface SharedFragment {
  id: string; version: number; text: string; attachments: SharingAttachment[]
  targetId: string; targetEpoch: number
}
export interface SharingAudience { conversationId: string; epoch: number; recipientIds: string[] }
export interface SharingControl { botId: string; id: string; actorPhoneId: string; expectedRevision: number; action: 'approve' | 'reject' | 'revoke' }
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const validId = (id: string) => typeof id === 'string' && !!id && id.length <= 200 && !/[\r\n\0]/u.test(id)
function recipients(ids: string[]): string[] {
  if (!Array.isArray(ids) || !ids.length || ids.length > 64 || ids.some(id => !validId(id)) || new Set(ids).size !== ids.length) throw new Error('分享接收对象无效')
  return [...ids].sort()
}
const equalRecipients = (a: string[], b: string[]) => JSON.stringify(recipients(a)) === JSON.stringify(recipients(b))
const sourceDigest = (source: SharingSource) => digest([source.ownerPhoneId, source.version, source.text, source.attachments ?? []])

/** Explicit owner-approved disclosure of a fixed fragment, never permission to browse its private source. */
export class SharingStore {
  constructor(private readonly db: Database, private readonly bindings: SharingBindings) {
    db.exec('CREATE TABLE IF NOT EXISTS sharing_proposals(id TEXT NOT NULL,bot_id TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)),PRIMARY KEY(bot_id,id))')
  }
  private now(): number { return this.bindings.now?.() ?? Date.now() }
  private save(proposal: SharingProposal): SharingProposal {
    this.db.query('INSERT INTO sharing_proposals VALUES(?,?,?) ON CONFLICT(bot_id,id) DO UPDATE SET body=excluded.body').run(proposal.id, proposal.botId, JSON.stringify(proposal))
    return proposal
  }
  get(botId: string, id: string): SharingProposal | undefined {
    const row = this.db.query('SELECT body FROM sharing_proposals WHERE bot_id=? AND id=?').get(botId, id) as { body: string } | null
    return row ? JSON.parse(row.body) : undefined
  }
  list(botId: string, actorPhoneId: string): SharingProposal[] {
    return (this.db.query('SELECT body FROM sharing_proposals WHERE bot_id=? ORDER BY rowid').all(botId) as { body: string }[])
      .map(row => JSON.parse(row.body) as SharingProposal).filter(proposal => proposal.ownerPhoneId === actorPhoneId)
  }
  private current(proposal: SharingProposal): { source: SharingSource; target: SharingTarget } {
    const source = this.bindings.source(proposal.botId, proposal.sourceId), target = this.bindings.target(proposal.botId, proposal.targetId)
    if (!source?.valid || source.ownerPhoneId !== proposal.ownerPhoneId || source.version !== proposal.sourceVersion || sourceDigest(source) !== proposal.sourceDigest) throw new Error('分享来源已变更、撤回或当前无权读取')
    // Keep approved historical shares intact across normal group expansion (epoch >= proposal.targetEpoch);
    // only leaving the room or revoking the source/share invalidates them.
    if (!target?.active || target.ownerPhoneId !== proposal.ownerPhoneId || target.epoch < proposal.targetEpoch) throw new Error('分享目标会话或接收对象已变化')
    if (proposal.state === 'pending' && (target.epoch !== proposal.targetEpoch || !equalRecipients(target.recipientIds, proposal.recipientIds))) throw new Error('分享对象已变化，请重新核对')
    return { source, target }
  }
  private publish(proposal: SharingProposal): void {
    this.bindings.publishPolicy({ id: proposal.fragmentId, botId: proposal.botId, version: proposal.revision,
      audiences: ['owner', `${proposal.targetId}@${proposal.targetEpoch}`], dependencies: [],
      invalidationRefs: [{ botId: proposal.botId, id: proposal.sourceId, version: proposal.sourceVersion }],
      conversationId: proposal.targetId, epoch: proposal.targetEpoch, valid: proposal.state === 'approved' })
  }
  propose(input: SharingRequest): SharingProposal {
    return this.db.transaction(() => {
      if (![input.botId, input.id, input.sourceId, input.targetId].every(validId) || !Number.isSafeInteger(input.sourceVersion) || input.sourceVersion < 1 || !Number.isSafeInteger(input.targetEpoch) || input.targetEpoch < 1) throw new Error('分享来源或目标编号无效')
      const source = this.bindings.source(input.botId, input.sourceId), target = this.bindings.target(input.botId, input.targetId)
      if (!source?.valid || !validId(source.ownerPhoneId) || typeof source.text !== 'string' || source.version !== input.sourceVersion || !target?.active || target.ownerPhoneId !== source.ownerPhoneId || target.epoch !== input.targetEpoch) throw new Error('分享来源、目标或当前权限无效')
      const selectedRecipients = recipients(input.recipientIds)
      if (!equalRecipients(target.recipientIds, selectedRecipients)) throw new Error('必须明确当前会话的真实接收对象')
      const attachmentIds = [...(input.attachmentIds ?? [])].sort()
      if (attachmentIds.length > 16 || new Set(attachmentIds).size !== attachmentIds.length || attachmentIds.some(id => !validId(id))) throw new Error('分享附件选择无效')
      if (!Number.isSafeInteger(input.offset) || input.offset < 0 || !Number.isSafeInteger(input.length) || input.length < 0 || input.length > 8000 || input.offset + input.length > source.text.length || !input.length && !attachmentIds.length) throw new Error('分享片段范围无效')
      const end = input.offset + input.length
      if (input.offset > 0 && /[\uDC00-\uDFFF]/u.test(source.text[input.offset] ?? '') || end > 0 && end < source.text.length && /[\uD800-\uDBFF]/u.test(source.text[end - 1]!)) throw new Error('分享片段不能拆开完整字符')
      const attachments = attachmentIds.map(id => {
        const attachment = source.attachments?.find(item => item.id === id)
        if (!attachment) throw new Error('所选附件不属于此来源')
        if (typeof attachment.name !== 'string' || attachment.name.length > 500 || typeof attachment.mime !== 'string' || attachment.mime.length > 200 || !Number.isSafeInteger(attachment.size) || attachment.size < 0 || typeof attachment.hash !== 'string' || attachment.hash.length > 200) throw new Error('分享附件元信息无效')
        return { id: attachment.id, name: attachment.name, mime: attachment.mime, size: attachment.size, hash: attachment.hash }
      })
      const request = { ...input, recipientIds: selectedRecipients, attachmentIds }
      const requestDigest = digest(request), old = this.get(input.botId, input.id)
      if (old) {
        if (old.requestDigest !== requestDigest) throw new Error('同一分享编号不能替换片段、附件或接收范围')
        return old
      }
      const now = this.now()
      return this.save({ ...request, ownerPhoneId: source.ownerPhoneId, fragmentId: `fragment_${digest([input.botId, input.id])}`, sourceDigest: sourceDigest(source), requestDigest,
        text: source.text.slice(input.offset, end), attachments, state: 'pending', revision: 1, createdAt: now, updatedAt: now })
    }).immediate()
  }
  control(input: SharingControl): SharingProposal {
    return this.db.transaction(() => {
      const old = this.get(input.botId, input.id)
      if (!old || old.ownerPhoneId !== input.actorPhoneId) throw new Error('只有资料主人可以批准或撤销分享')
      if (input.action === 'approve' && old.state === 'approved' && old.approvalRevision === input.expectedRevision) { this.current(old); return old }
      if (old.revision !== input.expectedRevision) throw new Error('分享版本已变化，请刷新')
      if (input.action === 'approve') {
        if (old.state !== 'pending') throw new Error('此分享不能重新批准')
        this.current(old)
      } else if (!['reject', 'revoke'].includes(input.action) || input.action === 'reject' && old.state !== 'pending' || input.action === 'revoke' && !['pending', 'approved'].includes(old.state)) throw new Error('当前分享状态不允许此操作')
      const next = this.save({ ...old, state: input.action === 'approve' ? 'approved' : input.action === 'reject' ? 'rejected' : 'revoked', revision: old.revision + 1,
        ...(input.action === 'approve' ? { approvalRevision: input.expectedRevision } : {}), updatedAt: this.now() })
      this.publish(next)
      return next
    }).immediate()
  }
  private approved(botId: string, fragmentId: string) {
    const row = this.db.query("SELECT body FROM sharing_proposals WHERE bot_id=? AND json_extract(body,'$.fragmentId')=?").get(botId, fragmentId) as { body: string } | null
    const proposal = row ? JSON.parse(row.body) as SharingProposal : undefined
    if (!proposal || proposal.state !== 'approved') throw new Error('分享片段不存在或尚未批准')
    try { this.current(proposal) } catch (error) {
      this.db.transaction(() => {
        const invalid = this.save({ ...proposal, state: 'invalidated', revision: proposal.revision + 1, updatedAt: this.now() })
        this.publish(invalid)
      }).immediate()
      throw error
    }
    return proposal
  }
  delivered(botId: string, fragmentId: string, conversationId: string) {
    return this.approved(botId, fragmentId).targetId === conversationId
  }
  read(botId: string, fragmentId: string, audience: SharingAudience): SharedFragment {
    const proposal = this.approved(botId, fragmentId)
    if (audience.conversationId !== proposal.targetId || audience.epoch < proposal.targetEpoch || !equalRecipients(audience.recipientIds, proposal.recipientIds)) throw new Error('此片段未批准向当前接收对象披露')
    return { id: proposal.fragmentId, version: proposal.revision, text: proposal.text, attachments: structuredClone(proposal.attachments), targetId: proposal.targetId, targetEpoch: proposal.targetEpoch }
  }
  purge(botId: string): void { this.db.query('DELETE FROM sharing_proposals WHERE bot_id=?').run(botId) }
}
