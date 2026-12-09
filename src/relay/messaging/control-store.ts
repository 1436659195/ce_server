import {Database, type SQLQueryBindings} from 'bun:sqlite'
import {mkdirSync,chmodSync} from 'node:fs'
import {dirname} from 'node:path'
export type ControlValue=string|number|boolean|null
export type ControlStatement=string|[string,...ControlValue[]]
export interface ControlResult {rows:Array<Record<string,unknown>>;rowsAffected?:number;lastInsertId?:number;raftIndex?:number}
/** All mutation batches submitted here must be idempotent by a durable operation identity. */
export interface ControlStore {
 transaction(statements:ControlStatement[]):Promise<ControlResult[]>
 query<T extends object=Record<string,unknown>>(sql:string,parameters?:ControlValue[]):Promise<T[]>
 close?():void
}
export class ControlUnavailableError extends Error {constructor(message='control_authority_unavailable'){super(message);this.name='ControlUnavailableError'}}
export class ControlSqlError extends Error {constructor(message:string){super(message);this.name='ControlSqlError'}}
export class LocalSqliteControlStore implements ControlStore {
 private readonly db:Database
 constructor(path:string){if(path!==':memory:')mkdirSync(dirname(path),{recursive:true,mode:0o700});this.db=new Database(path,{create:true,strict:true});if(path!==':memory:')chmodSync(path,0o600);this.db.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;PRAGMA busy_timeout=5000;')}
 async transaction(statements:ControlStatement[]):Promise<ControlResult[]>{return this.db.transaction(()=>statements.map(statement=>{
  const [sql,...bindings]=typeof statement==='string'?[statement]:statement
  const query=this.db.query(sql),parameters=bindings as SQLQueryBindings[]
  if(/^\s*(SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(sql))return{rows:query.all(...parameters) as Array<Record<string,unknown>>}
  const result=query.run(...parameters);return{rows:[],rowsAffected:result.changes,lastInsertId:Number(result.lastInsertRowid)}
 })).immediate()}
 async query<T extends object=Record<string,unknown>>(sql:string,parameters:ControlValue[]=[]):Promise<T[]>{return this.db.query(sql).all(...parameters as SQLQueryBindings[]) as T[]}
 close():void{this.db.close()}
}
export type ControlFetch=(input:Parameters<typeof fetch>[0],init?:Parameters<typeof fetch>[1])=>ReturnType<typeof fetch>
interface RqliteOptions {endpoints:string[];authorization?:string;timeoutMs?:number;fetch?:ControlFetch}
/** Strong reads traverse Raft; weak/none, queued writes and fallback counters are deliberately unavailable. */
export class RqliteControlStore implements ControlStore {
 private readonly endpoints:string[]
 private readonly timeoutMs:number
 private readonly fetcher:ControlFetch
 private preferred=0
 constructor(private readonly options:RqliteOptions){
  if(!options.endpoints.length)throw new Error('missing_control_endpoints')
  this.endpoints=options.endpoints.map(endpoint=>{const u=new URL(endpoint);if(u.username||u.password||u.search||u.hash||!['http:','https:'].includes(u.protocol)||u.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(u.hostname))throw new Error('control_endpoint_requires_tls');return u.toString().replace(/\/$/,'')})
  this.timeoutMs=options.timeoutMs??3000;this.fetcher=options.fetch??fetch
  if(!Number.isSafeInteger(this.timeoutMs)||this.timeoutMs<50||this.timeoutMs>60000)throw new Error('invalid_control_timeout')
 }
 async transaction(statements:ControlStatement[]):Promise<ControlResult[]>{return this.request(statements,true)}
 async query<T extends object=Record<string,unknown>>(sql:string,parameters:ControlValue[]=[]):Promise<T[]>{const results=await this.request([[sql,...parameters]],false);return results[0]?.rows as T[]??[]}
 private async request(statements:ControlStatement[],write:boolean):Promise<ControlResult[]>{
  let failure:unknown
  for(let offset=0;offset<this.endpoints.length;offset++){
   const index=(this.preferred+offset)%this.endpoints.length
   const url=new URL(`${this.endpoints[index]}/db/${write?'request':'query'}`)
   url.searchParams.set('level','strong');url.searchParams.set('transaction','');url.searchParams.set('associative','');url.searchParams.set('raft_index','');url.searchParams.set('timeout',`${this.timeoutMs}ms`)
   try{
    const response=await this.fetcher(url,{method:'POST',headers:{'content-type':'application/json',...(this.options.authorization?{authorization:this.options.authorization}:{})},body:JSON.stringify(statements),signal:AbortSignal.timeout(this.timeoutMs+250),redirect:'error'})
    if(!response.ok)throw new ControlUnavailableError(`control_http_${response.status}`)
    const payload=await response.json() as {error?:string;raft_index?:number;results?:Array<{error?:string;rows?:Array<Record<string,unknown>>|null;columns?:string[];values?:unknown[][];rows_affected?:number;last_insert_id?:number}>}
    if(payload.error)throw new ControlUnavailableError(payload.error)
    if(!Array.isArray(payload.results)||payload.results.length!==statements.length)throw new ControlUnavailableError('invalid_control_response')
    const sqlError=payload.results.find(result=>result.error)
    if(sqlError)throw new ControlSqlError(sqlError.error!)
    this.preferred=index
    // rqlite's Go JSON encoder omits rows_affected when it is zero (including
    // INSERT OR IGNORE retries). Preserve that no-op result for idempotency.
    return payload.results.map(result=>({rows:result.rows??(result.columns&&result.values?result.values.map(values=>Object.fromEntries(result.columns!.map((name,i)=>[name,values[i]]))):[]),rowsAffected:result.rows_affected??0,lastInsertId:result.last_insert_id,raftIndex:payload.raft_index}))
   }catch(error){if(error instanceof ControlSqlError)throw error;failure=error}
  }
  throw new ControlUnavailableError(failure instanceof Error?`control_authority_unavailable: ${failure.message}`:'control_authority_unavailable')
 }
}
