import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { WebSocket } from 'ws'
import { open, seal } from '../shared/crypto'
import type { GroupEnvelope, GroupJoinReq } from '../shared/group'
import type { GroupRegistry } from './groups'
import { reservedMobileId } from './mobile'
import type { RelayWS as GroupWS } from './hub'

export interface FederationPeer {
  domain: string
  key: string
  rooms?: string[]
  autoJoin?: boolean
  url?: string
}
export interface FederationConfig { domain: string; peers: FederationPeer[] }
export interface FederationActor { role: 'cli' | 'phone'; id: string; phones?: string[]; domain?: string }

const operations = new Set(['group-admission', 'group-join', 'group-post', 'group-sync', 'group-ack', 'group-revoke', 'group-leave', 'group-control-get', 'group-direct-close'])
const prefix = /^[A-Z0-9-]{1,32}:/i
const domain = (name: string) => {
  if (typeof name !== 'string' || !/^[A-Z0-9-]{1,32}$/i.test(name)) throw new Error('invalid federation domain')
  return name.toUpperCase()
}

function link(ws: WebSocket, peer: FederationPeer, local: string, receive: (packet: any) => void, ready: (send: (packet: unknown) => void) => void) {
  const remote = peer.domain
  const nonce = randomBytes(32).toString('hex')
  const timer = setTimeout(() => ws.terminate(), 5000)
  ws.on('error', () => ws.terminate())
  ws.once('close', () => clearTimeout(timer))
  const hello = () => ws.send(nonce)
  if (ws.readyState === WebSocket.OPEN) hello()
  else ws.once('open', hello)
  let seq = 0, received = 0
  let tx: Buffer, rx: Buffer
  const send = (packet: unknown) => {
    if (ws.readyState !== WebSocket.OPEN) return
    if (ws.bufferedAmount > 8_388_608) return ws.terminate()
    ws.send(seal(tx, Buffer.from(JSON.stringify([++seq, packet]))))
  }
  ws.on('message', raw => {
    try {
      if (!rx) {
        const other = raw.toString()
        if (!/^[a-f0-9]{64}$/.test(other)) throw Error()
        const derive = (...values: string[]) => createHmac('sha256', Buffer.from(peer.key, 'base64')).update(['ce-federation-v1', ...values].join('/')).digest()
        tx = derive(local, remote, nonce, other)
        rx = derive(remote, local, other, nonce)
        send('ready')
        return
      }
      const bytes = open(rx, raw as Buffer)
      if (!bytes) throw Error()
      const [index, packet] = JSON.parse(Buffer.from(bytes).toString())
      if (index !== ++received) throw Error()
      if (index === 1) {
        if (packet !== 'ready') throw Error()
        clearTimeout(timer)
        ready(send)
      } else receive(packet)
    } catch { ws.terminate() }
  })
}

const identities = new Set(['ownerId', 'ownerPhoneId', 'phoneId', 'botId', 'machineId', 'createdBy'])
function localWire(wire: string, local: string, remote: string) {
  const frame = JSON.parse(wire)
  if (frame.type !== 9) throw Error()
  const display = (id: string) => id.startsWith(local + ':') ? id.slice(local.length + 1) : remote + ':' + id
  const env = JSON.parse(Buffer.from(frame.payload, 'base64').toString(), (key, value) => {
    if (identities.has(key) && typeof value === 'string') return display(value)
    return key === 'commanderIds' && Array.isArray(value) ? value.map(display) : value
  })
  if (!['group-msg', 'group-keyslot', 'group-result', 'group-meta'].includes(env.op)) throw Error()
  return { env, wire: JSON.stringify({ type: 9, payload: Buffer.from(JSON.stringify(env)).toString('base64') }) }
}

function reject(socket: GroupWS, env: GroupEnvelope, reason = '该中继未开放此房间的跨域访问', code = 'not_member') {
  const data = { op: 'group-result', payload: { reqId: env.reqId ?? '', ok: false, error: { code, message: reason } } }
  socket.send(JSON.stringify({type: 9, payload: Buffer.from(JSON.stringify(data)).toString('base64')}))
  return true
}

class Outbound {
  private ws?: WebSocket
  private send?: (packet: unknown) => void
  private pending: Array<{ id: string; env: GroupEnvelope }> = []
  private ids = new Map<GroupWS, string>()
  private sockets = new Map<string, GroupWS>()
  private joining = new Set<string>()
  constructor(readonly peer: FederationPeer, private local: string, private actor: (s: GroupWS) => FederationActor | undefined,
    private rooms: Map<string, Outbound>, private groups: GroupRegistry) {}

  private admit(room: string) {
    const current = this.rooms.get(room)
    if (current) return current === this
    if (!this.peer.autoJoin || !this.groups.learnRoom(this.local, this.peer.domain, room)) return false
    this.rooms.set(room, this)
    return true
  }

  private connect() {
    const url = new URL(this.peer.url!)
    url.pathname = url.pathname.replace(/\/$/, '') + '/federation/' + this.local
    const ws = this.ws = new WebSocket(url, { maxPayload: 16_777_216, handshakeTimeout: 5000 })
    link(ws, this.peer, this.local, ({id, wire}) => {
      const socket = this.sockets.get(id)
      if (!socket || !this.actor(socket)) return
      const result = localWire(wire, this.local, this.peer.domain)
      const { op, payload, groupId } = result.env
      if (op === 'group-result' && this.joining.delete(id + ':' + payload.reqId) && payload.ok && !payload.data?.pending) {
        const room = payload.data?.groupId
        if (!room || !this.admit(room)) return reject(socket, { ...result.env, reqId: payload.reqId }, '跨域房间路由未能保存')
      }
      if (groupId && this.rooms.get(groupId) !== this) return
      socket.send(result.wire)
    }, send => {
      this.send = send
      for (const {id, env} of this.pending.splice(0)) this.forward(id, env)
    })
    ws.once('close', () => {
      this.joining.clear()
      this.ws = this.send = undefined
      for (const {id, env} of this.pending.splice(0)) {
        const socket = this.sockets.get(id)
        if (socket) reject(socket, env, '对端中继连接失败，请稍后重试')
      }
    })
  }

  private forward(id: string, env: GroupEnvelope) {
    const socket = this.sockets.get(id)
    const actor = socket && this.actor(socket)
    if (!actor) return
    if (env.op === 'group-join') {
      if (!env.reqId || this.joining.size >= 256) return reject(socket, env)
      this.joining.add(id + ':' + env.reqId)
      this.send?.({ id, env, actor, rooms: this.peer.rooms, autoJoin: this.peer.autoJoin })
    } else this.send?.({ id, env, actor })
  }

  post(socket: GroupWS, env: GroupEnvelope) {
    let id = this.ids.get(socket)
    if (!id) {
      id = randomUUID()
      this.ids.set(socket, id)
      this.sockets.set(id, socket)
    }
    if (!this.ws) this.connect()
    if (this.send) this.forward(id, env)
    else if (this.pending.length < 64) this.pending.push({ id, env })
    else reject(socket, env, '对端中继繁忙')
  }

  detach(socket: GroupWS) {
    const id = this.ids.get(socket)
    if (!id) return
    this.send?.({id})
    for (const key of this.joining) if (key.startsWith(id + ':')) this.joining.delete(key)
    this.ids.delete(socket)
    this.sockets.delete(id)
  }
  close() {
    this.sockets.clear()
    this.ids.clear()
    this.ws?.terminate()
  }
}

export class Federation {
  private domain: string
  private inbound = new Map<string, FederationPeer>()
  private active = new Set<WebSocket>()
  private outbound = new Map<string, Outbound>()
  private rooms = new Map<string, Outbound>()
  readonly actors = new WeakMap<GroupWS, FederationActor>()
  constructor(config: FederationConfig, private groups: GroupRegistry, private actor: (s: GroupWS) => FederationActor | undefined, private dispatch: (s: GroupWS, env: GroupEnvelope) => void) {
    this.domain = domain(config.domain)
    if (!Array.isArray(config.peers)) throw Error('invalid federation peers')
    for (const entry of config.peers) {
      const peer = {...entry, domain: domain(entry.domain), rooms: entry.rooms ?? []}
      if (peer.domain === this.domain || this.inbound.has(peer.domain) || this.outbound.has(peer.domain)
        || typeof peer.key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(peer.key)
        || peer.autoJoin !== undefined && typeof peer.autoJoin !== 'boolean'
        || !Array.isArray(peer.rooms) || !peer.rooms.length && !peer.autoJoin
        || peer.rooms.some(room => typeof room !== 'string' || !/^g_[a-z0-9_-]+$/i.test(room))) throw Error('invalid federation peer')
      if (peer.url === undefined || peer.autoJoin) this.inbound.set(peer.domain, peer)
      if (peer.url === undefined) continue
      const url = new URL(peer.url)
      if (!['ws:', 'wss:'].includes(url.protocol) || url.password || url.username || url.search || url.hash) throw Error('invalid federation endpoint')
      const allowed = new Set(peer.rooms)
      if (peer.autoJoin) for (const room of groups.learnedRooms(this.domain, peer.domain)) allowed.add(room)
      const route = new Outbound(peer, this.domain, this.actor, this.rooms, groups)
      this.outbound.set(peer.domain, route)
      for (const room of allowed) {
        if (this.rooms.has(room) || groups.groupIds().includes(room)) throw Error('ambiguous federation room')
        this.rooms.set(room, route)
      }
    }
    groups.admissionPeers = [...this.outbound.values()].filter(route => route.peer.autoJoin).map(route => route.peer.domain)
  }

  invitePrefix(room: string) {
    return [...this.inbound.values()].some(peer => peer.autoJoin || peer.rooms?.includes(room)) ? this.domain + ':' : ''
  }

  route(socket: GroupWS, env: GroupEnvelope) {
    const join = env.op === 'group-join' ? env.payload as GroupJoinReq : undefined
    const source = env.op === 'group-admission' ? (env.payload as { domain?: string })?.domain
      : typeof join?.inviteCode === 'string' ? join.inviteCode.match(prefix)?.[0].slice(0, -1).toUpperCase() : undefined
    const route = source ? this.outbound.get(source) : this.rooms.get(env.groupId ?? '')
    const actor = this.actor(socket)
    if (actor?.role === 'cli' && [actor.id, join?.member?.ownerPhoneId, join?.member?.botId].some(reservedMobileId))
      return reject(socket, env)
    for (const name of [actor?.id, join?.member?.ownerPhoneId, join?.member?.botId]) {
      if (typeof name !== 'string') continue
      const namespace = name.match(prefix)?.[0].slice(0, -1).toUpperCase()
      if (namespace && (namespace === route?.peer.domain || this.inbound.has(namespace))) return reject(socket, env)
    }
    if (source === this.domain) return false
    if (!route) return source ? reject(socket, env) : false
    if (!actor || !operations.has(env.op)) return reject(socket, env)
    route.post(socket, env)
    return true
  }

  accept(ws: WebSocket, source: string) {
    const peer = this.inbound.get(source)
    if (!peer) return ws.terminate()
    const channels = new Map<string, GroupWS>()
    this.active.add(ws)
    const release = (id: string) => {
      const socket = channels.get(id)
      if (!socket) return
      this.groups.onClose(socket)
      this.actors.delete(socket)
      channels.delete(id)
    }
    ws.once('close', () => {
      this.active.delete(ws)
      for (const id of channels.keys()) release(id)
    })
    let reply: (packet: unknown) => void
    link(ws, peer, this.domain, ({id, actor, env, rooms, autoJoin}) => {
      if (!this.active.has(ws)) return
      if (!env) return release(id)
      const tag = (name: string) => source + ':' + name
      if (!['cli', 'phone'].includes(actor.role) || !actor.id || typeof actor.id !== 'string') throw Error()
      const socket = channels.get(id) ?? { send: (wire: string) => reply({id, wire}) }
      const room = this.groups.federatedRoom(env) ?? ''
      const admission = env.op === 'group-admission' && actor.role === 'phone' && peer.autoJoin
      if ((!room && !(admission && !env.groupId && env.payload?.action === 'list')) || !operations.has(env.op)) return reject(socket, env)
      if (admission && typeof env.payload?.target === 'string') {
        const target = env.payload.target
        env.payload.target = target.startsWith(this.domain + ':') ? target.slice(this.domain.length + 1) : prefix.test(target) ? target : tag(target)
      }
      const joining = env.op === 'group-join'
      const manual = !peer.url && peer.rooms?.includes(room) && (!joining || rooms?.includes(room))
      const invited = peer.autoJoin && (joining
        ? autoJoin === true && env.payload.inviteCode.startsWith(this.domain + ':')
        : this.groups.hasVisitor(room, source))
      if (!manual && !invited && !admission) {
        if (peer.autoJoin && env.op === 'group-sync' && actor.role === 'phone' && this.groups.formerPhone(room, tag(actor.id))) return reject(socket, env, '不在群内', 'membership_ended')
        return reject(socket, env)
      }
      if (env.op === 'group-join') {
        const member = env.payload.member
        if (member.botId) member.botId = tag(member.botId)
        if (member.ownerPhoneId) member.ownerPhoneId = tag(member.ownerPhoneId)
      }
      const prior = this.actors.get(socket)
      if (prior && (prior.role !== actor.role || prior.id !== tag(actor.id))) throw Error()
      channels.set(id, socket)
      this.actors.set(socket, {role: actor.role, id: tag(actor.id), phones: actor.phones?.map(tag), domain: source})
      this.dispatch(socket, env)
    }, send => { reply = send })
  }

  detach(socket: GroupWS) { for (const route of this.outbound.values()) route.detach(socket) }
  close() {
    for (const ws of this.active) ws.terminate()
    this.active.clear()
    for (const route of this.outbound.values()) route.close()
  }
}
