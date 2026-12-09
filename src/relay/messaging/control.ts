import {createHash} from 'node:crypto'
import {readFileSync,statSync} from 'node:fs'
import {CustodyError,custodyIdentity,validateCustodyEnvelope,type CustodyAck,type CustodyEnvelope,type OfflineBufferState} from '../../shared/custody'
import {ControlUnavailableError,RqliteControlStore,type ControlStatement,type ControlStore} from './control-store'
const schema:ControlStatement[]=[
 `CREATE TABLE IF NOT EXISTS control_offline_events(control_index INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT NOT NULL,room_id TEXT NOT NULL,event_id TEXT NOT NULL,digest TEXT NOT NULL,fingerprint TEXT NOT NULL,envelope TEXT,state TEXT NOT NULL,stored_at INTEGER NOT NULL,released_at INTEGER,UNIQUE(owner_id,room_id,event_id))`,
 `CREATE INDEX IF NOT EXISTS control_offline_active ON control_offline_events(owner_id,room_id,state)`,
 `CREATE TABLE IF NOT EXISTS control_custody_receipts(owner_id TEXT NOT NULL,room_id TEXT NOT NULL,event_id TEXT NOT NULL,device_id TEXT NOT NULL,digest TEXT NOT NULL,stored_at INTEGER NOT NULL,PRIMARY KEY(owner_id,room_id,event_id,device_id))`,
 `CREATE TABLE IF NOT EXISTS control_rooms(room_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,version INTEGER NOT NULL,body TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS control_operations(control_index INTEGER PRIMARY KEY AUTOINCREMENT,op_id TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,room_id TEXT NOT NULL,body TEXT NOT NULL)`
]
interface EventRow {control_index:number;owner_id:string;room_id:string;event_id:string;digest:string;fingerprint:string;envelope:string|null;state:string}
export interface RoomControlState {roomId:string;ownerId:string;version:number;membershipEpoch:number;keyEpoch:number;members:string[];keyRotationRequired?:boolean;[key:string]:unknown}
export interface ControlCommit {state:RoomControlState;controlIndex:number;duplicate:boolean}
function canonical(value:unknown):unknown{if(Array.isArray(value))return value.map(canonical);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)]));return value}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
/** One logical authority for membership/epochs and global owner-room offline quota. */
export class MessagingControl {
 private initializing?:Promise<void>
 constructor(readonly store:ControlStore,private readonly options:{now?:()=>number;maxCipherBytes?:number}={}){}
 initialize():Promise<void>{if(!this.initializing)this.initializing=this.store.transaction(schema).then(()=>undefined).catch(error=>{this.initializing=undefined;throw error});return this.initializing}
 private get now(){return this.options.now??Date.now}
 private async ready(){try{await this.initialize()}catch(error){throw this.unavailable(error)}}
 private unavailable(error:unknown):Error{return error instanceof ControlUnavailableError?new CustodyError('quota_authority_unavailable',error.message):error instanceof Error?error:new Error(String(error))}
 private async atomic(statements:ControlStatement[]){try{return await this.store.transaction(statements)}catch(error){throw this.unavailable(error)}}
 private identity(ownerId:string,roomId:string):void{if(!custodyIdentity(ownerId)||!custodyIdentity(roomId))throw new CustodyError('invalid_control_identity')}
 async accept(authenticatedOwnerId:string,envelope:CustodyEnvelope):Promise<{status:'accepted';eventId:string;duplicate:boolean;offlineBuffer:OfflineBufferState;controlIndex:number}>{
  if(authenticatedOwnerId!==envelope.ownerId)throw new CustodyError('offline_buffer_forbidden')
  if(envelope.messageClass!=='text')throw new CustodyError('offline_files_unavailable')
  const {fingerprint}=validateCustodyEnvelope(envelope,this.options.maxCipherBytes??8192)
  await this.ready()
  const results=await this.atomic([
   [`INSERT OR IGNORE INTO control_offline_events(owner_id,room_id,event_id,digest,fingerprint,envelope,state,stored_at) SELECT ?,?,?,?,?,?,'buffered',? WHERE (SELECT COUNT(*) FROM control_offline_events WHERE owner_id=? AND room_id=? AND state='buffered')<20`,envelope.ownerId,envelope.roomId,envelope.eventId,envelope.digest,fingerprint,JSON.stringify(envelope),this.now(),envelope.ownerId,envelope.roomId],
   ['SELECT * FROM control_offline_events WHERE owner_id=? AND room_id=? AND event_id=?',envelope.ownerId,envelope.roomId,envelope.eventId],
   ["SELECT COUNT(*) AS used FROM control_offline_events WHERE owner_id=? AND room_id=? AND state='buffered'",envelope.ownerId,envelope.roomId]
  ])
  const row=results[1].rows[0] as unknown as EventRow|undefined
  if(!row)throw new CustodyError('offline_buffer_full')
  if(row.fingerprint!==fingerprint)throw new CustodyError('event_conflict')
  return {status:'accepted',eventId:envelope.eventId,duplicate:results[0].rowsAffected===0,offlineBuffer:{used:Number(results[2].rows[0].used),limit:20},controlIndex:Number(row.control_index)}
 }
 async status(ownerId:string,roomId:string):Promise<OfflineBufferState>{this.identity(ownerId,roomId);await this.ready();try{const rows=await this.store.query<{used:number}>("SELECT COUNT(*) AS used FROM control_offline_events WHERE owner_id=? AND room_id=? AND state='buffered'",[ownerId,roomId]);return{used:Number(rows[0].used),limit:20}}catch(error){throw this.unavailable(error)}}
 async pending(ownerId:string,roomId?:string):Promise<CustodyEnvelope[]>{if(!custodyIdentity(ownerId)||roomId!==undefined&&!custodyIdentity(roomId))throw new CustodyError('invalid_control_identity');await this.ready();try{const rows=await this.store.query<{envelope:string}>(`SELECT envelope FROM control_offline_events WHERE owner_id=? ${roomId!==undefined?'AND room_id=?':''} AND state='buffered' ORDER BY control_index`,roomId!==undefined?[ownerId,roomId]:[ownerId]);return rows.map(r=>JSON.parse(r.envelope) as CustodyEnvelope)}catch(error){throw this.unavailable(error)}}
 async lookup(ownerId:string,roomId:string,eventId:string):Promise<{state:'buffered'|'released';digest:string;controlIndex:number}|undefined>{this.identity(ownerId,roomId);if(!custodyIdentity(eventId))throw new CustodyError('invalid_control_identity');await this.ready();try{const rows=await this.store.query<{state:'buffered'|'released';digest:string;control_index:number}>('SELECT state,digest,control_index FROM control_offline_events WHERE owner_id=? AND room_id=? AND event_id=?',[ownerId,roomId,eventId]);return rows[0]?{state:rows[0].state,digest:rows[0].digest,controlIndex:Number(rows[0].control_index)}:undefined}catch(error){throw this.unavailable(error)}}
 /** Device-session and custodyReady validation belongs to the authenticated Relay gateway before this call. */
 async ackCustody(authenticatedOwnerId:string,ack:CustodyAck):Promise<OfflineBufferState>{
  if(authenticatedOwnerId!==ack.ownerId||!custodyIdentity(ack.deviceId)||!Number.isSafeInteger(ack.storedAt)||ack.storedAt<0)throw new CustodyError('invalid_custody_receipt')
  this.identity(ack.ownerId,ack.roomId);await this.ready()
  const results=await this.atomic([
   ["INSERT OR IGNORE INTO control_custody_receipts(owner_id,room_id,event_id,device_id,digest,stored_at) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM control_offline_events WHERE owner_id=? AND room_id=? AND event_id=? AND digest=?)",ack.ownerId,ack.roomId,ack.eventId,ack.deviceId,ack.digest,ack.storedAt,ack.ownerId,ack.roomId,ack.eventId,ack.digest],
   ["UPDATE control_offline_events SET state='released',envelope=NULL,released_at=? WHERE owner_id=? AND room_id=? AND event_id=? AND digest=?",this.now(),ack.ownerId,ack.roomId,ack.eventId,ack.digest],
   ['SELECT digest FROM control_offline_events WHERE owner_id=? AND room_id=? AND event_id=?',ack.ownerId,ack.roomId,ack.eventId],
   ["SELECT COUNT(*) AS used FROM control_offline_events WHERE owner_id=? AND room_id=? AND state='buffered'",ack.ownerId,ack.roomId]
  ])
  if(results[2].rows[0]?.digest!==ack.digest)throw new CustodyError('custody_digest_mismatch')
  return{used:Number(results[3].rows[0].used),limit:20}
 }
 async room(roomId:string):Promise<RoomControlState|undefined>{await this.ready();const rows=await this.store.query<{body:string}>('SELECT body FROM control_rooms WHERE room_id=?',[roomId]);return rows[0]?JSON.parse(rows[0].body) as RoomControlState:undefined}
 async roomCommit(roomId:string,version?:number):Promise<{state:RoomControlState;controlIndex:number}|undefined>{await this.ready();if(version!==undefined){const historical=await this.store.query<{body:string;control_index:number}>("SELECT body,control_index FROM control_operations WHERE room_id=? AND json_extract(body,'$.version')=? ORDER BY control_index DESC LIMIT 1",[roomId,version]);return historical[0]?{state:JSON.parse(historical[0].body) as RoomControlState,controlIndex:Number(historical[0].control_index)}:undefined}const rows=await this.store.query<{body:string;control_index:number}>("SELECT r.body,o.control_index FROM control_rooms r JOIN control_operations o ON o.room_id=r.room_id AND json_extract(o.body,'$.version')=r.version WHERE r.room_id=? ORDER BY o.control_index DESC LIMIT 1",[roomId]);return rows[0]?{state:JSON.parse(rows[0].body) as RoomControlState,controlIndex:Number(rows[0].control_index)}:undefined}
 private validateState(state:RoomControlState):void{this.identity(state.ownerId,state.roomId);if(!Number.isSafeInteger(state.version)||state.version<1||!Number.isSafeInteger(state.membershipEpoch)||state.membershipEpoch<1||!Number.isSafeInteger(state.keyEpoch)||state.keyEpoch<1||!Array.isArray(state.members)||state.members.length>500||state.members.some(id=>!custodyIdentity(id))||new Set(state.members).size!==state.members.length)throw new Error('invalid_control_state')}
 async createRoom(actorOwnerId:string,state:RoomControlState,opId:string):Promise<ControlCommit>{return this.commitRoom(actorOwnerId,{opId,roomId:state.roomId,expectedVersion:0,next:state})}
 async commitRoom(actorOwnerId:string,command:{opId:string;roomId:string;expectedVersion:number;next:RoomControlState}):Promise<ControlCommit>{
  this.validateState(command.next)
  if(!custodyIdentity(command.opId)||command.next.ownerId!==actorOwnerId||command.next.roomId!==command.roomId||!Number.isSafeInteger(command.expectedVersion)||command.expectedVersion<0||command.next.version!==command.expectedVersion+1)throw new Error('invalid_control_command')
  await this.ready()
  const current=await this.room(command.roomId)
  if(current&&current.version===command.expectedVersion){
   const changed=JSON.stringify([...current.members].sort())!==JSON.stringify([...command.next.members].sort())
   const removed=current.members.some(member=>!command.next.members.includes(member))
   if(command.next.membershipEpoch!==(changed?current.membershipEpoch+1:current.membershipEpoch)||command.next.keyEpoch<current.keyEpoch||command.next.keyEpoch>current.keyEpoch+1||removed&&command.next.keyEpoch===current.keyEpoch&&!command.next.keyRotationRequired||current.keyRotationRequired&&command.next.keyEpoch===current.keyEpoch&&!command.next.keyRotationRequired)throw new Error('invalid_epoch_transition')
  }
  const commandDigest=digest([actorOwnerId,command]),body=JSON.stringify(command.next)
  const results=await this.atomic([
   ['INSERT OR IGNORE INTO control_operations(op_id,digest,room_id,body) SELECT ?,?,?,? WHERE COALESCE((SELECT version FROM control_rooms WHERE room_id=?),0)=? AND (NOT EXISTS(SELECT 1 FROM control_rooms WHERE room_id=?) OR EXISTS(SELECT 1 FROM control_rooms WHERE room_id=? AND owner_id=?))',command.opId,commandDigest,command.roomId,body,command.roomId,command.expectedVersion,command.roomId,command.roomId,actorOwnerId],
   ['INSERT INTO control_rooms(room_id,owner_id,version,body) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM control_operations WHERE op_id=? AND digest=?) ON CONFLICT(room_id) DO UPDATE SET version=excluded.version,body=excluded.body WHERE control_rooms.version=?',command.roomId,actorOwnerId,command.next.version,body,command.opId,commandDigest,command.expectedVersion],
   ['SELECT * FROM control_operations WHERE op_id=?',command.opId]
  ])
  const result=results[2].rows[0]
  if(!result)throw new Error('control_version_conflict')
  if(result.digest!==commandDigest)throw new Error('operation_conflict')
  return{state:JSON.parse(String(result.body)) as RoomControlState,controlIndex:Number(result.control_index),duplicate:results[0].rowsAffected===0}
 }
}

/** Configured multi-Relay mode fails closed on errors; it never silently falls back to a local quota. */
export async function configuredMessagingControl(environment:Record<string,string|undefined>=process.env):Promise<MessagingControl|undefined>{
 const raw=environment.CE_RELAY_CONTROL_URLS
 if(!raw)return undefined
 let endpoints:unknown
 try{endpoints=raw.trim().startsWith('[')?JSON.parse(raw):raw.split(',').map(value=>value.trim()).filter(Boolean)}catch{throw new Error('invalid_control_endpoints')}
 if(!Array.isArray(endpoints)||!endpoints.length||endpoints.some(endpoint=>typeof endpoint!=='string'))throw new Error('invalid_control_endpoints')
 let authorization:string|undefined
 const authFile=environment.CE_RELAY_CONTROL_AUTH_FILE
 if(authFile){const st=statSync(authFile);if(!st.isFile()||(st.mode&0o077)!==0)throw new Error('control_auth_file_requires_0600');const secret=readFileSync(authFile,'utf8').trim();if(!secret||secret.includes('\n')||!secret.includes(':'))throw new Error('invalid_control_credentials');authorization=`Basic ${Buffer.from(secret).toString('base64')}`}
 const control=new MessagingControl(new RqliteControlStore({endpoints:endpoints as string[],authorization}))
 await control.initialize()
 return control
}
