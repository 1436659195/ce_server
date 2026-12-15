import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AckCoverage, ConversationSummary, InboxQuery, LegacyAlias, MessagePage, MessengerEvent, MessengerEventKind, MessagingAccount, MessagingMembership, MessagingMessage, MessagingRoom, MigrationCheckpoint, Page, ReadQuery, ReadReason, ReadState, SearchHit, SearchQuery, TransportOutbox } from '../../shared/messaging'
import { RecordCodec, storageKey } from './record-codec'
interface Options { path: string; key?: Uint8Array; now?: () => number }
interface MessageRow { ref: string; room_id: string; seq: number | null; ts: number; author_id: string; body: string; position: number }
interface Cursor { kind: string; scope: string; snapshot: number; offset: number }
export interface PutMessageOptions { accountIds: string[]; aliases?: LegacyAlias[] }
const maxLimit = 200
function limit(n?: number): number { if (n !== undefined && (!Number.isInteger(n) || n < 1)) throw new Error('invalid_limit'); return Math.min(n ?? 50, maxLimit) }
function canonical(value: unknown): unknown { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)])); return value }
function digest(value: unknown): string { return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex') }
function messageFacts(message:MessagingMessage):unknown{const {applicationMessage:_localClassification,...body}=message;const transport=body.transport as Record<string,unknown>|undefined;if(!transport)return body;const {custodyStored:_custody,eventId:_event,postDigest:_post,ciphertextDigest:_cipher,...facts}=transport;return{...body,transport:facts}}
/** One independent IM database. Callers grant visibility only after transport/membership validation. */
export class MessengerStore {
  private readonly db: Database
  private readonly codec: RecordCodec
  private readonly now: () => number
  private closed = false
  readonly path: string
  constructor(options: Options | string) {
    const opts = typeof options === 'string' ? { path: options } : options
    this.path = opts.path; this.now = opts.now ?? Date.now
    if (this.path !== ':memory:') mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 })
    this.codec = new RecordCodec(opts.key ?? (this.path === ':memory:' ? randomBytes(32) : storageKey(`${this.path}.key`)))
    this.db = new Database(this.path, { create: true, strict: true })
    if (this.path !== ':memory:') chmodSync(this.path, 0o600)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memberships(account_id TEXT NOT NULL, room_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(account_id,room_id));
      CREATE TABLE IF NOT EXISTS messages(ref TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER, ts INTEGER NOT NULL, author_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room_id,seq,ts);
      CREATE TABLE IF NOT EXISTS account_visibility(account_id TEXT NOT NULL, ref TEXT NOT NULL REFERENCES messages(ref), PRIMARY KEY(account_id,ref));
      CREATE INDEX IF NOT EXISTS visibility_recent ON account_visibility(account_id);
      CREATE TABLE IF NOT EXISTS legacy_aliases(source_system TEXT NOT NULL, account_id TEXT NOT NULL, room_id TEXT NOT NULL, legacy_id TEXT NOT NULL, ref TEXT NOT NULL REFERENCES messages(ref), PRIMARY KEY(source_system,account_id,room_id,legacy_id));
      CREATE TABLE IF NOT EXISTS read_state(account_id TEXT NOT NULL, ref TEXT NOT NULL REFERENCES messages(ref), reason TEXT NOT NULL, read_at INTEGER NOT NULL, PRIMARY KEY(account_id,ref));
      CREATE TABLE IF NOT EXISTS coverage(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, room_id TEXT NOT NULL, expires_at INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_log(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, room_id TEXT, kind TEXT NOT NULL, ref TEXT, ts INTEGER NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS event_log_account ON event_log(account_id,id);
      CREATE TABLE IF NOT EXISTS delivery_receipts(consumer_id TEXT PRIMARY KEY, cursor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS transport_outbox(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, room_id TEXT NOT NULL, op_key TEXT NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(account_id,room_id,op_key));
      CREATE TABLE IF NOT EXISTS migration_checkpoints(id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(id TEXT PRIMARY KEY, body TEXT NOT NULL);
      PRAGMA user_version=1;`)
  }
  close(): void { if (!this.closed) { this.closed = true; this.db.close(); this.codec.lock() } }
  lock(): void { this.codec.lock() }
  transaction<T>(operation: () => T): T { return this.db.transaction(operation)() }
  private get<T>(table: string, id: string): T | undefined { const row = this.db.query(`SELECT body FROM ${table} WHERE id=?`).get(id) as { body: string } | null; return row ? this.codec.decode<T>(row.body) : undefined }
  private put(table: string, id: string, value: unknown): void { this.db.query(`INSERT INTO ${table}(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(id, this.codec.encode(value)) }
  upsertAccount(account: MessagingAccount): MessagingAccount { if (!account.id || !account.name) throw new Error('invalid_account'); this.put('accounts', account.id, account); return structuredClone(account) }
  account(id: string): MessagingAccount | undefined { return this.get('accounts', id) }
  purgeClosedAccount(id: string, dm?: string): void {
    this.transaction(() => {
      const account = this.account(id)
      if (!account) return
      if (!account.disabled) throw new Error('account_still_active')
      const remove = this.db.query('DELETE FROM settings WHERE id=?')
      for (const key of ['bindings','device-keys','join-intents','account-purge','event-floor']) remove.run(`${key}:${id}`)
      for (const {room_id} of this.db.query('SELECT room_id FROM memberships WHERE account_id=?').all(id) as {room_id:string}[]) {
        for (const key of ['device-authorization','leave-intent','read-pending']) remove.run(`${key}:${id}:${room_id}`)
      }
      for (const table of ['coverage','event_log','transport_outbox','read_state','legacy_aliases','account_visibility','memberships']) {
        this.db.query(`DELETE FROM ${table} WHERE account_id=?`).run(id)
      }
      if (dm && !this.db.query('SELECT 1 FROM memberships WHERE room_id=?').get(dm)) {
        this.db.query('DELETE FROM messages WHERE room_id=? AND NOT EXISTS (SELECT 1 FROM account_visibility WHERE ref=messages.ref)').run(dm)
        if (!this.db.query('SELECT 1 FROM messages WHERE room_id=?').get(dm)) {
          this.db.query('DELETE FROM rooms WHERE id=?').run(dm)
          for (const key of ['keys','signed-room','signed-gaps']) remove.run(`${key}:${dm}`)
          this.saveSetting(`legacy-closed-room:${dm}`, true)
        }
      }
      this.upsertAccount({ id, ownerId: account.ownerId, name: id, createdAt: 0, disabled: true })
    })
  }
  accounts(): MessagingAccount[] { return (this.db.query('SELECT body FROM accounts ORDER BY rowid').all() as Array<{ body: string }>).map(r => this.codec.decode<MessagingAccount>(r.body)) }
  private assertAccount(id: string): MessagingAccount { const account = this.account(id); if (!account || account.disabled) throw new Error('account_unavailable'); return account }
  upsertRoom(room: MessagingRoom): MessagingRoom { if (!room.id || !room.name) throw new Error('invalid_room'); this.put('rooms', room.id, room); return structuredClone(room) }
  room(id: string): MessagingRoom | undefined { return this.get('rooms', id) }
  rooms(accountId?: string): MessagingRoom[] {
    if (accountId) this.assertAccount(accountId)
    const rows = (accountId ? this.db.query('SELECT DISTINCT r.body FROM rooms r LEFT JOIN memberships m ON m.room_id=r.id LEFT JOIN messages msg ON msg.room_id=r.id LEFT JOIN account_visibility v ON v.ref=msg.ref WHERE m.account_id=? OR v.account_id=?').all(accountId, accountId) : this.db.query('SELECT body FROM rooms ORDER BY rowid').all()) as Array<{ body: string }>
    return rows.map(r => this.codec.decode<MessagingRoom>(r.body))
  }
  setMembership(membership: MessagingMembership): void {
    this.assertAccount(membership.accountId)
    this.db.query('INSERT INTO memberships(account_id,room_id,body) VALUES(?,?,?) ON CONFLICT(account_id,room_id) DO UPDATE SET body=excluded.body').run(membership.accountId, membership.roomId, this.codec.encode(membership))
  }
  membership(accountId: string, roomId: string): MessagingMembership | undefined { const row = this.db.query('SELECT body FROM memberships WHERE account_id=? AND room_id=?').get(accountId,roomId) as { body: string } | null; return row ? this.codec.decode<MessagingMembership>(row.body) : undefined }
  memberships(accountId: string): MessagingMembership[] { this.assertAccount(accountId); return (this.db.query('SELECT body FROM memberships WHERE account_id=?').all(accountId) as Array<{ body: string }>).map(r => this.codec.decode<MessagingMembership>(r.body)) }
  private permitted(accountId: string, message: MessagingMessage): boolean {
    const membership = this.membership(accountId, message.roomId)
    if (!membership || message.seq === undefined) return true
    const seq = message.seq
    const windows = membership.windows ?? [{ fromSeq: membership.fromSeq ?? 0, toSeq: membership.toSeq }]
    return windows.some(w => seq >= w.fromSeq && (w.toSeq === undefined || seq <= w.toSeq) && (w.keyEpoch === undefined || message.keyEpoch === undefined || w.keyEpoch === message.keyEpoch))
  }
  private log(accountId: string, kind: MessengerEventKind, roomId?: string, messageRef?: string, data?: unknown): MessengerEvent {
    const timestamp = this.now()
    const result = this.db.query('INSERT INTO event_log(account_id,room_id,kind,ref,ts,body) VALUES(?,?,?,?,?,?)').run(accountId,roomId ?? null,kind,messageRef ?? null,timestamp,this.codec.encode(data ?? null))
    const cursor = String(result.lastInsertRowid)
    return { id: cursor, cursor, accountId, kind, roomId, messageRef, timestamp, data }
  }
  appendEvent(accountId: string, kind: MessengerEventKind, roomId?: string, messageRef?: string, data?: unknown): MessengerEvent { this.assertAccount(accountId); return this.log(accountId,kind,roomId,messageRef,data) }
  putMessage(message: MessagingMessage, options: PutMessageOptions): MessengerEvent[] {
    if (!message.ref || !message.roomId || !Number.isFinite(message.timestamp)) throw new Error('invalid_message')
    if(message.application)message={...message,applicationMessage:true}
    return this.transaction(() => {
      let previous = this.message(message.ref)
      if (previous && (previous.roomId!==message.roomId || previous.authorAccountId!==message.authorAccountId || previous.seq!==message.seq)) throw new Error('event_conflict')
      if (previous && !previous.revokedAt && !message.revokedAt){
        const oldTransport=previous.transport as Record<string,unknown>|undefined,newTransport=message.transport as Record<string,unknown>|undefined
        // Older decoders kept the authenticated ciphertext but did not project quotes.
        // A repeat decode may fill that missing field; all other facts stay immutable.
        const recoverQuote=previous.quote===undefined&&message.quote!==undefined&&['ct','ciphertext'].some(key=>typeof oldTransport?.[key]==='string'&&oldTransport[key]&&oldTransport[key]===newTransport?.[key])
        const comparable=recoverQuote?{...previous,quote:message.quote}:previous
        if(digest(messageFacts(comparable))!==digest(messageFacts(message))||['eventId','postDigest','ciphertextDigest'].some(key=>oldTransport?.[key]&&newTransport?.[key]&&oldTransport[key]!==newTransport[key]))throw new Error('event_conflict')
        if(digest(previous)!==digest(message)){previous={...previous,...(recoverQuote?{quote:message.quote}:{}),...(message.application?{applicationMessage:true}:{}),...(oldTransport||newTransport?{transport:{...oldTransport,...newTransport}}:{})};this.db.query('UPDATE messages SET body=? WHERE ref=?').run(this.codec.encode(previous),previous.ref)}
      }
      const events: MessengerEvent[] = []
      if(previous && message.revokedAt && !previous.revokedAt) { events.push(...this.revokeMessage(message.ref,message.revokedAt)); previous=this.message(message.ref) }
      const current=previous??(message.revokedAt?{...message,text:'',quote:undefined,application:undefined,attachments:undefined}:message)
      if (!previous) this.db.query('INSERT INTO messages(ref,room_id,seq,ts,author_id,body) VALUES(?,?,?,?,?,?)').run(current.ref,current.roomId,current.seq ?? null,current.timestamp,current.authorAccountId,this.codec.encode(current))
      if (!this.room(message.roomId)) this.upsertRoom({ id: message.roomId, name: message.roomId, incomplete: true })
      for (const accountId of new Set(options.accountIds)) {
        this.assertAccount(accountId)
        const result = this.db.query('INSERT OR IGNORE INTO account_visibility(account_id,ref) VALUES(?,?)').run(accountId,message.ref)
        if (result.changes) events.push(this.log(accountId, current.revokedAt ? 'revoked' : 'message',message.roomId,message.ref,current))
      }
      for (const alias of options.aliases ?? []) this.addAlias(alias, message.ref)
      return events
    })
  }
  /** Identity comes from a scoped Relay-sequence alias or a previously proven stable opKey, never from text similarity. */
  reconcileLegacyMessage(accountId: string, roomId: string, seq: number, incoming: MessagingMessage, options: PutMessageOptions = { accountIds: [accountId] }): { message: MessagingMessage; events: MessengerEvent[] } {
    this.assertAccount(accountId)
    if(incoming.roomId!==roomId||incoming.seq!==seq)throw new Error('migration_conflict')
    const relayAlias:LegacyAlias={sourceSystem:'relay',accountId,roomId,legacyId:`${roomId}:${seq}`}
    let ref=this.resolveAlias(relayAlias)
    const byStableRef=this.message(incoming.ref)
    if(!ref&&byStableRef?.legacy&&byStableRef.roomId===roomId&&byStableRef.opKey&&byStableRef.opKey===incoming.opKey)ref=byStableRef.ref
    if(!ref)return {message:incoming,events:this.putMessage(incoming,options)}
    const previous=this.visibleMessage(accountId,ref)
    const current:MessagingMessage={...incoming,ref}
    if(!previous?.legacy)return {message:current,events:this.putMessage(current,options)}
    const attachments=(items:MessagingMessage['attachments'])=>(items??[]).map(item=>{const value=item as unknown as Record<string,unknown>;return [value.hash??value.plainHash,value.size??value.plainSize,value.name]})
    const conflict=previous.roomId!==roomId||previous.seq!==undefined&&previous.seq!==seq||previous.authorMemberId&&previous.authorMemberId!==incoming.authorMemberId||!previous.authorMemberId&&previous.authorAccountId!==incoming.authorAccountId||!previous.revokedAt&&!incoming.revokedAt&&previous.text!==incoming.text||(previous.attachments?.length??0)>0&&digest(attachments(previous.attachments))!==digest(attachments(incoming.attachments))
    if(conflict){
      const room=this.room(roomId)??{id:roomId,name:roomId}
      const gaps=[...(room.gaps??[])];if(!gaps.some(g=>g.from===seq&&g.to===seq))gaps.push({from:seq,to:seq})
      this.upsertRoom({...room,incomplete:true,gaps})
      throw new Error('migration_conflict')
    }
    const {legacy:_legacy,...authoritative}=current
    const reconciled:MessagingMessage=previous.revokedAt?{...authoritative,text:'',quote:undefined,attachments:undefined,revokedAt:previous.revokedAt}:authoritative
    return this.transaction(()=>{
      this.db.query('UPDATE messages SET seq=?,ts=?,author_id=?,body=? WHERE ref=?').run(seq,reconciled.timestamp,reconciled.authorAccountId,this.codec.encode(reconciled),ref!)
      this.addAlias(relayAlias,ref!)
      return {message:reconciled,events:this.putMessage(reconciled,options)}
    })
  }
  message(ref: string): MessagingMessage | undefined { const row = this.db.query('SELECT body FROM messages WHERE ref=?').get(ref) as { body: string } | null; return row ? this.codec.decode<MessagingMessage>(row.body) : undefined }
  visibleMessage(accountId: string, ref: string): MessagingMessage | undefined {
    this.assertAccount(accountId)
    if (!this.db.query('SELECT 1 FROM account_visibility WHERE account_id=? AND ref=?').get(accountId,ref)) return
    const message = this.message(ref); return message && this.permitted(accountId,message) ? message : undefined
  }
  recentVisibleMessages(accountId: string, roomId?: string) {
    this.assertAccount(accountId)
    const rows=roomId
      ? this.db.query<{body:string},[string,string]>(`SELECT m.body FROM messages m JOIN account_visibility v ON m.ref=v.ref
          WHERE m.room_id=? AND v.account_id=? ORDER BY m.seq DESC,m.ts DESC LIMIT 51`).all(roomId,accountId)
      : this.db.query<{body:string},[string]>(`SELECT m.body FROM account_visibility v JOIN messages m ON m.ref=v.ref
          WHERE v.account_id=? ORDER BY v.rowid DESC LIMIT 51`).all(accountId)
    return {partial:rows.length>50,items:rows.slice(0,50).map(row=>this.codec.decode<MessagingMessage>(row.body))
      .filter(message=>!message.revokedAt && this.permitted(accountId,message))}
  }
  revokeMessage(ref: string, revokedAt = this.now()): MessengerEvent[] {
    return this.transaction(() => {
      const message = this.message(ref)
      if (!message || message.revokedAt) return []
      const revoked: MessagingMessage = { ...message, text: '', quote: undefined, ...(message.application?{applicationMessage:true}:{}), application: undefined, attachments: undefined, revokedAt }
      this.db.query('UPDATE messages SET body=? WHERE ref=?').run(this.codec.encode(revoked),ref)
      // Replayed notifications must never restore a withdrawn body.
      this.db.query('UPDATE event_log SET body=? WHERE ref=?').run(this.codec.encode({ revokedAt }),ref)
      return (this.db.query('SELECT account_id FROM account_visibility WHERE ref=?').all(ref) as Array<{ account_id: string }>).map(r => this.log(r.account_id,'revoked',message.roomId,ref,{ revokedAt }))
    })
  }
  addAlias(alias: LegacyAlias, ref: string): void {
    const previous = this.resolveAlias(alias)
    if (previous && previous !== ref) throw new Error('alias_conflict')
    this.db.query('INSERT OR IGNORE INTO legacy_aliases(source_system,account_id,room_id,legacy_id,ref) VALUES(?,?,?,?,?)').run(alias.sourceSystem,alias.accountId,alias.roomId,alias.legacyId,ref)
  }
  resolveAlias(alias: LegacyAlias): string | undefined { const row = this.db.query('SELECT ref FROM legacy_aliases WHERE source_system=? AND account_id=? AND room_id=? AND legacy_id=?').get(alias.sourceSystem,alias.accountId,alias.roomId,alias.legacyId) as { ref: string } | null; return row?.ref }
  private snapshot(): number { return (this.db.query('SELECT COALESCE(MAX(rowid),0) AS n FROM messages').get() as { n: number }).n }
  private rows(accountId: string, roomId?: string, snapshot = this.snapshot()): MessagingMessage[] {
    this.assertAccount(accountId)
    const rows = (roomId ? this.db.query('SELECT m.*,m.rowid AS position FROM messages m JOIN account_visibility v ON v.ref=m.ref WHERE v.account_id=? AND m.room_id=? AND m.rowid<=? ORDER BY COALESCE(m.seq,m.ts),m.ts,m.ref').all(accountId,roomId,snapshot) : this.db.query('SELECT m.*,m.rowid AS position FROM messages m JOIN account_visibility v ON v.ref=m.ref WHERE v.account_id=? AND m.rowid<=? ORDER BY m.ts,m.ref').all(accountId,snapshot)) as MessageRow[]
    const messages=rows.map(r => this.codec.decode<MessagingMessage>(r.body)).filter(m => this.permitted(accountId,m))
    // Signed events have no Relay-global sequence. Arrival rowid still pins the
    // page snapshot; the signed epoch/Lamport tuple controls display order.
    if(roomId)messages.sort((a,b)=>Number(a.membershipEpoch??0)-Number(b.membershipEpoch??0)||Number(a.lamportTs??a.seq??a.timestamp)-Number(b.lamportTs??b.seq??b.timestamp)||a.ref.localeCompare(b.ref))
    return messages
  }
  private cursor(kind: string, scope: string, cursor?: string): Cursor {
    if (!cursor) return { kind, scope, snapshot: this.snapshot(), offset: 0 }
    try { const value = this.codec.decode<Cursor>(Buffer.from(cursor,'base64url').toString()); if (value.kind !== kind || value.scope !== scope || !Number.isInteger(value.offset) || value.offset < 0 || !Number.isInteger(value.snapshot)) throw new Error(); return value }
    catch { throw new Error('invalid_cursor') }
  }
  private encodeCursor(value: Cursor): string { return Buffer.from(this.codec.encode(value)).toString('base64url') }
  read(accountId: string, roomId: string, query: ReadQuery = {}): MessagePage {
    const scope = digest([accountId,roomId,query.after,query.before])
    const page = this.cursor('read',scope,query.cursor), size = limit(query.limit)
    let messages = this.rows(accountId,roomId,page.snapshot)
    const boundary = (value: string | number): number => {
      const numeric = typeof value === 'number' ? value : /^\d+$/.test(value) ? Number(value) : undefined
      if (numeric !== undefined) return numeric
      const message = messages.find(m => m.ref === value)
      if (!message) throw new Error('invalid_cursor')
      return message.seq ?? message.timestamp
    }
    if (query.after !== undefined) { if(typeof query.after==='string'&&!/^\d+$/.test(query.after)){const index=messages.findIndex(m=>m.ref===query.after);if(index<0)throw new Error('invalid_cursor');messages=messages.slice(index+1)}else{const seq = boundary(query.after); messages = messages.filter(m => (m.seq ?? m.timestamp) > seq)} }
    if (query.before !== undefined) { if(typeof query.before==='string'&&!/^\d+$/.test(query.before)){const index=messages.findIndex(m=>m.ref===query.before);if(index<0)throw new Error('invalid_cursor');messages=messages.slice(0,index)}else{const seq = boundary(query.before); messages = messages.filter(m => (m.seq ?? m.timestamp) < seq)} }
    const items = messages.slice(page.offset,page.offset+size)
    const token = randomBytes(32).toString('base64url')
    this.db.query('DELETE FROM coverage WHERE expires_at<?').run(this.now())
    this.db.query('INSERT INTO coverage(id,account_id,room_id,expires_at,body) VALUES(?,?,?,?,?)').run(token,accountId,roomId,this.now()+60*60_000,this.codec.encode(items.map(m => m.ref)))
    const room = this.room(roomId)
    return { items, coverageToken: token, ...(page.offset+size<messages.length ? { cursor: this.encodeCursor({ ...page, offset: page.offset+size }) } : {}), incomplete: room?.incomplete ?? false, gaps: room?.gaps }
  }
  search(accountId: string, query: SearchQuery): Page<SearchHit> {
    if (typeof query.query !== 'string' || !query.query.trim()) throw new Error('invalid_query')
    const roomId = query.roomId ?? query.room, size = limit(query.limit)
    const scope = digest([accountId,roomId,query.query,query.author,query.from,query.to])
    const page = this.cursor('search',scope,query.cursor)
    const needle = query.query.toLocaleLowerCase()
    const hits = this.rows(accountId,roomId,page.snapshot).filter(m => !m.application && !m.revokedAt && (!query.author || m.authorAccountId === query.author || m.authorMemberId === query.author) && (query.from === undefined || m.timestamp >= query.from) && (query.to === undefined || m.timestamp <= query.to) && m.text.toLocaleLowerCase().includes(needle))
    const items = hits.slice(page.offset,page.offset+size).map(m => { const at=m.text.toLocaleLowerCase().indexOf(needle); return { ...m, snippet: m.text.slice(Math.max(0,at-80),at+needle.length+160) } })
    const rooms = roomId ? [this.room(roomId)].filter((r): r is MessagingRoom => !!r) : this.rooms(accountId)
    return { items, ...(page.offset+size<hits.length ? { cursor: this.encodeCursor({ ...page, offset: page.offset+size }) } : {}), incomplete: rooms.some(r => r.incomplete), gaps: rooms.flatMap(r => r.gaps ?? []) }
  }
  inbox(accountId: string, query: InboxQuery = {}): Page<ConversationSummary> {
    const messages = this.rows(accountId)
    const read = new Set((this.db.query('SELECT ref FROM read_state WHERE account_id=?').all(accountId) as Array<{ ref: string }>).map(r => r.ref))
    const summaries = this.rooms(accountId).map(room => {
      const inRoom=messages.filter(m=>m.roomId===room.id&&!m.application&&!m.applicationMessage).sort((a,b)=>Number(a.membershipEpoch??0)-Number(b.membershipEpoch??0)||Number(a.lamportTs??a.seq??a.timestamp)-Number(b.lamportTs??b.seq??b.timestamp)||a.ref.localeCompare(b.ref)), unread=inRoom.filter(m=>!m.revokedAt&&!read.has(m.ref)&&m.authorAccountId!==accountId)
      const lastMessage=inRoom.at(-1)
      return { roomId: room.id, name: room.name, unread: unread.length, mentioned: unread.some(m=>m.mentions?.includes(accountId)), lastMessage, incomplete: room.incomplete ?? false, gaps: room.gaps }
    }).filter(room => (!query.unread || room.unread>0) && (!query.query || room.name.toLocaleLowerCase().includes(query.query.toLocaleLowerCase()))).sort((a,b)=>(b.lastMessage?.timestamp??0)-(a.lastMessage?.timestamp??0)||a.roomId.localeCompare(b.roomId))
    // Room cursors carry the actual snapshot of room IDs: late messages cannot duplicate a page.
    let ids: string[], offset=0
    const scope=digest([accountId,query.unread,query.query])
    if (query.cursor) { try { const c=this.codec.decode<{kind:string;scope:string;ids:string[];offset:number}>(Buffer.from(query.cursor,'base64url').toString()); if(c.kind!=='inbox'||c.scope!==scope||!Array.isArray(c.ids)||!Number.isInteger(c.offset)||c.offset<0)throw new Error(); ids=c.ids;offset=c.offset } catch { throw new Error('invalid_cursor') } }
    else ids=summaries.map(s=>s.roomId)
    const size=limit(query.limit), chosen=ids.slice(offset,offset+size), byId=new Map(summaries.map(s=>[s.roomId,s]))
    return { items: chosen.flatMap(id=>{const s=byId.get(id);return s?[s]:[]}), ...(offset+size<ids.length?{cursor:Buffer.from(this.codec.encode({kind:'inbox',scope,ids,offset:offset+size})).toString('base64url')}:{}) }
  }
  coverageReferences(accountId: string, coverage: AckCoverage): string[] {
    this.assertAccount(accountId)
    const row=this.db.query('SELECT account_id,room_id,expires_at,body FROM coverage WHERE id=?').get(coverage.coverageToken) as {account_id:string;room_id:string;expires_at:number;body:string}|null
    if(!row||row.account_id!==accountId||row.room_id!==coverage.roomId||row.expires_at<=this.now())throw new Error('invalid_coverage')
    const allowed=this.codec.decode<string[]>(row.body),refs=coverage.messageRefs??allowed
    if(refs.some(ref=>!allowed.includes(ref)||!this.visibleMessage(accountId,ref)))throw new Error('invalid_coverage')
    return [...new Set(refs)]
  }
  ack(accountId: string, coverage: AckCoverage): ReadState {
    this.assertAccount(accountId)
    return this.transaction(() => {
      const refs=this.coverageReferences(accountId,coverage)
      const reason:ReadReason=coverage.reason??'context_read'
      if(!['context_read','human_read','backlog_archive'].includes(reason))throw new Error('invalid_read_reason')
      for(const ref of new Set(refs)) this.db.query(`INSERT INTO read_state(account_id,ref,reason,read_at) VALUES(?,?,?,?) ON CONFLICT(account_id,ref) DO UPDATE SET reason=CASE WHEN read_state.reason='backlog_archive' THEN excluded.reason ELSE read_state.reason END,read_at=excluded.read_at`).run(accountId,ref,reason,this.now())
      const state=this.readState(accountId,coverage.roomId)
      if(refs.length)this.log(accountId,'read-updated',coverage.roomId,undefined,{state,reason,refs})
      return state
    })
  }
  readState(accountId: string, roomId: string): ReadState {
    const visible=this.rows(accountId,roomId), refs=new Set(visible.map(m=>m.ref))
    const rows=(this.db.query('SELECT r.ref,r.reason FROM read_state r JOIN messages m ON m.ref=r.ref WHERE r.account_id=? AND m.room_id=? ORDER BY m.rowid').all(accountId,roomId) as Array<{ref:string;reason:ReadReason}>).filter(r=>refs.has(r.ref))
    const read=new Set(rows.map(r=>r.ref)); let contiguousSeq=0
    const room=this.room(roomId), gaps=room?.gaps??[]
    const firstGap=gaps.length?Math.min(...gaps.map(g=>g.from)):room?.incomplete?0:Infinity
    for(const m of visible){if(m.seq===undefined)continue;if(m.seq>=firstGap||!read.has(m.ref)&&!m.revokedAt&&m.authorAccountId!==accountId)break;contiguousSeq=m.seq}
    return {accountId,roomId,readRefs:rows.map(r=>r.ref),contextReadRefs:rows.filter(r=>r.reason!=='backlog_archive').map(r=>r.ref),archivedRefs:rows.filter(r=>r.reason==='backlog_archive').map(r=>r.ref),contiguousSeq}
  }
  events(accountId: string, after?: string, max=100): Page<MessengerEvent> {
    this.assertAccount(accountId)
    const cursor=after===undefined?0:Number(after)
    if(!Number.isSafeInteger(cursor)||cursor<0)throw new Error('invalid_cursor')
    const floor=this.setting<number>(`event-floor:${accountId}`)??0
    if(cursor<floor)throw new Error('resync_required')
    const rows=this.db.query('SELECT * FROM event_log WHERE account_id=? AND id>? ORDER BY id LIMIT ?').all(accountId,cursor,limit(max)+1) as Array<{id:number;account_id:string;room_id:string|null;kind:MessengerEventKind;ref:string|null;ts:number;body:string}>
    const selected=rows.slice(0,limit(max))
    const items=selected.map(r=>({id:String(r.id),cursor:String(r.id),accountId:r.account_id,roomId:r.room_id??undefined,kind:r.kind,messageRef:r.ref??undefined,timestamp:r.ts,data:this.codec.decode(r.body)}))
    return {items,...(rows.length>selected.length?{cursor:items.at(-1)!.cursor}:{})}
  }
  pruneEvents(accountId: string, through: string): void {
    this.assertAccount(accountId)
    const cursor=Number(through)
    if(!Number.isSafeInteger(cursor)||cursor<0)throw new Error('invalid_cursor')
    this.transaction(()=>{
      const maximum=(this.db.query('SELECT COALESCE(MAX(id),0) AS n FROM event_log WHERE account_id=?').get(accountId) as {n:number}).n
      if(cursor>maximum && cursor>(this.setting<number>(`event-floor:${accountId}`)??0))throw new Error('invalid_cursor')
      this.db.query('DELETE FROM event_log WHERE account_id=? AND id<=?').run(accountId,cursor)
      this.saveSetting(`event-floor:${accountId}`,Math.max(cursor,this.setting<number>(`event-floor:${accountId}`)??0))
    })
  }
  confirmDelivery(consumerId: string, cursor: string): void { const n=Number(cursor);if(!Number.isSafeInteger(n)||n<0)throw new Error('invalid_cursor');this.db.query('INSERT INTO delivery_receipts(consumer_id,cursor) VALUES(?,?) ON CONFLICT(consumer_id) DO UPDATE SET cursor=MAX(cursor,excluded.cursor)').run(consumerId,n) }
  deliveryCursor(consumerId: string): string { const row=this.db.query('SELECT cursor FROM delivery_receipts WHERE consumer_id=?').get(consumerId) as {cursor:number}|null;return String(row?.cursor??0) }
  enqueueOutbox(item: TransportOutbox): TransportOutbox {
    this.assertAccount(item.accountId)
    const row=this.db.query('SELECT body FROM transport_outbox WHERE account_id=? AND room_id=? AND op_key=?').get(item.accountId,item.roomId,item.opKey) as {body:string}|null
    if(row){const existing=this.codec.decode<TransportOutbox>(row.body);if(digest(existing.message)!==digest(item.message))throw new Error('op_key_conflict');return existing}
    this.db.query('INSERT INTO transport_outbox(id,account_id,room_id,op_key,state,body) VALUES(?,?,?,?,?,?)').run(item.id,item.accountId,item.roomId,item.opKey,item.state,this.codec.encode(item));return structuredClone(item)
  }
  getOutbox(id: string): TransportOutbox | undefined { return this.get('transport_outbox',id) }
  outbox(accountId?: string, states?: TransportOutbox['state'][]): TransportOutbox[] { const rows=(accountId?this.db.query('SELECT body FROM transport_outbox WHERE account_id=? ORDER BY rowid').all(accountId):this.db.query('SELECT body FROM transport_outbox ORDER BY rowid').all()) as Array<{body:string}>;return rows.map(r=>this.codec.decode<TransportOutbox>(r.body)).filter(r=>!states||states.includes(r.state)) }
  setOutboxState(id: string, state: TransportOutbox['state'], patch: Partial<TransportOutbox> = {}): TransportOutbox {
    const existing=this.getOutbox(id);if(!existing)throw new Error('outbox_not_found')
    const item={...existing,...patch,id:existing.id,accountId:existing.accountId,roomId:existing.roomId,opKey:existing.opKey,state,updatedAt:this.now()}
    this.db.query('UPDATE transport_outbox SET state=?,body=? WHERE id=?').run(state,this.codec.encode(item),id);return item
  }
  migrationCheckpoint(id: string): MigrationCheckpoint | undefined { return this.get('migration_checkpoints',id) }
  saveMigrationCheckpoint(checkpoint: MigrationCheckpoint): void { this.put('migration_checkpoints',checkpoint.id,checkpoint) }
  setting<T>(id: string): T | undefined { return this.get('settings',id) }
  saveSetting(id: string, value: unknown): void { this.put('settings',id,value) }
  transferHistory(accountId: string, roomId: string) {
    this.assertAccount(accountId)
    const rows = this.db.query<{ref:string;reason:ReadReason|null},string[]>(
      'SELECT v.ref,r.reason FROM account_visibility v JOIN messages m ON v.ref=m.ref LEFT JOIN read_state r ON v.ref=r.ref AND v.account_id=r.account_id WHERE v.account_id=? AND m.room_id=? ORDER BY m.rowid'
    ).all(accountId,roomId)
    return rows.flatMap(({ref,reason}) => {
      const message = this.visibleMessage(accountId,ref)
      return message ? [{message,reason}] : []
    })
  }

  restoreHistory(accountId: string, roomId: string, history: ReturnType<MessengerStore['transferHistory']>) {
    for (const {message,reason} of history) {
      if (message.roomId !== roomId) throw Error('迁移消息不属于本会话')
      this.putMessage(message,{accountIds:[accountId]})
      if (reason) this.db.query('INSERT OR IGNORE INTO read_state(account_id,ref,reason,read_at) VALUES(?,?,?,?)').run(accountId,message.ref,reason,this.now())
    }
  }
  createRef(): string { return `msg_${randomUUID()}` }
}
