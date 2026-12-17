import { Database } from 'bun:sqlite'
import { chmodSync } from 'node:fs'
import type { RelayWS } from './hub'
import { mobileKey, signed, verifyMobile, type Certificate } from './mobile'

type Connection = NonNullable<ReturnType<typeof verifyMobile>> & { timer?: ReturnType<typeof setTimeout> }
type DeviceRow = { device: string; certificate: string | null; revoked: number }
type Message = { id: string; sender: string; ct: string }
const retention = 7 * 24 * 3600 * 1000
const validId = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 128

function send(ws: RelayWS, frame: object) {
  try { ws.send(JSON.stringify(frame)) } catch {}
}

export class MobileDevices {
  private db: Database
  private connections = new Map<RelayWS, Connection>()
  private roots = new Map<string, Set<RelayWS>>()
  private cleanup: ReturnType<typeof setInterval>

  constructor(path: string, private detach: (ws: RelayWS) => void) {
    this.db = new Database(path, { create: true })
    chmodSync(path, 0o600)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS devices(root TEXT,device TEXT,certificate TEXT,revoked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(root,device));
      CREATE TABLE IF NOT EXISTS revocations(root TEXT,device TEXT,signature TEXT,PRIMARY KEY(root,device));
      CREATE TABLE IF NOT EXISTS mailbox(root TEXT,recipient TEXT,sender TEXT,id TEXT,ct TEXT,created INTEGER,PRIMARY KEY(root,recipient,sender,id));
      CREATE INDEX IF NOT EXISTS mailbox_expiry ON mailbox(created);
    `)
    const prune = () => this.db.query('DELETE FROM mailbox WHERE created <= ?').run(Date.now() - retention)
    prune()
    this.cleanup = setInterval(() => { try { prune() } catch {} }, 3600000)
    this.cleanup.unref()
  }

  close() {
    clearInterval(this.cleanup)
    for (const c of this.connections.values()) clearTimeout(c.timer)
    this.connections.clear()
    this.roots.clear()
    this.db.close()
  }

  get(ws: RelayWS) { return this.connections.get(ws)?.phoneId }

  private device(root: string, device: string) {
    return this.db.query<DeviceRow, [string, string]>('SELECT * FROM devices WHERE root=? AND device=?').get(root, device)
  }

  private disconnect(ws: RelayWS, key: string, reason: string, root?: string) {
    this.detach(ws)
    if (root) {
      const proof = this.db.query<{ signature: string }, string[]>('SELECT signature FROM revocations WHERE root=? AND device=?').get(root, key)
      send(ws, { type: 'device-revoked', deviceKey: key, signature: proof?.signature })
    }
    ws.close?.(1008, reason)
  }

  join(ws: RelayWS, challenge: string, proof: string) {
    const c: Connection | undefined = verifyMobile(challenge, proof)
    if (!c || this.connections.has(ws)) return
    const { rootKey, deviceKey, certificate } = c
    if (certificate) {
      if (this.device(rootKey, deviceKey)?.revoked) {
        this.disconnect(ws, deviceKey, 'device revoked', rootKey)
        return
      }
      this.db.query(`INSERT INTO devices(root,device,certificate) VALUES(?,?,?)
        ON CONFLICT(root,device) DO UPDATE SET certificate=excluded.certificate WHERE revoked=0`)
        .run(rootKey, deviceKey, JSON.stringify(certificate))
    }
    this.connections.set(ws, c)
    let peers = this.roots.get(rootKey)
    if (!peers) this.roots.set(rootKey, peers = new Set())
    peers.add(ws)
    if (certificate?.expiresAt) {
      const expire = () => {
        const remaining = certificate.expiresAt - Date.now()
        if (remaining <= 0) return this.disconnect(ws, deviceKey, 'device expired')
        c.timer = setTimeout(expire, Math.min(remaining, 2147483647))
        c.timer.unref()
      }
      expire()
    }
    return c.phoneId
  }

  ready(ws: RelayWS) {
    const c = this.connections.get(ws)
    if (!c?.certificate) return
    this.broadcast(c.rootKey)
    const rows = this.db.query<Message, [string, string, number]>(
      'SELECT sender,id,ct FROM mailbox WHERE root=? AND recipient=? AND created>? ORDER BY rowid'
    ).all(c.rootKey, c.deviceKey, Date.now() - retention)
    for (const { sender, id, ct } of rows) send(ws, { type: 'device-sync', from: sender, id, ct })
  }

  leave(ws: RelayWS) {
    const c = this.connections.get(ws)
    if (!c) return false
    clearTimeout(c.timer)
    this.connections.delete(ws)
    const peers = this.roots.get(c.rootKey)!
    peers.delete(ws)
    if (!peers.size) this.roots.delete(c.rootKey)
    else if (c.certificate) this.broadcast(c.rootKey)
    return true
  }

  private broadcast(root: string) {
    const peers = [...(this.roots.get(root) ?? [])].filter(ws => this.connections.get(ws)?.certificate)
    const online = new Set(peers.map(ws => this.connections.get(ws)!.deviceKey))
    const devices = this.db.query<DeviceRow, [string]>('SELECT * FROM devices WHERE root=? AND certificate IS NOT NULL').all(root)
      .map(row => ({ certificate: JSON.parse(row.certificate!) as Certificate, online: !row.revoked && online.has(row.device), revoked: !!row.revoked }))
    for (const ws of peers) send(ws, { type: 'devices', devices })
  }

  handle(ws: RelayWS, message: Record<string, unknown>) {
    const c = this.connections.get(ws)
    if (!c) return
    if (c.certificate?.expiresAt && c.certificate.expiresAt <= Date.now()) return this.disconnect(ws, c.deviceKey, 'device expired')
    if (!validId(message.reqId)) return
    let error: string | undefined
    try { error = this.operate(c, message) } catch { error = 'device storage unavailable' }
    send(ws, { type: 'device-result', reqId: message.reqId, ok: !error, error })
  }

  private operate(c: Connection, message: Record<string, unknown>) {
    const { rootKey: root, deviceKey: sender } = c
    const { type, to, id, from, ct, signature } = message
    if (type === 'device-ack' && validId(id) && mobileKey(from)) {
      this.db.query('DELETE FROM mailbox WHERE root=? AND recipient=? AND sender=? AND id=?').run(root, sender, from, id)
      return
    }
    if (!mobileKey(to) || to === sender) return 'invalid recipient'
    if (type === 'device-revoke') {
      if (root !== sender || !signed(root, JSON.stringify(['mori-revoke-v1', root, to]), signature)) return 'root signature required'
      this.db.transaction(() => {
        this.db.query('INSERT OR REPLACE INTO revocations VALUES(?,?,?)').run(root, to, String(signature))
        this.db.query('INSERT INTO devices(root,device,revoked) VALUES(?,?,1) ON CONFLICT(root,device) DO UPDATE SET revoked=1').run(root, to)
        this.db.query('DELETE FROM mailbox WHERE root=? AND (recipient=? OR sender=?)').run(root, to, to)
      })()
      for (const peer of this.roots.get(root) ?? []) {
        if (this.connections.get(peer)?.deviceKey === to) this.disconnect(peer, to, 'device revoked', root)
      }
      this.broadcast(root)
      return
    }
    if (type !== 'device-send' || !c.certificate || !validId(id) || typeof ct !== 'string' || !ct.length ||
      ct.length > 2 * 1024 * 1024 || Buffer.from(ct, 'base64').toString('base64') !== ct) return 'invalid message'
    const row = this.device(root, to)
    if (!row?.certificate || row.revoked) return 'unknown or revoked device'
    const expiry = (JSON.parse(row.certificate) as Certificate).expiresAt
    if (expiry && expiry <= Date.now()) return 'device expired'
    const error = this.db.transaction(() => {
      this.db.query('DELETE FROM mailbox WHERE root=? AND recipient=? AND created <= ?').run(root, to, Date.now() - retention)
      const prior = this.db.query<{ ct: string }, string[]>('SELECT ct FROM mailbox WHERE root=? AND recipient=? AND sender=? AND id=?').get(root, to, sender, id)
      if (prior) return prior.ct === ct ? undefined : 'message id conflict'
      const usage = this.db.query<{ n: number; size: number }, string[]>(
        'SELECT COUNT(*) AS n, COALESCE(SUM(length(ct)),0) AS size FROM mailbox WHERE root=? AND recipient=?'
      ).get(root, to)!
      if (usage.n >= 128 || usage.size + ct.length > 16 * 1024 * 1024) return 'mailbox full'
      this.db.query('INSERT INTO mailbox(root,recipient,sender,id,ct,created) VALUES(?,?,?,?,?,?)').run(root, to, sender, id, ct, Date.now())
    })()
    if (error) return error
    for (const peer of this.roots.get(root) ?? []) {
      const other = this.connections.get(peer)
      if (other?.certificate && other.deviceKey === to) send(peer, { type: 'device-sync', from: sender, id, ct })
    }
  }
}
