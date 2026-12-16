import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { z } from 'zod/v4'
import type { BotRuntimeStore } from './store'
import { ontologySchema } from './ontology-schema'
import { digest, ontologyRef, projectOntology, type OntologyContext, type OntologyEdge, type OntologyNode } from './ontology-projection'
import { schemas, explain, graph, query, search, type Evidence, type Mutation, type Snapshot, type Upsert } from './ontology-queries'

export type {OntologyContext,OntologyNode,OntologyEdge}
export const ontologySchemas={
  ontology_search:schemas.search,ontology_query:schemas.query,ontology_explain:schemas.explain,
  ontology_upsert:schemas.upsert,ontology_remove:schemas.remove,
} satisfies Record<string,z.ZodType>
type Row={
  bot_id:string; id:string; version:number; key_hash:string; kind:Exclude<OntologyEdge['kind'],'System'>
  subject:string; predicate:string; object_ref:string; scope_ref:string; summary:string
  state:OntologyEdge['status']; reason:string|null; updated_at:number
}
type Proof={bot_id:string;record_id:string;version:number;source_ref:string;source_version:string;role:Evidence['role']}
type Receipt={bot_id:string;record_id:string;request_id:string;version:number;payload_hash:string}
type Anchor={bot_id:string;ref:string;input_id:string}
type Block={bot_id:string;key_hash:string}
type Private={bot_id:string;id:string}
type PurgeReceipt={bot_id:string;request_hash:string;payload_hash:string;version:number}
type Partition={protocol:1;records:Row[];proofs:Proof[];receipts:Receipt[];anchors:Anchor[];suppressed:Block[];private:Private[];purges:PurgeReceipt[]}
export type AnchorArgs={messageIds?:string[];taskIds?:string[];memoryIds?:string[];experienceIds?:string[]}

function parse<T>(schema:z.ZodType<T>,args:unknown):T {
  const result=schema.safeParse(args)
  if(!result.success) throw Error('invalid_request')
  return result.data
}
function keyOf(v:Upsert) { return digest([v.kind,v.subject,v.predicate,v.object,v.scopeRef]) }
function relation(p:Snapshot,v:Upsert){
  const subject=p.nodes.get(v.subject),object=p.nodes.get(v.object),scope=p.nodes.get(v.scopeRef)
  if(!subject||!object||!scope) throw Error('not_found')
  const people=['Person','DigitalPerson','ExternalAgent']
  const ok=v.kind==='Claim'?v.predicate==='demonstrated'&&people.includes(subject.type)&&object.type==='Capability':
    v.kind==='Event'?v.predicate==='participated_in'&&subject.ref===p.rootRef&&['Task','Case','Message'].includes(object.type):
    v.predicate==='relevant_to'&&['Memory','Experience'].includes(subject.type)&&[...people,'Project','Task','Capability'].includes(object.type)
  if(!ok||!['Conversation','Project'].includes(scope.type)) throw Error('invalid_relation')
  const records=[subject,object]
  const sources=new Set<string>()
  let supported=false
  for(const e of v.evidence) {
    const node=p.nodes.get(e.ref)
    const anchor=p.independent.get(e.ref)
    if(!node||!anchor||!p.proofs.has(e.ref)||node.version!==e.version) throw Error('stale_source')
    if(sources.has(anchor)) throw Error('duplicate_evidence')
    sources.add(anchor)
    records.push(node)
    if(e.role==='counter') continue
    if(v.kind==='Claim' && (!['Task','Delegation','Artifact'].includes(node.type)||!p.subjects.get(e.ref)?.has(v.subject))) throw Error('invalid_relation')
    if(v.kind==='Event' && e.ref!==v.object && ![...p.edges.values()].some(edge=>edge.subject===e.ref&&edge.object===v.object||edge.subject===v.object&&edge.object===e.ref)) throw Error('invalid_relation')
    supported=true
  }
  if(!supported) throw Error('missing_evidence')
  if(scope.type==='Conversation' && records.some(r=>r.scopeRef&&r.scopeRef!==scope.ref)) throw Error('invalid_scope')
  if(new Set(records.flatMap(r=>r.scopeRef?[r.scopeRef]:[])).size>1) throw Error('invalid_scope')
}
function edge(row:Row):OntologyEdge {
  return {recordId:row.id,version:row.version,kind:row.kind,subject:row.subject,predicate:row.predicate,object:row.object_ref,summary:row.summary,
    scopeRef:row.scope_ref,origin:row.kind==='Claim'?'inferred':'observed',status:row.state,asOf:row.updated_at}
}
export class Ontology {
  readonly available:boolean
  private issued=new Map<string,Map<string,string>>()
  private latest?:{bot:string;stamp:string;records:Row[];evidence:Map<string,Evidence[]>}
  constructor(private db:Database,private store:BotRuntimeStore) {
    try { db.exec(ontologySchema); this.available=true }
    catch { this.available=false }
  }

  private project(ctx:OntologyContext,review?:AnchorArgs){
    if(!this.available) throw Error('disabled')
    const bot=ctx.bot.botId
    const rows=review?[]:this.db.query<Anchor,[string]>('SELECT * FROM ontology_anchor WHERE bot_id=?').all(bot)
    const issued=review?[]:Array.from(this.issued.get(bot)?.values() ?? [])
    const imRefs:string[]=[]
    const inputs=[...new Set([...(review?.messageIds ?? []),...issued,...rows.map(r=>r.input_id)])].flatMap(id=>{
      if(id.startsWith('im:')){imRefs.push(id.slice(3));return []}
      const m=this.store.inbox(id) ?? (ctx.groupId && this.store.inboxByMessageRef(bot,ctx.groupId,id))
      if(!m && review) imRefs.push(id)
      return m && m.botId===bot?[m]:[]
    })
    return projectOntology(this.store,ctx,inputs,imRefs,review)
  }
  anchors(ctx:OntologyContext,args:AnchorArgs={}){
    const p=this.project(ctx,args)
    const result=new Map<string,OntologyNode & {sourceId?:string;actorRef?:string;sourceRefs?:string[]}>()
    const add=(ref?:string,id?:string)=>{
      const n=ref && p.nodes.get(ref)
      if(!n||result.has(n.ref)||result.size>=32)return
      const scope=n.scopeRef && p.nodes.get(n.scopeRef)
      if(scope && result.size<31) result.set(scope.ref,scope)
      result.set(n.ref,{...n,...(id?{sourceId:id}:{})})
    }
    add(p.rootRef)
    add(p.rooms.get(ctx.groupId ?? ctx.bot.groupId))
    for(const id of args.messageIds ?? []) {
      const found=p.inputRefs.get(id) ?? p.inputRefs.get('im:'+id) ?? (ctx.groupId ? ontologyRef(ctx.bot.botId,'Message',[ctx.groupId,id]):undefined)
      add(found,id)
    }
    for(const [type,ids] of [['Task',args.taskIds],['Memory',args.memoryIds],['Experience',args.experienceIds]] as const)
      for(const id of ids ?? [])add(ontologyRef(ctx.bot.botId,type,id),id)
    for(const e of p.edges.values()) {
      const source=result.get(e.subject)
      if(!source)continue
      if(e.predicate==='delegated' && p.proofs.has(e.object))add(e.object)
      if(['based_on','learned_from'].includes(e.predicate)&&result.has(e.object))(source.sourceRefs??=[]).push(e.object)
    }
    for(const e of p.edges.values()){
      const target=result.get(e.object)
      if(!target||!['sent','completed','assigned_to_task','collaborated_on'].includes(e.predicate))continue
      add(e.subject)
      if(result.has(e.subject))target.actorRef=e.subject
    }
    for(const ref of p.terms)add(ref)
    const issued=this.issued.get(ctx.bot.botId) ?? new Map<string,string>()
    for(const [id,ref] of p.inputRefs)if(result.has(ref))issued.set(ref,id)
    while(issued.size>256) issued.delete(issued.keys().next().value!)
    this.issued.set(ctx.bot.botId,issued)
    return [...result.values()]
  }

  private insert(row:Row,proofs:Evidence[]){
    this.db.query('INSERT INTO ontology_record(bot_id,id,version,key_hash,kind,subject,predicate,object_ref,scope_ref,summary,state,reason,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(row.bot_id,row.id,row.version,row.key_hash,row.kind,row.subject,row.predicate,row.object_ref,row.scope_ref,row.summary,row.state,row.reason,row.updated_at)
    for(const e of proofs) this.db.query('INSERT INTO ontology_evidence(bot_id,record_id,version,source_ref,source_version,role) VALUES(?,?,?,?,?,?)').run(row.bot_id,row.id,row.version,e.ref,e.version,e.role)
  }
  private stale(r:Row){
    if(r.state==='stale'||r.state==='revoked') return
    this.insert({...r,version:r.version+1,state:'stale',reason:'stale_source',summary:'',updated_at:Date.now()},[])
  }
  revokeInput(bot:string,id:string) {
    if(!this.available) return
    this.db.transaction(()=>{
      const anchor=this.db.query<Anchor,[string,string]>('SELECT * FROM ontology_anchor WHERE bot_id=? AND input_id=?').get(bot,id)
      if(!anchor) return
      const rows=this.db.query<Row,[string,string]>(`SELECT DISTINCT r.* FROM ontology_latest r JOIN ontology_evidence e
        ON r.bot_id=e.bot_id AND r.id=e.record_id AND r.version=e.version WHERE e.bot_id=? AND e.source_ref=?`).all(bot,anchor.ref)
      for(const row of rows)this.stale(row)
    })()
  }
  private loadEdges(bot:string) {
    const {stamp}=this.db.query<{stamp:string},[]>(`SELECT total_changes()||':'||data_version AS stamp FROM pragma_data_version`).get()!
    if(this.latest?.bot===bot && this.latest.stamp===stamp)return this.latest
    const evidence=new Map<string,Evidence[]>()
    const records=this.db.query<Row,[string]>('SELECT * FROM ontology_latest WHERE bot_id=? ORDER BY updated_at DESC,id').all(bot)
    if(!records.length)return {records,evidence}
    const rows=this.db.query<Proof,[string]>(`SELECT e.* FROM ontology_evidence e JOIN ontology_latest r
      ON r.bot_id=e.bot_id AND r.id=e.record_id AND r.version=e.version WHERE e.bot_id=?`).all(bot)
    for(const row of rows){
      const values=evidence.get(row.record_id) ?? []
      values.push({ref:row.source_ref,version:row.source_version,role:row.role})
      evidence.set(row.record_id,values)
    }
    const current={records,evidence,stamp,bot}
    if(records.length<=20000 && rows.length<=100000) this.latest=current
    return current
  }
  private snapshot(ctx:OntologyContext,history=false):Snapshot {
    const bot=ctx.bot.botId
    const projection=this.project(ctx)
    const {records,evidence}=this.loadEdges(bot)
    const p:Snapshot={...projection,evidence}
    if(!records.length)return p
    const hidden=new Set(ctx.owner?[]:this.db.query<Private,[string]>('SELECT * FROM ontology_private WHERE bot_id=?').all(bot).map(r=>r.id))
    for(const r of records) {
      if(hidden.has(r.id))continue
      const endpoints=[r.subject,r.object_ref,r.scope_ref].every(ref=>p.nodes.has(ref))
      const proofs=p.evidence.get(r.id) ?? []
      if(p.covered.has(r.subject)||proofs.some(e=>p.covered.has(e.ref)))continue
      const active=r.state==='active'||r.state==='disputed'
      if(active && (!endpoints || !proofs.length || proofs.some(e=>p.nodes.get(e.ref)?.version!==e.version || !p.proofs.has(e.ref)))) {
        if(ctx.owner)this.stale(r)
        continue
      }
      if(!endpoints || !active&&!history) continue
      p.edges.set(r.id,edge(r))
    }
    return p
  }
  tool(ctx:OntologyContext,name:string,args:unknown,budget?:number) {
    if(!Object.hasOwn(ontologySchemas,name)) throw Error('invalid_request')
    return this.handle(ctx,name.slice(9),args,false,budget)
  }
  owner(ctx:OntologyContext,action:string,args:unknown) {
    if(!ctx.owner) throw Error('not_authorized')
    return this.handle(ctx,action,args,true)
  }
  private handle(ctx:OntologyContext,action:string,args:unknown,owner:boolean,budget?:number){
    if(!this.available) throw Error('disabled')
    if(!Object.hasOwn(schemas,action)) throw Error('invalid_request')
    if(action==='graph'||action==='query'||action==='search'||action==='explain'){
      const history=owner && action==='graph' && ['stale','revoked'].includes(String((args as {state?:string})?.state))
      const p=this.db.transaction(()=>this.snapshot(ctx,history))()
      switch(action) {
        case 'graph':return graph(p,parse(schemas.graph,args))
        case 'search':return search(p,parse(schemas.search,args),budget)
        case 'query':return query(p,parse(schemas.query,args),budget)
        case 'explain':return explain(p,parse(schemas.explain,args))
      }
    }
    const v=parse(schemas[action as 'remove'|'correct'|'purge'|'upsert'] as z.ZodType<Mutation>,args)
    if('reason' in v && v.reason==='owner_forget' && !owner && !(ctx.owner && ctx.ownerForget)) throw Error('owner_required')
    return this.db.transaction(()=>this.mutate(ctx,action,v,owner)).immediate()
  }

  private mutate(ctx:OntologyContext,action:string,v:Mutation,owner:boolean){
    const bot=ctx.bot.botId
    const hash=digest([action,v])
    const p=this.snapshot(ctx,true)
    this.latest=undefined
    const purged=this.db.query<PurgeReceipt,[string,string]>('SELECT * FROM ontology_purge_receipt WHERE bot_id=? AND request_hash=?').get(bot,digest(v.requestId))
    if(purged){
      if(!owner || purged.payload_hash!==hash) throw Error('request_mismatch')
      return {state:'purged' as const,recordId:v.recordId,version:purged.version,duplicate:true}
    }
    const old=this.db.query<Receipt,[string,string]>('SELECT * FROM ontology_receipt WHERE bot_id=? AND request_id=?').get(bot,v.requestId)
    if(old){
      if(old.payload_hash!==hash) throw Error('request_mismatch')
      const current=p.edges.get(old.record_id)
      if(!current&&!ctx.owner) throw Error('not_found')
      const state=this.db.query<Row,[string,string,number]>('SELECT * FROM ontology_record WHERE bot_id=? AND id=? AND version=?').get(bot,old.record_id,old.version)?.state
      return {state,recordId:old.record_id,version:old.version,duplicate:true,currentState:current?.status ?? 'stale',
        valid:current?.version===old.version && current.status==='active'}
    }
    const now=Date.now()
    const finish=(row:Row,duplicate=false)=>{
      this.db.query('INSERT INTO ontology_receipt(bot_id,request_id,payload_hash,record_id,version) VALUES(?,?,?,?,?)').run(bot,v.requestId,hash,row.id,row.version)
      return {state:row.state,recordId:row.id,version:row.version,duplicate}
    }
    const find=(id:string)=>this.db.query<Row,[string,string]>('SELECT * FROM ontology_latest WHERE bot_id=? AND id=?').get(bot,id)
    if('kind' in v){
      const key=keyOf(v)
      const prior=this.db.query<Row,[string,string]>('SELECT * FROM ontology_latest WHERE bot_id=? AND key_hash=?').get(bot,key)
      if(prior && !ctx.owner && !p.edges.has(prior.id)) throw Error('not_found')
      relation(p,v)
      if(this.db.query('SELECT 1 FROM ontology_suppressed WHERE bot_id=? AND key_hash=?').get(bot,key)) throw Error('suppressed')
      if(prior && (prior.state==='revoked'||prior.state==='stale')){
        const oldRefs=this.db.query<{source_ref:string},[string,string]>('SELECT DISTINCT source_ref FROM ontology_evidence WHERE bot_id=? AND record_id=?').all(bot,prior.id)
        if(!v.evidence.some(e=>e.role==='support'&&!oldRefs.some(row=>row.source_ref===e.ref)))throw Error('suppressed')
      } else if(prior && !v.recordId && v.expectedVersion===0) {
        const prev=p.evidence.get(prior.id) ?? []
        if(prev.length===v.evidence.length && prev.every(e=>v.evidence.some(newer=>e.ref===newer.ref&&e.version===newer.version&&e.role===newer.role))) return finish(prior,true)
        throw Error('conflict')
      }
      const recheck=prior && ['revoked','stale'].includes(prior.state) && !v.recordId && v.expectedVersion===0
      if(!recheck && (prior ? (prior.id!==v.recordId || prior.version!==v.expectedVersion) : v.recordId||v.expectedVersion!==0)) throw Error('conflict')
      if(prior && !owner && (p.evidence.get(prior.id) ?? []).some(e=>e.role==='counter' && !v.evidence.some(n=>n.role==='counter'&&n.ref===e.ref))) throw Error('conflict')
      const row:Row={bot_id:bot,id:prior?.id ?? randomUUID(),version:(prior?.version ?? 0)+1,key_hash:key,kind:v.kind,subject:v.subject,predicate:v.predicate,object_ref:v.object,
        scope_ref:v.scopeRef,summary:v.summary,state:v.evidence.some(e=>e.role==='counter')?'disputed':'active',reason:null,updated_at:now}
      this.insert(row,v.evidence)
      if(ctx.owner)this.db.query('INSERT OR IGNORE INTO ontology_private VALUES(?,?)').run(bot,row.id)
      for(const [id,ref] of p.inputRefs)if(ref===row.object_ref||v.evidence.some(e=>e.ref===ref))this.db.query('INSERT OR REPLACE INTO ontology_anchor(bot_id,ref,input_id) VALUES(?,?,?)').run(bot,ref,id)
      return finish(row)
    }
    const prior=find(v.recordId)
    if(!prior||!owner&&!p.edges.has(prior.id))throw Error('not_found')
    if(v.expectedVersion!==prior.version)throw Error('conflict')
    const row:Row={...prior,version:prior.version+1,updated_at:now}
    if('summary' in v){
      if(!p.edges.has(prior.id)||!['active','disputed'].includes(prior.state))throw Error('stale_source')
      row.summary=v.summary
      this.insert(row,p.evidence.get(prior.id) ?? [])
      this.db.query('INSERT OR IGNORE INTO ontology_private VALUES(?,?)').run(bot,row.id)
      return finish(row)
    }
    const reason='reason' in v?v.reason:'purge'
    if(reason==='owner_forget'||reason==='purge')this.db.query('INSERT OR IGNORE INTO ontology_suppressed(bot_id,key_hash) VALUES(?,?)').run(bot,row.key_hash)
    if(reason==='purge'){
      this.db.query('DELETE FROM ontology_record WHERE bot_id=? AND id=?').run(bot,row.id)
      this.db.query('DELETE FROM ontology_private WHERE bot_id=? AND id=?').run(bot,row.id)
      this.db.query('INSERT INTO ontology_purge_receipt VALUES(?,?,?,?)').run(bot,digest(v.requestId),hash,row.version)
      this.db.query(`DELETE FROM ontology_anchor WHERE bot_id=? AND NOT EXISTS (
        SELECT 1 FROM ontology_evidence e WHERE e.bot_id=ontology_anchor.bot_id AND e.source_ref=ontology_anchor.ref)`).run(bot)
      return {state:'purged' as const,recordId:row.id,version:row.version,duplicate:false}
    }
    if(prior.state==='revoked')throw Error('conflict')
    row.summary=''
    row.state='revoked'
    row.reason=reason
    this.insert(row,[])
    return finish(row)
  }

  purge(bot:string){
    if(!this.available) return
    this.latest=undefined
    this.issued.delete(bot)
    for(const name of ['ontology_record','ontology_anchor','ontology_suppressed','ontology_private','ontology_purge_receipt']) this.db.query('DELETE FROM '+name+' WHERE bot_id=?').run(bot)
  }
  export(bot:string):Partition|undefined{
    if(!this.available)throw Error('disabled')
    const list=<T>(name:string)=>this.db.query<T,[string]>('SELECT * FROM '+name+' WHERE bot_id=? ORDER BY rowid').all(bot)
    const records=list<Row>('ontology_record'),suppressed=list<Block>('ontology_suppressed')
    if(!records.length&&!suppressed.length)return
    return {protocol:1,records,suppressed,proofs:list<Proof>('ontology_evidence'),anchors:list<Anchor>('ontology_anchor'),receipts:list<Receipt>('ontology_receipt'),private:list<Private>('ontology_private'),purges:list<PurgeReceipt>('ontology_purge_receipt')}
  }
  import(bot:string,data:Partition){
    if(!this.available||data.protocol!==1||this.store.isPurged(bot)) throw Error('unsupported_ontology')
    if([data.records,data.suppressed,data.proofs,data.anchors,data.receipts,data.private,data.purges].some(list=>!Array.isArray(list)||list.some(row=>row.bot_id!==bot)))throw Error('invalid_ontology_partition')
    this.db.transaction(()=>{
      for(const row of data.records)this.insert(row,[])
      for(const row of data.proofs)this.db.query('INSERT INTO ontology_evidence VALUES(?,?,?,?,?,?)').run(bot,row.record_id,row.version,row.source_ref,row.source_version,row.role)
      for(const row of data.anchors)this.db.query('INSERT INTO ontology_anchor VALUES(?,?,?)').run(bot,row.ref,row.input_id)
      for(const row of data.suppressed)this.db.query('INSERT INTO ontology_suppressed VALUES(?,?)').run(bot,row.key_hash)
      for(const row of data.receipts)this.db.query('INSERT INTO ontology_receipt VALUES(?,?,?,?,?)').run(bot,row.request_id,row.payload_hash,row.record_id,row.version)
      for(const row of data.private)this.db.query('INSERT INTO ontology_private VALUES(?,?)').run(bot,row.id)
      for(const row of data.purges)this.db.query('INSERT INTO ontology_purge_receipt VALUES(?,?,?,?)').run(bot,row.request_hash,row.payload_hash,row.version)
    })()
  }
}
