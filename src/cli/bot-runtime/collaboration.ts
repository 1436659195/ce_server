import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import type { RemoteGrantOperation, RemoteCollaborationScope } from '../remote-grants'

export const COLLABORATION_LIMITS = { requests: 6, depth: 2, durationMs: 10 * 60_000 } as const
export interface CollaborationBindings {
  /** All bindings come from authenticated host state, never model-returned claims. */
  task(taskId: string): { botId: string; ownerPhoneId: string; revision: number; active: boolean } | undefined
  humanRoot(sourceId: string, actorPhoneId: string, taskId: string): boolean
  now?(): number
}
export interface CollaborationRoot {
  id: string; taskId: string; taskRevision: number; botId: string; ownerPhoneId: string
  sourceId: string; createdAt: number; expiresAt: number; used: number; cancelled: boolean
}
export interface CollaborationScope {
  taskId: string; taskRevision: number; helperBotId: string; beneficiaryBotId: string
  providerId: string; directory: string; operations: RemoteGrantOperation[]; expiresAt: number
}
export interface CollaborationProposal {
  id: string; rootId: string; parentRequestId?: string; initiatorBotId: string; ownerPhoneId: string
  scope: CollaborationScope; scopeDigest: string; depth: number; path: string[]; expiresAt: number
  revision: number; status: 'pending' | 'approving' | 'approved' | 'rejected' | 'revoked' | 'expired' | 'cancelled'
  createdAt: number; updatedAt: number; approvalRevision?: number
  resultId?: string;
  providerReceipt?: CollaborationProviderReceipt; revocationPending?: boolean; error?: string
}
export interface CollaborationProviderReceipt {
  grantId: string; providerId: string; helperBotId: string; scopeDigest: string; expiresAt: number
}
export interface CollaborationOrchestrator {
  /** Idempotent by proposal.id. Issue exact scope on the authenticated provider; keep ticket secrets outside this ledger. */
  issue(proposal: CollaborationProposal): Promise<CollaborationProviderReceipt>
  /** Register ticket with the actual helper, and return its acknowledged binding, not a local optimistic flag. */
  register(proposal: CollaborationProposal, receipt: CollaborationProviderReceipt): Promise<{ grantId: string; helperBotId: string; scopeDigest: string }>
  /** Must revoke at the actual provider. Local deletion is not a successful acknowledgement. */
  revoke(receipt: CollaborationProviderReceipt): Promise<void>
}
export interface CollaborationPropose extends CollaborationScope {
  actorBotId: string; rootId: string; requestId: string; parentRequestId?: string
}
export interface CollaborationControl {
  actorPhoneId: string; requestId: string; expectedRevision: number; action: 'approve' | 'reject' | 'revoke'
}
export function collaborationGrantScope(p: CollaborationProposal): RemoteCollaborationScope {
  return { requestId: p.id, taskId: p.scope.taskId, initiatorBotId: p.initiatorBotId, helperBotId: p.scope.helperBotId, beneficiaryBotId: p.scope.beneficiaryBotId, operations: p.scope.operations, expiresAt: p.scope.expiresAt, revision: p.scope.taskRevision }
}

function identifier(value: string): boolean { return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\r\n\0]/u.test(value) }

/** Per-root ledger on the existing runtime connection. Remote descendants must reserve here, never on a cloned root. */
export class CollaborationStore {
  constructor(private readonly db: Database, private readonly bindings: CollaborationBindings) {
    for (const table of ['collaboration_roots', 'collaboration_requests']) db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)))`)
  }
  private now(): number { return this.bindings.now?.() ?? Date.now() }
  private transaction<T>(fn: () => T): T { return this.db.transaction(fn).immediate() }
  private read<T>(table: string, id: string): T | undefined {
    const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as { body: string } | null
    return row ? JSON.parse(row.body) : undefined
  }
  private save<T extends { id: string }>(table: string, record: T): void {
    this.db.query(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(record.id, JSON.stringify(record))
  }
  root(id: string): CollaborationRoot | undefined { return this.read('collaboration_roots', id) }
  get(id: string): CollaborationProposal | undefined { return this.read('collaboration_requests', id) }
  list(taskId?: string): CollaborationProposal[] {
    return (this.db.query('SELECT body FROM collaboration_requests ORDER BY rowid').all() as { body: string }[])
      .map(row => JSON.parse(row.body) as CollaborationProposal).filter(p => taskId === undefined || p.scope.taskId === taskId)
  }
  private taskCurrent(root: CollaborationRoot): void {
    const task = this.bindings.task(root.taskId)
    if (!task || !task.active || task.botId !== root.botId || task.ownerPhoneId !== root.ownerPhoneId || task.revision !== root.taskRevision) throw new Error('原任务已停止、权限或版本变化')
  }
  private liveRoot(rootId: string): CollaborationRoot {
    const root = this.root(rootId)
    if (!root || root.cancelled) throw new Error('协作根已取消或不存在')
    if (this.now() >= root.expiresAt) throw new Error('协作根已到期')
    this.taskCurrent(root)
    return root
  }
  start(input: { id: string; taskId: string; sourceId: string; actorPhoneId: string }): CollaborationRoot {
    return this.transaction(() => {
      const task = this.bindings.task(input.taskId)
      if (![input.id, input.taskId, input.sourceId, input.actorPhoneId].every(identifier) || !task?.active || task.ownerPhoneId !== input.actorPhoneId || !this.bindings.humanRoot(input.sourceId, input.actorPhoneId, input.taskId)) throw new Error('缺少真实主人人类委托')
      const existingSource = (this.db.query("SELECT id FROM collaboration_roots WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.sourceId')=?").get(input.taskId, input.sourceId) as { id: string } | null)
      if (existingSource && existingSource.id !== input.id) throw new Error('同一人类委托已有关联协作根，不能重置额度')
      const old = this.root(input.id)
      if (old) {
        if (old.taskId !== input.taskId || old.sourceId !== input.sourceId || old.ownerPhoneId !== input.actorPhoneId || old.taskRevision !== task.revision) throw new Error('协作根身份或版本变化')
        return old
      }
      const now = this.now()
      const root: CollaborationRoot = { id: input.id, taskId: input.taskId, taskRevision: task.revision, botId: task.botId, ownerPhoneId: task.ownerPhoneId, sourceId: input.sourceId, createdAt: now, expiresAt: now + COLLABORATION_LIMITS.durationMs, used: 0, cancelled: false }
      this.save('collaboration_roots', root); return root
    })
  }
  propose(input: CollaborationPropose): CollaborationProposal {
    return this.transaction(() => {
      const root = this.liveRoot(input.rootId)
      const parent = input.parentRequestId ? this.get(input.parentRequestId) : undefined
      if (input.parentRequestId && (!parent || parent.rootId !== root.id || ['rejected', 'revoked', 'cancelled', 'expired'].includes(parent.status))) throw new Error('父协作不存在或失效')
      const actor = parent ? parent.scope.helperBotId : root.botId
      if (input.actorBotId !== actor) throw new Error('协作发起身份不符')
      const path = parent?.path ?? [root.botId]
      if (path.includes(input.helperBotId)) throw new Error('协作循环：不能返回已在链上的数字人')
      const depth = (parent?.depth ?? 0) + 1
      if (depth > COLLABORATION_LIMITS.depth) throw new Error('协作深度超出上限')
      if (input.taskId !== root.taskId || input.taskRevision !== root.taskRevision || input.beneficiaryBotId !== root.botId) throw new Error('协作任务或版本不符')
      if (![input.requestId, input.helperBotId, input.providerId].every(identifier)) throw new Error('协作对象无效')
      if (typeof input.directory !== 'string' || !input.directory.startsWith('/') || input.directory.length > 1000 || /[\\\r\n\0]/u.test(input.directory) || input.directory !== '/' && input.directory.slice(1).split('/').some(p => !p || p === '.' || p === '..')) throw new Error('协作目录必须是明确的规范绝对路径')
      if (!Array.isArray(input.operations) || !input.operations.length || input.operations.some(op => !['read', 'write', 'execute'].includes(op)) || new Set(input.operations).size !== input.operations.length) throw new Error('协作操作范围无效')
      if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= this.now() || input.expiresAt > root.expiresAt || parent && input.expiresAt > parent.expiresAt) throw new Error('协作期限无效或超出根期限')
      const scope: CollaborationScope = { taskId: input.taskId, taskRevision: input.taskRevision, helperBotId: input.helperBotId, beneficiaryBotId: input.beneficiaryBotId, providerId: input.providerId, directory: input.directory, operations: [...input.operations].sort(), expiresAt: input.expiresAt }
      const scopeDigest = createHash('sha256').update(JSON.stringify({ rootId: root.id, requestId: input.requestId, initiatorBotId: actor, parentRequestId: input.parentRequestId ?? null, scope })).digest('hex')
      const old = this.get(input.requestId)
      if (old) { if (old.scopeDigest !== scopeDigest) throw new Error('同一协作请求范围已变化，需要新申请'); return old }
      if (root.used >= COLLABORATION_LIMITS.requests) throw new Error('协作根请求额度已用完')
      const now = this.now()
      const proposal: CollaborationProposal = { id: input.requestId, rootId: root.id, parentRequestId: input.parentRequestId, initiatorBotId: actor, ownerPhoneId: root.ownerPhoneId, scope, scopeDigest, depth, path: [...path, input.helperBotId], expiresAt: input.expiresAt, revision: 1, status: 'pending', createdAt: now, updatedAt: now }
      this.save('collaboration_roots', { ...root, used: root.used + 1 }); this.save('collaboration_requests', proposal)
      return proposal
    })
  }
  private update(proposal: CollaborationProposal, patch: Partial<CollaborationProposal>): CollaborationProposal {
    const result = { ...proposal, ...patch, revision: proposal.revision + 1, updatedAt: this.now() }
    this.save('collaboration_requests', result); return result
  }
  authorize(requestId: string, scopeDigest: string): CollaborationProposal {
    const proposal = this.get(requestId)
    if (!proposal || proposal.scopeDigest !== scopeDigest || proposal.status !== 'approved' || this.now() >= proposal.expiresAt) throw new Error('协作未获有效批准')
    this.liveRoot(proposal.rootId)
    this.parentsCurrent(proposal)
    return proposal
  }
  /** Commit only DB task/outbox updates in onAccept, on this same connection; never perform network work in it. */
  acceptResult(input: { requestId: string; resultId: string; actorBotId: string; scopeDigest: string; taskRevision: number }, onAccept?: (proposal: CollaborationProposal) => void): { duplicate: boolean; proposal: CollaborationProposal } {
    return this.transaction(() => {
      const proposal = this.authorize(input.requestId, input.scopeDigest)
      if (!identifier(input.resultId) || input.actorBotId !== proposal.scope.helperBotId || input.taskRevision !== proposal.scope.taskRevision) throw new Error('协作结果身份或任务版本不符')
      if (proposal.resultId) {
        if (proposal.resultId !== input.resultId) throw new Error('同一协作已经接收其他结果，不能重复推进')
        return { duplicate: true, proposal }
      }
      onAccept?.(proposal)
      return { duplicate: false, proposal: this.update(proposal, { resultId: input.resultId }) }
    })
  }
  async control(input: CollaborationControl, adapter?: CollaborationOrchestrator): Promise<CollaborationProposal> {
    const selected = this.transaction(() => {
      const p = this.get(input.requestId)
      if (!p || p.ownerPhoneId !== input.actorPhoneId || this.bindings.task(p.scope.taskId)?.ownerPhoneId !== input.actorPhoneId) throw new Error('只有原任务主人可以批准或撤销')
      // Same exact approval retry must not issue another grant after a lost RPC response.
      if (input.action === 'approve' && p.status === 'approved' && p.approvalRevision === input.expectedRevision) return this.authorize(p.id, p.scopeDigest)
      if (p.revision !== input.expectedRevision) throw new Error('协作版本已变化，请刷新')
      if (input.action === 'reject' || input.action === 'revoke') {
        for (const child of this.descendants(p.id)) this.update(child, { status: 'cancelled', revocationPending: !!child.providerReceipt })
        return this.update(p, { status: input.action === 'reject' ? 'rejected' : 'revoked', revocationPending: !!p.providerReceipt })
      }
      if (input.action !== 'approve') throw new Error('未知协作控制')
      this.liveRoot(p.rootId)
      if (this.now() >= p.expiresAt) throw new Error('协作申请已到期')
      if (p.status !== 'pending' || p.revocationPending) throw new Error('协作当前不能批准或提供端撤销尚未确认')
      if (!adapter) return this.update(p, { error: '提供端签发与协助端登记尚未接通，仍待批准' })
      return this.update(p, { status: 'approving', approvalRevision: input.expectedRevision, error: undefined })
    })
    if (input.action !== 'approve') {
      for (const child of this.descendants(selected.id)) await this.revokeReceipt(child, adapter)
      return this.revokeReceipt(selected, adapter)
    }
    if (selected.status !== 'approving' || !adapter) return selected
    let receipt = selected.providerReceipt
    try {
      receipt ??= await adapter.issue(structuredClone(selected))
      // Persist even malformed receipts so cleanup knows a potentially issued grant exists.
      this.transaction(() => {
        const current = this.get(selected.id)!
        this.update(current, { providerReceipt: receipt, revocationPending: true })
      })
      this.checkApproval(selected, receipt)
      const registered = await adapter.register(structuredClone(selected), receipt)
      this.checkApproval(selected, receipt)
      if (registered.grantId !== receipt.grantId || registered.helperBotId !== selected.scope.helperBotId || registered.scopeDigest !== selected.scopeDigest) throw new Error('协助端登记未确认原批准范围')
      return this.transaction(() => {
        const current = this.get(selected.id)!
        this.checkApproval(selected, receipt!)
        return this.update(current, { status: 'approved', revocationPending: false, error: undefined })
      })
    } catch (error) {
      const current = this.get(selected.id)!
      const failed = this.update(current, { status: current.status === 'approving' ? 'pending' : current.status, error: (error as Error).message, ...(receipt ? { providerReceipt: receipt, revocationPending: true } : {}) })
      return this.revokeReceipt(failed, adapter)
    }
  }
  private descendants(requestId: string): CollaborationProposal[] {
    const found: CollaborationProposal[] = []
    const parents = new Set([requestId])
    for (let depth = 0; depth < COLLABORATION_LIMITS.depth; depth++) {
      for (const p of this.list()) if (p.parentRequestId && parents.has(p.parentRequestId) && !parents.has(p.id)) { found.push(p); parents.add(p.id) }
    }
    return found
  }
  private parentsCurrent(proposal: CollaborationProposal): void {
    let parentId = proposal.parentRequestId
    while (parentId) {
      const parent = this.get(parentId)
      if (!parent || parent.status !== 'approved' || this.now() >= parent.expiresAt) throw new Error('上游协作未获批准或已失效')
      parentId = parent.parentRequestId
    }
  }
  private checkApproval(selected: CollaborationProposal, receipt: CollaborationProviderReceipt): void {
    const current = this.get(selected.id)
    if (!current || current.status !== 'approving' || current.approvalRevision !== selected.approvalRevision) throw new Error('批准已取消或被后续控制替代')
    this.liveRoot(selected.rootId)
    this.parentsCurrent(selected)
    if (this.now() >= selected.expiresAt || !identifier(receipt.grantId) || receipt.providerId !== selected.scope.providerId || receipt.helperBotId !== selected.scope.helperBotId || receipt.scopeDigest !== selected.scopeDigest || receipt.expiresAt !== selected.expiresAt) throw new Error('提供端未确认原批准范围')
  }
  private async revokeReceipt(p: CollaborationProposal, adapter?: CollaborationOrchestrator): Promise<CollaborationProposal> {
    if (!p.providerReceipt || !p.revocationPending || !adapter) return p
    try {
      await adapter.revoke(p.providerReceipt)
      const current = this.get(p.id)!
      return this.update(current, { revocationPending: false, providerReceipt: undefined })
    } catch (error) {
      const current = this.get(p.id)!
      return this.update(current, { revocationPending: true, error: `提供端撤销尚未确认：${(error as Error).message}` })
    }
  }
  pendingRevocations(): CollaborationProposal[] { return this.list().filter(p => p.revocationPending && p.status !== 'approving') }
  async retryRevocations(adapter: CollaborationOrchestrator): Promise<CollaborationProposal[]> {
    const results: CollaborationProposal[] = []
    for (const p of this.pendingRevocations()) results.push(await this.revokeReceipt(p, adapter))
    return results
  }
  async cancelRoot(rootId: string, actorPhoneId: string, adapter?: CollaborationOrchestrator): Promise<CollaborationProposal[]> {
    const affected = this.transaction(() => {
      const root = this.root(rootId)
      if (!root || root.ownerPhoneId !== actorPhoneId) throw new Error('只有主人可以取消协作根')
      this.save('collaboration_roots', { ...root, cancelled: true })
      return this.list(root.taskId).filter(p => p.rootId === rootId && !['rejected', 'revoked', 'expired', 'cancelled'].includes(p.status))
        .map(p => this.update(p, { status: 'cancelled', revocationPending: !!p.providerReceipt }))
    })
    const results: CollaborationProposal[] = []
    for (const p of affected) results.push(await this.revokeReceipt(p, adapter))
    return results
  }
  /** Run after restart and on a timer before dispatch. Approval interruption never becomes success. */
  async sweep(adapter?: CollaborationOrchestrator): Promise<void> {
    this.transaction(() => {
      for (const proposal of this.list()) {
        if (['rejected', 'revoked', 'expired', 'cancelled'].includes(proposal.status)) continue
        try {
          this.liveRoot(proposal.rootId)
          if (this.now() >= proposal.expiresAt) throw new Error('协作已到期')
        } catch {
          this.update(proposal, { status: 'expired', revocationPending: !!proposal.providerReceipt })
        }
      }
    })
    if (adapter) await this.retryRevocations(adapter)
  }
  async recover(adapter?: CollaborationOrchestrator): Promise<CollaborationProposal[]> {
    this.transaction(() => {
      for (const p of this.list()) {
        if (['rejected', 'revoked', 'expired', 'cancelled'].includes(p.status)) continue
        let invalid = this.now() >= p.expiresAt
        try { this.liveRoot(p.rootId) } catch { invalid = true }
        if (invalid) this.update(p, { status: 'expired', revocationPending: !!p.providerReceipt })
        else if (p.status === 'approving') this.update(p, { status: 'pending', error: '批准交接被中断，需核对后重试', revocationPending: !!p.providerReceipt })
      }
    })
    if (adapter) await this.retryRevocations(adapter)
    return this.list()
  }
}
