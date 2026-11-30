import type { GroupFileWire } from './group-files'
import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { RemoteApproval } from './remote-approval'
import type { PeerAuth, PeerDelivery, PeerRequest, PeerStore } from './peer'

export const PEER_LEASE_MS = 30_000
export interface PeerGrant {
  request: PeerRequest
  rootBotId: string
  rootTaskId: string
  rootSourceId: string
  sourceSeq: number
  ownerPhoneId: string
  remainingMs: number
}
export type PeerWire = (
  | GroupFileWire
  | { id: string; kind: 'delegate'; requestId: string; parentRequestId: string; helperTaskId: string; parentDigest: string; helperBotId: string; text: string }
  | { id: string; kind: 'delegated'; requestId: string; parentRequestId: string; request?: PeerRequest; error?: string }
  | { id: string; kind: 'delegated_result'; requestId: string; parentRequestId: string; digest: string; helperTaskId: string; resultId: string; text: string }
  | { id: string; kind: 'abandon'; requestId: string; helperTaskId: string; digest: string }
  | { id: string; kind: 'offer'; grant: PeerGrant }
  | { id: string; kind: 'probe'; requestId: string; challenge: string }
  | { id: string; kind: 'permit'; requestId: string; challenge: string; digest: string; validForMs: number }
  | { id: string; kind: 'accepted'; requestId: string; helperTaskId: string; digest: string }
  | { id: string; kind: 'result'; requestId: string; helperTaskId: string; resultId: string; text: string; digest: string }
  | { id: string; kind: 'cancel'; requestId: string; reason: string }
  | { id: string; kind: 'ack'; ackId: string }
  | {id:string;kind:'collaboration_ready'|'collaboration_approved';requestId:string;approval:RemoteApproval}
) & { rootId?: string }
export interface PeerIncoming {
  id: string; grant: PeerGrant; targetBotId: string; rootMachineId: string
  challenge: string; deadline: number; leaseUntil: number; helperTaskId?: string
  state: 'pending' | 'accepted' | 'completed' | 'cancelled'; error?: string; lastProbeAt?: number
  result?: { id: string; text: string }
}
export interface PeerTransportOptions {
  peers: PeerStore
  /** Membership is read from the local target's authoritative group snapshot. */
  member(targetBotId: string, groupId: string, sourceBotId: string): { machineId: string; epoch: number; active: boolean } | undefined
  rootSource(sourceId: string): { seq: number; ownerPhoneId: string } | undefined
  /** Verify the recipient actually received the cited human message in this membership window. */
  source(grant: PeerGrant, targetBotId: string): boolean
  accept(grant: PeerGrant, helperBotId: string): string
  result(request: PeerRequest): void
  delegatedResult?(request: PeerRequest, taskId: string): void
  delegationRejected?(taskId: string, requestId: string, reason: string): void
  runExited?(runId: string): boolean
  cancel(helperTaskId: string): void
  send(fromBotId: string, groupId: string, targetBotId: string, event: PeerWire): Promise<void>
  now?(): number
}
interface Delegation {
  id: string; botId: string; helperTaskId: string; parentRequestId: string; rootBotId: string
  helperBotId: string; text: string; state: 'pending' | 'reserved' | 'completed' | 'rejected'
  request?: PeerRequest; waitingRunId?: string; error?: string
}
interface Outgoing { id: string; from: string; target: string; groupId: string; event: PeerWire; lastAttemptAt?: number }
const wireId = (kind: string, value: string) => `${kind}:${createHash('sha256').update(value).digest('hex')}`
const boundedId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\r\n\0]/u.test(value)

/** Permanent Bot deletion also removes public wire snapshots retained for exact retry. */
export function purgePeerTransport(db: Database, botId: string): void {
  for (const table of ['peer_incoming', 'peer_wire_outbox', 'peer_wire_receipts', 'peer_wire_emissions', 'peer_delegations']) {
    if (!db.query('SELECT 1 FROM sqlite_master WHERE type=? AND name=?').get('table', table)) continue
    const fields = table === 'peer_incoming' ? ['targetBotId', 'grant.rootBotId', 'grant.request.initiatorBotId', 'grant.request.helperBotId'] : table === 'peer_delegations' ? ['botId', 'rootBotId', 'helperBotId'] : ['from', 'target']
    db.query(`DELETE FROM ${table} WHERE ${fields.map(field => `json_extract(body,'$.${field}')=?`).join(' OR ')}`).run(...fields.map(() => botId))
  }
}

/** Only the original host owns root counters. Other hosts retain immutable admission offers and short leases. */
export class PeerTransport {
  private flushing?: Promise<void>
  constructor(private readonly db: Database, private readonly options: PeerTransportOptions) {
    for (const table of ['peer_incoming', 'peer_wire_outbox', 'peer_wire_receipts', 'peer_wire_emissions', 'peer_delegations']) db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)))`)
  }
  private now() { return this.options.now?.() ?? Date.now() }
  private read<T>(table: string, id: string): T | undefined {
    const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as { body: string } | null
    return row ? JSON.parse(row.body) : undefined
  }
  private all<T>(table: string): T[] { return (this.db.query(`SELECT body FROM ${table}`).all() as { body: string }[]).map(row => JSON.parse(row.body)) }
  private save(table: string, id: string, value: unknown) { this.db.query(`INSERT OR REPLACE INTO ${table} VALUES(?,?)`).run(id, JSON.stringify(value)) }
  incoming(requestId: string): PeerIncoming | undefined { return this.read('peer_incoming', requestId) }
  current(helperTaskId: string): boolean {
    const incoming = this.all<PeerIncoming>('peer_incoming').find(row => row.helperTaskId === helperTaskId)
    if (!incoming || incoming.state !== 'accepted' || this.now() >= Math.min(incoming.deadline, incoming.leaseUntil)) return false
    const member = this.options.member(incoming.targetBotId, incoming.grant.request.groupId, incoming.grant.rootBotId)
    return !!member?.active && member.epoch === incoming.grant.request.epoch && member.machineId === incoming.rootMachineId
  }
  private forTask(taskId: string): PeerIncoming | undefined { return this.all<PeerIncoming>('peer_incoming').find(row => row.helperTaskId === taskId) }
  async requestChild(taskId: string, input: { id: string; helperBotId: string; text: string }): Promise<{ id: string; state: Delegation['state'] }> {
    const incoming = this.forTask(taskId), parent = incoming?.grant.request
    if (!incoming || !parent || !this.current(taskId)) throw new Error('接力需要当前根宿主租约')
    if (![input.id, input.helperBotId].every(boundedId) || !input.text.trim() || input.text.length > 8000 || parent.path.includes(input.helperBotId) || parent.depth >= 2) throw new Error('接力路径循环、深度或内容无效')
    const id = wireId('child', JSON.stringify([parent.rootId, parent.id, input.id])), old = this.read<Delegation>('peer_delegations', id)
    if (old && (old.helperTaskId !== taskId || old.helperBotId !== input.helperBotId || old.text !== input.text)) throw new Error('同一接力请求不能改写')
    const record: Delegation = old ?? { id, botId: incoming.targetBotId, helperTaskId: taskId, parentRequestId: parent.id, rootBotId: incoming.grant.rootBotId, helperBotId: input.helperBotId, text: input.text, state: 'pending' }
    this.save('peer_delegations', id, record)
    this.queue(record.botId, parent.groupId, record.rootBotId, { id: wireId('delegate', id), rootId: parent.rootId, kind: 'delegate', requestId: id, parentRequestId: parent.id, helperTaskId: taskId, parentDigest: parent.digest, helperBotId: input.helperBotId, text: input.text })
    await this.flush()
    return { id, state: record.state }
  }
  beginChildWait(requestId: string, taskId: string, runId: string): { id: string } {
    const record = this.read<Delegation>('peer_delegations', requestId)
    if (!record || record.helperTaskId !== taskId || !boundedId(runId) || !this.current(taskId) || record.state === 'completed' || record.state === 'rejected') throw new Error(record?.error ?? '接力请求不可等待')
    if (record.waitingRunId && record.waitingRunId !== runId) throw new Error('不能替换原等待执行')
    this.save('peer_delegations', requestId, { ...record, waitingRunId: runId })
    return { id: requestId }
  }
  async cancelTask(taskId: string): Promise<void> {
    const incoming = this.forTask(taskId)
    if (!incoming || ['cancelled', 'completed'].includes(incoming.state)) return
    this.save('peer_incoming', incoming.id, { ...incoming, state: 'cancelled', leaseUntil: 0 })
    this.queue(incoming.targetBotId, incoming.grant.request.groupId, incoming.grant.rootBotId, { id: wireId('abandon', incoming.id), kind: 'abandon', requestId: incoming.id, helperTaskId: taskId, digest: incoming.grant.request.digest })
    await this.flush()
  }
  private delegation(auth: PeerAuth, requestId: string, parentRequestId: string): Delegation {
    const record = this.read<Delegation>('peer_delegations', requestId)
    const incoming = this.requireIncoming(auth, parentRequestId)
    if (!record || record.parentRequestId !== parentRequestId || record.helperTaskId !== incoming.helperTaskId || !this.current(record.helperTaskId)) throw new Error('接力结果并非原根宿主或原任务已失效')
    return record
  }
  private verifyChild(record: Delegation, request: PeerRequest): void {
    const parent = this.incoming(record.parentRequestId)!.grant.request
    if (request.id !== record.id || request.rootId !== parent.rootId || request.parentRequestId !== parent.id || request.taskId !== parent.taskId || request.taskRevision !== parent.taskRevision || request.initiatorBotId !== record.botId || request.helperBotId !== record.helperBotId || request.ownerPhoneId !== parent.ownerPhoneId || request.groupId !== parent.groupId || request.epoch !== parent.epoch || request.text !== record.text || request.depth !== parent.depth + 1 || JSON.stringify(request.path) !== JSON.stringify([...parent.path, record.helperBotId])) throw new Error('接力预留与原申请不符')
  }
  private queue(from: string, groupId: string, target: string, event: PeerWire) {
    const requestId = event.kind === 'offer' ? event.grant.request.id : 'requestId' in event ? event.requestId : undefined
    const rootId = event.kind === 'offer' ? event.grant.request.rootId : requestId ? this.options.peers.get(requestId)?.rootId ?? this.incoming(requestId)?.grant.request.rootId : event.rootId
    event = { ...event, ...(rootId ? { rootId } : {}) }
    const emission = this.read<Outgoing>('peer_wire_emissions', event.id)
    if (emission && event.kind === 'offer') event = emission.event
    const old = this.read<Outgoing>('peer_wire_outbox', event.id)
    if (old) {
      if (JSON.stringify(old.event) !== JSON.stringify(event) || old.from !== from || old.target !== target) throw new Error('同一协作信封编号内容改变')
      return
    }
    const outgoing = { id: event.id, from, target, groupId, event }
    this.save('peer_wire_emissions', event.id, outgoing)
    this.save('peer_wire_outbox', event.id, outgoing)
  }
  async sendDelivery(delivery: PeerDelivery): Promise<void> {
    const request = this.options.peers.get(delivery.requestId)
    const root = request && this.options.peers.root(request.rootId)
    if (!request || !root) throw new Error('协作根尚未确认')
    if (delivery.kind === 'peer_request') {
      this.options.peers.requireCurrent(request.id)
      const source = this.options.rootSource(root.sourceId)
      if (!source || source.ownerPhoneId !== root.ownerPhoneId) throw new Error('根人类消息来源未核实')
      const grant: PeerGrant = { request, rootBotId: root.botId, rootTaskId: root.taskId, rootSourceId: root.sourceId, sourceSeq: source.seq, ownerPhoneId: root.ownerPhoneId, remainingMs: Math.max(0, root.expiresAt - this.now()) }
      this.queue(root.botId, request.groupId, request.helperBotId, { id: wireId(delivery.kind, delivery.id), kind: 'offer', grant })
    } else if (delivery.kind === 'peer_cancel') {
      this.queue(root.botId, request.groupId, request.helperBotId, { id: wireId(delivery.kind, delivery.id), kind: 'cancel', requestId: request.id, reason: delivery.text })
    } else throw new Error('外部协作结果必须由真实协助端发送')
    await this.flush()
    this.options.peers.delivered(delivery.id)
  }
  private authenticate(auth: PeerAuth) {
    if (![auth.botId, auth.machineId, auth.groupId, auth.targetBotId].every(boundedId)) throw new Error('协作来源格式无效')
    const member = this.options.member(auth.targetBotId, auth.groupId, auth.botId)
    if (!member?.active || member.machineId !== auth.machineId || member.epoch !== auth.epoch) throw new Error('协作真实来源或成员版本无效')
  }
  async receive(auth: PeerAuth, event: PeerWire): Promise<void> {
    this.authenticate(auth)
    if (!event || !boundedId(event.id) || JSON.stringify(event).length > 14000) throw new Error('协作信封无效或超限')
    if (event.kind === 'ack') {
      const outgoing = this.read<Outgoing>('peer_wire_outbox', event.ackId)
      if (outgoing && outgoing.from === auth.targetBotId && outgoing.target === auth.botId && outgoing.groupId === auth.groupId) this.db.query('DELETE FROM peer_wire_outbox WHERE id=?').run(event.ackId)
      return
    }
    const receiptId = `${auth.machineId}:${auth.botId}:${event.id}`
    const digest = JSON.stringify([auth.targetBotId, auth.groupId, auth.epoch, event])
    const old = this.read<{ digest: string }>('peer_wire_receipts', receiptId)
    if (old && old.digest !== digest) throw new Error('同一协作信封被改写')
    if (!old) {
      this.db.transaction(() => {
        this.apply(auth, event)
        this.save('peer_wire_receipts', receiptId, { digest, from: auth.botId, target: auth.targetBotId, groupId: auth.groupId })
      }).immediate()
    }
    await this.options.send(auth.targetBotId, auth.groupId, auth.botId, { id: wireId('ack',event.id), rootId:event.rootId, kind: 'ack', ackId: event.id })
    await this.flush()
  }
  private apply(auth: PeerAuth, event: Exclude<PeerWire, { kind: 'ack' }>) {
    if (event.kind === 'delegate') {
      const parent = this.options.peers.requireCurrent(event.parentRequestId), root = this.options.peers.root(parent.rootId)!
      if (auth.botId !== parent.helperBotId || auth.targetBotId !== root.botId || event.helperTaskId !== parent.helperTaskId || event.parentDigest !== parent.digest) throw new Error('接力不是原协助任务发给根宿主')
      let request: PeerRequest | undefined, error: string | undefined
      try { request = this.options.peers.reserveExternalChild(auth, { ...event, id: event.requestId }) } catch { error = '根宿主拒绝接力：额度、路径、来源或任务已失效' }
      this.queue(root.botId, parent.groupId, auth.botId, { id: wireId('delegated', event.requestId), kind: 'delegated', requestId: event.requestId, parentRequestId: parent.id, request, error, rootId: root.id })
      return
    }
    if (event.kind === 'delegated') {
      const record = this.delegation(auth, event.requestId, event.parentRequestId)
      if (event.error) {
        if (record.state === 'completed') return
        this.save('peer_delegations', record.id, { ...record, state: 'rejected', error: event.error.slice(0, 300) })
        this.options.delegationRejected?.(record.helperTaskId, record.id, event.error.slice(0, 300))
      } else {
        if (!event.request || record.state === 'rejected') throw new Error('缺少根宿主预留或接力已取消')
        this.verifyChild(record, event.request)
        if (record.request && record.request.digest !== event.request.digest) throw new Error('接力预留内容被改写')
        this.save('peer_delegations', record.id, { ...record, state: record.state === 'completed' ? 'completed' : 'reserved', request: event.request })
      }
      return
    }
    if (event.kind === 'delegated_result') {
      const record = this.delegation(auth, event.requestId, event.parentRequestId)
      if (!record.request || record.request.digest !== event.digest || !boundedId(event.helperTaskId) || !boundedId(event.resultId) || typeof event.text !== 'string' || !event.text.trim() || event.text.length > 8000 || record.state === 'rejected') throw new Error('接力结果没有原预留或内容无效')
      const result = { id: event.resultId, text: event.text }
      if (record.state === 'completed') {
        if (record.request.helperTaskId !== event.helperTaskId || JSON.stringify(record.request.result) !== JSON.stringify(result)) throw new Error('同一接力返回了不同结果')
        return
      }
      if (record.waitingRunId && !this.options.runExited?.(record.waitingRunId)) throw new Error('原协助执行尚未真实退出，结果保留同编号重试')
      if (!this.options.delegatedResult) throw new Error('宿主未接入接力结果')
      // The immutable reservation is already local: do not copy its original text into every result envelope.
      const request: PeerRequest = { ...record.request, helperTaskId: event.helperTaskId, result, state: 'result_ready' }
      this.options.delegatedResult(request, record.helperTaskId)
      this.save('peer_delegations', record.id, { ...record, state: 'completed', request })
      return
    }
    if (event.kind === 'abandon') {
      const requests = this.options.peers.abandonExternal(auth, event)
      for (const p of requests.filter(item => item.parentRequestId)) {
        const root = this.options.peers.root(p.rootId)!
        this.queue(root.botId, p.groupId, p.initiatorBotId, { id: wireId('delegated-cancel', p.id), kind: 'delegated', requestId: p.id, parentRequestId: p.parentRequestId!, error: '接力协助任务已停止', rootId: root.id })
      }
      return
    }
    if (event.kind === 'offer') {
      const { grant } = event, p = grant?.request
      if (!p || p.helperBotId !== auth.targetBotId || grant.rootBotId !== auth.botId || (!p.parentRequestId && p.initiatorBotId !== auth.botId) || !Array.isArray(p.path) || p.depth < 1 || p.depth > 2 || p.path.length !== p.depth + 1 || p.path[0] !== grant.rootBotId || p.path[p.path.length - 1] !== p.helperBotId || new Set(p.path).size !== p.path.length || p.groupId !== auth.groupId || p.epoch !== auth.epoch || !boundedId(p.id) || !boundedId(p.digest) || !boundedId(grant.ownerPhoneId) || !Number.isSafeInteger(grant.sourceSeq) || !Number.isFinite(grant.remainingMs) || grant.remainingMs <= 0 || grant.remainingMs > 600_000 || typeof p.text !== 'string' || p.text.length > 8000) throw new Error('远端根预留与真实收件人不符')
      const old = this.incoming(p.id)
      if (old) {
        if (old.grant.request.digest !== p.digest || old.rootMachineId !== auth.machineId) throw new Error('原预留身份或内容已改变')
        return
      }
      const incoming: PeerIncoming = { id: p.id, grant, targetBotId: auth.targetBotId, rootMachineId: auth.machineId, challenge: randomUUID(), deadline: this.now() + grant.remainingMs, leaseUntil: 0, state: 'pending' }
      this.save('peer_incoming', p.id, { ...incoming, lastProbeAt: this.now() })
      this.probe(incoming)
      return
    }
    if (event.kind === 'probe') {
      const p = this.options.peers.get(event.requestId), root = p && this.options.peers.root(p.rootId)
      if (!p || !root || auth.botId !== p.helperBotId || auth.targetBotId !== root.botId || !boundedId(event.challenge)) throw new Error('探测并非原协助端发给根宿主')
      try {
        this.options.peers.requireCurrent(p.id)
        this.queue(root.botId, p.groupId, p.helperBotId, { id: wireId('permit',event.challenge), kind: 'permit', requestId: p.id, challenge: event.challenge, digest: p.digest, validForMs: Math.min(PEER_LEASE_MS, root.expiresAt - this.now()) })
      } catch {
        this.queue(root.botId, p.groupId, p.helperBotId, { id: wireId('cancel',event.challenge), kind: 'cancel', requestId: p.id, reason: '根任务、期限或授权已改变' })
      }
      return
    }
    if (event.kind === 'permit') {
      const incoming = this.requireIncoming(auth, event.requestId)
      if (incoming.state === 'cancelled' || incoming.state === 'completed' || event.challenge !== incoming.challenge || this.now() - (incoming.lastProbeAt ?? 0) >= PEER_LEASE_MS || event.digest !== incoming.grant.request.digest || !Number.isFinite(event.validForMs) || event.validForMs <= 0 || event.validForMs > PEER_LEASE_MS || this.now() >= incoming.deadline || !this.options.source(incoming.grant, incoming.targetBotId)) throw new Error('根宿主入场确认已过期、来源不可见或被改写')
      const leaseUntil = Math.min(incoming.deadline, this.now() + event.validForMs)
      const helperTaskId = incoming.helperTaskId ?? this.options.accept(incoming.grant, incoming.targetBotId)
      if (!boundedId(helperTaskId)) throw new Error('协助端未真正落账')
      this.save('peer_incoming', incoming.id, { ...incoming, helperTaskId, leaseUntil, state: 'accepted' })
      this.queue(incoming.targetBotId, auth.groupId, incoming.grant.rootBotId, { id: wireId('accepted',incoming.id), kind: 'accepted', requestId: incoming.id, helperTaskId, digest: incoming.grant.request.digest })
      return
    }
    if (event.kind === 'accepted') {
      this.options.peers.acceptExternalHelper(auth, event.requestId, event.helperTaskId, event.digest)
      return
    }
    if (event.kind === 'result') {
      this.options.peers.acceptExternalResult(auth, event, request => {
        const parent = request.parentRequestId ? this.options.peers.get(request.parentRequestId) : undefined
        if (parent?.externalHelper) {
          const root = this.options.peers.root(request.rootId)!
          this.queue(root.botId, request.groupId, request.initiatorBotId, { id: wireId('delegated-result', request.id), kind: 'delegated_result', requestId: request.id, parentRequestId: parent.id, digest: request.digest, helperTaskId: request.helperTaskId!, resultId: request.result!.id, text: request.result!.text, rootId: root.id })
        } else this.options.result(request)
      })
      return
    }
    if (event.kind === 'cancel') {
      const incoming = this.requireIncoming(auth, event.requestId)
      if (incoming.state !== 'cancelled') {
        if (incoming.helperTaskId) this.options.cancel(incoming.helperTaskId)
        this.save('peer_incoming', incoming.id, { ...incoming, state: 'cancelled', leaseUntil: 0, error: event.reason.slice(0, 500) })
      }
      return
    }
    throw new Error('未知协作事件')
  }
  private requireIncoming(auth: PeerAuth, requestId: string): PeerIncoming {
    const incoming = this.incoming(requestId)
    if (!incoming || incoming.grant.rootBotId !== auth.botId || incoming.rootMachineId !== auth.machineId || incoming.targetBotId !== auth.targetBotId || incoming.grant.request.groupId !== auth.groupId || incoming.grant.request.epoch !== auth.epoch) throw new Error('并非原根宿主的确认')
    return incoming
  }
  private probe(incoming: PeerIncoming) {
    this.queue(incoming.targetBotId, incoming.grant.request.groupId, incoming.grant.rootBotId, { id: wireId('probe',incoming.challenge), kind: 'probe', requestId: incoming.id, challenge: incoming.challenge })
  }
  async complete(helperTaskId: string, resultId: string, text: string): Promise<void> {
    const incoming = this.all<PeerIncoming>('peer_incoming').find(row => row.helperTaskId === helperTaskId)
    if (incoming?.state === 'completed') {
      if (incoming.result?.id !== resultId || incoming.result.text !== text) throw new Error('同一协作提交了不同结果')
      await this.flush(); return
    }
    if (!incoming || !this.current(helperTaskId) || !boundedId(resultId) || !text.trim() || text.length > 8000) throw new Error('外部协作租约或结果已失效')
    const p = incoming.grant.request
    this.queue(incoming.targetBotId, p.groupId, incoming.grant.rootBotId, { id: wireId('result',p.id), kind: 'result', requestId: p.id, helperTaskId, resultId, text, digest: p.digest })
    this.save('peer_incoming', incoming.id, { ...incoming, state: 'completed', result: { id: resultId, text } })
    await this.flush()
  }
  async tick(): Promise<void> {
    for (const incoming of this.all<PeerIncoming>('peer_incoming')) {
      if (!['pending', 'accepted'].includes(incoming.state)) continue
      if (this.now() >= incoming.deadline) {
        if (incoming.helperTaskId) this.options.cancel(incoming.helperTaskId)
        this.save('peer_incoming', incoming.id, { ...incoming, state: 'cancelled', leaseUntil: 0, error: '协作已到期' })
      } else if ((incoming.state === 'pending' || incoming.leaseUntil - this.now() <= PEER_LEASE_MS / 2) && (incoming.lastProbeAt ?? 0) + PEER_LEASE_MS / 2 <= this.now()) {
        const renewed = { ...incoming, challenge: randomUUID(), lastProbeAt: this.now() }
        this.save('peer_incoming', incoming.id, renewed); this.probe(renewed)
      }
    }
    await this.flush()
  }
  flush(): Promise<void> {
    if (this.flushing) return this.flushing
    const run = (async () => {
      // Sending a frame can enqueue another one while this flush is awaiting IO.
      // Drain newly queued frames too; attempted frames retain the retry backoff.
      for (;;) {
        const ready = this.all<Outgoing>('peer_wire_outbox').filter(row => row.lastAttemptAt === undefined || row.lastAttemptAt + 5000 <= this.now())
        if (!ready.length) break
        for (const row of ready) {
          this.save('peer_wire_outbox', row.id, { ...row, lastAttemptAt: this.now() })
          try { await this.options.send(row.from, row.groupId, row.target, row.event) } catch { /* Durable ID is retried after reconnect. */ }
        }
      }
    })()
    this.flushing = run.finally(() => { this.flushing = undefined })
    return this.flushing
  }
}
