import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { CustodyError, custodyIdentity, validateCustodyEnvelope, type CustodyAck, type CustodyEnvelope } from '../../shared/custody'

interface Options { ownerId: string; deviceId: string; now?: () => number; maxCipherBytes?: number }
interface Row { rowid: number; room_id: string; event_id: string; digest: string; fingerprint: string; envelope: string; stored_at: number;published:number }

/** Long-lived ciphertext history on an owner-authorized computer. No room key is accepted by this API. */
export class CustodyStore {
  private readonly db: Database
  private readonly now: () => number
  private readonly maxCipherBytes: number
  readonly ownerId: string
  readonly deviceId: string
  constructor(path: string, options: Options) {
    if (!custodyIdentity(options.ownerId) || !custodyIdentity(options.deviceId)) throw new CustodyError('invalid_custodian')
    this.ownerId = options.ownerId; this.deviceId = options.deviceId
    this.now = options.now ?? Date.now; this.maxCipherBytes = options.maxCipherBytes ?? 64 * 1024
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true })
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS custody_identity (id INTEGER PRIMARY KEY CHECK(id=1), owner_id TEXT NOT NULL, device_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS custody_messages (room_id TEXT NOT NULL, event_id TEXT NOT NULL, digest TEXT NOT NULL,
        fingerprint TEXT NOT NULL, envelope TEXT NOT NULL, stored_at INTEGER NOT NULL,published INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(room_id,event_id));`)
    if(!(this.db.query('PRAGMA table_info(custody_messages)').all() as Array<{name:string}>).some(column=>column.name==='published'))this.db.exec('ALTER TABLE custody_messages ADD COLUMN published INTEGER NOT NULL DEFAULT 1')
    const identity = this.db.query('SELECT owner_id,device_id FROM custody_identity WHERE id=1').get() as {owner_id:string;device_id:string} | null
    if (identity && (identity.owner_id !== this.ownerId || identity.device_id !== this.deviceId)) {
      this.db.close(); throw new CustodyError('custodian_identity_mismatch')
    }
    this.db.query('INSERT OR IGNORE INTO custody_identity(id,owner_id,device_id) VALUES(1,?,?)').run(this.ownerId,this.deviceId)
    if (path !== ':memory:') chmodSync(path,0o600)
  }
  close(): void { this.db.close() }
  private authorize(authenticatedOwnerId: string): void {
    if (authenticatedOwnerId !== this.ownerId) throw new CustodyError('custody_forbidden')
  }
  private row(roomId: string, eventId: string): Row | undefined {
    return this.db.query('SELECT rowid,* FROM custody_messages WHERE room_id=? AND event_id=?').get(roomId,eventId) as Row | undefined
  }
  private receipt(row: Row): CustodyAck {
    return { ownerId:this.ownerId,deviceId:this.deviceId,roomId:row.room_id,eventId:row.event_id,digest:row.digest,storedAt:row.stored_at }
  }
  put(authenticatedOwnerId: string, envelope: CustodyEnvelope): CustodyAck & { duplicate: boolean } {
    this.authorize(authenticatedOwnerId)
    if (envelope.ownerId !== this.ownerId) throw new CustodyError('custody_forbidden')
    const { fingerprint } = validateCustodyEnvelope(envelope,this.maxCipherBytes)
    // synchronous=FULL and the transaction commit precede returning the receipt.
    return this.db.transaction(() => {
      const previous = this.row(envelope.roomId,envelope.eventId)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new CustodyError('event_conflict')
        if(envelope.metadata?.pendingPublication!==true)this.publish(authenticatedOwnerId,envelope.roomId,envelope.eventId,envelope.digest)
        return { ...this.receipt(previous), duplicate:true }
      }
      this.db.query('INSERT INTO custody_messages(room_id,event_id,digest,fingerprint,envelope,stored_at,published) VALUES(?,?,?,?,?,?,?)')
        .run(envelope.roomId,envelope.eventId,envelope.digest,fingerprint,JSON.stringify(envelope),this.now(),envelope.metadata?.pendingPublication===true?0:1)
      return { ...this.receipt(this.row(envelope.roomId,envelope.eventId)!), duplicate:false }
    })()
  }
  get(authenticatedOwnerId: string, roomId: string, eventId: string): CustodyEnvelope | undefined {
    this.authorize(authenticatedOwnerId)
    const record = this.row(roomId,eventId)
    if(!record?.published)return undefined
    const envelope=JSON.parse(record.envelope) as CustodyEnvelope
    if(envelope.metadata?.pendingPublication===true)envelope.metadata.pendingPublication=false
    return envelope
  }
  publish(authenticatedOwnerId:string,roomId:string,eventId:string,digest:string):void {
    this.authorize(authenticatedOwnerId)
    const record=this.row(roomId,eventId)
    if(!record||record.digest!==digest)throw new CustodyError('custody_digest_mismatch')
    this.db.query('UPDATE custody_messages SET published=1 WHERE room_id=? AND event_id=?').run(roomId,eventId)
  }
  pendingPublications(authenticatedOwnerId:string):Array<{roomId:string;eventId:string;digest:string}> {
    this.authorize(authenticatedOwnerId)
    return (this.db.query('SELECT room_id,event_id,digest FROM custody_messages WHERE published=0 ORDER BY rowid').all() as Row[]).map(row=>({roomId:row.room_id,eventId:row.event_id,digest:row.digest}))
  }
  ack(authenticatedOwnerId: string, roomId: string, eventId: string): CustodyAck & { duplicate: boolean } {
    this.authorize(authenticatedOwnerId)
    const record = this.row(roomId,eventId)
    if (!record) throw new CustodyError('custody_not_found')
    return { ...this.receipt(record), duplicate:false }
  }
  inventory(authenticatedOwnerId: string, query: {roomId?:string;after?:number;limit?:number} = {}) {
    this.authorize(authenticatedOwnerId)
    const after = query.after ?? 0, limit = query.limit ?? 100
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new CustodyError('invalid_inventory_cursor')
    const selected = query.roomId
      ? this.db.query('SELECT rowid,* FROM custody_messages WHERE room_id=? AND rowid>? AND published=1 ORDER BY rowid LIMIT ?').all(query.roomId,after,limit + 1) as Row[]
      : this.db.query('SELECT rowid,* FROM custody_messages WHERE rowid>? AND published=1 ORDER BY rowid LIMIT ?').all(after,limit + 1) as Row[]
    const page = selected.slice(0,limit)
    return { items:page.map(row => ({roomId:row.room_id,eventId:row.event_id,digest:row.digest,storedAt:row.stored_at})), cursor:page.at(-1)?.rowid ?? after, hasMore:selected.length > limit }
  }
}
