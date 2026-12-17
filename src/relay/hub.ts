import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { decodeFrame, encodeFrame, FrameType } from '../shared/frame'
import { GroupRegistry } from './groups'
import { Federation, type FederationConfig } from './federation'
import { mobileOperation, reservedMobileId } from './mobile'
import { MobileDevices } from './mobile-devices'
import { RelayCustodyController } from './messaging/custody'
import { MessagingControl } from './messaging/control'
import { LocalSqliteControlStore } from './messaging/control-store'
import { RelayMessagingEventsController } from './messaging/events'

/** state 加密格式版本(AES-256-GCM)。 */
const STATE_CRYPTO_VERSION = 1

/** 由口令派生 32B AES key。 */
export function deriveStateKey(pass: string): Buffer {
  return createHash('sha256').update(pass).digest()
}

/** 加密 state 明文 → JSON blob({v,iv,tag,data})。无 key → 返回原文(明文降级)。 */
export function encryptState(plain: string, key: Buffer | null): string {
  if (!key) return plain
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return JSON.stringify({
    v: STATE_CRYPTO_VERSION,
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  })
}

/** 解密 encryptState 的 blob。无 key → 返回原文;非加密格式 → 抛(调用方回退明文)。 */
export function decryptState(blob: string, key: Buffer | null): string {
  if (!key) return blob
  const o = JSON.parse(blob) as { v?: number; iv?: string; tag?: string; data?: string }
  if (o.v !== STATE_CRYPTO_VERSION || !o.iv || !o.tag || !o.data) throw new Error('非加密 state blob')
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(o.iv, 'base64'))
  d.setAuthTag(Buffer.from(o.tag, 'base64'))
  return Buffer.concat([d.update(Buffer.from(o.data, 'base64')), d.final()]).toString('utf8')
}

/** 中继需要的最小 WS 接口(只用 send)。真实 ws.WebSocket 满足;测试用假对象。 */
export interface RelayWS {
  send(data: string): void
  close?(code: number, reason: string): void
}

interface Session {
  entry: PersistEntry
  cli: RelayWS | null
  // 多 phone 共连:一台被控机可被多台手机同时连(各自 E2E 通道)。
  // Map:phone WS → phoneId(手机持久身份,来自 URL query)。
  phones: Map<RelayWS, string>
  phoneBuffer: string[] // 无 phone 在线时,cli 发来的消息暂存;首个 phone 连上即补发给它
  cliBuffer: string[] // cli 断线时,phone 发来的消息暂存(防御性;cli 通常常驻)
  // 定向帧(targetPhoneId 指定)在目标 phone 离线时的 per-phone 缓冲(治「锁屏丢回复」)。
  // key=phoneId,value=待补发的原始 wire 字符串。phone 重连(joinPhone)补发 + 清空。
  // 加上限(DIRECTED_BUFFER_MAX)防长任务 + 长断连 OOM,超了丢最早。
  directedBuffer: Map<string, string[]>
}

/** per-phone 定向帧缓冲上限(条数):防长任务 + 长断连 OOM。AgentEvent 帧 ~1KB,500 条约 0.5MB/phone。 */
const DIRECTED_BUFFER_MAX = 500

interface PersistEntry {
  sid: string
  token: string
}

function randId(n = 16): string {
  return randomBytes(n).toString('hex')
}

/** phoneLeft 明文控制通知(hub 生成,非用户负载)。cli 收到后清对应的 E2E 通道与 owner。 */
function phoneLeftNotice(phoneId: string): string {
  return JSON.stringify({ type: 'phoneLeft', phoneId })
}

/** cliLeft 明文控制通知(hub 生成,非用户负载)。phone 收到后得知「被控机 ce 掉线」。
 *  镜像 phoneLeft:不通知则 phone↔relay WS 仍活(half-open)——phone 以为连着,ce 实际没了,
 *  RPC 只能干等 15s 超时,用户全程无感知(手机端「卡死」的根因)。 */
function cliLeftNotice(): string {
  return JSON.stringify({ type: 'cliLeft' })
}

/**
 * Hub:中继的纯逻辑核心。按 sessionId 把 cli 与(多台)phone 配对,互转密文。
 *
 * **零信任**:只读连接元数据(sessionId/token)与路由元数据(targetPhoneId/sourcePhoneId,
 * 类比 IP 头)做路由,**从不解密也不触碰消息负载**(负载是 base64 密文,中继没密钥也看不懂)。
 * 这使得它可被单元测试(假 WS 对象)完整覆盖,真实 WS 的接线在 server.ts。
 *
 * **多 phone 路由(Task 2)**:
 *   - cli→phone:读帧头 targetPhoneId(不读 payload)定向;无 targetPhoneId 则广播给所有 phone。
 *   - phone→cli:hub 在帧头注入 sourcePhoneId(该 phone 的 id),cli 按 sourcePhoneId 选 E2E 密钥解密。
 *   - phone 断:hub 给 cli 发明文控制通知 `{type:'phoneLeft',phoneId}`(非加密帧,零信任边界不变)。
 *
 * **cid 持久化**:cli 注册带 cid(机器标识)。同一 cid 复用同一 sid/token(持久到 state 文件),
 * 中继重启后 cli 重连仍拿到同一 sid → 手机存的配对码长期有效、不用重扫。
 */
export class Hub {
  federation?: Federation

  configureFederation(config: FederationConfig) {
    const groups = this.groups
    if (!groups) throw Error('federation requires group storage')
    const next = new Federation(config, groups, socket => {
      const mobile = this.mobiles?.get(socket)
      if (mobile) return { role: 'phone', id: mobile }
      const actor = this.identity(socket)
      if (actor?.role === 'phone' && actor.phoneId) return {role: 'phone', id: actor.phoneId}
      if (actor?.role === 'cli' && actor.cid) return {role: 'cli', id: actor.cid, phones: this.owners(actor.sid)}
    }, (socket, env) => {
      if (env.op === 'group-control-get' && this.messagingEvents?.handle(socket, env)) return
      groups.handle(socket, JSON.stringify(env))
    })
    this.federation?.close()
    this.federation = next
  }
  private sessions = new Map<string, Session>()
  private readonly mobiles?: MobileDevices
  private challenges = new WeakMap<RelayWS, string>()

  mobileChallenge(socket: RelayWS) {
    const challenge = randomBytes(32).toString('base64')
    this.challenges.set(socket, challenge)
    return challenge
  }

  joinMobile(socket: RelayWS, proof: string) {
    const challenge = this.challenges.get(socket)
    this.challenges.delete(socket)
    if (!challenge || !this.groups || this.closed || this.wsMeta.has(socket)) return
    return this.mobiles?.join(socket, challenge, proof)
  }

  mobileReady(socket: RelayWS) { this.mobiles?.ready(socket) }
  private account = new WeakMap<RelayWS, string>()
  private identity(socket: RelayWS) {
    const meta = this.wsMeta.get(socket)
    const owner = this.account.get(socket)
    return owner && meta ? { ...meta, phoneId: owner } : meta
  }

  private owners(sid: string) {
    return Array.from(this.sessions.get(sid)?.phones ?? [], ([socket, id]) => this.account.get(socket) ?? id)
  }

  private wsMeta = new Map<RelayWS, { sid: string; role: 'cli' | 'phone' | 'guest'; connectionId:string;phoneId?: string; cid?: string; groupId?: string }>()
  private cidToEntry = new Map<string, PersistEntry>()
  private cidBySid = new Map<string, string>()
  private statePath: string | null
  private readonly maxEntries: number
  private readonly stateKey: Buffer | null
  /** 群聊注册表(statePath 为空则不启用;groupsPath 缺省 = statePath 同目录 groups-state.json)。 */
  readonly groups: GroupRegistry | null
  readonly custody: RelayCustodyController | null
  readonly messagingEvents:RelayMessagingEventsController|null
  private closed=false
  private readonly localControl?:LocalSqliteControlStore

  constructor(statePath?: string, maxEntries = 1000, stateKey?: Buffer | null, groupsPath?: string,control?:MessagingControl) {
    this.statePath = statePath ?? null
    this.maxEntries = maxEntries
    this.stateKey = stateKey ?? null
    this.loadState()
    if (statePath) this.mobiles = new MobileDevices(`${statePath}.devices.sqlite`, ws => this.onClose(ws))
    const messagingControl=statePath?(control??new MessagingControl(this.localControl=new LocalSqliteControlStore(`${statePath}.control.sqlite`))):undefined
    this.custody = statePath ? new RelayCustodyController(`${statePath}.messaging.sqlite`,{
      meta:socket=>{
        const connection=this.identity(socket)
        if(!connection)return undefined
        const sessionDeviceId = connection.role === 'phone' ? this.cidBySid.get(connection.sid) : undefined
        return {...connection,sessionDeviceId}
      },
      deviceSocket:deviceId=>{const entry=this.cidToEntry.get(deviceId);return entry ? this.sessions.get(entry.sid)?.cli ?? undefined : undefined},
      send:(socket,envelope)=>{try{socket.send(JSON.stringify({type:FrameType.GroupFrame,payload:Buffer.from(JSON.stringify(envelope)).toString('base64')}))}catch{}},
      history:(ownerId,roomId,throughSeq)=>{if(!this.groups)throw new Error('groups unavailable');return this.groups.custodyHistory(ownerId,roomId,throughSeq)},
      ownsRoom:(ownerId,roomId)=>this.groups?.ownsRoom(ownerId,roomId)===true,
      onStored:ack=>this.groups?.onCustodyStored(ack),
      onPresence:ownerId=>this.groups?.notifyStoragePresence(ownerId),
      isPublished:async(ownerId,roomId,eventId,digest)=>this.groups?.custodyPublished(ownerId,roomId,eventId,digest)===true||await this.messagingEvents?.authority.published(ownerId,roomId,eventId,digest)===true,
      deviceTrust:ownerId=>this.messagingEvents!.authority.trust(ownerId),
    },2000,messagingControl) : null
    this.groups =
      statePath && groupsPath !== null
        ? new GroupRegistry({
            custody:this.custody ?? undefined,
            control:messagingControl,
            invitePrefix: room => this.federation?.invitePrefix(room) ?? '',
            visitorDomain: socket => this.federation?.actors.get(socket)?.domain,
            authorizeOwner: (ws, ownerId) => {
              const foreign = this.federation?.actors.get(ws)
              if (foreign) return foreign.role === 'cli' && !!foreign.phones?.includes(ownerId)
              const meta = this.wsMeta.get(ws)
              return meta?.role === 'cli' && this.owners(meta.sid).includes(ownerId)
            },
            signedState: roomId => this.messagingEvents!.control.room(roomId),
            meta: ws => this.groupMeta(ws),
            // (guest 的 meta 走同一回调:wsMeta.role='guest',registry 按 guest 分支解析成员)
            send: (ws, data) => {
              try {
                ws.send(data)
              } catch {
                /* ws 已关 */
              }
            },
            loadState: () => {
              try {
                if (!existsSync(groupsPath!)) return null
                const raw = readFileSync(groupsPath!, 'utf8')
                try {
                  return decryptState(raw, this.stateKey)
                } catch {
                  return raw // 老明文兜底
                }
              } catch {
                return null
              }
            },
            saveState: (plain) => {
              // GroupRegistry 统一捕获；撤销接入等操作需要明确确认已落盘。
              writeFileSync(groupsPath!, encryptState(plain, this.stateKey))
              chmodSync(groupsPath!, 0o600)
            },
          })
        : null
    this.messagingEvents=this.groups?new RelayMessagingEventsController({path:`${statePath}.events.sqlite`,control:messagingControl,ctx:{
      meta:socket=>this.groupMeta(socket),
      send:(socket,envelopeJson)=>{try{socket.send(JSON.stringify({type:FrameType.GroupFrame,payload:Buffer.from(envelopeJson).toString('base64')}))}catch{}},
      ownsRoom:(socket,roomId)=>{const meta=this.identity(socket);return meta?.role==='phone'&&!!meta.phoneId&&this.groups!.ownsRoom(meta.phoneId,roomId)},
      isMember:(socket,roomId,memberId)=>this.groups!.connectionIsMember(socket,roomId,memberId),
      roomState:roomId=>this.groups!.controlRoomState(roomId),
      hydrateEvent:(ownerId,roomId,eventId,digest)=>this.custody!.readPublished(ownerId,roomId,eventId,digest),
      onControlCommitted:state=>this.groups!.fenceSignedRoom(state),
      publishEvent:envelope=>this.custody!.publishAccepted(envelope),
      ensureDurableEvent:envelope=>this.custody!.ensureOnlineDurable({...envelope,metadata:{...envelope.metadata,pendingPublication:true}}),
      hasReadyCustody:ownerId=>this.custody!.hasReadyCustody(ownerId),
    }}):null
  }
  close():void { if(this.closed)return;this.closed=true;this.mobiles?.close();this.federation?.close();this.custody?.close();this.messagingEvents?.close();this.localControl?.close() }
  private groupMeta(socket: RelayWS) {
    const mobile = this.mobiles?.get(socket)
    if (mobile) return { role: 'phone' as const, phoneId: mobile }
    const foreign = this.federation?.actors.get(socket)
    if (!foreign) return this.identity(socket)
    return foreign.role === 'cli' ? { role: 'cli' as const, cid: foreign.id } : { role: 'phone' as const, phoneId: foreign.id }
  }
  onPong(socket:RelayWS):void { if(!this.closed)this.custody?.touch(socket) }

  /** state 文件权限 0600(防其他用户读 token)。 */
  private ensurePerms(): void {
    if (this.statePath) {
      try {
        chmodSync(this.statePath, 0o600)
      } catch {
        /* 文件不存在 / 无权限 → 忽略 */
      }
    }
  }

  private createSession(entry: PersistEntry, cli: RelayWS | null) {
    const session: Session = { entry, cli, phones: new Map(), phoneBuffer: [], cliBuffer: [], directedBuffer: new Map() }
    this.sessions.set(entry.sid, session)
    return session
  }

  private remember(cid: string, entry: PersistEntry) {
    this.cidToEntry.set(cid, entry)
    this.cidBySid.set(entry.sid, cid)
  }

  /** 轮换所有 token(手机需重新扫码);内存改 + 落盘。 */
  rotateTokens(): void {
    for (const e of this.cidToEntry.values()) e.token = randId(12)
    this.saveState()
  }

  /** cidToEntry 超上限淘汰最旧插入者(防匿名注册刷爆 state/内存)。 */
  private pruneEntries(): void {
    while (this.cidToEntry.size > this.maxEntries) {
      const oldest = this.cidToEntry.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.cidBySid.delete(this.cidToEntry.get(oldest)!.sid)
      this.cidToEntry.delete(oldest)
    }
  }

  private loadState(): void {
    if (!this.statePath) return
    try {
      if (existsSync(this.statePath)) {
        const raw = readFileSync(this.statePath, 'utf8')
        // 有 key:尝试解密;失败(老明文文件)回退原样。无 key:明文。
        let plain: string
        try {
          plain = decryptState(raw, this.stateKey)
        } catch {
          plain = raw
        }
        const arr = JSON.parse(plain) as [string, PersistEntry][]
        for (const [cid, e] of arr) this.remember(cid, e)
      }
    } catch {
      /* 损坏→空 */
    }
    if (this.stateKey) this.saveState() // 有 key:把(可能的明文)state 迁移/重写为加密格式
    this.ensurePerms()
  }

  private saveState(): void {
    if (!this.statePath) return
    try {
      const plain = JSON.stringify(Array.from(this.cidToEntry.entries()))
      writeFileSync(this.statePath, encryptState(plain, this.stateKey))
      this.ensurePerms()
    } catch {
      /* 写失败→忽略(本次内存有效) */
    }
  }

  /**
   * cli 连入:按 cid 复用或分配 sid+token(持久),绑定 cli ws。
   * - cid 已知(曾注册过)→ 复用其 sid/token;session 仍在则更新 cli socket(ce 重连),
   *   不在(中继重启后内存空)则按持久 sid/token 重建 session。
   * - cid 未知 → 分配新 sid/token + 持久化。
   */
  register(cid: string, cli: RelayWS): { sid: string; token: string } {
    let entry = this.cidToEntry.get(cid)
    if (!entry) {
      entry = { sid: randId(), token: randId(12) }
      this.remember(cid, entry)
      this.pruneEntries()
      this.saveState()
    }
    const sid = entry.sid
    const token = entry.token
    const s = this.sessions.get(sid)
    if (!s) {
      this.createSession(entry, cli)
    } else {
      if(s.cli && s.cli!==cli) {
        this.federation?.detach(s.cli)
        this.custody?.onClose(s.cli)
        this.groups?.onClose(s.cli)
        this.wsMeta.delete(s.cli)
      }
      s.cli = cli // ce 重连:更新 socket
      // 补发 phone 在 ce 断线期间发的消息(含握手 phonePub);否则 ce 错过握手 → 后续解密全失败。
      // ★ 必须延后一拍(macrotask):server.ts 在 register 返回后才发 'registered',而 ce 端
      //   要等 'registered' 才挂正式 message 处理器 —— 立刻补发会被临时处理器当未知帧静默丢弃
      //   (掉线后手机探活 RPC 石沉大海 → 15s 必超时的根因)。延迟后 wire 顺序 = registered → 补发,
      //   TCP 保序,两端老版本亦兼容。
      const buf = s.cliBuffer
      s.cliBuffer = []
      const sidRef = s
      setTimeout(() => {
        if (sidRef.cli !== cli) return // 期间又有更新的 cli 注册(竞态):旧补发作废
        for (const m of buf) {
          try {
            cli.send(m)
          } catch {
            /* 客户端 ws 已关 */
          }
        }
      }, 0)
    }
    this.wsMeta.set(cli, { sid, role: 'cli', cid,connectionId:randId() })
    return { sid, token }
  }

  /**
   * phone 连入:校验 token 后绑定(多 phone 共连);绑定前 cli 缓冲的消息补发给该 phone。
   * phoneId 为手机持久身份(来自 URL query),用于 cli→phone 定向与 phone→cli 来源标注。
   * token 错返回 false。
   *
   * **同 phoneId 重连踢旧**(治「杀 app 重开 → RPC 超时」):phoneId 持久,手机杀进程后重开用同一
   * phoneId 重连,但旧 WS 可能仍在 s.phones(TCP 关闭检测慢 / 前台服务保活)。若不踢:
   *  ① cli→phone 按 phoneId 定向时 for-loop 先命中【死的旧 WS】(Map 插入序,旧在前)→ oldWs.send
   *     静默失败 + return → 新手机收不到 RPCResp → 15s 超时(首次无旧 WS 故正常)。
   *  ② 旧 WS 迟到的 onClose 会发 phoneLeft(phoneId)→ ce 清掉同 phoneId 的【新】E2E 通道。
   * 故 joinPhone 先删同 phoneId 的旧 WS + 其 wsMeta,再绑新的:onClose(旧)成 no-op,路由只命中新 WS。
   */
  joinPhone(sid: string, token: string, phone: RelayWS, phoneId: string): boolean {
    if (reservedMobileId(phoneId)) return false
    const current = this.sessions.get(sid)
    const cid = this.cidBySid.get(sid)
    const entry = current?.entry ?? (cid && this.cidToEntry.get(cid))
    if (!entry || entry.sid !== sid || entry.token !== token) return false
    const s = current ?? this.createSession(entry, null)
    for (const [ws, pid] of s.phones) {
      if (pid === phoneId && ws !== phone) {
        this.federation?.detach(ws)
        s.phones.delete(ws)
        this.wsMeta.delete(ws) // 连带删 meta:旧 WS 迟到 onClose → wsMeta 无它 → no-op,不发 phoneLeft
      }
    }
    s.phones.set(phone, phoneId)
    this.wsMeta.set(phone, { sid, role: 'phone', phoneId,connectionId:randId() })
    // ce 当前离线(session 在但 cli 断着):立即告知新接入的 phone(复用 cliLeft 明文通知)。
    // 不发则 phone 以为对端在,握手/RPC 全缓冲等 ce 回来 → 连接期只能 15s 超时,无从分辨
    // 「被控机不在线」(2026-09-21:手机端据 cliLeft 快速失败并给准确话术)。ce 回来后正常握手。
    if (!s.cli) {
      try {
        phone.send(cliLeftNotice())
      } catch {
        /* phone ws 已关 */
      }
    }
    for (const m of s.phoneBuffer) {
      try {
        phone.send(m)
      } catch {
        /* 客户端 ws 已关 */
      }
    }
    s.phoneBuffer = []
    // 补发该 phone 离线期间缓冲的定向帧(AgentEvent/RPCResp 等,治「锁屏丢回复」)。
    // 按 phoneId 精确取(不会泄露给他机 phone),补发后清空。
    const pending = s.directedBuffer.get(phoneId)
    if (pending) {
      for (const m of pending) {
        try {
          phone.send(m)
        } catch {
          /* 客户端 ws 已关 */
        }
      }
      s.directedBuffer.delete(phoneId)
    }
    return true
  }

  /** src 发来一条消息:按 role 路由(负载透传,不解密)。 */
  onMessage(src: RelayWS, data: string): void {
    if(this.closed)return
    if (this.mobiles?.get(src)) {
      const frame = JSON.parse(data)
      if (typeof frame?.type === 'string') return this.mobiles.handle(src, frame)
      if (frame?.type !== FrameType.GroupFrame || typeof frame.payload !== 'string') return
      const wire = Buffer.from(frame.payload, 'base64').toString()
      const env = JSON.parse(wire)
      if (!env || !mobileOperation(env)) {
        const payload = { reqId: env?.reqId, ok: false, error: { code: 'not_member', message: '纯手机模式仅支持真人通信' } }
        src.send(JSON.stringify({ type: FrameType.GroupFrame, payload: Buffer.from(JSON.stringify({ op: 'group-result', payload })).toString('base64') }))
        return
      }
      if (!this.federation?.route(src, env)) this.groups!.handle(src, wire)
      return
    }
    const meta = this.wsMeta.get(src)
    if (!meta) return
    if (meta.role === 'cli' && data.startsWith('{"type":"mori-route",')) {
      const { id, owner } = JSON.parse(data)
      for (const [socket, route] of this.sessions.get(meta.sid)?.phones ?? []) {
        if (route !== id) continue
        if (owner === null) {
          this.onClose(socket)
          socket.close?.(1008, 'device revoked')
        } else if (/^pc_[a-f0-9]{64}$/.test(id) && typeof owner === 'string' && /^[\w-]{8,128}$/.test(owner) && !reservedMobileId(owner)) {
          this.account.set(socket, owner)
          socket.send('{"type":"mori-ready"}')
        }
      }
      return
    }
    this.custody?.touch(src)
    // 群聊帧(GroupFrame=9):信封明文,委托 GroupRegistry(正文密文,本层不解析)。
    // 置于 session 路由之前:群跨 session,不走 phone↔ce 隧道。
    if (this.groups) {
      try {
        const frame = decodeFrame(new TextEncoder().encode(data))
        if (frame.type === FrameType.GroupFrame) {
          if (meta.role === 'phone' && meta.phoneId?.startsWith('pc_') && !this.account.has(src)) return
          const envelopeJson = new TextDecoder().decode(frame.payload)
          const envelope = JSON.parse(envelopeJson)
          if (this.federation?.route(src, envelope)) return
          if(this.custody?.handle(src,envelope))return
          if(this.messagingEvents?.handle(src,envelope))return
          this.groups.handle(src, envelopeJson)
          return
        }
      } catch {
        /* 非法/非 JSON 帧:落回下方 role 路由兜底(向后兼容历史裸字符串) */
      }
    }
    if (meta.role === 'guest') {
      // guest(网页访客)只许 GroupFrame:其他帧一律丢弃 —— 公网大堂绝不进 session 隧道
      return
    }
    const s = this.sessions.get(meta.sid)
    if (!s) return
    if (meta.role === 'cli') {
      // cli→phone:读帧头 targetPhoneId(不读 payload 密文)定向;无则广播。
      let targetPhoneId: string | undefined
      try {
        targetPhoneId = decodeFrame(new TextEncoder().encode(data)).targetPhoneId
      } catch {
        /* 非法/非 JSON 帧(含历史裸字符串):视为无 targetPhoneId → 广播(向后兼容) */
      }
      if (targetPhoneId) {
        // 定向:找到 phoneId 匹配的 phone 转发(透传原 data,不改路由字段)
        for (const [ws, pid] of s.phones) {
          if (pid === targetPhoneId) {
            try {
              ws.send(data)
            } catch {
              /* 客户端 ws 已关 */
            }
            return
          }
        }
        // 目标 phone 不在线:按 targetPhoneId 缓冲(per-phoneId 隔离,只补发给本人,不泄露给他机),
        // joinPhone 时补发。治「手机锁屏/切后台断连 → 定向帧丢失」(AgentEvent/RPCResp 都是定向帧)。
        const buf = s.directedBuffer.get(targetPhoneId) ?? []
        buf.push(data)
        if (buf.length > DIRECTED_BUFFER_MAX) buf.shift() // 超上限丢最早,防长任务+长断连 OOM
        s.directedBuffer.set(targetPhoneId, buf)
      } else {
        // 广播给所有 phone;无 phone 在线则缓冲(首个 phone 连上补发)
        if (s.phones.size > 0) {
          for (const ws of s.phones.keys()) {
            try {
              ws.send(data)
            } catch {
              /* 客户端 ws 已关 */
            }
          }
        } else {
          s.phoneBuffer.push(data)
        }
      }
    } else {
      // phone→cli:在帧头注入 sourcePhoneId(该 phone 的 id),cli 按 sourcePhoneId 选密钥解密
      let out = data
      if (meta.phoneId !== undefined) {
        try {
          const f = decodeFrame(new TextEncoder().encode(data))
          f.sourcePhoneId = meta.phoneId
          out = new TextDecoder().decode(encodeFrame(f))
        } catch {
          /* 非法/非 JSON 帧:原样透传(无法注入,不阻塞) */
        }
      }
      if (s.cli) {
        try {
          s.cli.send(out)
        } catch {
          /* 客户端 ws 已关 */
        }
      } else {
        s.cliBuffer.push(out)
      }
    }
  }

  /** 某方断开:从 session 解绑(对端重连可重新绑定)。phone 断则通知 cli 清状态。 */
  onClose(src: RelayWS): void {
    this.federation?.detach(src)
    if (this.mobiles?.leave(src)) {
      this.groups?.onClose(src)
      return
    }
    const meta = this.wsMeta.get(src)
    if (!meta) return
    if(!this.closed)this.custody?.onClose(src)
    if (meta.role !== 'guest') {
      const s = this.sessions.get(meta.sid)
      if (s) {
        if (meta.role === 'cli') {
          s.cli = null
          // ce 掉线:给该 session 所有在线 phone 发明文通知(手机立即进「重连等待」而非无感卡死)。
          //   零信任边界不变:hub 只生成控制通知,不解密任何负载(与 phoneLeft 同款)。
          for (const ws of s.phones.keys()) {
            try {
              ws.send(cliLeftNotice())
            } catch {
              /* phone ws 已关 */
            }
          }
        } else {
          s.phones.delete(src)
          // phone 断:给 cli 发明文控制通知(hub 生成,非加密帧),cli 据此清该 phone 的 E2E 通道与 owner
          if (meta.phoneId !== undefined && s.cli) {
            try {
              s.cli.send(phoneLeftNotice(meta.phoneId))
            } catch {
              /* cli ws 已关 */
            }
          }
        }
      }
    }
    // 群扇出集摘除断开的连接(成员资格/消息保留在 groups state;guest 的 ws 同在此摘除)
    this.groups?.onClose(src)
    this.wsMeta.delete(src)
  }

  /**
   * guest(网页访客)连入:雇佣码验证交给 GroupRegistry.guestHello,通过则挂 wsMeta(role 'guest')。
   * 错码锁定(3 次/IP 24h)属连接层防爆破,在 server.ts 升级路径做。
   */
  guestJoin(ws: RelayWS, code: string): { ok: true; groupId: string; memberId: string; groupName: string } | { ok: false; error: string } {
    if (!this.groups) return { ok: false, error: '群注册表未启用' }
    const r = this.groups.guestHello(code, ws)
    if (r.ok) this.wsMeta.set(ws, { sid: 'guest', role: 'guest', groupId: r.groupId,connectionId:randId() })
    return r
  }
}
