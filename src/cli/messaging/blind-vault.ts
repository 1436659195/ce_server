import { Database } from 'bun:sqlite'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { blobHash, BLOB_CHUNK_BYTES, type BlobCustodyReceipt } from '../../shared/blob-protocol'
import { storageKey } from './record-codec'
export type BlobCapabilityAction='upload'|'read'|'claim'|'cancel'|'lease'
export interface BlobCapabilityGrant { ownerId:string; cipherHash:string; cipherSize:number; actions:BlobCapabilityAction[]; expiresAt:number; roomId?:string }
interface SignedGrant extends BlobCapabilityGrant {v:1;deviceId:string;nonce:string}
interface Options {root:string;deviceId:string;maxBytes?:number;ttlMs?:number;draftTtlMs?:number;now?:()=>number}
interface StoredObject {owner_id:string;hash:string;size:number;created_at:number;last_accessed:number}
interface Upload {id:string;owner_id:string;request_id:string;hash:string;size:number;offset:number;state:'uploading'|'ready'|'cancelled';draft_id:string|null;created_at:number;updated_at:number}
/** Per-device/per-owner ciphertext storage. Trusted host code alone may issue scoped capabilities. */
export class BlindVault {
  readonly deviceId:string
  private readonly db:Database
  private readonly key:Uint8Array
  private readonly now:()=>number
  private readonly maxBytes:number
  private readonly ttlMs:number
  private readonly draftTtlMs:number
  private closed=false
  constructor(private readonly options:Options){
    if(!options.deviceId)throw new Error('invalid_device')
    this.deviceId=options.deviceId;this.now=options.now??Date.now;this.maxBytes=options.maxBytes??2*1024**3;this.ttlMs=options.ttlMs??7*24*3600_000;this.draftTtlMs=options.draftTtlMs??24*3600_000
    if(!Number.isSafeInteger(this.maxBytes)||this.maxBytes<40||this.ttlMs<1)throw new Error('invalid_vault_limits')
    mkdirSync(options.root,{recursive:true,mode:0o700});mkdirSync(join(options.root,'objects'),{recursive:true,mode:0o700});mkdirSync(join(options.root,'uploads'),{recursive:true,mode:0o700})
    this.key=storageKey(join(options.root,'capability.key'))
    this.db=new Database(join(options.root,'vault.sqlite'),{create:true,strict:true});chmodSync(join(options.root,'vault.sqlite'),0o600)
    this.db.exec(`PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS objects(owner_id TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,created_at INTEGER NOT NULL,last_accessed INTEGER NOT NULL,PRIMARY KEY(owner_id,hash));
      CREATE TABLE IF NOT EXISTS uploads(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,request_id TEXT NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,offset INTEGER NOT NULL,state TEXT NOT NULL,draft_id TEXT,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(owner_id,request_id));
      CREATE TABLE IF NOT EXISTS refs(owner_id TEXT NOT NULL,hash TEXT NOT NULL,message_ref TEXT NOT NULL,PRIMARY KEY(owner_id,hash,message_ref));
      CREATE TABLE IF NOT EXISTS leases(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,hash TEXT NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tombstones(owner_id TEXT NOT NULL,hash TEXT NOT NULL,expired_at INTEGER NOT NULL,PRIMARY KEY(owner_id,hash));`)
  }
  close():void{if(!this.closed){this.closed=true;this.db.close();this.key.fill(0)}}
  private transaction<T>(fn:()=>T):T{return this.db.transaction(fn).immediate()}
  private validObject(hash:string,size:number):void{if(!/^[a-f0-9]{64}$/.test(hash)||!Number.isSafeInteger(size)||size<40||size>this.maxBytes)throw new Error('invalid_cipher_object')}
  issueCapability(grant:BlobCapabilityGrant):string{
    this.validObject(grant.cipherHash,grant.cipherSize)
    if(!grant.ownerId||grant.ownerId.length>512||!Number.isSafeInteger(grant.expiresAt)||grant.expiresAt<=this.now()||!grant.actions.length||grant.actions.some(a=>!['upload','read','claim','cancel','lease'].includes(a)))throw new Error('invalid_capability')
    const payload:SignedGrant={...grant,v:1,deviceId:this.deviceId,nonce:randomBytes(16).toString('base64url')}
    const body=Buffer.from(JSON.stringify(payload)).toString('base64url'),signature=createHmac('sha256',this.key).update(body).digest('base64url')
    return `${body}.${signature}`
  }
  private authorize(token:string,action:BlobCapabilityAction):SignedGrant{
    try{
      if(typeof token!=='string'||token.length>4096)throw new Error()
      const [body,sig,extra]=token.split('.');if(extra||!body||!sig)throw new Error()
      const expected=createHmac('sha256',this.key).update(body).digest(),actual=Buffer.from(sig,'base64url')
      if(actual.length!==expected.length||!timingSafeEqual(actual,expected))throw new Error()
      const grant=JSON.parse(Buffer.from(body,'base64url').toString()) as SignedGrant
      if(grant.v!==1||grant.deviceId!==this.deviceId||grant.expiresAt<=this.now()||!grant.actions.includes(action))throw new Error()
      this.validObject(grant.cipherHash,grant.cipherSize);return grant
    }catch{throw new Error('not_authorized')}
  }
  private ownerDirectory(ownerId:string):string{return createHash('sha256').update(ownerId).digest('hex')}
  private objectPath(ownerId:string,hash:string):string{return join(this.options.root,'objects',this.ownerDirectory(ownerId),`${hash}.cipher`)}
  private uploadPath(id:string):string{if(!/^[a-f0-9-]{36}$/.test(id))throw new Error('invalid_upload');return join(this.options.root,'uploads',`${id}.part`)}
  private object(ownerId:string,hash:string):StoredObject|undefined{return this.db.query('SELECT * FROM objects WHERE owner_id=? AND hash=?').get(ownerId,hash) as StoredObject|null??undefined}
  private upload(grant:SignedGrant,id:string):Upload{const row=this.db.query('SELECT * FROM uploads WHERE id=?').get(id) as Upload|null;if(!row||row.owner_id!==grant.ownerId||row.hash!==grant.cipherHash||row.size!==grant.cipherSize||row.state==='cancelled')throw new Error('upload_not_found');return row}
  private receipt(grant:SignedGrant):BlobCustodyReceipt{const object=this.object(grant.ownerId,grant.cipherHash);if(!object)throw new Error('blob_expired');return{deviceId:this.deviceId,ownerId:grant.ownerId,cipherHash:grant.cipherHash,cipherSize:grant.cipherSize,storedAt:object.created_at}}
  private protected(ownerId:string,hash:string):boolean{
    return Boolean(this.db.query('SELECT 1 FROM leases WHERE owner_id=? AND hash=? AND expires_at>? LIMIT 1').get(ownerId,hash,this.now()))||Boolean(this.db.query("SELECT 1 FROM uploads WHERE owner_id=? AND hash=? AND draft_id IS NOT NULL AND state<>'cancelled' AND updated_at>? LIMIT 1").get(ownerId,hash,this.now()-this.draftTtlMs))
  }
  private used(ownerId:string):number{
    const stored=(this.db.query('SELECT COALESCE(SUM(size),0) n FROM objects WHERE owner_id=?').get(ownerId) as {n:number}).n
    const reserved=(this.db.query("SELECT COALESCE(SUM(size),0) n FROM uploads WHERE owner_id=? AND state='uploading'").get(ownerId) as {n:number}).n
    return stored+reserved
  }
  private removeObject(object:StoredObject):void{
    if(this.protected(object.owner_id,object.hash))return
    rmSync(this.objectPath(object.owner_id,object.hash),{force:true})
    this.db.query('DELETE FROM objects WHERE owner_id=? AND hash=?').run(object.owner_id,object.hash)
    this.db.query('INSERT INTO tombstones(owner_id,hash,expired_at) VALUES(?,?,?) ON CONFLICT(owner_id,hash) DO UPDATE SET expired_at=excluded.expired_at').run(object.owner_id,object.hash,this.now())
  }
  private makeRoom(ownerId:string,additional:number):void{
    this.gc(ownerId)
    for(const object of this.db.query('SELECT * FROM objects WHERE owner_id=? ORDER BY last_accessed,hash').all(ownerId) as StoredObject[]){if(this.used(ownerId)+additional<=this.maxBytes)break;this.removeObject(object)}
    if(this.used(ownerId)+additional>this.maxBytes)throw new Error('storage_full')
  }
  begin(token:string,request:{requestId:string;cipherHash:string;cipherSize:number;draftId?:string}):{uploadId:string;offset:number;ready:boolean}{
    const grant=this.authorize(token,'upload');this.validObject(request.cipherHash,request.cipherSize)
    if(grant.cipherHash!==request.cipherHash||grant.cipherSize!==request.cipherSize||typeof request.requestId!=='string'||!request.requestId||request.requestId.length>128||request.draftId!==undefined&&(typeof request.draftId!=='string'||request.draftId.length>256))throw new Error('not_authorized')
    return this.transaction(()=>{
      const previous=this.db.query('SELECT * FROM uploads WHERE owner_id=? AND request_id=?').get(grant.ownerId,request.requestId) as Upload|null
      if(previous){if(previous.hash!==request.cipherHash||previous.size!==request.cipherSize)throw new Error('request_conflict');if(previous.state==='cancelled')throw new Error('upload_cancelled');return{uploadId:previous.id,offset:previous.offset,ready:previous.state==='ready'}}
      const existing=this.object(grant.ownerId,grant.cipherHash)
      this.makeRoom(grant.ownerId,existing?0:grant.cipherSize)
      const id=randomUUID(),now=this.now(),state=existing?'ready':'uploading'
      if(!existing)writeFileSync(this.uploadPath(id),Buffer.alloc(0),{flag:'wx',mode:0o600})
      this.db.query('INSERT INTO uploads(id,owner_id,request_id,hash,size,offset,state,draft_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,grant.ownerId,request.requestId,grant.cipherHash,grant.cipherSize,existing?grant.cipherSize:0,state,request.draftId??null,now,now)
      return {uploadId:id,offset:existing?grant.cipherSize:0,ready:Boolean(existing)}
    })
  }
  chunk(token:string,id:string,offset:number,bytes:Uint8Array):{offset:number}{
    const grant=this.authorize(token,'upload')
    if(!Number.isSafeInteger(offset)||offset<0||bytes.length>BLOB_CHUNK_BYTES)throw new Error('invalid_chunk')
    return this.transaction(()=>{
      const upload=this.upload(grant,id)
      if(upload.state!=='uploading'||offset+bytes.length>upload.size)throw new Error('invalid_chunk')
      const path=this.uploadPath(id),st=lstatSync(path)
      if(!st.isFile()||st.isSymbolicLink())throw new Error('invalid_upload_file')
      // A crash can leave durable bytes ahead of metadata; exact prefix retries remain safe.
      const physical=st.size
      if(offset>upload.offset)throw new Error('chunk_out_of_order')
      if(offset<upload.offset){if(offset+bytes.length>upload.offset||!readFileSync(path).subarray(offset,offset+bytes.length).equals(Buffer.from(bytes)))throw new Error('chunk_conflict');return{offset:upload.offset}}
      if(physical>upload.offset){const existing=readFileSync(path).subarray(offset,offset+bytes.length);if(existing.length!==bytes.length||!existing.equals(Buffer.from(bytes)))throw new Error('chunk_conflict')}
      else {const fd=openSync(path,constants.O_WRONLY|constants.O_NOFOLLOW);try{writeSync(fd,bytes,0,bytes.length,offset);fsyncSync(fd)}finally{closeSync(fd)}}
      const next=offset+bytes.length
      this.db.query('UPDATE uploads SET offset=?,updated_at=? WHERE id=?').run(next,this.now(),id);return{offset:next}
    })
  }
  finish(token:string,id:string):BlobCustodyReceipt{
    const grant=this.authorize(token,'upload')
    return this.transaction(()=>{
      const upload=this.upload(grant,id)
      if(upload.state==='ready')return this.receipt(grant)
      if(upload.offset!==upload.size)throw new Error('upload_incomplete')
      const partial=this.uploadPath(id),target=this.objectPath(grant.ownerId,grant.cipherHash),directory=join(this.options.root,'objects',this.ownerDirectory(grant.ownerId))
      // A failed metadata commit may follow a completed atomic rename. Recover only verified bytes.
      const path=existsSync(partial)?partial:target,st=lstatSync(path)
      if(!st.isFile()||st.isSymbolicLink()||st.size!==upload.size||blobHash(readFileSync(path))!==upload.hash)throw new Error('cipher_hash_mismatch')
      mkdirSync(directory,{recursive:true,mode:0o700});if(path!==target)renameSync(path,target)
      const file=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW);try{fsyncSync(file)}finally{closeSync(file)}
      const dir=openSync(directory,constants.O_RDONLY);try{fsyncSync(dir)}finally{closeSync(dir)}
      const now=this.now()
      this.db.query('INSERT INTO objects(owner_id,hash,size,created_at,last_accessed) VALUES(?,?,?,?,?) ON CONFLICT(owner_id,hash) DO UPDATE SET last_accessed=excluded.last_accessed').run(grant.ownerId,grant.cipherHash,grant.cipherSize,now,now)
      this.db.query("UPDATE uploads SET state='ready',updated_at=? WHERE id=?").run(now,id)
      this.db.query('DELETE FROM tombstones WHERE owner_id=? AND hash=?').run(grant.ownerId,grant.cipherHash)
      return this.receipt(grant)
    })
  }
  put(token:string,bytes:Uint8Array,request:{requestId?:string;draftId?:string}={}):BlobCustodyReceipt{
    const grant=this.authorize(token,'upload')
    if(bytes.length!==grant.cipherSize||blobHash(bytes)!==grant.cipherHash)throw new Error('cipher_hash_mismatch')
    const upload=this.begin(token,{requestId:request.requestId??randomUUID(),cipherHash:grant.cipherHash,cipherSize:grant.cipherSize,draftId:request.draftId})
    for(let offset=upload.offset;offset<bytes.length;offset+=BLOB_CHUNK_BYTES)this.chunk(token,upload.uploadId,offset,bytes.subarray(offset,offset+BLOB_CHUNK_BYTES))
    return this.finish(token,upload.uploadId)
  }
  read(token:string,query:{offset?:number;length?:number;protectMs?:number}={}):Uint8Array{
    const grant=this.authorize(token,'read'),object=this.object(grant.ownerId,grant.cipherHash)
    if(!object)throw new Error('blob_expired')
    const offset=query.offset??0,length=query.length??object.size-offset
    if(!Number.isSafeInteger(offset)||offset<0||offset>object.size||!Number.isSafeInteger(length)||length<0||length>object.size-offset)throw new Error('invalid_range')
    if(query.protectMs!==undefined){
      if(!Number.isSafeInteger(query.protectMs)||query.protectMs<1||query.protectMs>15*60_000)throw new Error('invalid_lease')
      const leaseId='read:'+createHash('sha256').update(token).digest('hex')
      this.db.query('INSERT INTO leases(id,owner_id,hash,expires_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET expires_at=excluded.expires_at').run(leaseId,grant.ownerId,grant.cipherHash,Math.min(this.now()+query.protectMs,grant.expiresAt))
    }
    const path=this.objectPath(grant.ownerId,grant.cipherHash)
    if(!existsSync(path))throw new Error('blob_expired')
    const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW)
    try{if(statSync(path).size!==object.size)throw new Error('cipher_size_mismatch');const bytes=Buffer.alloc(length);let at=0;while(at<length){const n=readSync(fd,bytes,at,length-at,offset+at);if(!n)throw new Error('cipher_size_mismatch');at+=n}this.db.query('UPDATE objects SET last_accessed=? WHERE owner_id=? AND hash=?').run(this.now(),grant.ownerId,grant.cipherHash);return Uint8Array.from(bytes)}finally{closeSync(fd)}
  }
  claim(token:string,messageRef:string):void{const grant=this.authorize(token,'claim');if(!messageRef||messageRef.length>512)throw new Error('invalid_message_ref');if(!this.object(grant.ownerId,grant.cipherHash))throw new Error('blob_expired');this.transaction(()=>{this.db.query('INSERT OR IGNORE INTO refs(owner_id,hash,message_ref) VALUES(?,?,?)').run(grant.ownerId,grant.cipherHash,messageRef);this.db.query("UPDATE uploads SET draft_id=NULL WHERE owner_id=? AND hash=? AND state='ready'").run(grant.ownerId,grant.cipherHash)})}
  cancel(token:string,id:string):void{let grant:SignedGrant;try{grant=this.authorize(token,'cancel')}catch{grant=this.authorize(token,'upload')}this.transaction(()=>{const upload=this.upload(grant,id);this.db.query("UPDATE uploads SET state='cancelled',draft_id=NULL WHERE id=?").run(id);if(upload.state==='uploading')rmSync(this.uploadPath(id),{force:true})})}
  lease(token:string,ttlMs=60_000):{id:string;expiresAt:number}{let grant:SignedGrant;try{grant=this.authorize(token,'lease')}catch{grant=this.authorize(token,'read')}if(!Number.isSafeInteger(ttlMs)||ttlMs<1||ttlMs>15*60_000)throw new Error('invalid_lease');if(!this.object(grant.ownerId,grant.cipherHash))throw new Error('blob_expired');const id=randomUUID(),expiresAt=Math.min(this.now()+ttlMs,grant.expiresAt);this.db.query('INSERT INTO leases(id,owner_id,hash,expires_at) VALUES(?,?,?,?)').run(id,grant.ownerId,grant.cipherHash,expiresAt);return{id,expiresAt}}
  releaseLease(token:string,id:string):void{let grant:SignedGrant;try{grant=this.authorize(token,'lease')}catch{grant=this.authorize(token,'read')}this.db.query('DELETE FROM leases WHERE id=? AND owner_id=? AND hash=?').run(id,grant.ownerId,grant.cipherHash)}
  gc(ownerId?:string):{removed:number}{return this.transaction(()=>{
    this.db.query('DELETE FROM leases WHERE expires_at<=?').run(this.now())
    const pending=(ownerId?this.db.query("SELECT * FROM uploads WHERE owner_id=? AND state='uploading' AND updated_at<?").all(ownerId,this.now()-this.draftTtlMs):this.db.query("SELECT * FROM uploads WHERE state='uploading' AND updated_at<?").all(this.now()-this.draftTtlMs)) as Upload[]
    for(const upload of pending){rmSync(this.uploadPath(upload.id),{force:true});this.db.query("UPDATE uploads SET state='cancelled',draft_id=NULL WHERE id=?").run(upload.id)}
    let removed=0
    const objects=(ownerId?this.db.query('SELECT * FROM objects WHERE owner_id=? ORDER BY last_accessed').all(ownerId):this.db.query('SELECT * FROM objects ORDER BY last_accessed').all()) as StoredObject[]
    for(const object of objects){
      const claimed=Boolean(this.db.query('SELECT 1 FROM refs WHERE owner_id=? AND hash=? LIMIT 1').get(object.owner_id,object.hash))
      const lastUpload=(this.db.query("SELECT MAX(updated_at) AS at FROM uploads WHERE owner_id=? AND hash=? AND state<>'cancelled'").get(object.owner_id,object.hash) as {at:number|null}).at??object.created_at
      const abandoned=!claimed&&lastUpload<this.now()-this.draftTtlMs
      if((object.last_accessed<this.now()-this.ttlMs||abandoned)&&!this.protected(object.owner_id,object.hash)){this.removeObject(object);removed++}
    }
    return{removed}
  })}
  inventory(ownerId:string):Array<{cipherHash:string;cipherSize:number;lastAccessedAt:number;refs:number}>{return(this.db.query('SELECT o.*,(SELECT COUNT(*) FROM refs r WHERE r.owner_id=o.owner_id AND r.hash=o.hash) refs FROM objects o WHERE owner_id=? ORDER BY hash').all(ownerId) as Array<StoredObject&{refs:number}>).map(o=>({cipherHash:o.hash,cipherSize:o.size,lastAccessedAt:o.last_accessed,refs:o.refs}))}
}
