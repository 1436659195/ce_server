import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { CustodyError, custodyIdentity, validateCustodyEnvelope, type CustodyAck, type CustodyCapabilities, type CustodyDeviceSession, type CustodyEnvelope, type OfflineBufferState } from '../../shared/custody'

interface Options { now?: () => number; heartbeatTtlMs?: number; maxCipherBytes?: number }
interface DeviceRow { owner_id:string;device_id:string;revoked:number;signed_required:number;session_id:string|null;heartbeat_until:number;custody_ready:number;blob_ready:number;capacity_bytes:number|null }
interface EventRow { owner_id:string;room_id:string;event_id:string;digest:string;fingerprint:string;envelope:string|null;state:'awaiting_custody'|'buffered'|'released';stored_at:number }

/** Single-Relay durable ledger. Twenty counts active unique messages, never delivery attempts or replicas. */
export class OfflineBufferLedger {
  private readonly db: Database
  private readonly now: () => number
  private readonly heartbeatTtlMs: number
  private readonly maxCipherBytes: number
  constructor(path: string, options: Options = {}) {
    this.now = options.now ?? Date.now
    this.heartbeatTtlMs = options.heartbeatTtlMs ?? 30_000
    this.maxCipherBytes = options.maxCipherBytes ?? 8192
    if (path !== ':memory:') mkdirSync(dirname(path),{recursive:true,mode:0o700})
    this.db = new Database(path,{create:true})
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS custody_devices (
        owner_id TEXT NOT NULL,device_id TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,signed_required INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,heartbeat_until INTEGER NOT NULL DEFAULT 0,custody_ready INTEGER NOT NULL DEFAULT 0,
        blob_ready INTEGER NOT NULL DEFAULT 0,capacity_bytes INTEGER,PRIMARY KEY(owner_id,device_id));
      CREATE TABLE IF NOT EXISTS offline_events (
        owner_id TEXT NOT NULL,room_id TEXT NOT NULL,event_id TEXT NOT NULL,digest TEXT NOT NULL,
        fingerprint TEXT NOT NULL,envelope TEXT,state TEXT NOT NULL,stored_at INTEGER NOT NULL,released_at INTEGER,
        PRIMARY KEY(owner_id,room_id,event_id));
      CREATE INDEX IF NOT EXISTS offline_events_pending ON offline_events(owner_id,room_id,state);
      CREATE TABLE IF NOT EXISTS custody_receipts (
        owner_id TEXT NOT NULL,room_id TEXT NOT NULL,event_id TEXT NOT NULL,device_id TEXT NOT NULL,
        digest TEXT NOT NULL,stored_at INTEGER NOT NULL,received_at INTEGER NOT NULL,
        PRIMARY KEY(owner_id,room_id,event_id,device_id));`)
    if (!(this.db.query('PRAGMA table_info(custody_devices)').all() as Array<{name:string}>).some(column=>column.name==='signed_required')) this.db.exec('ALTER TABLE custody_devices ADD COLUMN signed_required INTEGER NOT NULL DEFAULT 0')
    if (path !== ':memory:') chmodSync(path,0o600)
  }
  close(): void { this.db.close() }
  private identity(ownerId: string, deviceId: string): void {
    if (!custodyIdentity(ownerId) || !custodyIdentity(deviceId)) throw new CustodyError('invalid_device_identity')
  }
  private device(ownerId: string, deviceId: string): DeviceRow | undefined {
    return this.db.query('SELECT * FROM custody_devices WHERE owner_id=? AND device_id=?').get(ownerId,deviceId) as DeviceRow | undefined
  }
  authorizedOwners(deviceId: string): string[] {
    return (this.db.query('SELECT owner_id FROM custody_devices WHERE device_id=? AND revoked=0 ORDER BY owner_id').all(deviceId) as Array<{owner_id:string}>).map(row => row.owner_id)
  }
  isAuthorized(ownerId: string, deviceId: string): boolean { const row = this.device(ownerId,deviceId); return Boolean(row && !row.revoked) }
  requiresSigning(ownerId:string,deviceId:string):boolean { return !!this.device(ownerId,deviceId)?.signed_required }
  /** Invoked only after owner pairing authorization, never as a side effect of a heartbeat. */
  registerDevice(authenticatedOwnerId: string, deviceId: string, requiresSigning=false): void {
    this.identity(authenticatedOwnerId,deviceId)
    const previous = this.device(authenticatedOwnerId,deviceId)
    if (previous?.revoked) throw new CustodyError('device_revoked', 'explicit owner re-enrollment is required')
    this.db.query('INSERT OR IGNORE INTO custody_devices(owner_id,device_id) VALUES(?,?)').run(authenticatedOwnerId,deviceId)
    if(requiresSigning)this.db.query('UPDATE custody_devices SET signed_required=1 WHERE owner_id=? AND device_id=?').run(authenticatedOwnerId,deviceId)
  }
  connectDevice(auth: CustodyDeviceSession): void {
    this.identity(auth.ownerId,auth.deviceId)
    if (!custodyIdentity(auth.sessionId)) throw new CustodyError('invalid_device_session')
    const device = this.device(auth.ownerId,auth.deviceId)
    if (!device || device.revoked) throw new CustodyError('device_not_authorized')
    this.db.query('UPDATE custody_devices SET session_id=?,heartbeat_until=?,custody_ready=0,blob_ready=0,capacity_bytes=NULL WHERE owner_id=? AND device_id=?')
      .run(auth.sessionId,this.now() + this.heartbeatTtlMs,auth.ownerId,auth.deviceId)
  }
  private session(auth: CustodyDeviceSession, requireLive = true): DeviceRow {
    const device = this.device(auth.ownerId,auth.deviceId)
    if (!device || device.revoked || device.session_id !== auth.sessionId || (requireLive && device.heartbeat_until <= this.now())) throw new CustodyError('device_session_invalid')
    return device
  }
  heartbeat(auth: CustodyDeviceSession, capabilities: CustodyCapabilities): void {
    this.session(auth,false)
    if (typeof capabilities.custodyReady !== 'boolean' || typeof capabilities.blobReady !== 'boolean'
      || capabilities.capacityBytes !== undefined && (!Number.isSafeInteger(capabilities.capacityBytes) || capabilities.capacityBytes < 0)) throw new CustodyError('invalid_device_capabilities')
    this.db.query('UPDATE custody_devices SET heartbeat_until=?,custody_ready=?,blob_ready=?,capacity_bytes=? WHERE owner_id=? AND device_id=? AND session_id=?')
      .run(this.now() + this.heartbeatTtlMs,Number(capabilities.custodyReady),Number(capabilities.blobReady),capabilities.capacityBytes ?? null,auth.ownerId,auth.deviceId,auth.sessionId)
  }
  disconnect(auth: CustodyDeviceSession): boolean {
    const result = this.db.query('UPDATE custody_devices SET session_id=NULL,heartbeat_until=0,custody_ready=0,blob_ready=0 WHERE owner_id=? AND device_id=? AND session_id=?')
      .run(auth.ownerId,auth.deviceId,auth.sessionId)
    return result.changes > 0
  }
  revokeDevice(authenticatedOwnerId: string, deviceId: string): void {
    this.identity(authenticatedOwnerId,deviceId)
    this.db.query('UPDATE custody_devices SET revoked=1,session_id=NULL,heartbeat_until=0,custody_ready=0,blob_ready=0 WHERE owner_id=? AND device_id=?').run(authenticatedOwnerId,deviceId)
  }
  presence(ownerId: string) {
    const devices = this.db.query('SELECT * FROM custody_devices WHERE owner_id=? AND revoked=0 ORDER BY device_id').all(ownerId) as DeviceRow[]
    const online = devices.filter(device => device.session_id && device.heartbeat_until > this.now())
    return { allOffline:online.length === 0, pairedDeviceIds:devices.map(device => device.device_id), onlineDeviceIds:online.map(device => device.device_id), custodyReadyDeviceIds:online.filter(device => device.custody_ready).map(device => device.device_id), blobReadyDeviceIds:online.filter(device => device.blob_ready).map(device => device.device_id) }
  }
  private bufferState(ownerId: string, roomId: string): OfflineBufferState {
    const row = this.db.query("SELECT COUNT(*) AS n FROM offline_events WHERE owner_id=? AND room_id=? AND state='buffered'").get(ownerId,roomId) as {n:number}
    return {used:row.n,limit:20}
  }
  status(ownerId: string, roomId: string) { return { ...this.bufferState(ownerId,roomId), ...this.presence(ownerId) } }
  private event(ownerId: string, roomId: string, eventId: string): EventRow | undefined {
    return this.db.query('SELECT * FROM offline_events WHERE owner_id=? AND room_id=? AND event_id=?').get(ownerId,roomId,eventId) as EventRow | undefined
  }
  messageState(ownerId: string, roomId: string, eventId: string): EventRow['state'] | undefined { return this.event(ownerId,roomId,eventId)?.state }
  stageOnline(authenticatedOwnerId: string, envelope: CustodyEnvelope): void {
    if (authenticatedOwnerId !== envelope.ownerId) throw new CustodyError('offline_buffer_forbidden')
    const { fingerprint } = validateCustodyEnvelope(envelope,64 * 1024)
    this.db.transaction(() => {
      const previous = this.event(envelope.ownerId,envelope.roomId,envelope.eventId)
      if (previous) { if (previous.fingerprint !== fingerprint) throw new CustodyError('event_conflict'); return }
      if (this.presence(envelope.ownerId).allOffline) throw new CustodyError('owner_offline')
      const pending = this.db.query("SELECT COUNT(*) AS n FROM offline_events WHERE owner_id=? AND room_id=? AND state='awaiting_custody'").get(envelope.ownerId,envelope.roomId) as {n:number}
      if (pending.n >= 20) throw new CustodyError('custody_pending', 'waiting for durable storage')
      this.db.query("INSERT INTO offline_events(owner_id,room_id,event_id,digest,fingerprint,envelope,state,stored_at) VALUES(?,?,?,?,?,?,'awaiting_custody',?)")
        .run(envelope.ownerId,envelope.roomId,envelope.eventId,envelope.digest,fingerprint,JSON.stringify(envelope),this.now())
    }).immediate()
  }
  accept(authenticatedOwnerId: string, envelope: CustodyEnvelope): {status:'accepted';eventId:string;duplicate:boolean;offlineBuffer:OfflineBufferState} {
    if (authenticatedOwnerId !== envelope.ownerId) throw new CustodyError('offline_buffer_forbidden')
    if (envelope.messageClass !== 'text') throw new CustodyError('offline_files_unavailable')
    const { fingerprint } = validateCustodyEnvelope(envelope,this.maxCipherBytes)
    return this.db.transaction(() => {
      const previous = this.event(envelope.ownerId,envelope.roomId,envelope.eventId)
      if (previous && previous.state !== 'awaiting_custody') {
        if (previous.fingerprint !== fingerprint) throw new CustodyError('event_conflict')
        return { status:'accepted' as const,eventId:envelope.eventId,duplicate:true,offlineBuffer:this.bufferState(envelope.ownerId,envelope.roomId) }
      }
      const presence = this.presence(envelope.ownerId)
      if (!presence.allOffline) throw new CustodyError(presence.custodyReadyDeviceIds.length ? 'custody_required' : 'storage_unavailable')
      if (this.bufferState(envelope.ownerId,envelope.roomId).used >= 20) throw new CustodyError('offline_buffer_full')
      // The row is both a quota slot and the durable payload, committed atomically.
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new CustodyError('event_conflict')
        this.db.query("UPDATE offline_events SET state='buffered' WHERE owner_id=? AND room_id=? AND event_id=?")
          .run(envelope.ownerId,envelope.roomId,envelope.eventId)
      } else this.db.query("INSERT INTO offline_events(owner_id,room_id,event_id,digest,fingerprint,envelope,state,stored_at) VALUES(?,?,?,?,?,?,'buffered',?)")
        .run(envelope.ownerId,envelope.roomId,envelope.eventId,envelope.digest,fingerprint,JSON.stringify(envelope),this.now())
      return {status:'accepted' as const,eventId:envelope.eventId,duplicate:false,offlineBuffer:this.bufferState(envelope.ownerId,envelope.roomId)}
    }).immediate()
  }
  pending(authenticatedOwnerId: string, roomId?: string): CustodyEnvelope[] {
    const rows = roomId
      ? this.db.query("SELECT envelope FROM offline_events WHERE owner_id=? AND room_id=? AND state<>'released' ORDER BY rowid").all(authenticatedOwnerId,roomId)
      : this.db.query("SELECT envelope FROM offline_events WHERE owner_id=? AND state<>'released' ORDER BY rowid").all(authenticatedOwnerId)
    return (rows as Array<{envelope:string}>).map(row => JSON.parse(row.envelope))
  }
  ackCustody(auth: CustodyDeviceSession, ack: CustodyAck): OfflineBufferState {
    const previous = this.event(ack.ownerId,ack.roomId,ack.eventId)
    if (!previous || previous.digest !== ack.digest) throw new CustodyError('custody_digest_mismatch')
    this.recordCustodyReceipts(auth,[ack],new Map([[ack.eventId,ack.digest]]))
    return this.bufferState(ack.ownerId,ack.roomId)
  }
  /** expectedDigests are built by the relay from its own pending event or migration snapshot. */
  recordCustodyReceipts(auth: CustodyDeviceSession, receipts: CustodyAck[], expectedDigests: Map<string,string>): void {
    return this.db.transaction(() => {
      const device = this.session(auth)
      if (!device.custody_ready || receipts.some(ack => ack.ownerId !== auth.ownerId || ack.deviceId !== auth.deviceId || !Number.isSafeInteger(ack.storedAt) || ack.storedAt < 0 || expectedDigests.get(ack.eventId) !== ack.digest)) throw new CustodyError('invalid_custody_receipt')
      for (const ack of receipts) {
        this.db.query('INSERT OR IGNORE INTO custody_receipts(owner_id,room_id,event_id,device_id,digest,stored_at,received_at) VALUES(?,?,?,?,?,?,?)')
          .run(ack.ownerId,ack.roomId,ack.eventId,ack.deviceId,ack.digest,ack.storedAt,this.now())
        this.db.query("UPDATE offline_events SET state='released',envelope=NULL,released_at=? WHERE owner_id=? AND room_id=? AND event_id=? AND state<>'released'")
          .run(this.now(),ack.ownerId,ack.roomId,ack.eventId)
      }
    }).immediate()
  }
  hasCustodyReceipt(ownerId: string, roomId: string, eventId: string, digest: string, deviceId?: string): boolean {
    const row = deviceId
      ? this.db.query('SELECT 1 FROM custody_receipts WHERE owner_id=? AND room_id=? AND event_id=? AND digest=? AND device_id=?').get(ownerId,roomId,eventId,digest,deviceId)
      : this.db.query('SELECT 1 FROM custody_receipts WHERE owner_id=? AND room_id=? AND event_id=? AND digest=?').get(ownerId,roomId,eventId,digest)
    return Boolean(row)
  }
}
