import { randomUUID, createHash } from 'node:crypto'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import type { RuntimeBot, RuntimeReply, RuntimeSettings } from './types'
import type { MemoryLibrary } from './memory-library'

const MINUTE = 60_000, DAY = 86_400_000
const text = (max = 500) => z.string().trim().min(1).max(max)
const reference = z.strictObject({ kind: z.enum(['message', 'task', 'case', 'memory', 'context']), id: text(200), version: z.number().int().nonnegative().optional() })
const cadence = z.enum(['low', 'normal', 'high'])
export const CONTACT_FREQUENCY = z.enum(['auto', 'low', 'normal', 'high'])
export type ContactFrequency = z.infer<typeof CONTACT_FREQUENCY>
const LIMITS = { low: { sent: 1, gap: 12, evaluations: 12 }, normal: { sent: 2, gap: 4, evaluations: 16 }, high: { sent: 4, gap: 2, evaluations: 24 } }
export const CONTACT_DECISION = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('schedule'), at: text(80), expiresAt: text(80), topic: text(200), approach: text(), reason: text(), cadence: cadence.optional(), refs: z.array(reference).min(1).max(8) }),
  z.strictObject({ kind: z.literal('review_at'), at: text(80), reason: text(), cadence: cadence.optional() }),
  z.strictObject({ kind: z.literal('wait_user'), reason: text() }),
  z.strictObject({ kind: z.literal('send'), reason: text().optional() }),
])
export const CONTACT_CONTROL = z.strictObject({ action: z.enum(['enable', 'disable']), sourceInboxId: text(200), quote: text(), timezone: text(80).optional() })
export type ContactDecision = z.infer<typeof CONTACT_DECISION>
export type ContactControl = z.infer<typeof CONTACT_CONTROL>
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const CONTACT_HOURS = z.strictObject({ start: clock, end: clock }).refine(hours => hours.start !== hours.end, '开始和结束时间不能相同，全天联系请取消时段限制')
export type ContactHours = z.infer<typeof CONTACT_HOURS>
export interface ContactPatch { enabled: boolean; timezone?: string; hours?: ContactHours | null; frequency?: ContactFrequency; expectedRevision: number; requestId?: string }
export interface ContactView { enabled: boolean; timezone?: string; hours?: ContactHours; frequency?: ContactFrequency; cadence?: 'low' | 'normal' | 'high'; unanswered?: number; revision: number; decision: string; nextAt?: number; topic?: string; policy?: { maxMessagesPerDay: number; minGapHours: number; earliestSendAt: number; sentToday: number } }
type Reference = z.infer<typeof reference>
interface Decision { kind: 'disabled' | 'unplanned' | 'scheduled' | 'review_at' | 'wait_user' | 'waiting_reply' | 'delivery_unknown'; at?: number; expiresAt?: number; topic?: string; approach?: string; reason?: string; refs?: Reference[] }
interface Contact {
  id: string; botId: string; ownerId: string; groupId: string; directory: string; policyRevision: number
  revision: number; conversationRevision: number; timezone?: string; hours?: ContactHours; decision: Decision
  lastVisibleAt?: number; lastOwnerAt?: number; nextCheckAt?: number; retryAt?: number; lastSentAt?: number; lastTopicKey?: string; recentTopics?: Array<{ key: string; at: number }>; unanswered?: number; frequency?: ContactFrequency; cadence?: 'low' | 'normal' | 'high'
  lease?: { id: string; until: number }; failures: number; daily?: { date: string; evaluations: number; reviews?: number; sent: number }
}
export interface ContactRun {
  id: string; botId: string; kind: 'plan' | 'review'; token: string; contactRevision: number; conversationRevision: number
  origin?: 'conversation' | 'monitor'
  state: 'running' | 'silent' | 'delivery_pending' | 'sent' | 'invalid' | 'failed' | 'delivery_unknown'
  createdAt: number; finishedAt?: number; outboxId?: string; attemptedAt?: number; reservationDate?: string; error?: string; decision: Decision; outcome?: ContactDecision; evaluatedAt?: number
}
const topicKey = (topic = '') => createHash('sha256').update(topic.toLocaleLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')).digest('hex')

/** Owns autonomous decisions; user automation and inbox records are never created here. */
export class ProactiveContacts {
  constructor(private readonly db: Database, private readonly purged: (botId: string) => boolean, private readonly reply: (p: Omit<RuntimeReply, 'id' | 'createdAt' | 'state'>) => RuntimeReply, private readonly memories: MemoryLibrary) {
    db.exec("CREATE INDEX IF NOT EXISTS proactive_due ON proactive_contacts(json_extract(body,'$.nextCheckAt')); CREATE INDEX IF NOT EXISTS proactive_run_state ON proactive_runs(bot_id,json_extract(body,'$.state'))")
  }
  private row<T>(table: string, id: string): T | undefined {
    const r = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as { body: string } | null
    return r ? JSON.parse(r.body) : undefined
  }
  private save(table: 'proactive_contacts' | 'proactive_runs', value: Contact | ContactRun): void {
    if (this.purged(value.botId)) throw new Error('数字人已永久注销')
    this.db.query(`INSERT INTO ${table}(id,bot_id,body) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, value.botId, JSON.stringify(value))
    if (table === 'proactive_runs' && !['running', 'delivery_pending', 'delivery_unknown'].includes((value as ContactRun).state)) this.db.query("DELETE FROM proactive_runs WHERE bot_id=? AND json_extract(body,'$.state') IN ('sent','silent','invalid','failed') AND id NOT IN (SELECT id FROM proactive_runs WHERE bot_id=? ORDER BY rowid DESC LIMIT 100)").run(value.botId, value.botId)
  }
  get(bot: RuntimeBot): Contact {
    const stored = this.row<Contact>('proactive_contacts', bot.botId)
    const c = stored ?? { id: bot.botId, botId: bot.botId, ownerId: bot.ownerPhoneId, groupId: bot.groupId, directory: bot.directory, policyRevision: bot.policyRevision, revision: 0, conversationRevision: 0, decision: { kind: 'disabled' as const }, failures: 0 }
    if (c.ownerId !== bot.ownerPhoneId || c.groupId !== bot.groupId || c.directory !== bot.directory || c.policyRevision !== bot.policyRevision) {
      this.invalidate(c)
      const identityChanged = c.ownerId !== bot.ownerPhoneId || c.groupId !== bot.groupId
      Object.assign(c, { ownerId: bot.ownerPhoneId, groupId: bot.groupId, directory: bot.directory, policyRevision: bot.policyRevision })
      c.decision = { kind: identityChanged || c.decision.kind === 'disabled' ? 'disabled' : 'unplanned' }
      c.revision++; c.nextCheckAt = c.decision.kind === 'disabled' ? undefined : 0; this.save('proactive_contacts', c)
    }
    return c
  }
  view(bot: RuntimeBot, now = Date.now()): ContactView {
    const c = this.get(bot)
    const enabled = c.decision.kind !== 'disabled'
    return { enabled, timezone: c.timezone, hours: c.hours, revision: c.revision, decision: enabled && this.hasUnknown(bot.botId) ? 'delivery_unknown' : c.decision.kind, nextAt: c.decision.at ?? c.nextCheckAt, topic: c.decision.topic, frequency: c.frequency ?? 'auto', cadence: c.cadence ?? 'normal', unanswered: c.unanswered ?? 0,
      policy: { maxMessagesPerDay: this.limits(c).sent, minGapHours: this.limits(c).gap, earliestSendAt: this.earliestSendAt(c), sentToday: c.daily?.date === this.localDate(c, now) ? c.daily.sent : 0 } }
  }
  private hasUnknown(botId: string, except = ''): boolean { return !!this.db.query("SELECT 1 FROM proactive_runs WHERE bot_id=? AND id<>? AND json_extract(body,'$.state')='delivery_unknown' LIMIT 1").get(botId, except) }
  configure(bot: RuntimeBot, patch: ContactPatch, now = Date.now()): ContactView {
    return this.db.transaction(() => {
      const c = this.get(bot)
      if (c.revision !== patch.expectedRevision) throw new Error('主动联系设置版本已变化，请刷新后重试')
      if (typeof patch.enabled !== 'boolean') throw new Error('主动联系开关无效')
      const frequency = CONTACT_FREQUENCY.parse(patch.frequency ?? c.frequency ?? 'auto')
      const timezone = patch.timezone ?? c.timezone
      const hours = patch.hours === null ? undefined : patch.hours === undefined ? c.hours : CONTACT_HOURS.parse(patch.hours)
      if (patch.enabled && !timezone) throw new Error('启用主动联系需要设置时区')
      if (timezone) { try { new Intl.DateTimeFormat('en', { timeZone: timezone }).format(now) } catch { throw new Error('时区无效，请使用有效的 IANA 时区') } }
      this.invalidate(c)
      c.frequency = frequency; c.timezone = timezone; c.hours = hours; c.decision = { kind: patch.enabled ? 'unplanned' : 'disabled' }; c.revision++; c.failures = 0
      if (patch.enabled && c.lastOwnerAt === undefined) {
        const row = this.db.query("SELECT MAX(json_extract(body,'$.createdAt')) AS at FROM inbox WHERE bot_id=? AND json_extract(body,'$.groupId')=? AND json_extract(body,'$.senderId')=? AND json_extract(body,'$.revokedAt') IS NULL").get(bot.botId, bot.groupId, bot.ownerPhoneId) as { at: number | null }
        if (row.at !== null) { c.lastOwnerAt = Math.min(row.at, now); c.lastVisibleAt = now }
      }
      c.nextCheckAt = patch.enabled ? Math.max(now, (c.lastVisibleAt ?? now) + 10 * MINUTE) : undefined
      this.save('proactive_contacts', c); return this.view(bot)
    }).immediate()
  }
  private invalidate(c: Contact): void {
    if (!c.lease) return
    const run = this.row<ContactRun>('proactive_runs', c.lease.id)
    if (run && ['running', 'delivery_pending'].includes(run.state)) {
      run.state = run.attemptedAt === undefined ? 'invalid' : 'delivery_unknown'; run.finishedAt = Date.now()
      this.save('proactive_runs', run)
      if (run.outboxId) this.db.query("UPDATE outbox SET body=json_set(body,'$.state','cancelled','$.cancelReason','主动联系已失效') WHERE id=? AND json_extract(body,'$.state')='pending'").run(run.outboxId)
      if (run.state === 'delivery_unknown') c.decision = { kind: 'delivery_unknown' }
      else if (run.outboxId && c.daily && c.daily.date === run.reservationDate) c.daily.sent = Math.max(0, c.daily.sent - 1)
    }
    c.lease = undefined
  }
  observe(bot: RuntimeBot, kind: 'owner' | 'visible', now = Date.now()): void {
    this.db.transaction(() => {
      const c = this.get(bot); this.invalidate(c); c.conversationRevision++
      c.lastVisibleAt = Math.max(c.lastVisibleAt ?? 0, now)
      if (kind === 'owner') {
        c.unanswered = 0; c.lastOwnerAt = now; c.failures = 0; c.retryAt = undefined
        if (!['disabled', 'delivery_unknown'].includes(c.decision.kind)) c.decision = { kind: 'unplanned' }
      }
      c.nextCheckAt = ['disabled', 'delivery_unknown'].includes(c.decision.kind) ? undefined : Math.max(c.decision.at ?? 0, kind === 'visible' ? c.nextCheckAt ?? 0 : 0, now + 10 * MINUTE)
      c.revision++; this.save('proactive_contacts', c)
    }).immediate()
  }
  private localDate(c: Contact, now: number): string {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: c.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
    const part = (name: string) => parts.find(p => p.type === name)!.value
    return `${part('year')}-${part('month')}-${part('day')}`
  }
  private allowed(c: Contact, now: number): boolean {
    if (!c.hours) return true
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: c.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
    const at = `${parts.find(p => p.type === 'hour')!.value}:${parts.find(p => p.type === 'minute')!.value}`
    const { start, end } = c.hours
    return start < end ? at >= start && at < end : at >= start || at < end
  }
  private budget(c: Contact, now: number) {
    const date = this.localDate(c, now)
    if (c.daily?.date !== date) c.daily = { date, evaluations: 0, sent: 0 }
    return c.daily!
  }
  private limits(c: Contact) { return LIMITS[c.frequency && c.frequency !== 'auto' ? c.frequency : c.cadence ?? 'normal'] }
  private backoff(c: Contact): number { return Math.min(72, this.limits(c).gap * 2 ** Math.min(4, Math.max(0, (c.unanswered ?? 0) - 1))) * 60 * MINUTE }
  private earliestSendAt(c: Contact): number { return Math.max((c.lastVisibleAt ?? 0) + 10 * MINUTE, c.lastSentAt === undefined ? 0 : c.lastSentAt + this.backoff(c)) }
  private evaluated(c: Contact, run: ContactRun, now: number): void {
    if (run.origin === 'conversation') return
    const daily = this.budget(c, now)
    if (run.kind === 'review') daily.reviews = (daily.reviews ?? 0) + 1
    else daily.evaluations++
  }
  private sendAllowed(c: Contact, now: number): boolean {
    return this.allowed(c, now) && this.budget(c, now).sent < this.limits(c).sent && (c.lastSentAt === undefined || now - c.lastSentAt >= this.backoff(c))
  }
  private repeatedTopic(c: Contact, topic: string, now: number): boolean {
    const key = topicKey(topic)
    return (c.recentTopics ?? [{ key: c.lastTopicKey ?? '', at: c.lastSentAt ?? 0 }]).some(t => t.key === key && now - t.at < 3 * DAY)
  }
  due(now = Date.now()): string[] {
    return (this.db.query("SELECT bot_id FROM proactive_contacts WHERE json_extract(body,'$.nextCheckAt')<=? ORDER BY json_extract(body,'$.nextCheckAt') LIMIT 20").all(now) as { bot_id: string }[]).map(r => r.bot_id)
  }
  claim(bot: RuntimeBot, busy: boolean, now = Date.now()): ContactRun | undefined {
    return this.db.transaction(() => {
      const c = this.get(bot)
      if (!c.timezone || !c.lastOwnerAt || !c.lastVisibleAt || ['disabled', 'delivery_unknown'].includes(c.decision.kind)) return
      if (c.lease) {
        if (c.lease.until > now) return
        const old = this.row<ContactRun>('proactive_runs', c.lease.id)
        if (old?.state === 'delivery_pending') return
        if (old) this.fail(bot, old, '主动联系判断超时', now)
        return
      }
      if ((c.nextCheckAt ?? 0) > now) return
      c.nextCheckAt = now + 30_000
      const unknown = this.hasUnknown(bot.botId)
      const daily = this.budget(c, now)
      if (busy || unknown || now < (c.retryAt ?? 0) || now - c.lastVisibleAt < 10 * MINUTE || !this.allowed(c, now)) { this.save('proactive_contacts', c); return }
      const expired = c.decision.expiresAt !== undefined && c.decision.expiresAt <= now
      if (c.decision.kind === 'waiting_reply' || expired || !this.validRefs(c, c.decision.refs, now)) { c.decision = { kind: 'unplanned' }; c.revision++ }
      if ((c.decision.at ?? 0) > now) { c.nextCheckAt = c.decision.at; this.save('proactive_contacts', c); return }
      if (c.decision.kind === 'scheduled' && !this.sendAllowed(c, now)) { this.save('proactive_contacts', c); return }
      const kind = c.decision.kind === 'scheduled' ? 'review' : 'plan'
      if (kind === 'plan' ? daily.evaluations >= this.limits(c).evaluations : (daily.reviews ?? 0) >= this.limits(c).sent * 3) { this.save('proactive_contacts', c); return }
      const run: ContactRun = { id: randomUUID(), botId: bot.botId, kind, origin: 'monitor', token: randomUUID(), contactRevision: c.revision, conversationRevision: c.conversationRevision, state: 'running', createdAt: now, decision: structuredClone(c.decision) }
      c.lease = { id: run.id, until: now + 2 * MINUTE }; c.nextCheckAt = c.lease.until
      this.save('proactive_runs', run); this.save('proactive_contacts', c)
      return run
    }).immediate()
  }
  private owns(bot: RuntimeBot, run: ContactRun): boolean {
    if (this.purged(bot.botId)) return false
    const c = this.get(bot), stored = this.row<ContactRun>('proactive_runs', run.id)
    return c.decision.kind !== 'disabled' && c.lease?.id === run.id && stored?.token === run.token && ['running', 'delivery_pending'].includes(stored.state) && c.revision === run.contactRevision && c.conversationRevision === run.conversationRevision
  }
  current(bot: RuntimeBot, run: ContactRun, now = Date.now()): boolean {
    return this.owns(bot, run) && (this.row<ContactRun>('proactive_runs', run.id)?.state !== 'running' || this.get(bot).lease!.until > now) && this.validRefs(this.get(bot), run.decision.refs, now)
  }
  private validRefs(c: Contact, refs: Reference[] = [], now = Date.now()): boolean {
    return refs.every(ref => {
      if (ref.kind === 'context') return ref.id === c.botId && ref.version === (this.row<RuntimeSettings>('settings', c.botId)?.revision ?? 0)
      if (ref.kind === 'memory') {
        const memory = this.memories.effective({ botId: c.botId, channel: c.groupId, senderId: c.ownerId, project: c.directory, taskId: refs.find(r => r.kind === 'task')?.id, caseId: refs.find(r => r.kind === 'case')?.id }, now).find(m => m.id === ref.id && m.version === ref.version)
        const source = memory && this.row<{ botId: string; groupId: string; senderId: string; text: string; revokedAt?: number }>('inbox', memory.source.inboxId)
        return !!memory && !!source && !source.revokedAt && source.botId === c.botId && source.groupId === c.groupId && source.senderId === c.ownerId && !!memory.source.quote && source.text.includes(memory.source.quote)
      }
      const table = { message: 'inbox', task: 'tasks', case: 'cases', memory: 'memories' }[ref.kind]
      const row = this.row<{ botId: string; groupId?: string; senderId?: string; revokedAt?: number; status?: string; version?: number; expiresAt?: number }>(table, ref.id)
      return row?.botId === c.botId && !row.revokedAt && (ref.kind !== 'message' || row.groupId === c.groupId && row.senderId === c.ownerId)
    })
  }
  commit(bot: RuntimeBot, claim: ContactRun, raw: ContactDecision, replies: string[], now = Date.now()): RuntimeReply | undefined {
    return this.db.transaction(() => {
      if (!this.current(bot, claim, now) || this.row<ContactRun>('proactive_runs', claim.id)?.state !== 'running') throw new Error('主动联系计划或对话已变化')
      let decision = CONTACT_DECISION.parse(raw)
      const c = this.get(bot), run = this.row<ContactRun>('proactive_runs', claim.id)!
      if (decision.kind === 'wait_user') decision = { kind: 'review_at', at: new Date(now + this.limits(c).gap * 60 * MINUTE).toISOString(), reason: decision.reason }
      if (decision.kind === 'send') {
        if (run.kind !== 'review' || replies.length !== 1 || !this.sendAllowed(c, now) || now - (c.lastVisibleAt ?? now) < 10 * MINUTE || (run.decision.expiresAt ?? Infinity) <= now) throw new Error('当前不能发送主动消息')
        const budget = this.budget(c, now)
        if (budget.sent >= this.limits(c).sent) throw new Error('今日主动联系次数已用尽')
        const reply = this.reply({ botId: bot.botId, groupId: bot.groupId, author: 'router', purpose: 'chat', policyRevision: bot.policyRevision, key: `proactive:${run.id}`, text: replies[0], proactiveRunId: run.id })
        budget.sent++; this.evaluated(c, run, now); c.failures = 0
        run.outcome = decision; run.evaluatedAt = now; run.reservationDate = budget.date; run.state = 'delivery_pending'; run.outboxId = reply.id
        c.nextCheckAt = undefined; this.save('proactive_runs', run); this.save('proactive_contacts', c); return reply
      }
      if (replies.length) throw new Error('制定主动联系计划不向用户发送消息')
      if (decision.kind === 'schedule' || decision.kind === 'review_at') {
        const at = /(?:Z|[+-]\d\d:\d\d)$/.test(decision.at) ? Date.parse(decision.at) : NaN
        const minimum = decision.kind === 'schedule' ? 5 * MINUTE : 60 * MINUTE
        if (!Number.isFinite(at) || at < now + minimum || at > now + 7 * DAY) throw new Error('主动联系时间需要带时区，且在允许范围内')
        if (decision.kind === 'schedule') {
          const expiresAt = /(?:Z|[+-]\d\d:\d\d)$/.test(decision.expiresAt) ? Date.parse(decision.expiresAt) : NaN
          const horizon = decision.refs.some(r => r.kind === 'context') ? DAY : 7 * DAY
          if (!Number.isFinite(expiresAt) || expiresAt <= at || expiresAt > now + horizon || !this.validRefs(c, decision.refs, now) || this.repeatedTopic(c, decision.topic, now)) throw new Error('主动联系的依据、有效期或重复话题无效')
          c.decision = { ...decision, kind: 'scheduled', at, expiresAt }
        } else c.decision = { ...decision, at }
        c.nextCheckAt = at
      } else { c.decision = decision; c.nextCheckAt = undefined }
      if ('cadence' in decision && decision.cadence) c.cadence = decision.cadence
      run.outcome = decision; run.evaluatedAt = now; this.evaluated(c, run, now)
      run.state = 'silent'; run.finishedAt = now; c.lease = undefined; c.revision++; c.failures = 0
      this.save('proactive_runs', run); this.save('proactive_contacts', c)
    }).immediate()
  }
  plan(bot: RuntimeBot, decision: ContactDecision, now = Date.now()): void {
    this.db.transaction(() => {
      const c = this.get(bot)
      if (c.decision.kind === 'disabled' || decision.kind === 'send') throw new Error('主动联系未启用或计划类型无效')
      this.invalidate(c)
      const run: ContactRun = { id: randomUUID(), botId: bot.botId, kind: 'plan', origin: 'conversation', token: randomUUID(), contactRevision: c.revision, conversationRevision: c.conversationRevision, state: 'running', createdAt: now, decision: c.decision }
      c.lease = { id: run.id, until: now + 2 * MINUTE }
      this.save('proactive_runs', run); this.save('proactive_contacts', c)
      this.commit(bot, run, decision, [], now)
    }).immediate()
  }
  release(bot: RuntimeBot, claim: ContactRun, now = Date.now()): void {
    if (!this.owns(bot, claim)) return
    const c = this.get(bot)
    this.invalidate(c); c.nextCheckAt = now + 30_000; this.save('proactive_contacts', c)
  }
  discard(bot: RuntimeBot, reply: RuntimeReply, now = Date.now()): void {
    const c = this.get(bot)
    if (c.lease?.id !== reply.proactiveRunId) return
    this.invalidate(c)
    if (!['disabled', 'delivery_unknown'].includes(c.decision.kind)) {
      c.decision = { kind: 'review_at', at: now + 60 * MINUTE, reason: '未发送的主动消息已失效，稍后重新规划' }
      c.nextCheckAt = c.decision.at
    } else c.nextCheckAt = undefined
    c.revision++; this.save('proactive_contacts', c)
  }
  fail(bot: RuntimeBot, claim: ContactRun, error: string, now = Date.now()): void {
    this.db.transaction(() => {
      if (!this.owns(bot, claim)) return
      const c = this.get(bot), run = this.row<ContactRun>('proactive_runs', claim.id)!
      run.state = 'failed'; run.error = error.slice(0, 200); run.finishedAt = now
      c.lease = undefined; c.failures++; c.retryAt = now + (c.failures === 1 ? 15 : 60) * MINUTE
      c.nextCheckAt = c.retryAt
      if (c.failures >= 3) { c.retryAt = now + 6 * 60 * MINUTE; c.nextCheckAt = c.retryAt }
      this.save('proactive_runs', run); this.save('proactive_contacts', c)
    }).immediate()
  }
  currentReply(bot: RuntimeBot, reply: RuntimeReply, now = Date.now()): boolean {
    if (!reply.proactiveRunId) return true
    const run = this.row<ContactRun>('proactive_runs', reply.proactiveRunId)
    return !!run && run.state === 'delivery_pending' && this.current(bot, run, now) && this.allowed(this.get(bot), now) && (run.decision.expiresAt ?? Infinity) > now
  }
  attempt(reply: RuntimeReply, now = Date.now()): void {
    if (!reply.proactiveRunId) return
    const run = this.row<ContactRun>('proactive_runs', reply.proactiveRunId)
    if (run) { run.attemptedAt ??= now; this.save('proactive_runs', run) }
  }
  uncertain(reply: Pick<RuntimeReply, 'proactiveRunId'>, now = Date.now()): void {
    if (!reply.proactiveRunId) return
    this.db.transaction(() => {
      const run = this.row<ContactRun>('proactive_runs', reply.proactiveRunId!)
      if (!run || run.state !== 'delivery_pending') return
      const c = this.row<Contact>('proactive_contacts', run.botId)
      if (!c || this.purged(run.botId)) return
      this.invalidate(c)
      run.state = 'delivery_unknown'; run.finishedAt = now; this.save('proactive_runs', run)
      if (c.decision.kind !== 'disabled') c.decision = { kind: 'delivery_unknown' }
      c.nextCheckAt = undefined; this.save('proactive_contacts', c)
    }).immediate()
  }
  recover(now = Date.now()): void {
    // Migrate the old indefinite-wait representation at startup, once per stored record.
    const parked = this.db.query("SELECT body FROM proactive_contacts WHERE json_extract(body,'$.decision.kind') IN ('wait_user','waiting_reply') AND json_extract(body,'$.nextCheckAt') IS NULL").all() as { body: string }[]
    for (const row of parked) {
      const c: Contact = JSON.parse(row.body)
      c.nextCheckAt = Math.max(now, (c.lastSentAt ?? c.lastVisibleAt ?? now) + this.backoff(c))
      if (c.decision.kind === 'wait_user') c.decision = { kind: 'review_at', at: c.nextCheckAt, reason: c.decision.reason }
      c.revision++; this.save('proactive_contacts', c)
    }
    const rows = this.db.query("SELECT id FROM proactive_runs WHERE json_extract(body,'$.state')='delivery_pending' AND json_extract(body,'$.attemptedAt') IS NOT NULL").all() as { id: string }[]
    for (const row of rows) this.uncertain({ proactiveRunId: row.id })
  }
  sent(bot: RuntimeBot, reply: RuntimeReply, now = Date.now()): void {
    const runId = reply.proactiveRunId
    if (!runId) { this.observe(bot, 'visible', now); return }
    this.db.transaction(() => {
      const run = this.row<ContactRun>('proactive_runs', runId)
      if (!run || run.state === 'sent') return
      const c = this.get(bot), current = this.owns(bot, run)
      if (this.budget(c, now).date !== run.reservationDate) c.daily!.sent++
      run.state = 'sent'; run.finishedAt = now
      if (current) { c.lease = undefined; c.decision = { kind: 'waiting_reply' } }
      else if (c.lease) this.invalidate(c)
      if (c.decision.kind === 'delivery_unknown' && !this.hasUnknown(bot.botId, run.id)) {
        c.decision = { kind: (c.lastOwnerAt ?? 0) >= (run.attemptedAt ?? now) ? 'unplanned' : 'waiting_reply' }
        c.nextCheckAt = c.decision.kind === 'unplanned' ? now + 10 * MINUTE : undefined
      }
      c.conversationRevision++; c.revision++
      c.lastSentAt = Math.max(c.lastSentAt ?? 0, now); c.lastVisibleAt = Math.max(c.lastVisibleAt ?? 0, now); c.lastTopicKey = topicKey(run.decision.topic)
      c.recentTopics = [...(c.recentTopics ?? []).filter(t => now - t.at < 3 * DAY), { key: c.lastTopicKey, at: now }].slice(-8)
      c.unanswered = (c.lastOwnerAt ?? 0) >= (run.attemptedAt ?? run.createdAt) ? 0 : (c.unanswered ?? 0) + 1
      if (c.decision.kind === 'waiting_reply') c.nextCheckAt = now + this.backoff(c)
      if (c.nextCheckAt !== undefined) c.nextCheckAt = Math.max(c.nextCheckAt, now + 10 * MINUTE)
      this.save('proactive_runs', run); this.save('proactive_contacts', c)
    }).immediate()
  }
}
