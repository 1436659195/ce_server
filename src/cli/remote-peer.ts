/**
 * 远程对端客户端 —— 本机 ce 以「带凭证的设备」身份,连到另一台机器在中继上的会话。
 * 与手机同一套协议(shared/crypto + shared/frame),照 scripts/diag-phone.ts 的假手机:
 *  - 每次连接生成新的 X25519 密钥对;握手 Control{k, g:{id, mac}} 是明文,只带证明不带凭证密钥;
 *  - 握手成不成功以第一个请求的响应为准(同一条连接上帧有序,不必等固定时间);
 *  - 断线由调用方重连(重新握手);上一条连接的旧密钥封的帧解不开即丢弃,中继补发的旧帧天然失效。
 * 只做通道:发请求、收响应、收终端输出。凭证和「在哪台机器上干活」由 remote-shell.ts 管。
 */
import WebSocket from 'ws'
import { randomUUID } from 'node:crypto'
import { connectionEvent, connectionError, relayAddress } from '../shared/connection-diagnostics'
import { generateKeyPair, open, seal, sharedSecret, type KeyPair } from '../shared/crypto'
import { decodeFrame, encodeFrame, FrameType, type Frame } from '../shared/frame'
import { Heartbeat } from './heartbeat'
import { grantMac, type RemoteCollaborationScope } from './remote-grants'

/** 连到对端要用的票据(由对端开凭证时给出,本机只保存、不改)。 */
export interface RemoteTicket {
  grantId: string
  key: string
  peerId: string
  /** 给人看的标签:哪台机器的哪个数字人(B 开凭证时定)。 */
  label?: string
  directory?: string
  directoryAbs?: string
  platform?: string
  collaboration?: RemoteCollaborationScope
  relayUrl: string
  sid: string
  cliPub: string
  token: string
}

export interface RemoteGrantStatus {
  grantId: string; peerId: string; directory: string; directoryAbs: string; collaboration: RemoteCollaborationScope
}
function validScope(scope: RemoteCollaborationScope | undefined): scope is RemoteCollaborationScope {
  return !!scope && ['requestId', 'taskId', 'initiatorBotId', 'helperBotId', 'beneficiaryBotId'].every(key => {
    const value = scope[key as keyof RemoteCollaborationScope]
    return typeof value === 'string' && !!value && value.length <= 200 && !/[\r\n\0]/u.test(value)
  }) && Number.isSafeInteger(scope.revision) && scope.revision > 0 && Number.isSafeInteger(scope.expiresAt) && scope.expiresAt > Date.now()
    && Array.isArray(scope.operations) && scope.operations.length > 0 && new Set(scope.operations).size === scope.operations.length && scope.operations.every(op => ['read', 'write', 'execute'].includes(op))
}
export function sameCollaborationScope(a: RemoteCollaborationScope, b: RemoteCollaborationScope): boolean {
  return ['requestId', 'taskId', 'initiatorBotId', 'helperBotId', 'beneficiaryBotId', 'revision', 'expiresAt'].every(key => a[key as keyof RemoteCollaborationScope] === b[key as keyof RemoteCollaborationScope])
    && JSON.stringify([...a.operations].sort()) === JSON.stringify([...b.operations].sort())
}
function confirmedGrantStatus(ticket: RemoteTicket, data: unknown): RemoteGrantStatus {
  const status = data as RemoteGrantStatus | undefined
  if (!validScope(ticket.collaboration)) throw new RemotePeerError('协作票据无效或已到期', 'rejected')
  if (!status || !validScope(status.collaboration) || status.grantId !== ticket.grantId || status.peerId !== ticket.peerId || status.directory !== ticket.directory || status.directoryAbs !== ticket.directoryAbs || !sameCollaborationScope(status.collaboration, ticket.collaboration)) throw new RemotePeerError('提供端当前协作范围与批准票据不符', 'rejected')
  return status
}
/** Opens a real encrypted provider connection. No APP-supplied registered flag is accepted. Caller must still bind this to its trusted expected proposal/helper. */
export async function verifyRemoteCollaborationTicket(ticket: RemoteTicket, expected?: { collaboration: RemoteCollaborationScope; directory: string; provider?: { sid: string; cliPub: string } }): Promise<RemoteGrantStatus> {
  if (!validScope(ticket.collaboration)) throw new RemotePeerError('协作票据无效或已到期', 'rejected')
  if (expected && (!sameCollaborationScope(ticket.collaboration, expected.collaboration) || ticket.directory !== expected.directory || expected.provider && (ticket.sid !== expected.provider.sid || ticket.cliPub !== expected.provider.cliPub))) throw new RemotePeerError('票据与原申请的身份、目录或范围不符', 'rejected')
  const peer = await RemotePeer.connect(ticket)
  try { return peer.confirmedCollaboration! } finally { peer.close() }
}

export async function revokeRemoteCollaborationTicket(ticket: RemoteTicket): Promise<void> {
  if (!validScope(ticket.collaboration)) throw new RemotePeerError('协作票据无效或已到期，未收到提供端撤销确认', 'rejected')
  const peer = await RemotePeer.connect(ticket)
  try {
    const result = await peer.rpc<{ ok: boolean; data?: { grantId?: string; revoked?: boolean }; error?: string }>({ op: 'remoteGrantSelfRevoke' })
    if (!result.ok || result.data?.grantId !== ticket.grantId || result.data.revoked !== true) throw new RemotePeerError(result.error ?? '提供端尚未确认撤销', 'rejected')
  } finally { peer.close() }
}

export type RemotePeerState = 'connected' | 'closed' | 'offline'

export class RemotePeerError extends Error {
  constructor(message: string, readonly code: 'connect' | 'timeout' | 'closed' | 'rejected') {
    super(message)
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))

export class RemotePeer {
  private readonly kp: KeyPair
  private readonly sharedKey: Uint8Array
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private confirmedStatus?: RemoteGrantStatus
  get confirmedCollaboration(): RemoteGrantStatus | undefined { return this.confirmedStatus ? structuredClone(this.confirmedStatus) : undefined }
  private seq = 0
  private heartbeat: Heartbeat | null = null
  private closed = false
  /** 终端输出:终端名 + 这一段文本。 */
  onOutput: (sid: string, text: string) => void = () => {}
  /** 对端发来的控制通知:grantRevoked(授权被撤销)、attachDenied、termGone。 */
  onControl: (msg: Record<string, unknown>) => void = () => {}
  /** 连接状态:对端离线(中继通知)、连接断开。 */
  onState: (state: Exclude<RemotePeerState, 'connected'>) => void = () => {}

  private constructor(private readonly ws: WebSocket, kp: KeyPair, cliPub: Uint8Array, readonly connectionId: string) {
    this.kp = kp
    this.sharedKey = sharedSecret(kp.privateKey, cliPub)
    ws.on('message', (raw) => this.onMessage(raw))
    ws.on('error', () => this.shutdown('连接出错'))
    this.heartbeat = new Heartbeat(ws, { connectionId, leg: 'remote-relay' })
  }

  /** 本次连接的临时公钥(base64)。 */
  get phonePubB64(): string {
    return b64(this.kp.publicKey)
  }
  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN
  }

  /** 连上、握手,并等第一个请求的响应确认握手成功。 */
  static async connect(ticket: RemoteTicket, opts: { timeoutMs?: number } = {}): Promise<RemotePeer> {
    const timeoutMs = opts.timeoutMs ?? 15_000
    const connectionId = randomUUID()
    const startedAt = Date.now()
    const context = { connectionId, targetSid: ticket.sid, peerId: ticket.peerId, relay: relayAddress(ticket.relayUrl) }
    connectionEvent('remote.connecting', { ...context, timeoutMs }, true)
    const url = `${ticket.relayUrl}/${ticket.sid}?token=${encodeURIComponent(ticket.token)}&phoneId=${encodeURIComponent(ticket.peerId)}`
    const ws = new WebSocket(url)
    ws.on('close', (code, reason) => connectionEvent('remote.closed', { ...context, code, reason: reason.toString(), durationMs: Date.now() - startedAt }, true))
    ws.on('error', error => connectionEvent('remote.error', { ...context, ...connectionError(error) }, true))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        connectionEvent('remote.connect_timeout', { ...context, readyState: ws.readyState, timeoutMs }, true)
        ws.terminate()
        reject(new RemotePeerError('连接中继超时', 'connect'))
      }, timeoutMs)
      ws.once('open', () => {
        connectionEvent('remote.opened', { ...context, elapsedMs: Date.now() - startedAt })
        clearTimeout(timer)
        resolve()
      })
      ws.once('error', () => {
        clearTimeout(timer)
        reject(new RemotePeerError('连不上中继', 'connect'))
      })
    })
    const peer = new RemotePeer(ws, generateKeyPair(), unb64(ticket.cliPub), connectionId)
    ws.on('close', () => peer.shutdown('连接已断开'))
    // 握手:明文,只带临时公钥和证明
    ws.send(dec.decode(encodeFrame({
      type: FrameType.Control,
      payload: enc.encode(JSON.stringify({ k: peer.phonePubB64, g: { id: ticket.grantId, mac: grantMac(ticket.key, peer.phonePubB64) } })),
    })))
    try {
      const response = await peer.rpc<{ ok: boolean; data?: unknown; error?: string }>({ op: ticket.collaboration ? 'remoteGrantStatus' : 'listTerminals' }, timeoutMs)
      if (!response.ok) throw new RemotePeerError(response.error ?? '提供端拒绝授权确认', 'rejected')
      if (ticket.collaboration) peer.confirmedStatus = confirmedGrantStatus(ticket, response.data)
      connectionEvent('remote.authenticated', { ...context, elapsedMs: Date.now() - startedAt }, true)
    } catch (error) {
      connectionEvent('remote.handshake_failed', { ...context, ...connectionError(error) }, true)
      peer.close()
      throw error
    }
    return peer
  }

  /** 发一个请求,等对端响应。超时、断开、被拒都会报错,不会一直挂着。 */
  rpc<T = unknown>(req: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    if (!this.isOpen) return Promise.reject(new RemotePeerError('连接已断开', 'closed'))
    const reqId = `r${++this.seq}${Math.random().toString(36).slice(2, 8)}`
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        connectionEvent('remote.rpc_timeout', { connectionId: this.connectionId, reqId, op: String(req.op), timeoutMs }, true)
        reject(new RemotePeerError(`请求超时:${String(req.op)}`, 'timeout'))
      }, timeoutMs)
      this.pending.set(reqId, { resolve: (v) => resolve(v as T), reject, timer })
      this.ws.send(dec.decode(encodeFrame({ type: FrameType.RPCReq, reqId, payload: seal(this.sharedKey, enc.encode(JSON.stringify(req))) })))
    })
  }

  /** 接上终端:发尺寸(对端据此开转发),带上实例指纹。 */
  attach(name: string, finger: string | undefined, rows: number, cols: number): void {
    if (!this.isOpen) return
    this.ws.send(dec.decode(encodeFrame({
      type: FrameType.Control,
      sid: name,
      payload: seal(this.sharedKey, enc.encode(JSON.stringify({ op: 'resize', rows, cols, ...(finger ? { finger } : {}) }))),
    })))
  }

  /** 往终端里敲字。 */
  stdin(name: string, text: string): void {
    if (!this.isOpen) return
    this.ws.send(dec.decode(encodeFrame({ type: FrameType.TermStdin, sid: name, payload: seal(this.sharedKey, enc.encode(text)) })))
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    connectionEvent('remote.closing', { connectionId: this.connectionId, initiatedBy: 'local', pendingRequests: this.pending.size }, true)
    this.heartbeat?.stop()
    try {
      this.ws.close()
    } catch {
      /* 已关 */
    }
    this.rejectAll(new RemotePeerError('连接已断开', 'closed'))
  }

  private shutdown(reason: string): void {
    if (this.closed) {
      this.rejectAll(new RemotePeerError(reason, 'closed'))
      return
    }
    this.closed = true
    this.heartbeat?.stop()
    this.rejectAll(new RemotePeerError(reason, 'closed'))
    this.onState('closed')
  }

  private rejectAll(error: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(error)
    }
    this.pending.clear()
  }

  private onMessage(raw: unknown): void {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer)
    let frame: Frame
    try {
      frame = decodeFrame(bytes)
    } catch {
      // 中继的明文通知:cliLeft = 对端离线
      try {
        const notice = JSON.parse(dec.decode(bytes)) as { type?: string }
        if (notice.type === 'cliLeft' && !this.closed) {
          connectionEvent('remote.peer_offline', { connectionId: this.connectionId }, true)
          this.onState('offline')
        }
      } catch {
        /* 非法帧 → 忽略 */
      }
      return
    }
    if (frame.type === FrameType.PairReject) {
      const reason = (() => {
        try {
          return (JSON.parse(dec.decode(frame.payload)) as { reason?: string }).reason ?? ''
        } catch {
          return ''
        }
      })()
      connectionEvent('remote.authorization_rejected', { connectionId: this.connectionId, reason }, true)
      this.rejectAll(new RemotePeerError(`远程授权被拒绝(${reason})`, 'rejected'))
      return
    }
    if (frame.type === FrameType.RPCResp && frame.reqId) {
      const p = this.pending.get(frame.reqId)
      if (!p) return
      this.pending.delete(frame.reqId)
      clearTimeout(p.timer)
      try {
        p.resolve(JSON.parse(dec.decode(open(this.sharedKey, frame.payload))))
      } catch (error) {
        p.reject(error instanceof Error ? error : new Error('响应解不开'))
      }
      return
    }
    if (frame.type === FrameType.TermOutput && frame.sid) {
      try {
        this.onOutput(frame.sid, dec.decode(open(this.sharedKey, frame.payload)))
      } catch {
        /* 旧密钥封的帧 → 丢弃 */
      }
      return
    }
    if (frame.type === FrameType.Control) {
      try {
        this.onControl(JSON.parse(dec.decode(open(this.sharedKey, frame.payload))) as Record<string, unknown>)
      } catch {
        /* 解不开 → 忽略 */
      }
    }
  }
}
