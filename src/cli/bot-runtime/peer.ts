import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { COLLABORATION_LIMITS, type CollaborationRoot } from './collaboration'

export interface PeerTask { id: string; botId: string; ownerPhoneId: string; groupId: string; revision: number; active: boolean }
export interface PeerBindings {
  task(id: string): PeerTask | undefined
  member(groupId: string, botId: string): { machineId: string; epoch: number; active: boolean } | undefined
  humanRoot(sourceId: string, taskId: string): boolean
  canShare(taskId: string, groupId: string, epoch: number): boolean
  runExited(runId: string): boolean
  now?(): number
}
export interface PeerRoot extends CollaborationRoot { groupId: string; epoch: number }
export interface PeerRequest {
  id: string; rootId: string; parentRequestId?: string; taskId: string; taskRevision: number
  initiatorBotId: string; helperBotId: string; ownerPhoneId: string; groupId: string; epoch: number
  text: string; digest: string; depth: number; path: string[]; expiresAt: number
  state: 'reserved' | 'accepted' | 'result_ready' | 'completed' | 'cancelled' | 'expired'
  createdAt: number; externalHelper?: boolean; helperTaskId?: string; waitingRunId?: string; exitConfirmed?: boolean
  result?: { id: string; text: string }; error?: string; cancellationAccepted?: boolean
}
/** These fields must be taken from authenticated relay metadata, not encrypted body claims. */
export interface PeerAuth { botId: string; machineId: string; groupId: string; epoch: number; targetBotId: string }
export interface PeerDelivery {
  id: string; requestId: string; rootId: string; kind: 'peer_request' | 'peer_result' | 'peer_cancel'
  groupId: string; epoch: number; fromBotId: string; targetBotId: string; text: string; resultId?: string
  state: 'pending' | 'sent' | 'delivered'; attempts: number; lastAttemptAt?: number
}
const validId = (s: string) => typeof s === 'string' && !!s && s.length <= 200 && !/[\r\n\0]/u.test(s)
const validText = (s: string) => typeof s === 'string' && !!s.trim() && s.length <= 8000

/** Public peer messages use the existing database and human-root budget, never a directory grant. */
export class PeerStore {
  constructor(private readonly db: Database, private readonly bindings: PeerBindings) {
    for (const table of ['collaboration_roots', 'peer_roots', 'peer_requests', 'peer_outbox']) db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY,body TEXT NOT NULL CHECK(json_valid(body)))`)
  }
  private now() { return this.bindings.now?.() ?? Date.now() }
  private tx<T>(fn: () => T): T { return this.db.transaction(fn).immediate() }
  private read<T>(table: string, id: string): T | undefined {
    const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as {body:string} | null
    return row ? JSON.parse(row.body) : undefined
  }
  private save<T extends {id:string}>(table: string, value: T): void {
    this.db.query(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id, JSON.stringify(value))
  }
  private all<T>(table: string): T[] { return (this.db.query(`SELECT body FROM ${table} ORDER BY rowid`).all() as {body:string}[]).map(r => JSON.parse(r.body)) }
  root(id: string): PeerRoot | undefined {
    const scope = this.read<{id:string;groupId:string;epoch:number}>('peer_roots', id)
    const root = this.read<CollaborationRoot>('collaboration_roots', id)
    return scope && root ? {...root, groupId:scope.groupId, epoch:scope.epoch} : undefined
  }
  requireCurrent(requestId:string):PeerRequest {
    const p=this.get(requestId)
    if(!p || ['cancelled','expired'].includes(p.state)) throw new Error('协作请求不存在或已失效')
    this.current(p.rootId);this.member(p.groupId,p.initiatorBotId,p.epoch);this.member(p.groupId,p.helperBotId,p.epoch)
    if (p.parentRequestId) {
      const parent = this.get(p.parentRequestId)
      if (!parent || !['accepted', 'result_ready'].includes(parent.state)) throw new Error('父协作已停止或完成')
      this.member(parent.groupId, parent.helperBotId, parent.epoch)
      if (!parent.externalHelper && parent.helperTaskId && (!this.bindings.task(parent.helperTaskId)?.active || !this.bindings.canShare(parent.helperTaskId, parent.groupId, parent.epoch))) throw new Error('父协作任务或公开来源已失效')
    }
    return p
  }
  get(id: string): PeerRequest | undefined { return this.read('peer_requests', id) }
  list(taskId?: string): PeerRequest[] { return this.all<PeerRequest>('peer_requests').filter(p => !taskId || p.taskId === taskId || p.helperTaskId === taskId) }
  private member(groupId: string, botId: string, epoch: number) {
    const member = this.bindings.member(groupId, botId)
    if (!member?.active || member.epoch !== epoch) throw new Error('协作成员或会话版本已变化')
    return member
  }
  private current(rootId: string): PeerRoot {
    const root = this.root(rootId), task = root && this.bindings.task(root.taskId)
    // Allow normal task revision bumps (e.g. owner append) while the root task stays active in the same group;
    // stopping/cancelling/completing the root task still immediately invalidates peer work.
    if (!root || root.cancelled || this.now() >= root.expiresAt || !task?.active || task.botId !== root.botId || task.ownerPhoneId !== root.ownerPhoneId || task.groupId !== root.groupId || task.revision < root.taskRevision || !this.bindings.humanRoot(root.sourceId,root.taskId)) throw new Error('协作根不可用、任务已改变或人类委托已失效')
    this.member(root.groupId, root.botId, root.epoch)
    if (!this.bindings.canShare(root.taskId, root.groupId, root.epoch)) throw new Error('原任务材料不能向本群披露')
    return root
  }
  start(input: {id:string;taskId:string;sourceId:string;actorBotId:string}): PeerRoot {
    return this.tx(() => {
      const task = this.bindings.task(input.taskId)
      if (![input.id,input.taskId,input.sourceId,input.actorBotId].every(validId) || !task?.active || task.botId !== input.actorBotId || !this.bindings.humanRoot(input.sourceId,input.taskId)) throw new Error('普通协作需要真实人类根委托')
      const member = this.bindings.member(task.groupId,task.botId)
      if (!member?.active || !this.bindings.canShare(task.id,task.groupId,member.epoch)) throw new Error('本任务没有可公开的群协作范围')
      // Reuse a root already used by remote collaboration so there is only one six-request budget.
      const existing = this.all<CollaborationRoot>('collaboration_roots').find(r => r.taskId===task.id && r.sourceId===input.sourceId)
      const old = existing ?? this.read<CollaborationRoot>('collaboration_roots',input.id)
      if (old && (old.taskId!==task.id || old.sourceId!==input.sourceId || old.botId!==task.botId || old.ownerPhoneId!==task.ownerPhoneId || old.taskRevision!==task.revision || old.cancelled || old.expiresAt<=this.now())) throw new Error('原协作根已改变，不能重置额度或期限')
      const now = this.now()
      const root:CollaborationRoot = old ?? {id:input.id,taskId:task.id,taskRevision:task.revision,sourceId:input.sourceId,botId:task.botId,ownerPhoneId:task.ownerPhoneId,createdAt:now,expiresAt:now+COLLABORATION_LIMITS.durationMs,used:0,cancelled:false}
      const scope = this.read<{id:string;groupId:string;epoch:number}>('peer_roots',root.id)
      if (scope && (scope.groupId!==task.groupId || scope.epoch!==member.epoch)) throw new Error('原根的群成员版本已改变')
      this.save('collaboration_roots',root); this.save('peer_roots',{id:root.id,groupId:task.groupId,epoch:member.epoch})
      return {...root,groupId:task.groupId,epoch:member.epoch}
    })
  }
  request(input: {id:string;rootId:string;parentRequestId?:string;actorBotId:string;helperBotId:string;text:string}): PeerRequest {
    return this.tx(() => {
      const root = this.current(input.rootId), parent = input.parentRequestId ? this.get(input.parentRequestId) : undefined
      if (input.parentRequestId && (!parent || parent.rootId!==root.id || !['accepted','result_ready'].includes(parent.state))) throw new Error('父协作尚未接收或已失效')
      if (parent?.helperTaskId && !parent.externalHelper && !this.bindings.task(parent.helperTaskId)?.active) throw new Error('父协作任务已停止，不能继续接力')
      if (parent?.helperTaskId && !parent.externalHelper && !this.bindings.canShare(parent.helperTaskId,root.groupId,root.epoch)) throw new Error('父协作包含不能对群披露的材料')
      const actor = parent?.helperBotId ?? root.botId, path = parent?.path ?? [root.botId], depth=(parent?.depth??0)+1
      if (input.actorBotId!==actor || !validId(input.id) || !validId(input.helperBotId) || !validText(input.text)) throw new Error('协作发起身份或内容无效')
      if (path.includes(input.helperBotId) || depth>COLLABORATION_LIMITS.depth) throw new Error('协作路径循环或深度超限')
      this.member(root.groupId,actor,root.epoch); this.member(root.groupId,input.helperBotId,root.epoch)
      const digest=createHash('sha256').update(JSON.stringify([root.id,input.parentRequestId??null,actor,input.helperBotId,input.text])).digest('hex')
      const old=this.get(input.id)
      if (old) { if(old.digest!==digest) throw new Error('同一请求编号的范围已改变'); return old }
      if(root.used>=COLLABORATION_LIMITS.requests) throw new Error('人类根委托的协作额度已用完')
      const p:PeerRequest={id:input.id,rootId:root.id,parentRequestId:input.parentRequestId,taskId:root.taskId,taskRevision:root.taskRevision,initiatorBotId:actor,helperBotId:input.helperBotId,ownerPhoneId:root.ownerPhoneId,groupId:root.groupId,epoch:root.epoch,text:input.text,digest,depth,path:[...path,input.helperBotId],expiresAt:root.expiresAt,state:'reserved',createdAt:this.now()}
      this.save('collaboration_roots',{...root,used:root.used+1}); this.save('peer_requests',p)
      this.enqueue(p,'peer_request',actor,p.helperBotId,p.text)
      return p
    })
  }
  private authorize(auth:PeerAuth,p:PeerRequest,source:string,target:string): void {
    if(auth.botId!==source || auth.targetBotId!==target || auth.groupId!==p.groupId || auth.epoch!==p.epoch || this.member(p.groupId,source,p.epoch).machineId!==auth.machineId) throw new Error('协作消息真实发送者或目标不匹配')
    this.member(p.groupId,target,p.epoch)
  }
  /** Same-connection callback must create a real Bot-authored helper task; never synthesize an owner message. */
  acceptRequest(auth:PeerAuth,requestId:string,onAccept:(request:PeerRequest)=>string): {request:PeerRequest;duplicate:boolean} {
    return this.tx(() => {
      const p=this.get(requestId)
      if(!p) throw new Error('根宿主尚未确认请求，保留待处理，不能复制根额度')
      this.current(p.rootId); this.authorize(auth,p,p.initiatorBotId,p.helperBotId)
      if(p.helperTaskId && !['cancelled','expired'].includes(p.state)) return {request:p,duplicate:true}
      if(p.state!=='reserved') throw new Error('协作请求已取消或过期')
      const helperTaskId=onAccept(structuredClone(p))
      if(!validId(helperTaskId) || this.bindings.task(helperTaskId)?.botId!==p.helperBotId) throw new Error('协助端未建立真实Bot来源任务')
      const accepted={...p,state:'accepted' as const,helperTaskId}; this.save('peer_requests',accepted)
      this.ack(`${p.id}:peer_request`)
      return {request:accepted,duplicate:false}
    })
  }
  /** A different host acknowledges its real helper task; no local task or root counter is fabricated. */
  acceptExternalHelper(auth: PeerAuth, requestId: string, helperTaskId: string, digest: string): PeerRequest {
    return this.tx(() => {
      const p = this.requireCurrent(requestId), root = this.root(p.rootId)!
      this.authorize(auth, p, p.helperBotId, root.botId)
      if (p.digest !== digest || !validId(helperTaskId)) throw new Error('远端协作确认与原预留不符')
      if (p.helperTaskId) {
        if (p.helperTaskId !== helperTaskId) throw new Error('协助端重复创建了不同任务')
        return p
      }
      if (p.state !== 'reserved') throw new Error('原协作预留已失效')
      const accepted = { ...p, helperTaskId, externalHelper: true, state: 'accepted' as const }
      this.save('peer_requests', accepted); this.ack(`${p.id}:peer_request`)
      return accepted
    })
  }
  reserveExternalChild(auth: PeerAuth, input: { id: string; parentRequestId: string; helperTaskId: string; parentDigest: string; helperBotId: string; text: string }): PeerRequest {
    return this.tx(() => {
      const parent = this.requireCurrent(input.parentRequestId), root = this.root(parent.rootId)!
      this.authorize(auth, parent, parent.helperBotId, root.botId)
      if (!parent.externalHelper || parent.helperTaskId !== input.helperTaskId || parent.digest !== input.parentDigest) throw new Error('接力并非原协助任务')
      return this.request({ id: input.id, rootId: root.id, parentRequestId: parent.id, actorBotId: auth.botId, helperBotId: input.helperBotId, text: input.text })
    })
  }
  abandonExternal(auth: PeerAuth, input: { requestId: string; helperTaskId: string; digest: string }): PeerRequest[] {
    return this.tx(() => {
      const p = this.get(input.requestId), root = p && this.root(p.rootId)
      if (!p || !root) throw new Error('协作预留不存在')
      this.authorize(auth, p, p.helperBotId, root.botId)
      if (!p.externalHelper || p.helperTaskId !== input.helperTaskId || p.digest !== input.digest) throw new Error('取消并非原协助任务')
      return this.list().filter(item => item.id === p.id || item.parentRequestId === p.id).map(item => this.cancel(item, 'cancelled', '协助任务已停止'))
    })
  }
  acceptExternalResult(auth: PeerAuth, result: { requestId: string; helperTaskId: string; resultId: string; text: string; digest: string }, apply: (request: PeerRequest) => void): PeerRequest {
    return this.tx(() => {
      const p = this.get(result.requestId), root = p && this.root(p.rootId)
      if (!p || !root) throw new Error('远端结果没有原预留')
      this.authorize(auth, p, p.helperBotId, root.botId)
      if (p.digest !== result.digest || p.helperTaskId !== result.helperTaskId || !validId(result.resultId) || !validText(result.text)) throw new Error('远端协作结果与原任务不符')
      if (p.result && (p.result.id !== result.resultId || p.result.text !== result.text)) throw new Error('同一协作返回了不同结果')
      if (p.state === 'completed') return p
      this.requireCurrent(p.id)
      if (!['accepted', 'result_ready'].includes(p.state)) throw new Error('协作已停止或尚未接收')
      const ready = { ...p, state: 'result_ready' as const, result: { id: result.resultId, text: result.text } }
      this.save('peer_requests', ready)
      if (p.waitingRunId && !p.exitConfirmed) throw new Error('原执行尚未确认退出，结果将以同编号重试')
      apply(ready)
      const completed = { ...ready, state: 'completed' as const }
      this.save('peer_requests', completed)
      return completed
    })
  }
  beginWait(requestId:string,actorBotId:string,taskId:string,runId:string):PeerRequest {
    return this.tx(() => {
      const p=this.get(requestId)
      if(!p || p.initiatorBotId!==actorBotId || !validId(runId) || taskId!==(p.parentRequestId ? this.get(p.parentRequestId)?.helperTaskId : p.taskId)) throw new Error('等待必须关联本数字人的原执行任务')
      this.current(p.rootId)
      if (!['reserved','accepted','result_ready'].includes(p.state)) throw new Error('协作已完成，不能重新等待')
      if(p.waitingRunId && p.waitingRunId!==runId) throw new Error('已有等待执行，不能替换退出凭据')
      const next={...p,waitingRunId:runId,exitConfirmed:false};this.save('peer_requests',next);return next
    })
  }
  confirmExit(requestId:string):PeerRequest {
    return this.tx(() => {
      const p=this.get(requestId)
      if(!p?.waitingRunId || !this.bindings.runExited(p.waitingRunId)) throw new Error('等待执行尚未确认退出，不能释放槽位')
      const next={...p,exitConfirmed:true};this.save('peer_requests',next);return next
    })
  }
  result(input:{requestId:string;resultId:string;actorBotId:string;helperTaskId:string;text:string}):PeerRequest {
    return this.tx(() => {
      const p=this.get(input.requestId)
      if(!p || p.helperBotId!==input.actorBotId || p.helperTaskId!==input.helperTaskId || !validId(input.resultId) || !validText(input.text)) throw new Error('协作结果身份或内容无效')
      this.current(p.rootId); this.member(p.groupId,p.helperBotId,p.epoch)
      if(!this.bindings.canShare(input.helperTaskId,p.groupId,p.epoch)) throw new Error('协作结果来源不允许在本群披露')
      if(p.result) { if(p.result.id!==input.resultId || p.result.text!==input.text) throw new Error('协作已有不同结果，不能重复推进'); return p }
      if(p.state!=='accepted') throw new Error('请求尚未接收或已失效')
      const next={...p,state:'result_ready' as const,result:{id:input.resultId,text:input.text}};this.save('peer_requests',next)
      this.enqueue(next,'peer_result',p.helperBotId,p.initiatorBotId,input.text,input.resultId)
      return next
    })
  }
  acceptResult(auth:PeerAuth,requestId:string,resultId:string,onAccept:(request:PeerRequest)=>void):{request:PeerRequest;duplicate:boolean;deferred:boolean} {
    return this.tx(() => {
      const p=this.get(requestId)
      if(!p || !p.result || p.result.id!==resultId) throw new Error('协作结果尚未在根宿主确认')
      this.authorize(auth,p,p.helperBotId,p.initiatorBotId)
      if(p.state==='completed') return {request:p,duplicate:true,deferred:false}
      this.current(p.rootId)
      if(p.state!=='result_ready') throw new Error('协作已取消或过期')
      if(p.waitingRunId && !p.exitConfirmed) return {request:p,duplicate:false,deferred:true}
      onAccept(structuredClone(p))
      const completed={...p,state:'completed' as const};this.save('peer_requests',completed);this.ack(`${p.id}:peer_result`)
      return {request:completed,duplicate:false,deferred:false}
    })
  }
  private enqueue(p:PeerRequest,kind:PeerDelivery['kind'],fromBotId:string,targetBotId:string,text:string,resultId?:string) {
    this.save('peer_outbox',{id:`${p.id}:${kind}`,requestId:p.id,rootId:p.rootId,kind,groupId:p.groupId,epoch:p.epoch,fromBotId,targetBotId,text,resultId,state:'pending' as const,attempts:0})
  }
  private ack(id:string) { const d=this.read<PeerDelivery>('peer_outbox',id);if(d)this.save('peer_outbox',{...d,state:'delivered' as const}) }
  pendingDeliveries():PeerDelivery[] { return this.all<PeerDelivery>('peer_outbox').filter(d=>d.state!=='delivered' && (d.state==='pending'||(d.lastAttemptAt??0)+30_000<=this.now())) }
  delivered(id:string):void { this.tx(()=>{const d=this.read<PeerDelivery>('peer_outbox',id);if(d&&d.state!=='delivered')this.save('peer_outbox',{...d,state:'sent' as const,attempts:d.attempts+1,lastAttemptAt:this.now()})}) }
  private cancel(p:PeerRequest,state:'cancelled'|'expired',reason:string):PeerRequest {
    if(['completed','cancelled','expired'].includes(p.state))return p
    const next={...p,state,error:reason};this.save('peer_requests',next)
    this.ack(`${p.id}:peer_request`);this.ack(`${p.id}:peer_result`)
    this.enqueue(next,'peer_cancel',p.initiatorBotId,p.helperBotId,reason)
    return next
  }
  cancelRoot(rootId:string,actorBotId:string):PeerRequest[] {
    return this.tx(()=>{
      const root=this.root(rootId)
      if(!root||root.botId!==actorBotId)throw new Error('只有原发起数字人可以取消根')
      this.save('collaboration_roots',{...root,cancelled:true})
      return this.list().filter(p=>p.rootId===rootId).map(p=>this.cancel(p,'cancelled','人类根委托已取消'))
    })
  }
  acceptCancel(auth:PeerAuth,requestId:string,onCancel:(request:PeerRequest)=>void):PeerRequest {
    return this.tx(()=>{const p=this.get(requestId);if(!p)throw new Error('请求尚未确认');this.authorize(auth,p,p.initiatorBotId,p.helperBotId);if(!['cancelled','expired'].includes(p.state))throw new Error('根宿主尚未确认取消');if(p.cancellationAccepted)return p;onCancel(structuredClone(p));const accepted={...p,cancellationAccepted:true};this.save('peer_requests',accepted);this.ack(`${p.id}:peer_cancel`);return accepted})
  }
  recover():PeerRequest[] {
    return this.tx(()=>this.list().filter(p=>!['completed','cancelled','expired'].includes(p.state)).flatMap(p=>{
      try{this.requireCurrent(p.id);return []}catch{return [this.cancel(p,this.now()>=p.expiresAt?'expired':'cancelled','根任务、成员或期限已失效')]}
    }))
  }
}
