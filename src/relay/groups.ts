/**
 * GroupRegistry —— 群聊注册表(relay 侧纯逻辑,可假 WS 单测,与 Hub 同哲学)。
 *
 * 职责:群/成员/邀请/密文消息的登记与路由。GroupFrame(9) 的所有 op 在此处理:
 *   - **信封可读,正文不可读**:只解析 GroupEnvelope(groupId/op/reqId)与路由元数据
 *     (成员表/群名),消息正文 ct 是群钥密文,本模块从不解密(E2E 定案,见
 *     ce-platform docs/plans/2026-11-19-agent-group-chat-design.md §3)。
 *   - **from 由 hub 钳定,不信客户端**:phone 发帖 → 按连接 phoneId 解析其 human 成员;
 *     ce 发帖 → 校验 memberId 的 machineId 归属(防跨机冒名;同机进程互信与 ce 现状一致)。
 *   - **seq 单调**:relay 统一分配;消息按 seq 追加存储,成员断线靠 group-sync 按 seq 补,
 *     不做离线缓冲(msgs 库即真源)。
 *   - **未读不发纪律**:post 携带发送方 readUpTo,落后于他人最新 → 拒 new_messages
 *     并附带那些消息(已替其标读)。
 *
 * 持久化经 Hub 注入的 load/save 回调(加密落盘,与 sid/token state 同机制);
 * wire 编解码复用 shared/frame(本模块只见信封 JSON 串)。
 */
import { createHash, randomBytes } from 'node:crypto'
import { CustodyError, custodyEnvelopeForMessage, custodyInventoryDigest, type CustodyAck } from '../shared/custody'
import type { RelayCustodyController, CustodyHistory } from './messaging/custody'
import {
  GROUP_LIMITS,
  type GroupAckReq,
  type GroupBotPurgeReq,
  type GroupEnvelope,
  type GroupAgentCodeInfo,
  type GroupHireInfo,
  type GroupInvite,
  type GroupJoinReq,
  type GroupLeaveReq,
  type GroupMember,
  type GroupCommandersSetReq,
  type GroupKickReq,
  type GroupMeta,
  type GroupMetaEvent,
  type GroupPostReq,
  type GroupRoleSetReq,
  type GroupKeyRotateReq,
  type GroupRevokeReq,
  type GroupResult,
  type GroupSnapshot,
  type GroupStoredMsg,
  type GroupSyncReq,
} from '../shared/group'

/** 群成员连接的最小 WS 接口(与 hub.RelayWS 结构兼容;本地重声明避免循环依赖)。 */
interface GroupWS {
  send(data: string): void
}

/** Hub 提供的上下文(连接身份 + 发送 + 持久化回调)。 */
export interface GroupRegistryCtx {
  invitePrefix?(room: string): string
  visitorDomain?(src: GroupWS): string | undefined
  custody?: RelayCustodyController
  control?:import('./messaging/control').MessagingControl
  authorizeOwner?(src: GroupWS, ownerId: string): boolean
  signedState?(roomId: string): Promise<import('./messaging/control').RoomControlState | undefined>
  /** 连接身份(未注册 ws → undefined)。cid 即被控机标识(register(cid) 的同一标识)。 */
  meta(src: GroupWS): { role: 'cli' | 'phone' | 'guest'; phoneId?: string; cid?: string } | undefined
  /** 发原始 wire 字符串(实现内自 try/catch)。 */
  send(ws: GroupWS, data: string): void
  /** 读持久化全文(无 → null);写全文(明文,由 Hub 负责加密)。 */
  loadState(): string | null
  saveState(plain: string): void
  /** Optional incremental per-group persistence (e.g. SqliteGroupRegistryStore) to avoid rewriting every group on each message. */
  saveGroup?(groupId: string, bodyJson: string): void
  deleteGroup?(groupId: string, dissolvedInfo?: unknown): void
}

/** 内存中的群状态(成员/opKeys 用 Map,持久化时转数组)。 */
interface GroupStore {
  visitorDomains?: Record<string, string>
  signedMode?:boolean
  pendingPost?: { eventId:string;message:GroupStoredMsg;dedupKey:string;markRead?:boolean }
  meta: GroupMeta
  /** Removed v2 seats preserve identity/windows, never participate in active fanout. */
  archivedMembers?: Map<string, GroupMember>
  ownerPhoneId: string
  members: Map<string, GroupMember>
  msgs: GroupStoredMsg[]
  seq: number
  /** 消息库裁剪后剩余的最小 seq(sync 早于此的按 baseSeq 钳制)。 */
  baseSeq: number
  opKeys: Map<string, number>
  invites: GroupInvite[]
  /** 群钥密文槽(memberId → slot;成员机离线时暂存,连上即转,转达即焚)。relay 不解槽。 */
  slots: Map<string, string>
  pastSlots?: Record<string, Record<number, string>>
  /** 雇佣码(网页访客凭据;随房间存续,group-hire-set 轮换即换)。缺省 = 未开门。 */
  hire?: { code: string; createdAt: number }
  /** 外部 agent 接入码(2026-11-20 2-2):一码一座 —— 首个 pair 绑定 memberId,同码重连即重绑。 */
  agentCodes: Array<{ code: string; memberId?: string; createdAt: number }>
}

/** 单群存量上限(防无限增长;裁剪只掉最旧,seq 连续性由 baseSeq 记录)。 */
const MAX_STORED_MSGS = 5000

/** 邀请码字符集(去易混淆 I/L/O/0/1),8 位 XXXX-XXXX。 */
const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

function randId(n = 8): string {
  return randomBytes(n).toString('hex')
}

function inviteCode(): string {
  const bytes = randomBytes(8)
  const chars = Array.from(bytes, (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length])
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

function now(): number {
  return Date.now()
}

function err(code: string, message: string): GroupResult {
  return { reqId: '', ok: false, error: { code, message } }
}

/** 客户端可发起的 op(relay 单向下发的四个排除在外)。 */
type ClientOp = Exclude<
  import('../shared/group').GroupOp,
  'group-msg' | 'group-meta' | 'group-result' | 'group-keyslot' | 'vault-read' | 'vault-response' | import('../shared/custody').CustodyOp | import('../shared/messaging-event').MessagingEventOp
>

/** 连接身份(hub wsMeta 的形状;本地重声明避免循环依赖)。 */
type Ctx = { role: 'cli' | 'phone' | 'guest'; phoneId?: string; cid?: string }

const directReads = new Set(['group-sync', 'group-ack', 'group-direct-close', 'group-storage-capabilities'])
const directOps = new Set([...directReads, 'group-invite', 'group-join', 'group-post', 'group-revoke', 'group-key-rotate'])

export class GroupRegistry {
  admissionPeers: string[] = []
  private groups = new Map<string, GroupStore>()
  private routes = new Map<string, { local: string; remote: string }>()
  private dissolved = new Map<string, { ownerPhoneId: string; machineIds: string[]; phoneIds: string[] }>()
  /** 群 → 在线成员连接(任何 op 触达即挂上;断开即摘除;离线靠 sync 补)。 */
  private fanout = new Map<string, Set<GroupWS>>()
  /** 连接 → 它代表的成员键([groupId, memberId]):断开时反查清理 + 群钥槽定向转发。 */
  private connMembers = new Map<GroupWS, Array<[string, string]>>()
  /** 内存已退群但尚未确认落盘的成员；只供原身份重试，不参与收发鉴权。 */
  private pendingLeaves = new Map<string, Map<string, GroupMember>>()
  private pendingJoins = new Map<string, Set<Promise<unknown>>>()
  private readonly ctx: GroupRegistryCtx

  constructor(ctx: GroupRegistryCtx) {
    this.ctx = ctx
    this.load()
  }

  // ─── 持久化(v1 groups-state,键 = groupId;复用 hub 的加密落盘)────────────────

  private load(): void {
    try {
      const raw = this.ctx.loadState()
      if (!raw) return
      const o = JSON.parse(raw) as { routes?: Array<[string, {local: string; remote: string}]>; dissolved?: Array<[string, { ownerPhoneId: string; machineIds: string[]; phoneIds: string[] }]>; v?: number; groups?: Array<{ id: string } & Record<string, unknown>> }
      if (o.v !== 1 || !Array.isArray(o.groups)) return
      this.dissolved = new Map(o.dissolved ?? [])
      this.routes = new Map(o.routes ?? [])
      for (const s of o.groups) {
        if (!s?.id) continue
        const hire = s.hire as { code: string; createdAt: number } | undefined
        this.groups.set(s.id, {
          meta: s.meta as GroupMeta,
          visitorDomains: s.visitorDomains as GroupStore['visitorDomains'],
          signedMode:s.signedMode===true,
          pendingPost:s.pendingPost as GroupStore['pendingPost'],
          archivedMembers: new Map((s.archivedMembers as [string, GroupMember][]) ?? []),
          ownerPhoneId: s.ownerPhoneId as string,
          members: new Map(s.members as [string, GroupMember][]),
          msgs: (s.msgs as GroupStoredMsg[]) ?? [],
          seq: (s.seq as number) ?? 0,
          baseSeq: (s.baseSeq as number) ?? (s.msgs as GroupStoredMsg[])?.[0]?.seq ?? 1,
          opKeys: new Map((s.opKeys as [string, number][]) ?? []),
          invites: (s.invites as GroupInvite[]) ?? [],
          slots: new Map((s.slots as [string, string][]) ?? []),
          pastSlots: s.pastSlots as GroupStore['pastSlots'],
          hire,
          agentCodes: (s.agentCodes as Array<{ code: string; memberId?: string; createdAt: number }>) ?? [],
        })
      }
    } catch {
      /* 损坏 → 空(与 hub.loadState 同兜底) */
    }
  }

  private serializeGroup(id: string, g: GroupStore) {
    return {
      id,
      meta: g.meta,
      visitorDomains: g.visitorDomains,
      signedMode: g.signedMode,
      pendingPost: g.pendingPost,
      archivedMembers: Array.from(g.archivedMembers?.entries() ?? []),
      ownerPhoneId: g.ownerPhoneId,
      members: Array.from(g.members.entries()),
      msgs: g.msgs,
      seq: g.seq,
      baseSeq: g.baseSeq,
      opKeys: Array.from(g.opKeys.entries()),
      invites: g.invites,
      slots: Array.from(g.slots.entries()),
      pastSlots: g.pastSlots,
      hire: g.hire,
      agentCodes: g.agentCodes,
    }
  }

  private save(groupId?: string): boolean {
    try {
      if (groupId && this.ctx.saveGroup) {
        const g = this.groups.get(groupId)
        if (g) this.ctx.saveGroup(groupId, JSON.stringify(this.serializeGroup(groupId, g)))
        else if (this.ctx.deleteGroup) this.ctx.deleteGroup(groupId, this.dissolved.get(groupId))
        return true
      }
      const groups = Array.from(this.groups.entries()).map(([id, g]) => this.serializeGroup(id, g))
      this.ctx.saveState(JSON.stringify({ v: 1, groups, dissolved: [...this.dissolved], routes: [...this.routes] }))
      return true
    } catch {
      /* 本次内存仍有效；需要持久化确认的操作据 false 返回可重试错误。 */
      return false
    }
  }

  // ─── 生命周期 ──────────────────────────────────────────────────────────────

  /** 连接断开:从所有群扇出集摘除(成员资格与消息保留;presence 由 lastSeenAt 推导)。 */
  onClose(ws: GroupWS): void {
    for (const set of this.fanout.values()) set.delete(ws)
    this.connMembers.delete(ws)
  }

  /** 供测试断言的只读视图。 */
  groupIds(): string[] {
    return Array.from(this.groups.keys())
  }
  ownsRoom(ownerId:string,roomId:string):boolean { return this.groups.get(roomId)?.ownerPhoneId===ownerId }
  connectionIsMember(src:GroupWS,roomId:string,memberId:string):boolean {
    const g=this.groups.get(roomId),id=this.ctx.meta(src)
    return !!g&&!!id&&this.member(id,g,memberId,src)?.memberId===memberId
  }
  controlRoomState(roomId:string):import('./messaging/control').RoomControlState|undefined {
    const g=this.groups.get(roomId)
    if(!g)return undefined
    const members=[...g.members.values()]
    return {roomId,ownerId:g.ownerPhoneId,version:1,membershipEpoch:g.meta.membershipEpoch??1,keyEpoch:g.meta.keyEpoch??1,members:members.map(member=>member.memberId),
      memberOwners:Object.fromEntries(members.flatMap(member=>{const owner=member.human?member.phoneId:member.ownerPhoneId;return owner?[[member.memberId,owner]]:[]})),
      memberProfiles:Object.fromEntries(members.map(member=>{const accountId=member.human?member.phoneId:member.botId;return[member.memberId,{name:member.name,human:member.human===true,...(accountId?{accountId}:{}),...(member.machineId?{deviceId:member.machineId}:{})}]})),
      keyRotationRequired:g.meta.keyRotationRequired}
  }
  fenceSignedRoom(state:import('./messaging/control').RoomControlState):void {
    const g=this.groups.get(state.roomId)
    // A second Relay may know this room only through the shared control authority.
    if(!g)return
    if(g.ownerPhoneId!==state.ownerId)throw new CustodyError('not_room_owner')
    if (g.meta.kind === 'person-dm' || g.meta.kind === 'external-dm') throw new CustodyError('upgrade_required', '私聊请继续使用当前通信协议')
    const previous=g.signedMode;g.signedMode=true
    if(!this.save()){g.signedMode=previous;throw new CustodyError('storage_error')}
  }
  private async assertLegacyRoom(roomId:string):Promise<void>{
    if(this.groups.get(roomId)?.signedMode||this.ctx.control&&await this.ctx.control.room(roomId))throw new CustodyError('upgrade_required','this room requires signed messaging events')
  }
  custodyPublished(ownerId:string,roomId:string,eventId:string,digest:string):boolean {
    const g=this.groups.get(roomId)
    return g?.ownerPhoneId===ownerId && g.msgs.some(message=>message.eventId===eventId && message.ciphertextDigest===digest)===true
  }
  custodyHistory(ownerId:string,roomId:string,throughSeq?:number):CustodyHistory {
    const g=this.groups.get(roomId)
    if(!g || g.ownerPhoneId!==ownerId)throw new CustodyError('custody_forbidden')
    if(g.meta.storageMode)throw new CustodyError('storage_already_upgraded')
    const through=throughSeq ?? g.seq
    if(!Number.isSafeInteger(through)||through<0||through>g.seq)throw new CustodyError('invalid_inventory_cursor')
    const envelopes=g.msgs.filter(message=>message.seq<=through).map(message=>custodyEnvelopeForMessage(ownerId,roomId,message))
    return {envelopes,throughSeq:through,baseSeq:g.baseSeq,count:envelopes.length,inventoryDigest:custodyInventoryDigest(envelopes)}
  }
  notifyStoragePresence(ownerId:string):void {
    if(!this.ctx.custody)return
    for(const [groupId,g] of this.groups)if(g.ownerPhoneId===ownerId&&g.meta.storageMode==='custody-v1') this.broadcast(groupId,{op:'group-meta',groupId,payload:{event:'offline-buffer-updated',groupId,meta:g.meta,offlineBuffer:this.ctx.custody.status(ownerId,groupId)} satisfies GroupMetaEvent})
  }
  onCustodyStored(ack:CustodyAck):void {
    const g=this.groups.get(ack.roomId)
    if(!g||g.ownerPhoneId!==ack.ownerId||g.meta.storageMode!=='custody-v1')return
    if(g.pendingPost?.eventId===ack.eventId&&!this.ctx.control) {
      try { this.commitCustodyPost(ack.roomId,g) } catch { /* retained for the sender's exact retry */ }
    }
    const message=g.msgs.find(message=>message.eventId===ack.eventId)
    if(message && message.ct && custodyEnvelopeForMessage(ack.ownerId,ack.roomId,message).digest===ack.digest) {
      message.ct='';message.custodyStored=true;this.save()
    }
    if(message?.ciphertextDigest===ack.digest)this.ctx.custody?.notifyCommitted(ack.ownerId,ack.roomId,ack.eventId,ack.digest)
  }

  // ─── 入口 ──────────────────────────────────────────────────────────────────

  /**
   * 处理一条 GroupFrame 载荷(信封 JSON 串,hub 已从帧 payload 解出)。
   * 返回 true=已按群帧处理(含错误应答);false=不是合法群帧(交回 hub 兜底路由)。
   */
  handle(src: GroupWS, envelopeJson: string): boolean {
    let env: GroupEnvelope
    try {
      env = JSON.parse(envelopeJson) as GroupEnvelope
    } catch {
      this.reply(src, err('no_group', '信封不是合法 JSON'))
      return true
    }
    if (!env.op || typeof env.op !== 'string') {
      this.reply(src, err('no_group', '缺 op'))
      return true
    }
    // relay→客户端方向的 op 不收(防伪造广播/伪造群钥槽)
    if (env.op === 'group-msg' || env.op === 'group-meta' || env.op === 'group-result' || env.op === 'group-keyslot') {
      this.reply(src, err('no_group', `${env.op} 是 relay 单向下发 op`))
      return true
    }
    const id:Ctx|undefined = this.guestShims.has(src) ? {role:'guest'} : this.ctx.meta(src)
    if (!id) {
      this.reply(src, err('not_member', '连接未注册'), env.reqId)
      return true
    }
    const fn = (this.ops as Record<string, (src: GroupWS, id: Ctx, env: GroupEnvelope) => void>)[env.op]
    if (!fn) {
      this.reply(src, err('no_group', `未知 op=${env.op}`), env.reqId)
      return true
    }
    const closed = env.groupId && this.dissolved.get(env.groupId)
    if (closed) {
      const owner = id.role === 'phone' && id.phoneId === closed.ownerPhoneId
      const participant = owner || id.role === 'phone' && closed.phoneIds.includes(id.phoneId ?? '') || id.role === 'cli' && closed.machineIds.includes(id.cid ?? '')
      if (env.op === 'group-dissolve' && owner) this.reply(src, { reqId: env.reqId ?? '', ok: true }, env.reqId)
      else {
        if (participant) this.send(src, { op: 'group-meta', groupId: env.groupId, payload: { event: 'dissolved', groupId: env.groupId! } satisfies GroupMetaEvent })
        this.reply(src, err(participant ? 'group_dissolved' : 'no_group', participant ? '群已解散，不能继续发送或执行任务' : '群不存在'), env.reqId)
      }
      return true
    }
    const write=!['group-sync','group-list','group-membership-resolve','group-ack','group-storage-capabilities','group-revoke'].includes(env.op)
    const roomId = env.op === 'group-join' ? this.findInvite((env.payload as GroupJoinReq)?.inviteCode)?.groupId : env.groupId
    if (env.op === 'group-join' && env.groupId && env.groupId !== roomId) {
      this.reply(src, err('code_invalid', '邀请码与目标会话不匹配'), env.reqId)
      return true
    }
    const dispatch = () => {
      const room = roomId && this.groups.get(roomId)
      if (room && (room.meta.directClosed && !directReads.has(env.op) || room.meta.kind === 'person-dm' && !directOps.has(env.op)))
        return this.reply(src, err('not_member', room.meta.directClosed ? '联系已解除' : '好友私聊不支持此操作'), env.reqId)
      fn.call(this, src, id, env)
    }
    if(write&&roomId){
      if(this.groups.get(roomId)?.signedMode){this.reply(src,err('upgrade_required','该房间已启用签名通信协议'),env.reqId);return true}
      if(this.ctx.control){
        const pending=this.assertLegacyRoom(roomId).then(dispatch).catch(error=>this.reply(src,err(error instanceof CustodyError?error.code:'quota_authority_unavailable',String(error)),env.reqId))
        if(env.op==='group-join'&&id.cid){const joins=this.pendingJoins.get(id.cid)??new Set();joins.add(pending);this.pendingJoins.set(id.cid,joins);void pending.finally(()=>{joins.delete(pending);if(!joins.size)this.pendingJoins.delete(id.cid!)})}
        return true
      }
    }
    dispatch()
    return true
  }

  private reply(src: GroupWS, result: GroupResult, reqId?: string): void {
    result.reqId = reqId ?? result.reqId
    this.send(src, { op: 'group-result', payload: result })
  }

  private broadcast(groupId: string, env: GroupEnvelope): void {
    const set = this.fanout.get(groupId)
    if (!set) return
    const wire = this.wire(env)
    for (const ws of set) {
      try {
        this.ctx.send(ws, wire)
      } catch {
        /* ws 已关 */
      }
    }
  }

  private send(ws: GroupWS, env: GroupEnvelope): void {
    try {
      this.ctx.send(ws, this.wire(env))
    } catch {
      /* ws 已关 */
    }
  }

  /** 信封 → wire 字符串(与 frame.ts 同形:{type:9,payload:base64(json)};此处直接产串省一次编解码)。 */
  private wire(env: GroupEnvelope): string {
    return JSON.stringify({ type: 9, payload: Buffer.from(JSON.stringify(env), 'utf8').toString('base64') })
  }

  // ─── 成员解析(hub 钳定 from)────────────────────────────────────────────────

  /** phone → 其 human 成员;guest → 断言 memberId(须 guest 成员);cli → 断言 memberId 校验
   *  machineId,或按 cid 唯一成员。 */
  private member(id: Ctx, g: GroupStore, asserted?: string, src?: GroupWS, members = g.members): GroupMember | undefined {
    if (g.meta.directClosed && id.role !== 'phone') return
    if (id.role === 'phone') {
      if (!id.phoneId) return undefined
      for (const m of members.values()) if (m.phoneId === id.phoneId) return m
      return undefined
    }
    if (id.role === 'guest') {
      const m = asserted ? members.get(asserted) : undefined
      // HTTP shim 的身份已由接入码验证；真实 WS 必须只使用自己已绑定的座位。
      const bound = src && (this.guestShims.has(src) || this.connMembers.get(src)?.some(([gid, mid]) => this.groups.get(gid) === g && mid === asserted))
      return m && m.guest && bound ? m : undefined
    }
    if (asserted) {
      const m = members.get(asserted)
      return m && m.machineId && m.machineId === id.cid ? m : undefined
    }
    for (const m of members.values()) if (!m.human && m.machineId === id.cid) return m
    return undefined
  }

  private fanoutAdd(groupId: string, ws: GroupWS): void {
    let set = this.fanout.get(groupId)
    if (!set) {
      set = new Set()
      this.fanout.set(groupId, set)
    }
    set.add(ws)
  }

  /** 记录「这条连接代表哪个成员」(断开清理 + 群钥槽定向转发用);flush 该成员的待转槽。 */
  private bindMember(groupId: string, memberId: string, ws: GroupWS): void {
    const list = this.connMembers.get(ws) ?? []
    if (!list.some(([g, m]) => g === groupId && m === memberId)) list.push([groupId, memberId])
    this.connMembers.set(ws, list)
    // 成员机连上瞬间,补投还没送到的群钥槽(转达即焚)
    const g = this.groups.get(groupId)
    const slot = g?.slots.get(memberId)
    if (g && slot) {
      this.send(ws, { op: 'group-keyslot', groupId, payload: { groupId, slot, ...(this.unified(g) ? { membershipEpoch: g.meta.membershipEpoch, keyEpoch: g.meta.keyEpoch } : {}) } })
      if (!this.unified(g)) { g.slots.delete(memberId); this.save() }
    }
  }

  /** 只摘除该座位；同连接仍代表的其他房间/身份继续接收。 */
  private unbindMember(groupId: string, memberId: string): void {
    for (const [ws, bindings] of this.connMembers) {
      if (!bindings.some(([gid, mid]) => gid === groupId && mid === memberId)) continue
      const remaining = bindings.filter(([gid, mid]) => gid !== groupId || mid !== memberId)
      if (remaining.length) this.connMembers.set(ws, remaining)
      else this.connMembers.delete(ws)
      if (!remaining.some(([gid]) => gid === groupId)) this.fanout.get(groupId)?.delete(ws)
    }
  }

  /** save 保存全表；确认成功后，补发此前因持久化失败而暂缓的退群通知。 */
  private finishPendingLeaves(): void {
    const pending = this.pendingLeaves
    this.pendingLeaves = new Map()
    for (const [groupId, members] of pending) {
      if (!this.groups.has(groupId)) continue
      for (const member of members.values()) {
        this.broadcast(groupId, { op: 'group-meta', groupId, payload: { event: 'member-left', groupId, member, meta: this.groups.get(groupId)!.meta } satisfies GroupMetaEvent })
        this.unbindMember(groupId, member.memberId)
        for (const cb of this.memberRemovedListeners) {
          try { cb(groupId, member.memberId) } catch { /* 观察者失败不回滚已保存的退群 */ }
        }
      }
    }
  }

  private unified(g: GroupStore): boolean { return g.meta.protocol === 2 }
  private currentMeta(g: GroupStore): GroupMeta { return { ...g.meta } }
  /** Membership affects who can decrypt future posts, so stale slots cannot survive it. */
  private changeMembership(g: GroupStore): void {
    this.archiveSlots(g)
    g.meta.membershipEpoch = (g.meta.membershipEpoch ?? 1) + 1
    g.meta.keyRotationRequired = true
    g.slots.clear()
  }
  private archiveSlots(g: GroupStore) {
    const epoch = g.meta.keyEpoch
    if (!epoch || !g.slots.size) return
    const epochs = new Set(g.msgs.map(m => m.keyEpoch))
    for (const [id, slot] of g.slots) {
      const member = g.members.get(id)
      if (!member || member.guest) continue
      const history = (g.pastSlots ??= {})[id] ??= {}
      if (epochs.has(epoch)) history[epoch] = slot
      for (const old of Object.keys(history)) if (!epochs.has(+old)) delete history[+old]
    }
  }
  private history(g: GroupStore, m: GroupMember, msgs: GroupStoredMsg[], src: GroupWS, groupId: string) {
    if (m.guest || !this.unified(g) || g.signedMode || g.meta.kind) return
    const first = m.historyFromSeq ?? 1
    if (!m.human) {
      for (const keyEpoch of new Set(msgs.map(msg => msg.keyEpoch))) {
        const slot = keyEpoch && g.pastSlots?.[m.memberId]?.[keyEpoch]
        if (slot) this.send(src, { op: 'group-keyslot', groupId, payload: { groupId, keyEpoch, slot } })
      }
      return
    }
    const formerMembers = [...g.archivedMembers?.values() ?? []].filter(a =>
      a.membershipWindows?.some(w => (w.toSeq ?? 0) >= first)).map(a => ({
        memberId: a.memberId, name: a.name, botId: a.botId, ownerPhoneId: a.ownerPhoneId,
        phoneId: a.phoneId, guest: a.guest, human: a.human, membershipWindows: a.membershipWindows,
        explicitReadUpTo: a.explicitReadUpTo, explicitReadSeqs: a.explicitReadSeqs, archivedReadSeqs: a.archivedReadSeqs
      }))
    const pastSlots: Record<number, string> = {}
    for (const msg of msgs) {
      const epoch = msg.keyEpoch
      const slot = epoch && g.pastSlots?.[m.memberId]?.[epoch]
      if (epoch && slot && msg.seq >= first) pastSlots[epoch] = slot
    }
    const missing: { memberId: string; epoch: number }[] = []
    if (m.phoneId === g.ownerPhoneId) {
      const epochs = new Map(g.msgs.map(msg => [msg.keyEpoch, msg.seq]))
      for (const member of g.members.values()) {
        if (!member.human || member.guest || !member.pubKey || member === m || !member.historyFromSeq) continue
        for (const [epoch, seq] of epochs) if (epoch && epoch < (g.meta.keyEpoch ?? 1) && seq >= member.historyFromSeq && !g.pastSlots?.[member.memberId]?.[epoch] && missing.length < 64)
          missing.push({ memberId: member.memberId, epoch })
      }
    }
    return { formerMembers, pastSlots, missing }
  }
  private departing(g: GroupStore, target: GroupMember) {
    return [...g.members.values()].filter(m => m === target ||
      target.human && !target.guest && target.phoneId && !m.human && m.ownerPhoneId === target.phoneId)
  }
  private removeSeats(g: GroupStore, members: GroupMember[]) {
    for (const member of members) {
      const windows = member.membershipWindows
      if (windows?.length) windows[windows.length - 1].toSeq = g.seq
      ;(g.archivedMembers ??= new Map()).set(member.memberId, structuredClone(member))
      g.members.delete(member.memberId)
      if (g.pastSlots) delete g.pastSlots[member.memberId]
      if (g.visitorDomains) delete g.visitorDomains[member.memberId]
      if (member.guest) g.agentCodes = g.agentCodes.filter(c => c.memberId !== member.memberId)
      if (member.human && member.phoneId) {
        g.meta.commanderIds = g.meta.commanderIds?.filter(cid => cid !== member.phoneId)
        g.invites = g.invites.filter(inv => inv.invitedPhoneId !== member.phoneId && inv.review?.inviter !== member.phoneId)
      }
    }
    this.changeMembership(g)
  }
  private announceDeparture(groupId: string, g: GroupStore, members: GroupMember[]) {
    for (const member of members) this.broadcast(groupId, { op: 'group-meta', groupId, payload: {
      event: 'member-left', groupId, member, meta: this.currentMeta(g),
    } satisfies GroupMetaEvent })
    for (const member of members) {
      this.unbindMember(groupId, member.memberId)
      for (const cb of this.memberRemovedListeners) { try { cb(groupId, member.memberId) } catch {} }
    }
  }
  private visibleMessages(g: GroupStore, m: GroupMember): GroupStoredMsg[] {
    return this.unified(g) && !m.human ? g.msgs.filter(msg => msg.seq >= (m.historyFromSeq ?? Number.MAX_SAFE_INTEGER)) : g.msgs
  }
  private mutateUnified(g: GroupStore, fn: () => void): boolean {
    const before = structuredClone(g)
    fn()
    if (this.save()) return true
    Object.assign(g, before)
    return false
  }

  // ─── op 实现(表驱动,与 handle 的分发对齐)────────────────────────────────────

  private stagedBots = new Map<string, { stamp: string; until: number }>()

  private async transfer(src: GroupWS, id: Ctx, p: import('../shared/group').BotTransfer) {
    if (!p || !['stage', 'commit'].includes(p.phase) || !Array.isArray(p.rooms) || p.rooms.length > 500 ||
        ![p.owner,p.sourceCid,p.targetCid,p.botId,p.digest,p.targetKey].every(v => typeof v === 'string' && v.length && v.length <= 256) ||
        Buffer.from(p.targetKey, 'base64').length !== 32 || p.targetCid === p.sourceCid || id.role !== 'cli' ||
        id.cid !== (p.phase === 'stage' ? p.targetCid : p.sourceCid) || !this.ctx.authorizeOwner?.(src,p.owner) ||
        this.ctx.visitorDomain?.(src)) throw Error('迁移需要同一中继、同一主人在线的两台机器')
    for (const room of p.rooms) {
      if (!room || typeof room.id !== 'string' || !this.groups.has(room.id)) throw Error('仅支持同一中继的会话迁移')
      await this.assertLegacyRoom(room.id)
    }
    if (!this.ctx.authorizeOwner?.(src,p.owner)) throw Error('迁移连接已断开')
    const seats = p.rooms.map(({id, memberId, epoch}) => {
      const g = this.groups.get(id)
      const member = g?.members.get(memberId)
      if (!g || !this.unified(g) || g.signedMode || !member || member.human || member.botId !== p.botId ||
          member.ownerPhoneId !== p.owner || ![p.sourceCid,p.targetCid].includes(member.machineId!) ||
          member.machineId === p.targetCid && member.pubKey !== p.targetKey) throw Error('仅支持本机拥有的协议 2 普通会话')
      return { id, g, member, epoch, old: { ...member }, slot: g.slots.get(memberId) }
    })
    if (seats.length && seats.every(({member}) => member.machineId === p.targetCid)) return
    if (seats.some(({g,member,epoch}) => member.machineId !== p.sourceCid || g.meta.keyEpoch !== epoch)) throw Error('群密钥或成员已变化，请重新导出')
    for (const [id,g] of this.groups) {
      for (const m of g.members.values()) {
        if (m.machineId === p.sourceCid && m.ownerPhoneId === p.owner && m.botId === p.botId &&
            !seats.some(s => s.id === id && s.member === m)) throw Error('成员列表尚未同步，请先刷新会话')
      }
    }
    const key = JSON.stringify([p.targetCid,p.botId])
    const stamp = JSON.stringify([p.owner,p.sourceCid,p.targetKey,p.digest,p.rooms.map(r => [r.id,r.memberId,r.epoch])])
    for (const [k,v] of this.stagedBots) if (v.until <= Date.now()) this.stagedBots.delete(k)
    if (p.phase === 'stage') {
      this.stagedBots.set(key,{stamp,until:Date.now() + 3600000})
      return
    }
    if (this.stagedBots.get(key)?.stamp !== stamp) throw Error('目标机暂存确认已过期，请重新暂存')
    for (const {g,member} of seats) {
      member.machineId = p.targetCid
      member.pubKey = p.targetKey
      g.slots.delete(member.memberId)
    }
    if (seats.length && !this.save()) {
      for (const {g,old,slot} of seats) {
        g.members.set(old.memberId,old)
        if (slot) g.slots.set(old.memberId,slot)
      }
      throw Error('中继保存失败，请重试')
    }
    for (const {id,member} of seats) {
      this.unbindMember(id,member.memberId)
      this.broadcast(id,{op:'group-meta',groupId:id,payload:{event:'member-joined',groupId:id,member}})
    }
  }

  private friends(a: string, b: string) {
    for (const g of this.groups.values()) {
      if (g.meta.kind !== 'person-dm' || g.meta.directClosed || g.members.size !== 2) continue
      const ids = [...g.members.values()].map(m => m.phoneId)
      if (a !== b && ids.includes(a) && ids.includes(b)) return true
    }
    return false
  }

  private setInvites(g: GroupStore, groupId: string, invites: GroupInvite[]) {
    const old = g.invites
    g.invites = invites.filter(i => i.expiresAt > now() && i.usesLeft > 0)
    if (this.save(groupId)) return true
    g.invites = old
    return false
  }

  private requestAdmission(g: GroupStore, groupId: string, inviter: string, phoneId: string, name: string, replace?: GroupInvite) {
    const active = g.invites.filter(i => i.review && i.expiresAt > now())
    if (active.some(i => i.invitedPhoneId === phoneId)) return err('member_exists', '该成员已有待处理的邀请')
    if (active.length >= GROUP_LIMITS.membersPerGroup) return err('too_many_members', '待处理邀请已满')
    const review = { id: randId(16), inviter, name, approved: this.friends(g.ownerPhoneId, phoneId), byCode: !!replace }
    const invite: GroupInvite = { groupId, code: (this.ctx.invitePrefix?.(groupId) ?? '') + inviteCode(),
      memberInvite: true, invitedPhoneId: phoneId, usesLeft: 2, expiresAt: now() + 86400000, review }
    if (!this.setInvites(g, groupId, [...g.invites.filter(i => i !== replace), invite])) return err('storage_error', '邀请未保存')
    return { ok: true, reqId: '', data: { pending: true } }
  }

  private ops: { [K in ClientOp]: (src: GroupWS, id: Ctx, env: GroupEnvelope) => void } = {
    'group-admission': (src, id, env) => {
      const { groupId, reqId } = env
      const { action, target, name, reviewId } = (env.payload ?? {}) as Record<string, string>
      const fail = (message: string) => this.reply(src, err('not_member', message), reqId)
      const ok = (data?: unknown) => this.reply(src, { ok: true, reqId: reqId ?? '', data })
      const phone = id.phoneId
      if (id.role !== 'phone' || !phone) return fail('请使用手机处理邀请')
      if (action === 'list') {
        const items = []
        for (const g of this.groups.values()) for (const inv of g.invites) {
          const r = inv.review
          if (!r || g.signedMode || inv.expiresAt <= now() || phone !== (r.approved ? inv.invitedPhoneId : g.ownerPhoneId)) continue
          const inviter = [...g.members.values()].find(m => m.phoneId === r.inviter)
          if (!inviter) continue
          items.push({ id: r.id, groupId: inv.groupId, title: g.meta.name, ownerId: g.ownerPhoneId, phoneId: inv.invitedPhoneId,
            inviter: inviter.name, name: r.name, byCode: r.byCode, expiresAt: inv.expiresAt, ...(r.approved && { code: inv.code }) })
        }
        return ok({ items, peers: this.ctx.visitorDomain?.(src) ? [] : this.admissionPeers })
      }
      const g = groupId && this.groups.get(groupId)
      if (!groupId || !g || !this.unified(g) || g.meta.kind || g.signedMode) return fail('该会话不支持成员邀请')
      if (action === 'invite' || action === 'assistant') {
        if (!this.member(id, g)?.human) return fail('仅群成员可以邀请')
        if (action === 'assistant') {
          const inv: GroupInvite = { groupId, memberInvite: true, invitedPhoneId: phone, usesLeft: 1, expiresAt: now() + 600000,
            code: (this.ctx.invitePrefix?.(groupId) ?? '') + inviteCode() }
          return this.setInvites(g, groupId, [...g.invites, inv]) ? ok(inv) : fail('邀请未保存')
        }
        if (typeof target !== 'string' || !target || target.length > 256 || typeof name !== 'string' || !name.trim() || name.length > 64) return fail('好友信息不完整')
        if ([...g.members.values()].some(m => m.phoneId === target)) return fail('该好友已在群中')
        return this.reply(src, this.requestAdmission(g, groupId, phone, target, name.trim()), reqId)
      }
      const inv = g.invites.find(i => i.review && i.review.id === reviewId && i.expiresAt > now())
      if (!inv?.review || phone !== (inv.review.approved ? inv.invitedPhoneId : g.ownerPhoneId)) return fail('邀请已失效或无权处理')
      if (action !== 'reject' && (action !== 'approve' || inv.review.approved)) return fail('无效操作')
      const next = g.invites.filter(i => i !== inv)
      if (action === 'approve') next.push({ ...inv, review: { ...inv.review, approved: true } })
      return this.setInvites(g, groupId, next) ? ok() : fail('审批未保存')
    },
    'group-bot-transfer': (src,id,env) => {
      void this.transfer(src,id,env.payload as import('../shared/group').BotTransfer)
        .then(() => this.reply(src,{ok:true,reqId:env.reqId ?? ''}))
        .catch(e => this.reply(src,err('not_member',e.message),env.reqId))
    },
    'group-direct-close': (src, id, env) => {
      const groupId = env.groupId, room = groupId && this.groups.get(groupId)
      if (!groupId || !room || id.role !== 'phone' || !this.member(id, room) ||
          !(room.meta.kind === 'person-dm' || room.meta.kind === 'external-dm' && room.ownerPhoneId === id.phoneId)) {
        this.reply(src, err('not_member', '只能解除本人参与的私聊'), env.reqId)
        return
      }
      if (!room.meta.directClosed) {
        if (!this.mutateUnified(room, () => {
          room.meta.directClosed = true
          room.meta.keyRotationRequired = false
          room.invites = []
          room.agentCodes = []
          delete room.hire
        })) {
          this.reply(src, err('storage_error', '解除关系未保存，请重试'), env.reqId)
          return
        }
        for (const member of room.members.values()) {
          if (!member.guest) continue
          this.unbindMember(groupId, member.memberId)
          for (const cb of this.memberRemovedListeners) { try { cb(groupId, member.memberId) } catch {} }
        }
        this.broadcast(groupId, { op: 'group-meta', groupId, payload: { event: 'direct-closed', groupId, meta: this.currentMeta(room) } satisfies GroupMetaEvent })
      }
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { meta: this.currentMeta(room) } })
    },
    'group-membership-resolve': (src,id,env) => {
      const payload=env.payload as {accountId?:unknown;ownerId?:unknown}|undefined
      if(id.role!=='cli'||!id.cid||typeof payload?.accountId!=='string'||!payload.accountId||payload.accountId.length>150||typeof payload.ownerId!=='string'||!payload.ownerId||Object.keys(payload).some(key=>!['accountId','ownerId'].includes(key))){this.reply(src,err('not_member','需要已认证的本机账号'),env.reqId);return}
      const accountId=payload.accountId,ownerId=payload.ownerId,cid=id.cid
      const ownerKnown=()=>this.ctx.authorizeOwner?.(src,ownerId)||[...this.groups.values()].some(group=>[...group.members.values(),...(group.archivedMembers?.values()??[])].some(member=>!member.human&&member.machineId===cid&&member.ownerPhoneId===ownerId))
      void Promise.allSettled([...(this.pendingJoins.get(cid)??[])]).then(async()=>{
        if(!ownerKnown())throw new Error('not_member')
        const rooms:Array<{roomId:string;member:GroupMember;meta:GroupMeta;signedOnly?:boolean}>=[]
        for(const [roomId,group]of this.groups){
          const member=[...group.members.values()].find(member=>!member.human&&member.machineId===cid&&member.botId===accountId&&member.ownerPhoneId===ownerId)
          if(!member)continue
          const state=await this.ctx.signedState?.(roomId)
          if(group.signedMode||state){
            if(!state)throw new Error('room_control_required')
            if(!state.members.includes(member.memberId)||(state.memberOwners as Record<string,string>|undefined)?.[member.memberId]!==ownerId)continue
            rooms.push({roomId,member:{...member},meta:{...group.meta,membershipEpoch:state.membershipEpoch,keyEpoch:state.keyEpoch,keyRotationRequired:state.keyRotationRequired},signedOnly:true})
          }else rooms.push({roomId,member:{...member},meta:{...group.meta}})
        }
        this.reply(src,{reqId:env.reqId??'',ok:true,data:{rooms}},env.reqId)
      }).catch(error=>this.reply(src,err(error instanceof Error?error.message:'membership_resolution_unavailable','成员确认暂不可用，请重试'),env.reqId))
    },
    'group-storage-capabilities':(src,id,env)=>{
      const g=env.groupId ? this.groups.get(env.groupId) : undefined
      const p=env.payload as {custody?:number;readCoverage?:number;memberId?:string}|undefined
      const member=g&&this.member(id,g,p?.memberId,src)
      if(!g||!member||p?.custody!==1||p.readCoverage!==1){this.reply(src,err('upgrade_required','当前成员需要支持custody和显式已读'),env.reqId);return}
      const before=member.storageCapability;member.storageCapability=1
      if(!this.save()){member.storageCapability=before;this.reply(src,err('storage_error','能力保存失败'),env.reqId);return}
      this.reply(src,{reqId:env.reqId??'',ok:true,data:{custodyVersion:1,storageMode:g.meta.storageMode??'legacy'}})
    },
    'group-storage-upgrade':(src,id,env)=>{
      const g=env.groupId ? this.groups.get(env.groupId) : undefined
      if(!g||id.role!=='phone'||id.phoneId!==g.ownerPhoneId){this.reply(src,err('not_member','只有群主能升级存储'),env.reqId);return}
      if(!this.ctx.custody){this.reply(src,err('upgrade_required','中继未启用持久托管'),env.reqId);return}
      if(g.meta.storageMode==='custody-v1'){this.reply(src,{reqId:env.reqId??'',ok:true,data:{storageMode:'custody-v1',offlineBuffer:this.ctx.custody.status(g.ownerPhoneId,env.groupId!)}});return}
      const p=env.payload as {v?:number;migration?:{throughSeq:number;inventoryDigest:string;deviceId:string}}|undefined
      if(p?.v!==1||[...g.members.values()].some(member=>member.storageCapability!==1)){this.reply(src,err('upgrade_required','所有当前成员须先声明新存储能力'),env.reqId);return}
      try{this.ctx.custody.validateMigration(g.ownerPhoneId,env.groupId!,p.migration!)}catch(error){this.reply(src,err(error instanceof CustodyError?error.code:'storage_migration_required',String(error)),env.reqId);return}
      const before=structuredClone(g)
      for(const message of g.msgs){message.eventId??=`legacy:${env.groupId}:${message.seq}`;message.postDigest??=this.postDigest(message);message.ciphertextDigest=custodyEnvelopeForMessage(g.ownerPhoneId,env.groupId!,message).digest;message.ct='';message.custodyStored=true}
      g.meta.storageMode='custody-v1'
      if(!this.save()){Object.assign(g,before);this.reply(src,err('storage_error','升级状态保存失败'),env.reqId);return}
      this.notifyStoragePresence(g.ownerPhoneId)
      this.reply(src,{reqId:env.reqId??'',ok:true,data:{storageMode:'custody-v1',offlineBuffer:this.ctx.custody.status(g.ownerPhoneId,env.groupId!)}})
    },
    'group-commanders-set': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g || !this.unified(g)) { this.reply(src, err('no_group', '需要新版群'), env.reqId); return }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) { this.reply(src, err('not_member', '只有群主能授予或调整指挥权'), env.reqId); return }
      const p = env.payload as GroupCommandersSetReq | undefined
      if (!p || !Array.isArray(p.commanderIds) || p.commanderIds.length > 30 || p.commanderIds.some(cid => typeof cid !== 'string' || !cid || cid.length > 256)) {
        this.reply(src, err('not_member', '指挥权名单格式无效'), env.reqId); return
      }
      const humanIds = new Set([...g.members.values()].filter(m => m.human && !m.guest && m.phoneId).map(m => m.phoneId!))
      const normalized = [...new Set(p.commanderIds)].filter(cid => cid !== g.ownerPhoneId)
      if (normalized.some(cid => !humanIds.has(cid))) {
        this.reply(src, err('not_member', '只能把指挥权授予当前在群的人类成员'), env.reqId); return
      }
      if (!this.mutateUnified(g, () => { g.meta.commanderIds = normalized })) { this.reply(src, err('storage_error', '指挥权保存失败'), env.reqId); return }
      this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'commanders-updated', groupId: env.groupId!, meta: this.currentMeta(g) } satisfies GroupMetaEvent })
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { meta: this.currentMeta(g) } })
    },
    'group-kick': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g || !this.unified(g)) { this.reply(src, err('no_group', '需要新版群'), env.reqId); return }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) { this.reply(src, err('not_member', '只有群主能移除成员'), env.reqId); return }
      const p = env.payload as GroupKickReq | undefined
      const target = p?.memberId ? g.members.get(p.memberId) : undefined
      if (!target) { this.reply(src, err('not_member', '目标成员不在群内'), env.reqId); return }
      if (target.human && target.phoneId === g.ownerPhoneId) { this.reply(src, err('owner_leave', '不能移除群主'), env.reqId); return }
      const removed = this.departing(g, target)
      const atomicRotate = Array.isArray(p?.slots)
      if (atomicRotate) {
        const remaining = [...g.members.values()].filter(m => !removed.includes(m))
        const remainingTargets = remaining.filter(m => !(m.human && m.phoneId === g.ownerPhoneId)).map(m => m.memberId).sort()
        const botOnlyTargets = remaining.filter(m => !m.human).map(m => m.memberId).sort()
        const slotIds = p!.slots!.map(x => x?.memberId).sort()
        const matchesTargets = JSON.stringify(slotIds) === JSON.stringify(remainingTargets) || JSON.stringify(slotIds) === JSON.stringify(botOnlyTargets)
        if (!Number.isSafeInteger(p!.keyEpoch) || p!.keyEpoch !== (g.meta.keyEpoch ?? 1) + 1 || !matchesTargets || p!.slots!.some(x => !x || typeof x.memberId !== 'string' || typeof x.slot !== 'string' || !x.slot || x.slot.length > 16000)) {
          this.reply(src, err('version_conflict', '原子踢人换锁的群钥版本或槽位无效'), env.reqId); return
        }
      }
      if (!this.mutateUnified(g, () => {
        this.removeSeats(g, removed)
        if (atomicRotate && p?.slots) {
          g.slots = new Map(p.slots.map(x => [x.memberId, x.slot]))
          g.meta.keyEpoch = p.keyEpoch!
          g.meta.keyRotationRequired = false
          for (const role of p.roleSlots ?? []) {
            const member = g.members.get(role.memberId)
            if (member) { member.roleCt = role.roleCt; member.roleRevision = (member.roleRevision ?? 0) + 1 }
          }
          if (p.roleSlots?.length) g.meta.roleRevision = (g.meta.roleRevision ?? 0) + 1
        }
      })) { this.reply(src, err('storage_error', '移出成员保存失败'), env.reqId); return }
      this.announceDeparture(env.groupId!, g, removed)
      if (atomicRotate) {
        for (const [ws, bindings] of this.connMembers) for (const [gid, mid] of bindings) {
          if (gid === env.groupId && g.slots.has(mid)) this.send(ws, { op: 'group-keyslot', groupId: gid, payload: { groupId: gid, slot: g.slots.get(mid), membershipEpoch: g.meta.membershipEpoch, keyEpoch: g.meta.keyEpoch } })
        }
      }
      if (atomicRotate) for (const cb of this.keyRotatedListeners) { try { cb(env.groupId!) } catch {} }
      if (atomicRotate) this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'key-rotated', groupId: env.groupId!, meta: this.currentMeta(g) } satisfies GroupMetaEvent })
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { member: target, meta: this.currentMeta(g) } })
    },
    'group-role-set': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g || !this.unified(g)) { this.reply(src, err('no_group', '需要新版群'), env.reqId); return }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) { this.reply(src, err('not_member', '只有群主能更新公开角色'), env.reqId); return }
      const p = env.payload as GroupRoleSetReq | undefined
      const member = p && g.members.get(p.memberId)
      if (!p || !member || member.human || typeof p.roleCt !== 'string' || !p.roleCt || p.roleCt.length > 16000 || !Number.isSafeInteger(p.expectedRevision) || p.expectedRevision !== (member.roleRevision ?? 0)) {
        this.reply(src, err('version_conflict', '角色内容、成员或版本无效，请同步后重试'), env.reqId); return
      }
      if (!this.mutateUnified(g, () => { member.roleCt = p.roleCt; member.roleRevision = (member.roleRevision ?? 0) + 1; g.meta.roleRevision = (g.meta.roleRevision ?? 0) + 1 })) { this.reply(src, err('storage_error', '角色保存失败'), env.reqId); return }
      this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'role-updated', groupId: env.groupId!, member, meta: this.currentMeta(g) } satisfies GroupMetaEvent })
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { member, meta: this.currentMeta(g) } })
    },
    'group-key-rotate': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g || !this.unified(g)) { this.reply(src, err('no_group', '需要新版群'), env.reqId); return }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) { this.reply(src, err('not_member', '只有群主能轮换群钥'), env.reqId); return }
      const p = env.payload as GroupKeyRotateReq | undefined
      const targets = [...g.members.values()].filter(m => !m.human || (m.phoneId !== g.ownerPhoneId && m.pubKey)).map(m => m.memberId).sort()
      const validSlots = !!p && Array.isArray(p.slots) && p.slots.length === targets.length && p.slots.every(x => !!x && typeof x.memberId === 'string' && typeof x.slot === 'string' && !!x.slot && x.slot.length <= 16000) && JSON.stringify(p.slots.map(x => x.memberId).sort()) === JSON.stringify(targets)
      if (p && validSlots && p.membershipEpoch === g.meta.membershipEpoch && p.keyEpoch === g.meta.keyEpoch && !g.meta.keyRotationRequired && p.slots.every(x => g.slots.get(x.memberId) === x.slot)) {
        this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { meta: this.currentMeta(g), dedup: true } }); return
      }
      if (!p || p.membershipEpoch !== g.meta.membershipEpoch || !Number.isSafeInteger(p.keyEpoch) || p.keyEpoch !== (g.meta.keyEpoch ?? 1) + 1 || !Array.isArray(p.slots) || p.slots.length !== targets.length || p.slots.some(x => !x || typeof x.memberId !== 'string' || typeof x.slot !== 'string' || !x.slot || x.slot.length > 16000) || JSON.stringify(p.slots.map(x => x.memberId).sort()) !== JSON.stringify(targets)) {
        this.reply(src, err('version_conflict', '群成员/群钥版本或完整密文槽集合无效'), env.reqId); return
      }
      const roleTargets = [...g.members.values()].filter(m => !m.human && !!m.roleCt).map(m => m.memberId).sort()
      const roles = p.roleSlots ?? []
      if (!Array.isArray(roles) || JSON.stringify(roles.map(r => r?.memberId).sort()) !== JSON.stringify(roleTargets) || roles.some(r => !r || typeof r.roleCt !== 'string' || !r.roleCt || r.roleCt.length > 16000 || r.expectedRevision !== (g.members.get(r.memberId)?.roleRevision ?? 0))) {
        this.reply(src, err('version_conflict', '轮钥必须同时重封当前全部角色并匹配版本'), env.reqId); return
      }
      if (!this.mutateUnified(g, () => {
        this.archiveSlots(g)
        g.slots = new Map(p.slots.map(x => [x.memberId, x.slot])); g.meta.keyEpoch = p.keyEpoch; g.meta.keyRotationRequired = false
        for (const role of roles) { const member = g.members.get(role.memberId)!; member.roleCt = role.roleCt; member.roleRevision = (member.roleRevision ?? 0) + 1 }
        if (roles.length) g.meta.roleRevision = (g.meta.roleRevision ?? 0) + 1
      })) { this.reply(src, err('storage_error', '群钥状态保存失败'), env.reqId); return }
      for (const cb of this.keyRotatedListeners) { try { cb(env.groupId!) } catch {} }
      for (const [ws, bindings] of this.connMembers) for (const [gid, mid] of bindings) {
        if (gid === env.groupId && g.slots.has(mid)) this.send(ws, { op: 'group-keyslot', groupId: gid, payload: { groupId: gid, slot: g.slots.get(mid), membershipEpoch: g.meta.membershipEpoch, keyEpoch: g.meta.keyEpoch } })
      }
      this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'key-rotated', groupId: env.groupId!, meta: this.currentMeta(g) } satisfies GroupMetaEvent })
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { meta: this.currentMeta(g) } })
    },
    'group-create': (src, id, env) => {
      if (id.role !== 'phone' || !id.phoneId) {
        this.reply(src, err('not_member', '只有手机能建群'), env.reqId)
        return
      }
      const p = env.payload as { meta?: Partial<GroupMeta>; ownerName?: string } | undefined
      if (p?.meta?.kind === 'person-dm' && p.meta.protocol !== 2) {
        this.reply(src, err('upgrade_required', '好友私聊需要新版协议'), env.reqId)
        return
      }
      const name = p?.meta?.name?.trim()
      const ownerName = p?.ownerName?.trim()
      if (!name || !ownerName) {
        this.reply(src, err('no_group', '缺群名/主人名'), env.reqId)
        return
      }
      for (const g of this.groups.values()) {
        if (g.ownerPhoneId === id.phoneId && g.meta.name === name) {
          this.reply(src, err('group_exists', `已有同名群「${name}」`), env.reqId)
          return
        }
      }
      const t = now()
      const g: GroupStore = {
        meta: { name, topic: p?.meta?.topic, rules: p?.meta?.rules, createdAt: t, createdBy: id.phoneId, ...(p?.meta?.protocol === 2 ? { protocol: 2 as const, membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false } : {}) },
        ownerPhoneId: id.phoneId,
        members: new Map(),
        msgs: [],
        seq: 0,
        baseSeq: 1,
        opKeys: new Map(),
        invites: [],
        slots: new Map(),
        agentCodes: [],
      }
      const owner: GroupMember = {
        memberId: 'm_' + randId(4),
        name: ownerName,
        human: true,
        phoneId: id.phoneId,
        joinedAt: t,
        lastSeenAt: t,
        readUpTo: 0,
      }
      if (p?.meta?.kind === 'external-dm' && this.unified(g)) g.meta.kind = 'external-dm'
      if (p?.meta?.kind === 'person-dm') g.meta.kind = 'person-dm'
      g.members.set(owner.memberId, owner)
      const groupId = 'g_' + randId(6)
      this.groups.set(groupId, g)
      if (!this.save() && this.unified(g)) { this.groups.delete(groupId); this.reply(src, err('storage_error', '建群状态保存失败'), env.reqId); return }
      this.fanoutAdd(groupId, src)
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { groupId, snapshot: this.snapshot(g) } })
    },

    'group-invite': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能发邀请'), env.reqId)
        return
      }
      if (g.meta.kind === 'external-dm') { this.reply(src, err('not_member', '私聊不能追加成员'), env.reqId); return }
      const ttl = (env.payload as { ttlMs?: number } | undefined)?.ttlMs ?? GROUP_LIMITS.inviteTtlMs
      const memberInvite = (env.payload as { memberInvite?: boolean })?.memberInvite === true
      const direct = g.meta.kind === 'person-dm'
      if (direct !== ((env.payload as { direct?: boolean })?.direct === true) || direct && (!memberInvite || g.members.size !== 1)) {
        this.reply(src, err('code_invalid', '仅待确认的好友会话可生成好友邀请'), env.reqId)
        return
      }
      if (memberInvite && !this.unified(g)) { this.reply(src, err('no_group', '需要新版群'), env.reqId); return }
      const prefix = memberInvite ? this.ctx.invitePrefix?.(env.groupId!) ?? '' : ''
      const inv: GroupInvite = { code: prefix + inviteCode(), groupId: env.groupId!, expiresAt: now() + (memberInvite ? 600000 : ttl),
        usesLeft: direct ? 1 : memberInvite ? 2 : GROUP_LIMITS.inviteUses, ...(memberInvite ? { memberInvite: true } : {}), ...(direct ? { direct: true } : {}) }
      const previous = g.invites
      g.invites = direct ? [inv] : [...previous, inv]
      if (!this.save(env.groupId)) {
        g.invites = previous
        this.reply(src, err('storage_error', '邀请码保存失败'), env.reqId)
        return
      }
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: inv })
    },

    'group-join': (src, id, env) => {
      const p = env.payload as GroupJoinReq | undefined
      if (!p?.inviteCode || !p.member?.name) {
        this.reply(src, err('code_invalid', '缺 inviteCode/name'), env.reqId)
        return
      }
      const inv = this.findInvite(p.inviteCode)
      if (Boolean(inv?.direct) !== (p.direct === true) || inv?.direct && (id.role !== 'phone' || !p.memberInvite)) {
        this.reply(src, err('code_invalid', '请使用对应的邀请方式'), env.reqId)
        return
      }
      if (id.role === 'phone' && id.phoneId) {
        this.doHumanJoin(src, p, id.phoneId, env)
        return
      }
      if (id.role !== 'cli' || !id.cid) {
        this.reply(src, err('not_member', '只有被控机 ce 或已认证手机能 join'), env.reqId)
        return
      }
      this.doJoin(src, p, id.cid, env)
    },

    'group-post': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (g?.meta.kind === 'person-dm' && g.members.size !== 2) {
        this.reply(src, err('not_member', '好友尚未确认'), env.reqId)
        return
      }
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      const p = env.payload as GroupPostReq | undefined
      if (!p?.ct) {
        this.reply(src, err('no_group', '缺正文'), env.reqId)
        return
      }
      const m = this.member(id, g, p.memberId, src)
      if (!m) {
        this.reply(src, err('not_member', '发送方不在群内(或 machineId 不符)'), env.reqId)
        return
      }
      this.doPost(src, g, m, p, env)
    },

    'group-sync': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      const p = env.payload as GroupSyncReq | undefined
      const m = this.member(id, g, p?.memberId, src)
      if (!m) {
        const ended = id.role === 'phone' && id.phoneId && this.formerPhone(env.groupId!, id.phoneId)
        this.reply(src, err(ended ? 'membership_ended' : 'not_member', '不在群内'), env.reqId)
        return
      }
      if(g.meta.storageMode==='custody-v1'&&p?.storageVersion!==1){this.reply(src,err('upgrade_required','该房间需升级到支持自有历史仓的客户端'),env.reqId);return}
      // markRead=false(心跳/偷看)不刷 lastSeenAt(2026-11-20 真机抓出的卫兵污染):
      // daemon bootSync 对所有注册群周期发 markRead:false 的 sync,若无条件刷新,
      // CC 死后身份也永远「活跃」→ reclaim 15 分钟卫兵永久失效(agent 搬不了家)。
      // presence 语义同步修正:没真读就不算在场。
      if (p?.readMode !== 'explicit' && p?.markRead !== false) m.lastSeenAt = now()
      this.fanoutAdd(env.groupId!, src)
      if (this.unified(g)) this.bindMember(env.groupId!, m.memberId, src)
      const after = Math.max(p?.afterSeq ?? 0, g.baseSeq - 1)
      const limit = p?.limit ?? GROUP_LIMITS.syncDefaultLimit
      if(g.meta.storageMode==='custody-v1'&&this.ctx.custody){
        void this.syncCustody(src,g,m,p,env,after,limit).catch(error=>this.reply(src,err(error instanceof CustodyError?error.code:'storage_error',String(error)),env.reqId));return
      }
      const msgs = this.visibleMessages(g, m).filter((msg) => msg.seq > after && (!msg.custodyStored || !!msg.revokedAt)).slice(0, Math.max(1, Math.min(200, limit)))
      // markRead=false 是「偷看」(inbox 预览):不推进已读游标(缺省 true,读即标读)
      if (p?.readMode !== 'explicit' && p?.markRead !== false) m.readUpTo = Math.max(m.readUpTo, msgs.length ? msgs[msgs.length - 1].seq : 0)
      this.save()
      // members 随行(2026-11-20):手机/客户端成员名单不能只靠实时广播 —— 掉线错过
      // member-joined 就永久陈旧;sync 是重连自愈路,顺手对齐名单(只加不破)。
      const respond=()=>this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { ...this.history(g,m,msgs,src,env.groupId!),messengerApiVersion: 1, messagingEventVersion: 1, msgs, seq: g.seq, baseSeq: g.baseSeq, historyFromSeq: m.historyFromSeq, historyIncomplete: (p?.afterSeq ?? 0) < g.baseSeq - 1 || this.visibleMessages(g,m).some(message=>message.seq>after&&message.custodyStored&&!message.revokedAt), members: Array.from(g.members.values()), meta: g.meta,...(g.meta.storageMode==='custody-v1'&&this.ctx.custody?{offlineBuffer:this.ctx.custody.status(g.ownerPhoneId,env.groupId!),historySources:this.ctx.custody.historySources(g.ownerPhoneId)}:{storageMode:'legacy'}) } })
      if(g.meta.storageMode==='custody-v1'&&this.ctx.custody?.coordinated)void this.ctx.custody.refreshStatus(g.ownerPhoneId,env.groupId!).then(respond,error=>this.reply(src,err(error instanceof CustodyError?error.code:'quota_authority_unavailable',String(error)),env.reqId))
      else respond()
    },

    'group-ack': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      const p = env.payload as GroupAckReq | undefined
      const m = this.member(id, g, p?.memberId, src)
      if (!m) {
        this.reply(src, err('not_member', '不在群内'), env.reqId)
        return
      }
      if (p?.readMode === 'explicit') {
        const seqs = p.seqs ?? []
        const visible = this.visibleMessages(g, m)
        if (!Array.isArray(seqs) || seqs.length > 512 || seqs.some(seq => !Number.isInteger(seq) || !visible.some(msg => msg.seq === seq)) || p.reason && !['context_read', 'backlog_archive', 'human_read'].includes(p.reason)) {
          this.reply(src, err('not_member', '已读覆盖包含不可见消息或格式无效'), env.reqId); return
        }
        const before = structuredClone(m)
        const covered = new Set([...(m.explicitReadSeqs ?? []), ...seqs])
        const archived = new Set(m.archivedReadSeqs ?? [])
        for (const seq of seqs) p.reason === 'backlog_archive' ? archived.add(seq) : archived.delete(seq)
        let prefix = m.explicitReadUpTo ?? Math.max(0, (m.historyFromSeq ?? 1) - 1)
        for (const msg of visible.filter(msg => msg.seq > prefix)) {
          if (msg.from.memberId !== m.memberId && !covered.has(msg.seq) && !msg.revokedAt) break
          prefix = msg.seq
        }
        m.explicitReadUpTo = prefix
        m.explicitReadSeqs = [...covered].filter(seq => seq > prefix && seq >= g.baseSeq).sort((a, b) => a - b)
        m.archivedReadSeqs = [...archived].filter(seq => seq >= g.baseSeq).sort((a, b) => a - b)
        m.lastSeenAt = now()
        if (!this.save()) { Object.assign(m, before); this.reply(src, err('storage_error', '已读保存失败'), env.reqId); return }
        this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'read-updated', groupId: env.groupId!, member: { ...m } } satisfies GroupMetaEvent })
        this.reply(src, { reqId: env.reqId ?? '', ok: true }); return
      }
      m.readUpTo = Math.max(m.readUpTo, p?.upToSeq ?? 0)
      m.lastSeenAt = now()
      this.save()
      this.reply(src, { reqId: env.reqId ?? '', ok: true })
    },

    'group-leave': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      const p = env.payload as GroupLeaveReq | undefined
      const pending = this.pendingLeaves.get(env.groupId!)
      const m = this.member(id, g, p?.memberId, src) ?? (pending && this.member(id, g, p?.memberId, src, pending))
      if (!m) {
        // 内存缺席不足以证明持久退群；botRetire 将 not_member 视为幂等完成。
        if (!this.save()) {
          this.reply(src, err('storage_error', '退群状态保存失败，请保持连接并重试'), env.reqId)
          return
        }
        this.finishPendingLeaves()
        this.reply(src, err('not_member', '不在群内'), env.reqId)
        return
      }
      if (m.human && m.phoneId === g.ownerPhoneId) {
        this.reply(src, err('owner_leave', '群主不能退群(v1 请解散)'), env.reqId)
        return
      }
      if (this.unified(g)) {
        const removed = this.departing(g, m)
        if (!this.mutateUnified(g, () => {
          if (p?.retired === true && !m.human && m.botId) g.meta.retiredMembers = [...new Set([...(g.meta.retiredMembers ?? []), m.memberId])]
          this.removeSeats(g, removed)
        })) { this.reply(src, err('storage_error', '退群状态保存失败'), env.reqId); return }
        this.announceDeparture(env.groupId!, g, removed)
        this.reply(src, { reqId: env.reqId ?? '', ok: true }); return
      }
      if (p?.retired === true && !m.human && m.botId) g.meta.retiredMembers = [...new Set([...(g.meta.retiredMembers ?? []), m.memberId])]
      g.members.delete(m.memberId)
      g.slots.delete(m.memberId)
      const leaving = pending ?? new Map<string, GroupMember>()
      leaving.set(m.memberId, m)
      this.pendingLeaves.set(env.groupId!, leaving)
      if (!this.save()) {
        this.reply(src, err('storage_error', '退群状态保存失败，请保持连接并重试'), env.reqId)
        return
      }
      this.finishPendingLeaves()
      this.reply(src, { reqId: env.reqId ?? '', ok: true })
    },

    'group-dissolve': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能解散'), env.reqId)
        return
      }
      this.dissolved.set(env.groupId!, { ownerPhoneId: g.ownerPhoneId, machineIds: [...new Set([...g.members.values()].flatMap(m => m.machineId ? [m.machineId] : []))], phoneIds: [...new Set([...g.members.values()].flatMap(m => m.phoneId ? [m.phoneId] : []))] })
      this.groups.delete(env.groupId!)
      if (!this.save()) {
        this.groups.set(env.groupId!, g); this.dissolved.delete(env.groupId!)
        this.reply(src, err('storage_error', '解散状态保存失败，请重试'), env.reqId); return
      }
      this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'dissolved', groupId: env.groupId! } satisfies GroupMetaEvent })
      for (const member of g.members.values()) this.unbindMember(env.groupId!, member.memberId)
      this.fanout.delete(env.groupId!)
      this.reply(src, { reqId: env.reqId ?? '', ok: true })
    },

    'group-bot-purge': (src, id, env) => {
      if (id.role !== 'phone' || !id.phoneId) {
        this.reply(src, err('not_member', '只有已认证群主手机能清理数字人私聊'), env.reqId)
        return
      }
      const p = env.payload as GroupBotPurgeReq | undefined
      const groupId = env.groupId
      if (typeof groupId !== 'string' || !groupId || p?.groupId !== groupId) {
        this.reply(src, err('no_group', '缺有效群编号'), env.reqId)
        return
      }
      const g = this.groups.get(groupId)
      if (!g) {
        this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { purged: true, preserved: false } })
        return
      }
      if (id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能清理数字人私聊'), env.reqId)
        return
      }
      const memberId = typeof p.memberId === 'string' && p.memberId ? p.memberId : undefined
      const ownerIds = new Set([...g.members.values()].filter(m => m.human === true && m.phoneId === g.ownerPhoneId && !m.guest).map(m => m.memberId))
      // 历史 from 不含 phoneId；只接受仍在成员表中经认证的群主 ID，不凭名称猜测。
      const exclusivelyOwned = (m: Pick<GroupMember, 'memberId' | 'human' | 'guest'>) =>
        m.human === true && !m.guest && ownerIds.has(m.memberId) || m.human !== true && memberId !== undefined && m.memberId === memberId
      // 旧消息裁剪后无法证明早期没有第三人，因此不把旧共享房误判成数字人私聊。
      if (!ownerIds.size || g.baseSeq > 1 || [...g.members.values(), ...(g.archivedMembers?.values() ?? []), ...(this.pendingLeaves.get(groupId)?.values() ?? [])].some(m => !exclusivelyOwned(m)) || g.msgs.some(m => !exclusivelyOwned(m.from))) {
        this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { purged: true, preserved: true } })
        return
      }
      this.groups.delete(groupId)
      if (!this.save()) {
        this.groups.set(groupId, g)
        this.reply(src, err('storage_error', '私聊清理状态保存失败，请保持连接并重试'), env.reqId)
        return
      }
      this.broadcast(groupId, { op: 'group-meta', groupId, payload: { event: 'dissolved', groupId } satisfies GroupMetaEvent })
      const removed = new Map([...g.members, ...(this.pendingLeaves.get(groupId) ?? [])])
      this.pendingLeaves.delete(groupId)
      for (const memberId of removed.keys()) {
        this.unbindMember(groupId, memberId)
        for (const cb of this.memberRemovedListeners) {
          try { cb(groupId, memberId) } catch { /* 观察者失败不回滚已保存的清理 */ }
        }
      }
      this.fanout.delete(groupId)
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { purged: true, preserved: false } })
    },

    'group-keyslot-set': (src, id, env) => {
      // 群钥密文槽:只存转,永不解(E2E 定案)。群主限定 —— 槽是手机封的。
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能下发群钥槽'), env.reqId)
        return
      }
      const history = (env.payload as { history?: { memberId: string; epoch: number; slot: string }[] })?.history
      if (this.unified(g) && Array.isArray(history) && history.length && history.length <= 64) {
        const valid = history.every(s => {
          const m = g.members.get(s?.memberId)
          return m?.human && !m.guest && m.historyFromSeq && Number.isSafeInteger(s.epoch) && s.epoch < (g.meta.keyEpoch ?? 1)
            && typeof s.slot === 'string' && s.slot.length === 140 && g.msgs.some(msg => msg.keyEpoch === s.epoch && msg.seq >= m.historyFromSeq!)
        })
        if (!valid) return this.reply(src, err('version_conflict', '历史版本不匹配'), env.reqId)
        const saved = this.mutateUnified(g, () => {
          for (const s of history) ((g.pastSlots ??= {})[s.memberId] ??= {})[s.epoch] ??= s.slot
        })
        return this.reply(src, saved ? { ok: true, reqId: env.reqId ?? '' } : err('storage_error', '历史版本未保存'), env.reqId)
      }
      if (this.unified(g)) { this.reply(src, err('version_conflict', '新版群请用完整版本化轮换'), env.reqId); return }
      const p = env.payload as { memberId?: string; slot?: string } | undefined
      if (!p?.memberId || !p.slot || !g.members.has(p.memberId)) {
        this.reply(src, err('not_member', '槽需要有效 memberId'), env.reqId)
        return
      }
      // 在线即转,转达即焚;离线暂存,bindMember(重连/同步触达)补投
      const list = Array.from(this.connMembers.entries()).find(([, members]) =>
        members.some(([gid, mid]) => gid === env.groupId && mid === p.memberId),
      )
      if (list) {
        try {
          this.ctx.send(list[0], this.wire({ op: 'group-keyslot', groupId: env.groupId, payload: { groupId: env.groupId, slot: p.slot } }))
          g.slots.delete(p.memberId)
        } catch {
          g.slots.set(p.memberId, p.slot)
        }
      } else {
        g.slots.set(p.memberId, p.slot)
      }
      this.save()
      this.reply(src, { reqId: env.reqId ?? '', ok: true })
    },

    'group-hire-set': (src, id, env) => {
      // 雇佣码签发/轮换:群主限定;再调一次 = 轮换(旧码即死)。relay 不看 meta.kind ——
      // kind 是手机/ce 的语义标签,relay 只管凭据(哑管道)。
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能签发雇佣码'), env.reqId)
        return
      }
      if (this.unified(g)) { this.reply(src, err('not_member', '新版群不开放外部成员'), env.reqId); return }
      g.hire = { code: inviteCode(), createdAt: now() }
      this.save()
      const info: GroupHireInfo = { code: g.hire.code, groupId: env.groupId!, createdAt: g.hire.createdAt }
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: info })
    },

    'group-agent-code-set': (src, id, env) => {
      // 外部 agent 接入码(2-2):群主限定;追加制(一码一座),存活上限 20,满了拒 too_large。
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能签发外部 agent 接入码'), env.reqId)
        return
      }
      if (g.signedMode) { this.reply(src, err('upgrade_required', '该房间已启用签名通信协议，暂不支持轻脚本外部接入'), env.reqId); return }
      if (g.meta.kind === 'external-dm' && (g.agentCodes.length || g.members.size !== 1)) {
        this.reply(src, err('too_large', '该私聊已绑定外部助手'), env.reqId)
        return
      }
      if (g.agentCodes.length >= 20) {
        this.reply(src, err('too_large', '接入码已达上限(20),请先关闭不用的'), env.reqId)
        return
      }
      const entry = { code: inviteCode(), createdAt: now() }
      g.agentCodes.push(entry)
      if (!this.save()) { g.agentCodes = g.agentCodes.filter(c => c !== entry); this.reply(src, err('storage_error', '接入码保存失败'), env.reqId); return }
      const info: GroupAgentCodeInfo = { code: entry.code, groupId: env.groupId!, createdAt: entry.createdAt }
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: info })
    },

    'group-agent-code-revoke': (src, id, env) => {
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      if (id.role !== 'phone' || id.phoneId !== g.ownerPhoneId) {
        this.reply(src, err('not_member', '只有群主能撤销外部 agent 接入码'), env.reqId)
        return
      }
      const p = env.payload as { code?: unknown } | undefined
      if (typeof p?.code !== 'string' || !p.code.trim()) {
        this.reply(src, err('code_invalid', '缺接入码'), env.reqId)
        return
      }
      const entry = g.agentCodes.find(c => c.code === p.code)
      g.agentCodes = g.agentCodes.filter(c => c.code !== p.code)
      const member = entry?.memberId ? g.members.get(entry.memberId) : undefined
      if (member && this.unified(g)) {
        const windows = member.membershipWindows
        if (windows?.length) windows[windows.length - 1].toSeq = g.seq
        ;(g.archivedMembers ??= new Map()).set(member.memberId, structuredClone(member))
        this.changeMembership(g)
      }
      if (entry?.memberId) {
        g.members.delete(entry.memberId)
        g.slots.delete(entry.memberId)
        this.unbindMember(env.groupId!, entry.memberId)
      }
      const persisted = this.save()
      if (member) {
        for (const cb of this.memberRemovedListeners) {
          try { cb(env.groupId!, member.memberId) } catch { /* 观察者失败不回滚撤销 */ }
        }
        this.broadcast(env.groupId!, { op: 'group-meta', groupId: env.groupId, payload: { event: 'member-left', groupId: env.groupId!, member, ...(this.unified(g) ? { meta: this.currentMeta(g) } : {}) } satisfies GroupMetaEvent })
      }
      this.reply(src, persisted ? { reqId: env.reqId ?? '', ok: true, data: { revoked: true } } : err('storage_error', '接入已暂时停止，但撤销状态保存失败，请保持连接并重试'), env.reqId)
    },

    'group-revoke': (src, id, env) => {
      // 撤回(宪法 #3):作者本人或群主。relay 置 revokedAt 清 ct,重播 group-msg —— 正文不可恢复。
      const g = env.groupId ? this.groups.get(env.groupId) : undefined
      if (!g) {
        this.reply(src, err('no_group', '群不存在'), env.reqId)
        return
      }
      const p = env.payload as GroupRevokeReq | undefined
      if (!p || typeof p.seq !== 'number') {
        this.reply(src, err('no_group', '缺 seq'), env.reqId)
        return
      }
      const msg = g.msgs.find((m) => m.seq === p.seq)
      if (!msg || msg.revokedAt) {
        this.reply(src, err('no_group', '消息不存在或已撤回'), env.reqId)
        return
      }
      const sender = this.member(id, g, p.memberId, src)
      const isOwner = id.role === 'phone' && id.phoneId === g.ownerPhoneId
      const isAuthor = sender ? sender.memberId === msg.from.memberId : false
      if (!isOwner && !isAuthor) {
        this.reply(src, err('not_member', '只有作者本人或群主能撤回'), env.reqId)
        return
      }
      msg.revokedAt = now()
      msg.ct = ''
      delete msg.opKey
      this.save()
      this.broadcast(env.groupId!, { op: 'group-msg', groupId: env.groupId, payload: msg })
      this.reply(src, { reqId: env.reqId ?? '', ok: true })
    },
  }

  /** /guest 通路的雇佣码验证 + guest 成员绑定(server.ts 的 guest 升级路径调;hub 不经手)。 */
  guestHello(code: string, ws: GroupWS): { ok: true; groupId: string; memberId: string; groupName: string } | { ok: false; error: string } {
    const hit = Array.from(this.groups.entries()).find(([, g]) => g.hire?.code === code)
    if (!hit) return { ok: false, error: '雇佣码不存在(确认链接完整;错 3 次将锁定 24 小时)' }
    const groupId = hit[0]
    const g = hit[1]
    let m = Array.from(g.members.values()).find((x) => x.guest)
    if (!m) {
      if (g.members.size >= GROUP_LIMITS.membersPerGroup) return { ok: false, error: '房间已满' }
      const t = now()
      m = { memberId: 'm_' + randId(4), name: '雇主', human: true, guest: true, joinedAt: t, lastSeenAt: t, readUpTo: g.seq }
      g.members.set(m.memberId, m)
      // 先广播再挂扇出:guest 不收自己的加入事件(与 join 的顺序约定一致)
      this.broadcast(groupId, { op: 'group-meta', groupId, payload: { event: 'member-joined', groupId, member: m } satisfies GroupMetaEvent })
    }
    m.lastSeenAt = now()
    this.fanoutAdd(groupId, ws)
    this.bindMember(groupId, m.memberId, ws)
    this.save()
    return { ok: true, groupId, memberId: m.memberId, groupName: g.meta.name }
  }

  // ─── 外部 agent 网关(2026-11-20 2-2;goals.md 定案三第 3 步)────────────────────

  /**
   * 外部 agent pair(HTTP /guest/api/pair 适配):接入码 → 一码一座成员身份。
   * 同码重连 = 重绑同一成员(与雇佣访客的「复用雇主成员」同语义);成员已退群则重新建座。
   * 名字与 Pachat 对齐:必填,群内唯一(member_exists 时 agent 自己换名或 --reclaim 语义 = 换码)。
   */
  guestHelloAgent(
    code: string,
    name: string,
    platform: string | undefined,
    ws: GroupWS,
    pubKey?: string,
  ): { ok: true; groupId: string; memberId: string; groupName: string; meta?: GroupMeta } | { ok: false; error: string } {
    const hit = Array.from(this.groups.entries()).find(([, g]) => g.agentCodes.some((c) => c.code === code))
    if (!hit) return { ok: false, error: '接入码不存在(检查接入文本块是否完整)' }
    const groupId = hit[0]
    const g = hit[1]
    if (g.signedMode) return { ok: false, error: '该房间已启用签名通信协议' }
    if ((pubKey !== undefined || this.unified(g)) && (typeof pubKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(pubKey) || Buffer.from(pubKey, 'base64').length !== 32)) return { ok: false, error: '公钥格式无效(需为 32 字节 base64)' }
    if (!name?.trim()) return { ok: false, error: '缺名字(--name,群里怎么称呼你)' }
    const clean = name.trim().slice(0, 40)
    const entry = g.agentCodes.find((c) => c.code === code)!
    const t = now()
    const before = structuredClone(g)
    let changed = false
    let m = entry.memberId ? g.members.get(entry.memberId) : undefined
    if (g.meta.kind === 'external-dm' && (m ? m.pubKey !== pubKey : g.members.size !== 1)) return { ok: false, error: '该私聊已绑定其他助手' }
    if (m && (m.guest === true && !m.human)) {
      // 同码重连:刷新在场,身份不变
      m.lastSeenAt = t
      if (pubKey && pubKey !== m.pubKey) { m.pubKey = pubKey; changed = true; if (this.unified(g)) this.changeMembership(g) }
      if (platform) m.platform = platform
    } else {
      // 新座(或旧座已退群):名字占用检查 → member_exists
      if (Array.from(g.members.values()).some((x) => x.name === clean)) {
        return { ok: false, error: `名字「${clean}」已被占用,换一个(--name)` }
      }
      if (g.members.size >= GROUP_LIMITS.membersPerGroup) return { ok: false, error: '房间已满' }
      if (this.unified(g) && [...g.members.values()].filter(m => !m.human).length >= GROUP_LIMITS.maxBotsPerGroup) return { ok: false, error: '房间智能体已满' }
      m = {
        ...(pubKey ? { pubKey } : {}),
        ...(this.unified(g) ? { protocol: 2 as const, historyFromSeq: g.seq + 1, membershipWindows: [{ fromSeq: g.seq + 1, epoch: (g.meta.membershipEpoch ?? 1) + 1 }] } : {}),
        memberId: 'm_' + randId(4),
        name: clean,
        platform,
        human: false,
        guest: true,
        joinedAt: t,
        lastSeenAt: t,
        readUpTo: g.seq,
      }
      g.members.set(m.memberId, m)
      entry.memberId = m.memberId
      if (this.unified(g)) this.changeMembership(g)
      changed = true
    }
    if (!this.save()) { Object.assign(g, before); return { ok: false, error: '接入状态保存失败，请重试' } }
    if (changed) this.broadcast(groupId, { op: 'group-meta', groupId, payload: { event: 'member-joined', groupId, member: m, ...(this.unified(g) ? { meta: this.currentMeta(g) } : {}) } satisfies GroupMetaEvent })
    this.fanoutAdd(groupId, ws)
    this.bindMember(groupId, m.memberId, ws)
    return { ok: true, groupId, memberId: m.memberId, groupName: g.meta.name, ...(this.unified(g) ? { meta: this.currentMeta(g) } : {}) }
  }

  /**
   * HTTP guest API 的适配入口:以独立 guest 身份执行并等待持久控制操作应答。
   * WS 访客页与 HTTP 外部 agent 走同一套 op/纪律/限速/持久化 —— 零协议分叉。
   * 不落任何连接状态(shim 即弃);op 白名单/未读纪律全由 handle 原路径执行。
   */
  async callAsGuest(env: GroupEnvelope): Promise<GroupResult> {
    let settle!:(result:GroupResult)=>void
    const response=new Promise<GroupResult>(resolve=>{settle=resolve})
    const shim: GroupWS = { send:wire=>{
      try{
        const frame=JSON.parse(wire) as {type:number;payload:string}
        if(frame.type!==9)return
        const envelope=JSON.parse(Buffer.from(frame.payload,'base64').toString('utf8')) as GroupEnvelope
        const result=envelope.payload as GroupResult|undefined
        if(envelope.op==='group-result'&&result&&result.reqId===env.reqId)settle(result)
      }catch{/* Ignore non-response notifications. */}
    } }
    const timeout=setTimeout(()=>settle({reqId:env.reqId??'',ok:false,error:{code:'relay_timeout',message:'guest operation timed out'}}),5000)
    this.guestShims.add(shim)
    try {
      this.handle(shim, JSON.stringify(env))
      return await response
    } finally {
      clearTimeout(timeout)
      this.guestShims.delete(shim)
      this.onClose(shim)
    }
  }

  private readonly guestShims=new WeakSet<GroupWS>()

  /** 外部 agent HTTP API 的凭据解析:接入码 → 房间 + 绑定成员(校验调用方断言的 memberId)。 */
  resolveAgentSeat(
    code: string,
    memberId?: string,
  ): { ok: true; groupId: string; memberId: string; groupName: string } | { ok: false; error: string } {
    const hit = Array.from(this.groups.entries()).find(([, g]) => g.agentCodes.some((c) => c.code === code))
    if (!hit) return { ok: false, error: '接入码不存在(检查接入文本块是否完整)' }
    const g = hit[1]
    if (g.signedMode) return { ok: false, error: '该房间已启用签名通信协议' }
    const entry = g.agentCodes.find((c) => c.code === code)!
    if (!entry.memberId) return { ok: false, error: '该码还没有 pair 过(先走 pair)' }
    if (memberId && memberId !== entry.memberId) return { ok: false, error: 'memberId 与该码绑定的身份不符(凭据拿错了?)' }
    const m = g.members.get(entry.memberId!)
    if (!m) return { ok: false, error: '绑定成员已不在房间' }
    return { ok: true, groupId: hit[0], memberId: m.memberId, groupName: g.meta.name }
  }

  // ─── post 钩子(HTTP 长轮询用;server.ts 注册)──────────────────────────────────

  getGuestSyncExtras(groupId: string, memberId: string) {
    const g = this.groups.get(groupId)
    if (!g || !g.members.has(memberId)) return undefined
    return { meta: this.currentMeta(g), members: [...g.members.values()].map(m => ({ memberId: m.memberId, name: m.name, human: m.human, phoneId: m.phoneId, guest: m.guest || undefined })), keySlot: g.slots.get(memberId) }
  }

  private keyRotatedListeners = new Set<(groupId: string) => void>()
  onKeyRotated(cb: (groupId: string) => void): () => void {
    this.keyRotatedListeners.add(cb)
    return () => this.keyRotatedListeners.delete(cb)
  }

  private postListeners = new Set<(groupId: string, msg: GroupStoredMsg) => void>()
  private memberRemovedListeners = new Set<(groupId: string, memberId: string) => void>()

  /** HTTP 长轮询在座位撤销时立即结束，不能等待后续消息或超时。 */
  onMemberRemoved(cb: (groupId: string, memberId: string) => void): () => void {
    this.memberRemovedListeners.add(cb)
    return () => this.memberRemovedListeners.delete(cb)
  }

  /** 注册「有新消息」回调(返回注销函数)。HTTP guest 长轮询靠它在有新货时立刻返回。 */
  onPosted(cb: (groupId: string, msg: GroupStoredMsg) => void): () => void {
    this.postListeners.add(cb)
    return () => this.postListeners.delete(cb)
  }

  private doHumanJoin(src: GroupWS, p: GroupJoinReq, phoneId: string, env: GroupEnvelope): void {
    const inv = this.findInvite(p.inviteCode)
    if (!inv) { this.reply(src, err('code_invalid', '邀请码不存在'), env.reqId); return }
    if (inv.expiresAt < now()) { this.reply(src, err('code_expired', '邀请已过期,请群主重发'), env.reqId); return }
    if (inv.usesLeft <= 0 && !(inv.direct && inv.invitedPhoneId === phoneId)) {
      this.reply(src, err('code_used', '邀请次数已用完,请群主重发'), env.reqId)
      return
    }
    const g = this.groups.get(inv.groupId)
    if (!g) { this.reply(src, err('no_group', '群不存在'), env.reqId); return }
    if (p.memberInvite && !inv.memberInvite) { this.reply(src, err('code_invalid', '请输入协作邀请码'), env.reqId); return }
    if (inv.memberInvite && ((inv.invitedPhoneId && inv.invitedPhoneId !== phoneId) || p.member.protocol !== 2 ||
      typeof p.member.pubKey !== 'string' || Buffer.from(p.member.pubKey, 'base64').length !== 32 ||
      typeof p.member.name !== 'string' || !p.member.name.trim() || p.member.name.length > 64)) {
      this.reply(src, err('code_invalid', '邀请已绑定其他成员或设备名片不完整'), env.reqId); return
    }
    const existing = [...g.members.values()].find(m => m.human && !m.guest && m.phoneId === phoneId)
    const domain = inv.memberInvite && this.ctx.visitorDomain?.(src)
    if (inv.direct) {
      if (phoneId === g.ownerPhoneId || g.meta.kind !== 'person-dm' || (existing ? existing.pubKey !== p.member.pubKey : g.members.size !== 1)) {
        this.reply(src, err('code_invalid', '好友邀请与当前用户不匹配'), env.reqId)
        return
      }
      if (!existing) for (const room of this.groups.values()) {
        if (room === g || room.meta.kind !== 'person-dm' || room.meta.directClosed || room.members.size !== 2) continue
        const users = new Set([...room.members.values()].map(member => member.phoneId))
        if (users.has(phoneId) && users.has(g.ownerPhoneId)) {
          this.reply(src, err('group_exists', '你们已经是好友'), env.reqId)
          return
        }
      }
    }
    if (existing) {
      if (inv.memberInvite && !inv.invitedPhoneId) {
        const before = g.visitorDomains
        if (domain) g.visitorDomains = { ...before, [existing.memberId]: domain }
        inv.invitedPhoneId = phoneId
        inv.usesLeft = 1
        if (!this.save(inv.groupId)) { delete inv.invitedPhoneId; inv.usesLeft = 2; g.visitorDomains = before; this.reply(src, err('storage_error', '邀请保存失败'), env.reqId); return }
      }
      this.fanoutAdd(inv.groupId, src)
      this.bindMember(inv.groupId, existing.memberId, src)
      this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { groupId: inv.groupId, snapshot: this.snapshot(g, existing) } })
      return
    }
    if (!inv.direct && this.unified(g)) {
      if (!inv.memberInvite || !p.memberInvite) return this.reply(src, err('code_invalid', '请使用协作邀请'), env.reqId)
      if (inv.review) {
        if (!inv.review.approved || inv.review.id !== p.admissionId) return this.reply(src, err('not_member', '请在待办中确认入群'), env.reqId)
      } else if (inv.invitedPhoneId || p.admissionId) return this.reply(src, err('code_invalid', '邀请已失效'), env.reqId)
      else if (!this.friends(g.ownerPhoneId, phoneId)) return this.reply(src, this.requestAdmission(g, inv.groupId, g.ownerPhoneId, phoneId, p.member.name, inv), env.reqId)
    }
    if (!inv.direct && Array.from(g.members.values()).some(m => m.name === p.member.name)) {
      this.reply(src, err('member_exists', `名字「${p.member.name}」已被占用`), env.reqId); return
    }
    if (g.members.size >= GROUP_LIMITS.membersPerGroup) {
      this.reply(src, err('too_many_members', '群已满'), env.reqId); return
    }
    const t = now()
    const beforeJoin = this.unified(g) ? structuredClone(g) : undefined
    const archived = this.unified(g) ? [...(g.archivedMembers?.values() ?? [])].find(m => m.human && m.phoneId === phoneId) : undefined
    if (this.unified(g)) {
      g.meta.multiHuman = true
      this.changeMembership(g)
    }
    const member: GroupMember = {
      memberId: archived?.memberId ?? 'm_' + randId(4),
      name: p.member.name,
      human: true,
      phoneId,
      ...(p.member.pubKey ? { pubKey: p.member.pubKey } : {}),
      ...(this.unified(g) ? { protocol: 2 as const, historyFromSeq: g.seq + 1, membershipWindows: [...(archived?.membershipWindows ?? []), { fromSeq: g.seq + 1, epoch: g.meta.membershipEpoch! }] } : {}),
      joinedAt: t,
      lastSeenAt: t,
      readUpTo: g.seq,
    }
    g.members.set(member.memberId, member)
    g.archivedMembers?.delete(member.memberId)
    delete inv.review
    if (inv.memberInvite) inv.invitedPhoneId = phoneId
    if (domain) (g.visitorDomains ??= {})[member.memberId] = domain
    inv.usesLeft--
    g.invites = g.invites.filter(i => i.expiresAt >= t)
    if (beforeJoin && !this.save(inv.groupId)) { Object.assign(g, beforeJoin); this.reply(src, err('storage_error', '成员保存失败'), env.reqId); return }
    this.fanoutAdd(inv.groupId, src)
    this.bindMember(inv.groupId, member.memberId, src)
    if (!beforeJoin) this.save(inv.groupId)
    this.broadcast(inv.groupId, { op: 'group-meta', groupId: inv.groupId, payload: { event: 'member-joined', groupId: inv.groupId, member, ...(this.unified(g) ? { meta: this.currentMeta(g) } : {}) } satisfies GroupMetaEvent })
    this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { groupId: inv.groupId, snapshot: this.snapshot(g, member) } })
  }

  private doJoin(src: GroupWS, p: GroupJoinReq, cid: string, env: GroupEnvelope): void {
    const inv = this.findInvite(p.inviteCode)
    if (!inv) {
      this.reply(src, err('code_invalid', '邀请码不存在'), env.reqId)
      return
    }
    if (inv.expiresAt < now()) {
      this.reply(src, err('code_expired', '邀请已过期,请群主重发'), env.reqId)
      return
    }
    if (inv.usesLeft <= 0) {
      this.reply(src, err('code_used', '邀请次数已用完,请群主重发'), env.reqId)
      return
    }
    const g = this.groups.get(inv.groupId)
    if (!g) {
      this.reply(src, err('no_group', '群不存在'), env.reqId)
      return
    }
    if (inv.review || inv.memberInvite && (!inv.invitedPhoneId || p.member.ownerPhoneId !== inv.invitedPhoneId || !this.ctx.authorizeOwner?.(src, inv.invitedPhoneId))) {
      this.reply(src, err('not_member', '请使用受邀手机已连接的数字人'), env.reqId); return
    }
    if(p.member.botId!==undefined||p.member.ownerPhoneId!==undefined){
      if(typeof p.member.botId!=='string'||!p.member.botId||p.member.botId.length>150||typeof p.member.ownerPhoneId!=='string'||!p.member.ownerPhoneId||p.member.ownerPhoneId.length>256){this.reply(src,err('not_member','通信账号身份不完整'),env.reqId);return}
      if(!this.unified(g)&&p.member.ownerPhoneId!==g.ownerPhoneId&&!this.ctx.authorizeOwner?.(src,p.member.ownerPhoneId)&&![...this.groups.values()].some(group=>[...group.members.values(),...(group.archivedMembers?.values()??[])].some(member=>!member.human&&member.machineId===cid&&member.ownerPhoneId===p.member.ownerPhoneId))){this.reply(src,err('not_member','需要通信账号主人的已认证连接'),env.reqId);return}
    }
    if (this.unified(g)) {
      const allowedOwners = new Set<string>([g.ownerPhoneId, ...[...g.members.values()].filter(m => m.human && !m.guest && m.phoneId).map(m => m.phoneId!)])
      if (p.member.protocol !== 2 || typeof p.member.botId !== 'string' || !p.member.botId || p.member.botId.length > 150 || !p.member.ownerPhoneId || !allowedOwners.has(p.member.ownerPhoneId)) {
        this.reply(src, err('not_member', '新版群需要群内人类成员名下的数字人及协议2能力'), env.reqId); return
      }
      const active = [...g.members.values()].find(m => m.botId === p.member.botId)
      if (active) {
        if (active.machineId !== cid) { this.reply(src, err('not_member', '数字人已绑定其他机器'), env.reqId); return }
        this.fanoutAdd(inv.groupId, src); this.bindMember(inv.groupId, active.memberId, src)
        this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { groupId: inv.groupId, snapshot: this.snapshot(g, active) } }); return
      }
      if (p.reclaim) { this.reply(src, err('not_member', '新版群不能按显示名接管身份'), env.reqId); return }
      const archived = [...(g.archivedMembers?.values() ?? [])].find(m => m.botId === p.member.botId)
      if (archived && archived.machineId !== cid) { this.reply(src, err('not_member', '旧身份绑定的机器不同'), env.reqId); return }
    }
    const t = now()
    const beforeJoin = this.unified(g) ? structuredClone(g) : undefined
    let member: GroupMember
    if (p.reclaim) {
      const old = Array.from(g.members.values()).find((m) => m.name === p.member.name && !m.human)
      if (!old) {
        this.reply(src, err('member_exists', `群里没有叫「${p.member.name}」的 agent 身份`), env.reqId)
        return
      }
      if(old.botId&&(old.botId!==p.member.botId||old.ownerPhoneId!==p.member.ownerPhoneId)){this.reply(src,err('not_member','不能按名字覆盖已有通信账号身份'),env.reqId);return}
      if (t - old.lastSeenAt < GROUP_LIMITS.reclaimActiveGuardMs) {
        this.reply(src, err('member_active', '该身份 15 分钟内仍活跃,疑似双开;请在手机端处理'), env.reqId)
        return
      }
      old.machineId = cid
      old.cwd = p.member.cwd ?? old.cwd
      old.platform = p.member.platform ?? old.platform
      if(p.member.botId&&p.member.ownerPhoneId){old.botId=p.member.botId;old.ownerPhoneId=p.member.ownerPhoneId}
      member = old
    } else {
      if (Array.from(g.members.values()).some((m) => m.name === p.member.name)) {
        this.reply(src, err('member_exists', `名字「${p.member.name}」已被占用(同名旧身份用 reclaim 认领)`), env.reqId)
        return
      }
      if (g.members.size >= GROUP_LIMITS.membersPerGroup) {
        this.reply(src, err('too_many_members', '群已满'), env.reqId)
        return
      }
      if (this.unified(g) && Array.from(g.members.values()).filter(member => !member.human).length >= GROUP_LIMITS.maxBotsPerGroup) {
        this.reply(src, err('too_many_members', `新版数字人群最多 ${GROUP_LIMITS.maxBotsPerGroup} 位数字人，请先移除成员`), env.reqId)
        return
      }
      const archived = this.unified(g) ? [...(g.archivedMembers?.values() ?? [])].find(m => m.botId === p.member.botId) : undefined
      if (this.unified(g)) this.changeMembership(g)
      member = {
        memberId: archived?.memberId ?? 'm_' + randId(4),
        ...(!this.unified(g)&&p.member.botId&&p.member.ownerPhoneId?{botId:p.member.botId,ownerPhoneId:p.member.ownerPhoneId}:{}),
        ...(this.unified(g) ? { botId: p.member.botId, ownerPhoneId: p.member.ownerPhoneId!, protocol: 2 as const, roleRevision: archived?.roleRevision ?? 0,
          historyFromSeq: g.seq + 1, membershipWindows: [...(archived?.membershipWindows ?? []), { fromSeq: g.seq + 1, epoch: g.meta.membershipEpoch! }] } : {}),
        name: p.member.name,
        platform: p.member.platform,
        machineId: cid,
        cwd: p.member.cwd,
        joinedAt: t,
        lastSeenAt: t,
        readUpTo: g.seq, // 快照带尾巴,视为已看到
      }
      g.members.set(member.memberId, member)
      g.archivedMembers?.delete(member.memberId)
    }
    // 限次:用一次减一次(顺手清过期的;用尽的保留到过期,join 才能报出 code_used 而非不存在)
    inv.usesLeft--
    g.invites = g.invites.filter((i) => i.expiresAt >= t)
    member.lastSeenAt = t
    if (p.member.pubKey) member.pubKey = p.member.pubKey
    if (beforeJoin && !this.save()) { Object.assign(g, beforeJoin); this.reply(src, err('storage_error', '成员保存失败'), env.reqId); return }
    this.fanoutAdd(inv.groupId, src)
    this.bindMember(inv.groupId, member.memberId, src)
    if (!beforeJoin) this.save()
    this.broadcast(inv.groupId, { op: 'group-meta', groupId: inv.groupId, payload: { event: 'member-joined', groupId: inv.groupId, member, ...(this.unified(g) ? { meta: this.currentMeta(g) } : {}) } satisfies GroupMetaEvent })
    this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { groupId: inv.groupId, snapshot: this.snapshot(g, member) } })
  }

  learnedRooms(local: string, remote: string) {
    return [...this.routes].flatMap(([room, route]) => route.local === local && route.remote === remote ? [room] : [])
  }

  learnRoom(local: string, remote: string, room: string) {
    if (this.groups.has(room) || this.dissolved.has(room) || !/^g_[a-z0-9_-]+$/i.test(room)) return false
    const current = this.routes.get(room)
    if (current) return current.local === local && current.remote === remote
    this.routes.set(room, { local, remote })
    if (this.save()) return true
    this.routes.delete(room)
    return false
  }

  hasVisitor(room: string, domain: string) {
    const group = this.groups.get(room)
    return !!group && Object.entries(group.visitorDomains ?? {}).some(([id, peer]) => peer === domain && group.members.has(id))
  }

  formerPhone(room: string, id: string) {
    const g = this.groups.get(room)
    return !!g && ![...g.members.values()].some(m => m.phoneId === id) &&
      [...(g.archivedMembers?.values() ?? [])].some(m => m.human && m.phoneId === id)
  }

  federatedRoom(env: GroupEnvelope) {
    const invite = env.op === 'group-join' ? this.findInvite((env.payload as GroupJoinReq)?.inviteCode) : undefined
    const room = env.op === 'group-join' ? invite?.memberInvite ? invite.groupId : undefined : env.groupId
    const group = room && this.groups.get(room)
    return group && this.unified(group) && !group.signedMode ? room : undefined
  }

  private findInvite(code: string): GroupInvite | undefined {
    for (const g of this.groups.values()) {
      for (const inv of g.invites) if (inv.code === code) return inv
    }
    return undefined
  }

  private doPost(src: GroupWS, g: GroupStore, m: GroupMember, p: GroupPostReq, env: GroupEnvelope): void {
    if (this.unified(g)) {
      if (typeof p.ct !== 'string' || !p.ct || p.ct.length > GROUP_LIMITS.encryptedRecordMaxBase64Chars || p.opKey !== undefined && (typeof p.opKey !== 'string' || !p.opKey || p.opKey.length > 300)) {
        this.reply(src, err('too_large', '正文或幂等编号格式无效'), env.reqId); return
      }
      if (p.protocol !== 2 || p.membershipEpoch !== g.meta.membershipEpoch || p.keyEpoch !== g.meta.keyEpoch || g.meta.keyRotationRequired) {
        this.reply(src, err('version_conflict', '成员或群钥版本已变化，请同步并等待轮换'), env.reqId); return
      }
      if (p.targetMemberIds !== undefined && (!Array.isArray(p.targetMemberIds) || p.targetMemberIds.length > 8 || new Set(p.targetMemberIds).size !== p.targetMemberIds.length || p.targetMemberIds.some(target => typeof target !== 'string' || !g.members.has(target)))) {
        this.reply(src, err('not_member', '目标成员无效或已离群'), env.reqId); return
      }
      const kind = p.eventKind ?? (m.human ? 'human_message' : 'bot_message')
      const peer = kind === 'peer_request' || kind === 'peer_result'
      if (!['human_message', 'bot_message', 'peer_request', 'peer_result'].includes(kind) || m.human && kind !== 'human_message' || !m.human && kind === 'human_message') {
        this.reply(src, err('not_member', '消息类型与真实发送者不符'), env.reqId); return
      }
      if (peer && (p.targetMemberIds?.length !== 1 || g.members.get(p.targetMemberIds[0])?.human || !p.cooperation || ![p.cooperation.rootId, p.cooperation.requestId].every(v => typeof v === 'string' && !!v && v.length <= 200) || kind === 'peer_result' && (typeof p.cooperation.resultId !== 'string' || !p.cooperation.resultId || p.cooperation.resultId.length > 200))) {
        this.reply(src, err('not_member', '协作需要有效单一目标及关联编号'), env.reqId); return
      }
      if (!peer && p.cooperation !== undefined) { this.reply(src, err('not_member', '普通消息不可冒充协作事件'), env.reqId); return }
    }
    if (m.guest && p.ct.length > GROUP_LIMITS.plaintextMaxChars * 2) { this.reply(src, err('too_large', '正文超限'), env.reqId); return }
    if(g.meta.storageMode==='custody-v1') {
      void this.doPostCustody(src,g,m,p,env).catch(error=>this.reply(src,err(error instanceof CustodyError?error.code:'storage_error',String(error)),env.reqId))
      return
    }
    const dedupKey = p.opKey && this.unified(g) ? `${m.memberId}:${p.opKey}` : p.opKey
    // 幂等:同 opKey 直接回已存 seq
    if (p.opKey) {
      const seen = g.opKeys.get(dedupKey!)
      if (seen !== undefined) {
        this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { seq: seen, dedup: true } })
        return
      }
    }
    // 未读不发纪律:他人最新 seq > 己方 readUpTo → 拒发并附带那些消息(替其标读)
    // guest 先过发言限速(雇佣房间防刷;按近 1h 该成员条数计)
    if (m.guest) {
      const hourAgo = now() - 3_600_000
      if (g.msgs.filter((x) => x.from.memberId === m.memberId && x.ts > hourAgo).length >= GROUP_LIMITS.guestMsgsPerHour) {
        this.reply(src, err('rate_limited', '发言太频繁,稍后再试'))
        return
      }
    }
    const visible = this.visibleMessages(g, m)
    const othersLatest = [...visible].reverse().find((msg) => msg.from.memberId !== m.memberId)?.seq ?? 0
    if (p.readMode !== 'explicit' && othersLatest > (p.readUpTo ?? 0)) {
      const unread = visible.filter((msg) => msg.seq > (p.readUpTo ?? 0) && msg.from.memberId !== m.memberId)
      m.readUpTo = Math.max(m.readUpTo, othersLatest)
      m.lastSeenAt = now()
      this.save()
      this.reply(src, {
        reqId: env.reqId ?? '',
        ok: false,
        error: { code: 'new_messages', message: '有未读消息,先 read 再 send' },
        data: { msgs: unread },
      })
      return
    }
    if (p.ct.length > (this.unified(g) && !m.guest ? GROUP_LIMITS.encryptedRecordMaxBase64Chars : GROUP_LIMITS.plaintextMaxChars * 2)) {
      this.reply(src, err('too_large', '正文超限'), env.reqId)
      return
    }
    const beforePost = this.unified(g) ? structuredClone(g) : undefined
    const msg: GroupStoredMsg = {
      ...(this.unified(g) ? { protocol: 2 as const, membershipEpoch: g.meta.membershipEpoch, keyEpoch: g.meta.keyEpoch, targetMemberIds: p.targetMemberIds ?? [], eventKind: p.eventKind ?? (m.human ? 'human_message' as const : 'bot_message' as const), ...(p.cooperation ? { cooperation: { rootId: p.cooperation.rootId, requestId: p.cooperation.requestId, parentTaskId: p.cooperation.parentTaskId, resultId: p.cooperation.resultId } } : {}) } : {}),
      seq: ++g.seq,
      ts: now(),
      from: { memberId: m.memberId, name: m.name, human: m.human, guest: m.guest || undefined, ...(this.unified(g) && !m.human ? { botId: m.botId, machineId: m.machineId } : {}) },
      ct: p.ct,
      opKey: p.opKey,
      replyTo: p.replyTo,
      mentions: p.mentions,
    }
    g.msgs.push(msg)
    if (g.msgs.length > MAX_STORED_MSGS) {
      // Preserve real human/bot chat messages over ephemeral control/peer/revoked records when trimming.
      let excess = g.msgs.length - MAX_STORED_MSGS
      const isLowPriority = (entry: GroupStoredMsg) =>
        Boolean(entry.revokedAt) ||
        entry.eventKind === 'peer_request' ||
        entry.eventKind === 'peer_result' ||
        entry.opKey?.startsWith('agent_') ||
        entry.opKey?.startsWith('activity_') ||
        entry.opKey?.startsWith('peer_')
      if (excess > 0) {
        const kept: GroupStoredMsg[] = []
        for (const entry of g.msgs) {
          if (excess > 0 && isLowPriority(entry)) { excess--; continue }
          kept.push(entry)
        }
        g.msgs = kept
      }
      if (g.msgs.length > MAX_STORED_MSGS) {
        g.msgs.splice(0, g.msgs.length - MAX_STORED_MSGS)
      }
      g.baseSeq = g.msgs[0]?.seq ?? g.seq
    }
    if (dedupKey) g.opKeys.set(dedupKey, msg.seq)
    if (p.readMode !== 'explicit') m.readUpTo = Math.max(m.readUpTo, msg.seq)
    m.lastSeenAt = now()
    if (!this.save(env.groupId) && beforePost) { Object.assign(g, beforePost); this.reply(src, err('storage_error', '消息保存失败'), env.reqId); return }
    this.broadcast(env.groupId!, { op: 'group-msg', groupId: env.groupId, payload: msg })
    for (const cb of this.postListeners) {
      try {
        cb(env.groupId!, msg)
      } catch {
        /* 单个监听者异常不拖累 */
      }
    }
    const hint = p.mentions?.filter((n) => !Array.from(g.members.values()).some((mm) => mm.name === n))
    this.reply(src, { reqId: env.reqId ?? '', ok: true, data: { seq: msg.seq, ...(hint?.length ? { mentionHint: hint } : {}) } })
  }

  private postDigest(message:Pick<GroupStoredMsg,'ct'|'replyTo'|'mentions'|'targetMemberIds'|'eventKind'|'cooperation'>):string {
    const c=message.cooperation
    return createHash('sha256').update(JSON.stringify([message.ct,message.replyTo??null,message.mentions??[],message.targetMemberIds??[],message.eventKind??null,c?[c.rootId,c.requestId,c.parentTaskId??null,c.resultId??null]:null])).digest('hex')
  }

  private async syncCustody(src:GroupWS,g:GroupStore,member:GroupMember,p:GroupSyncReq|undefined,env:GroupEnvelope,after:number,limit:number):Promise<void> {
    const custody=this.ctx.custody!,groupId=env.groupId!
    await custody.refreshStatus(g.ownerPhoneId,groupId)
    const selected=this.visibleMessages(g,member).filter(message=>message.seq>after).slice(0,Math.max(1,Math.min(200,limit)))
    const msgs:GroupStoredMsg[]=[],gaps:Array<{from:number;to?:number}>=[]
    if((p?.afterSeq??0)<g.baseSeq-1)gaps.push({from:(p?.afterSeq??0)+1,to:g.baseSeq-1})
    let bytes=0
    for(let offset=0;offset<selected.length;offset+=4) {
      const results=await Promise.allSettled(selected.slice(offset,offset+4).map(async message=>{
        if(!message.custodyStored||message.revokedAt)return structuredClone(message)
        const envelope=await custody.readPublished(g.ownerPhoneId,groupId,message.eventId!,message.ciphertextDigest!)
        const metadata=envelope.metadata?.message as Partial<GroupStoredMsg>|undefined
        if(metadata?.seq!==message.seq)throw new CustodyError('custody_digest_mismatch')
        return {...structuredClone(message),ct:envelope.ciphertext}
      }))
      let stop=false
      for(let index=0;index<results.length;index++) {
        const result=results[index],original=selected[offset+index]
        if(result.status==='rejected'){gaps.push({from:original.seq,to:selected.at(-1)!.seq});stop=true;break}
        // Membership and revocation can change while a storage device is replying.
        if(this.groups.get(groupId)!==g||!g.members.has(member.memberId))throw new CustodyError('not_member')
        if(!this.visibleMessages(g,member).some(message=>message.seq===original.seq))throw new CustodyError('version_conflict')
        const message=original.revokedAt?structuredClone(original):result.value
        const size=Buffer.byteLength(JSON.stringify(message))
        if(bytes+size>512*1024&&msgs.length){stop=true;break}
        msgs.push(message);bytes+=size
      }
      if(stop)break
    }
    this.reply(src,{reqId:env.reqId??'',ok:true,data:{...this.history(g,member,msgs,src,env.groupId!),messengerApiVersion:1,messagingEventVersion:1,msgs,seq:g.seq,baseSeq:g.baseSeq,historyFromSeq:member.historyFromSeq,historyIncomplete:gaps.length>0,gaps,members:[...g.members.values()],meta:g.meta,offlineBuffer:custody.status(g.ownerPhoneId,groupId),historySources:custody.historySources(g.ownerPhoneId)}})
  }

  private async doPostCustody(src:GroupWS,g:GroupStore,m:GroupMember,p:GroupPostReq,env:GroupEnvelope):Promise<void> {
    const custody=this.ctx.custody
    if(!custody||p.storageVersion!==1)throw new CustodyError('upgrade_required')
    if(typeof p.opKey!=='string'||!p.opKey||p.opKey.length>300||!['text','attachment'].includes(p.messageClass??''))throw new CustodyError('invalid_envelope')
    const groupId=env.groupId!,dedupKey=`${m.memberId}:${p.opKey}`
    const eventKind=this.unified(g)?p.eventKind??(m.human?'human_message' as const:'bot_message' as const):undefined
    const fingerprint=this.postDigest({...p,eventKind})
    const seen=g.opKeys.get(dedupKey)
    if(seen!==undefined) {
      if(g.msgs.find(message=>message.seq===seen)?.postDigest!==fingerprint)throw new CustodyError('event_conflict')
      this.reply(src,{reqId:env.reqId??'',ok:true,data:{seq:seen,dedup:true,offlineBuffer:custody.status(g.ownerPhoneId,groupId)}});return
    }
    const eventId=`evt_${createHash('sha256').update(JSON.stringify([groupId,m.memberId,p.opKey])).digest('hex')}`
    if(g.pendingPost && (g.pendingPost.eventId!==eventId||g.pendingPost.message.postDigest!==fingerprint))throw new CustodyError(g.pendingPost.eventId===eventId?'event_conflict':'custody_pending')
    if(!g.pendingPost) {
      if(m.guest&&g.msgs.filter(message=>message.from.memberId===m.memberId&&message.ts>now()-3_600_000).length>=GROUP_LIMITS.guestMsgsPerHour)throw new CustodyError('rate_limited')
      if(p.readMode!=='explicit')throw new CustodyError('upgrade_required','custody rooms require explicit read acknowledgement')
      const message:GroupStoredMsg={seq:g.seq+1,ts:now(),eventId,messageClass:p.messageClass,postDigest:fingerprint,
        from:{memberId:m.memberId,name:m.name,human:m.human,guest:m.guest||undefined,...(this.unified(g)&&!m.human?{botId:m.botId,machineId:m.machineId}:{})},
        ct:p.ct,opKey:p.opKey,replyTo:p.replyTo,mentions:p.mentions,
        ...(this.unified(g)?{protocol:2 as const,membershipEpoch:g.meta.membershipEpoch,keyEpoch:g.meta.keyEpoch,targetMemberIds:p.targetMemberIds??[],eventKind,...(p.cooperation?{cooperation:{...p.cooperation}}:{})}:{})}
      message.ciphertextDigest=custodyEnvelopeForMessage(g.ownerPhoneId,groupId,message).digest
      g.pendingPost={eventId,message,dedupKey}
      if(!this.save()){g.pendingPost=undefined;throw new CustodyError('storage_error')}
    }
    const envelope=custodyEnvelopeForMessage(g.ownerPhoneId,groupId,g.pendingPost.message)
    envelope.metadata={...envelope.metadata,pendingPublication:true}
    await custody.ensureDurable(envelope)
    await this.assertLegacyRoom(groupId)
    if(this.groups.get(groupId)!==g)throw new CustodyError('no_group')
    const message=g.pendingPost?.eventId===eventId?this.commitCustodyPost(groupId,g):g.msgs.find(message=>message.eventId===eventId)
    if(!message)throw new CustodyError('version_conflict')
    this.reply(src,{reqId:env.reqId??'',ok:true,data:{seq:message.seq,offlineBuffer:custody.status(g.ownerPhoneId,groupId)}})
  }

  private commitCustodyPost(groupId:string,g:GroupStore):GroupStoredMsg|undefined {
    const pending=g.pendingPost
    if(!pending)return undefined
    const message=pending.message,member=g.members.get(message.from.memberId),custody=this.ctx.custody!
    if(g.signedMode||!member||message.seq!==g.seq+1||this.unified(g)&&(g.meta.keyRotationRequired||message.membershipEpoch!==g.meta.membershipEpoch||message.keyEpoch!==g.meta.keyEpoch)) {
      g.pendingPost=undefined;this.save();throw new CustodyError('version_conflict')
    }
    const before=structuredClone(g),broadcast=structuredClone(message)
    // A custody receipt permits immediate removal of the Relay copy; the event metadata stays queryable.
    if(custody.ledger.hasCustodyReceipt(g.ownerPhoneId,groupId,message.eventId!,message.ciphertextDigest!)){message.ct='';message.custodyStored=true}
    g.seq=message.seq;g.msgs.push(message);g.opKeys.set(pending.dedupKey,message.seq);g.pendingPost=undefined
    member.lastSeenAt=now()
    if(!this.save()){Object.assign(g,before);throw new CustodyError('storage_error')}
    this.broadcast(groupId,{op:'group-msg',groupId,payload:broadcast})
    for(const listener of this.postListeners){try{listener(groupId,broadcast)}catch{}}
    custody.notifyCommitted(g.ownerPhoneId,groupId,message.eventId!,message.ciphertextDigest!)
    return message
  }

  private snapshot(g: GroupStore, member?: GroupMember): GroupSnapshot {
    const groupId=[...this.groups].find(([,value])=>value===g)?.[0]??''
    return {
      meta: g.meta,
      members: Array.from(g.members.values()),
      seq: g.seq,
      msgs: (member ? this.visibleMessages(g, member) : g.msgs).filter(message=>!message.custodyStored||!!message.revokedAt).slice(-GROUP_LIMITS.snapshotTail),
      ...(g.meta.storageMode==='custody-v1'&&this.ctx.custody?{offlineBuffer:this.ctx.custody.status(g.ownerPhoneId,groupId),historySources:this.ctx.custody.historySources(g.ownerPhoneId),historyIncomplete:g.msgs.some(message=>message.custodyStored&&!message.revokedAt)}:{}),
    }
  }
}
