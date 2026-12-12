import { randomBytes } from 'node:crypto'
import type { MessagingAction, MessagingMessage, ReadQuery, SearchQuery } from '../../shared/messaging'
import type { MessengerEngine } from '../messaging/engine'
import type { BotRuntimeStore } from './store'
import type { RuntimeBot } from './types'
import { RuntimeMessagingHistory } from './messaging-history'

interface Options {
  engine: MessengerEngine
  runtime: BotRuntimeStore
  getBot(id: string): Pick<RuntimeBot, 'botId' | 'ownerPhoneId' | 'groupId' | 'policyRevision'>
  enabled(id: string): boolean
  refreshMembership?(id: string, roomId: string): void
  credentials?: Set<string>
}
interface ToolCoverage {
  accountId: string; outputRoomId: string; roomId: string; generation: number; expiresAt: number
  segments: Array<{ coverageToken: string; messageRefs: string[] }>
}
const actions: MessagingAction[] = ['inbox', 'rooms', 'read', 'search', 'ack', 'watch', 'send']
const action: Record<string, MessagingAction> = { msg_inbox: 'inbox', msg_rooms: 'rooms', msg_members: 'rooms', msg_read: 'read', msg_search: 'search', msg_ack: 'ack', msg_watch: 'watch', msg_revoke: 'send' }
const integer = (value: unknown, fallback: number, max: number) => {
  const number = value === undefined ? fallback : Number(value)
  if (!Number.isSafeInteger(number) || number < 1 || number > max) throw new Error('invalid_limit')
  return number
}
const string = (value: unknown): string | undefined => value === undefined ? undefined : typeof value === 'string' && value.length <= 2000 ? value : (() => { throw new Error('invalid_argument') })()

/** Runtime-only adapter: the model never selects an account or receives an authorization token. */
export class RuntimeMessagingOperations {
  private readonly history: RuntimeMessagingHistory
  constructor(private readonly options: Options) { this.history = new RuntimeMessagingHistory(options.engine.store, options.runtime) }

  async execute(accountId: string, outputRoomId: string, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (['accountId', 'account', 'ownerId', 'executorId', 'token', 'credentialId', 'files'].some(key => key in args)) throw new Error('identity_is_host_bound')
    const operation = action[tool]
    if (!operation) throw new Error('unsupported_messaging_tool')
    const { engine, runtime } = this.options, bot = this.options.getBot(accountId), open = runtime.settings(accountId).communicationMode !== 'scoped'
    const generation = engine.store.setting<number>(`executor-generation:${accountId}`) ?? 0
    const assertActive = () => {
      if (bot.botId !== accountId || !this.options.enabled(accountId) || engine.store.setting(`executor-detached:${accountId}`) || (engine.store.setting<number>(`executor-generation:${accountId}`) ?? 0) !== generation || this.options.getBot(accountId).policyRevision !== bot.policyRevision || (runtime.settings(accountId).communicationMode !== 'scoped') !== open) throw new Error('not_authorized')
    }
    assertActive()
    if (engine.identity(accountId).account.ownerId !== bot.ownerPhoneId) throw new Error('not_authorized')
    const output = runtime.conversations.get(accountId, outputRoomId)
    if (!output?.active || output.ownerPhoneId !== bot.ownerPhoneId) throw new Error('not_authorized')
    const allowedRooms = Object.entries(engine.identity(accountId).groups).filter(([id, binding]) => binding.active !== false && engine.store.membership(accountId, id)?.active && (open || outputRoomId === bot.groupId || id === outputRoomId)).map(([id]) => id)
    if (!allowedRooms.includes(outputRoomId)) throw new Error('not_authorized')
    const roomId = string(args.conversationId ?? args.roomId) ?? outputRoomId
    if (!allowedRooms.includes(roomId)) throw new Error('not_authorized')
    const token = engine.authority.issue({ accountIds: [accountId], roomIds: allowedRooms, executorId: accountId, actions })
    this.options.credentials?.add(token)
    const ctx = engine.authority.resolve(token, accountId, operation, roomId)
    const scope = { ownerId: bot.ownerPhoneId, audience: open ? 'owner' : runtime.conversations.audience(accountId, bot.ownerPhoneId, outputRoomId), epoch: output.epoch }
    const check = () => {
      assertActive(); engine.authority.assert(ctx, operation, roomId)
      const current = runtime.conversations.get(accountId, outputRoomId)
      if (!current?.active || current.epoch !== output.epoch || !engine.store.membership(accountId, roomId)?.active) throw new Error('not_authorized')
    }
    const disclose = (message: MessagingMessage) => this.history.sourceId(accountId, message, scope)
    try {
      let result: unknown
      if (tool === 'msg_rooms' || tool === 'msg_inbox') {
        const page = await engine.inbox(ctx, { unread: tool === 'msg_inbox' && args.unread === true, query: string(args.query), limit: integer(args.limit, 10, 20), cursor: string(args.cursor) })
        result = { ...page, items: page.items.map(item => ({ id: item.roomId, roomId: item.roomId, conversationId: item.roomId, name: item.name, unread: item.unread, mentioned: item.mentioned, incomplete: item.incomplete })) }
      } else if (tool === 'msg_members') {
        await engine.sync(ctx, roomId); check(); this.options.refreshMembership?.(accountId, roomId)
        result = runtime.conversations.publicMembers(accountId, bot.ownerPhoneId, roomId, { memberId: string(args.memberId), offset: args.offset as number | undefined, limit: integer(args.limit, 4, 4) })
      } else if (tool === 'msg_read') {
        const maxChars = integer(args.maxChars, 3600, 16000), requested = integer(args.limit, 5, 20)
        const query: ReadQuery = { after: args.after as string | number | undefined, before: args.before as string | number | undefined, cursor: string(args.cursor), limit: 1 }
        let page = await engine.read(ctx, roomId, query); check(); this.options.refreshMembership?.(accountId, roomId)
        const exactRef = string(args.messageRef), wanted = exactRef ?? string(args.messageId)
        const reference = exactRef ?? (wanted && this.history.resolveMessageRef(accountId, roomId, wanted))
        if (wanted && (!reference || engine.store.visibleMessage(accountId, reference)?.roomId !== roomId)) throw new Error('message_not_found')
        if (reference) {
          let scan = engine.store.read(accountId, roomId, { limit: 200 })
          while (!scan.items.some(item => item.ref === reference) && scan.cursor) scan = engine.store.read(accountId, roomId, { limit: 200, cursor: scan.cursor })
          const message = scan.items.find(item => item.ref === reference)
          if (!message) throw new Error('message_not_found')
          page = { ...scan, items: [message], cursor: undefined }
        }
        const items: unknown[] = [], segments: ToolCoverage['segments'] = []
        let cursor = query.cursor, scanned = 0, incomplete = page.incomplete
        while (page.items.length && items.length < requested && scanned++ < 100) {
          const message = page.items[0], sourceId = disclose(message)
          if (sourceId) {
            const item = this.message(message, sourceId, args, Math.max(64, maxChars - JSON.stringify(items).length - 900))
            if (items.length && JSON.stringify([...items, item]).length > maxChars - 500) break
            items.push(item); segments.push({ coverageToken: page.coverageToken, messageRefs: [message.ref] })
          }
          cursor = page.cursor
          if (!cursor || reference || items.length >= requested) break
          page = engine.store.read(accountId, roomId, { ...query, cursor })
          incomplete ||= page.incomplete
        }
        const coverageToken = randomBytes(24).toString('base64url')
        engine.store.saveSetting(`runtime-tool-coverage:${coverageToken}`, { accountId, outputRoomId, roomId, generation, expiresAt: Date.now() + 3600_000, segments } satisfies ToolCoverage)
        result = { items, messageRefs: segments.flatMap(segment => segment.messageRefs), coverageToken, ...(cursor ? { cursor } : {}), incomplete: incomplete ?? false }
      } else if (tool === 'msg_search') {
        const maxChars = integer(args.maxChars, 3600, 16000), limit = integer(args.limit, 5, 20)
        const time = (value: unknown): number | undefined => { if (value === undefined) return; const at = typeof value === 'string' ? Date.parse(value) : Number(value); if (!Number.isFinite(at)) throw new Error('invalid_time'); return at }
        const from = time(args.from), to = time(args.to)
        if (from !== undefined && to !== undefined && from > to) throw new Error('invalid_time')
        const query: SearchQuery = { query: String(args.query ?? ''), roomId, author: string(args.author), from, to, cursor: string(args.cursor), limit: 1 }
        const items: unknown[] = []; let page = await engine.search(ctx, query), cursor = query.cursor, scanned = 0
        check()
        while (page.items.length && items.length < limit && scanned++ < 100) {
          const message = page.items[0], sourceId = disclose(message)
          if (sourceId) {
            const item = this.message(message, sourceId, {}, Math.max(64, maxChars - JSON.stringify(items).length - 900))
            if (items.length && JSON.stringify([...items, item]).length > maxChars - 500) break
            items.push(item)
          }
          cursor = page.cursor
          if (!cursor || items.length >= limit) break
          page = engine.store.search(accountId, { ...query, cursor })
        }
        result = { items, ...(cursor ? { cursor } : {}), incomplete: page.incomplete ?? false }
      } else if (tool === 'msg_ack') {
        const receipt = engine.store.setting<ToolCoverage>(`runtime-tool-coverage:${String(args.coverageToken ?? '')}`)
        if (!receipt || receipt.accountId !== accountId || receipt.outputRoomId !== outputRoomId || receipt.roomId !== roomId || receipt.generation !== generation || receipt.expiresAt <= Date.now()) throw new Error('invalid_coverage')
        const allowed = receipt.segments.flatMap(segment => segment.messageRefs), refs = args.messageRefs === undefined ? allowed : args.messageRefs
        if (!Array.isArray(refs) || refs.some(ref => typeof ref !== 'string' || !allowed.includes(ref))) throw new Error('invalid_coverage')
        for (const ref of refs) { const message = engine.store.visibleMessage(accountId, ref); if (!message || !disclose(message)) throw new Error('invalid_coverage') }
        for (const segment of receipt.segments) {
          const selected = segment.messageRefs.filter(ref => refs.includes(ref))
          if (selected.length) { check(); await engine.ack(ctx, { roomId, coverageToken: segment.coverageToken, messageRefs: selected, reason: 'context_read' }) }
        }
        result = { acked: true, messageRefs: [...new Set(refs)] }
      } else if (tool === 'msg_watch') {
        const page = engine.store.events(accountId, string(args.cursor ?? args.after), integer(args.limit, 10, 20))
        result = { items: page.items.filter(event => event.roomId && allowedRooms.includes(event.roomId)).map(({ id, cursor, roomId, kind, messageRef, timestamp }) => ({ id, cursor, roomId, kind, messageRef, timestamp })), cursor: page.items.at(-1)?.cursor ?? string(args.cursor ?? args.after) ?? '0', hasMore: !!page.cursor }
      } else if (tool === 'msg_revoke') {
        const opKey = string(args.opKey)
        if (!opKey?.trim() || opKey.length > 100) throw new Error('invalid_op_key')
        const messageRef = String(args.messageRef ?? ''), message = engine.store.visibleMessage(accountId, messageRef)
        if (!message || message.roomId !== roomId || message.authorAccountId !== accountId) throw new Error('not_authorized')
        await engine.revoke(ctx, { roomId, messageRef, opKey })
        result = { revoked: true, messageRef }
      }
      check()
      return result
    } finally { engine.authority.revoke(token); this.options.credentials?.delete(token) }
  }

  private message(message: MessagingMessage, id: string, args: Record<string, unknown>, budget: number) {
    const offset = args.offset === undefined ? 0 : Number(args.offset), length = integer(args.length, Math.min(1600, budget), 12000)
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > message.text.length || offset > 0 && /[\uDC00-\uDFFF]/.test(message.text[offset])) throw new Error('invalid_range')
    let end = Math.min(message.text.length, offset + Math.min(length, budget))
    if (end < message.text.length && /[\uD800-\uDBFF]/.test(message.text[end - 1] ?? '')) end--
    const item = { id, messageRef: message.ref, roomId: message.roomId, authorAccountId: message.authorAccountId, authorName: message.authorName?.slice(0, 100), timestamp: message.timestamp, text: message.text.slice(offset, end), textLength: message.text.length, offset, nextOffset: end, hasMore: end < message.text.length,
      attachmentCount: message.attachments?.length ?? 0, attachments: message.attachments?.slice(0, 4).map(attachment => {
        const item = attachment as unknown as Record<string, unknown>
        return { id: String(item.id ?? item.cipherHash ?? '').slice(0, 128), name: String(item.name ?? '').slice(0, 180), mime: String(item.mime ?? '').slice(0, 100), size: item.size ?? item.plainSize, hash: String(item.hash ?? item.plainHash ?? '').slice(0, 128) }
      }) }
    while (item.attachments?.length && JSON.stringify(item).length > budget) item.attachments.pop()
    const overflow = JSON.stringify(item).length - budget
    if (overflow > 0) {
      end = Math.max(offset, end - overflow)
      if (end < message.text.length && /[\uD800-\uDBFF]/.test(message.text[end - 1] ?? '')) end--
      item.text = message.text.slice(offset, end); item.nextOffset = end; item.hasMore = end < message.text.length
    }
    return item
  }
}
