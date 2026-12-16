import { z } from 'zod/v4'
import { digest, type Projection, type OntologyEdge, type OntologyNode } from './ontology-projection'

const ref=z.string().trim().min(1).max(160)
const summary=z.string().trim().min(1).max(500)
const version=z.number().int().positive()
const cursor=z.string().min(1).max(180).optional()
const pagination={scopeRef:ref.optional(),cursor,limit:z.number().int().min(1).overwrite(n=>Math.min(n,20)).max(20).optional()}
const evidence=z.strictObject({ref,version:ref,role:z.enum(['support','counter'])})
const change={requestId:ref,recordId:ref,expectedVersion:version}
export const schemas={
  search:z.strictObject({query:ref,type:ref.optional(),hideMessages:z.boolean().optional(),...pagination}),
  query:z.strictObject({ref,relations:z.array(ref).min(1).max(20).optional(),depth:z.number().int().min(1).max(2).optional(),...pagination}),
  explain:z.strictObject({recordId:ref,version:version.optional()}),
  upsert:z.strictObject({requestId:ref,recordId:ref.optional(),expectedVersion:z.number().int().nonnegative(),
    kind:z.enum(['Claim','Event','Link']),subject:ref,object:ref,predicate:z.enum(['demonstrated','participated_in','relevant_to']),
    scopeRef:ref,summary,evidence:z.array(evidence).min(1).max(20)}),
  remove:z.strictObject({...change,reason:z.enum(['owner_forget','correction','stale'])}),
  correct:z.strictObject({...change,summary}),
  purge:z.strictObject(change),
  graph:z.strictObject({ref:ref.optional(),scopeRef:ref.optional(),query:ref.optional(),type:ref.optional(),cursor,
    group:z.enum(['insights','knowledge','people','work','messages','resources']).optional(),hideMessages:z.boolean().optional(),page:z.number().int().min(1).max(1000000).optional(),
    state:z.enum(['active','stale','disputed','revoked']).optional(),limit:z.number().int().min(1).max(300).optional()}),
}
export type Evidence=z.infer<typeof evidence>
export type Upsert=z.infer<typeof schemas.upsert>
export type Mutation=Upsert|z.infer<typeof schemas.remove>|z.infer<typeof schemas.correct>|z.infer<typeof schemas.purge>
export type Snapshot=Projection & {evidence:Map<string,Evidence[]>}
const normalized=(s:string)=>s.normalize('NFKC').toLocaleLowerCase().replace(/\s+/g,'')
const match=(node:OntologyNode,q:string)=> node.ref===q || normalized(node.label+' '+(node.detail || '')).includes(normalized(q))
const page=<T>(p:Snapshot, name:string, args:{cursor?:string;limit?:number;page?:number},items:T[],key:(row:T)=>unknown,budget?:number,expand?:(row:T)=>unknown)=>{
  const {cursor,limit=name==='graph'?100:10}=args
  const stamp=digest([p.rootRef,name,{...args,cursor:undefined},items.map(key)])
  const at=cursor?Number(cursor.split('.')[0]):((args.page??1)-1)*limit
  if(cursor && (!Number.isSafeInteger(at)|| at<1 || at>=items.length || cursor!==at+'.'+digest([at,stamp]))) throw Error('cursor_invalid')
  let end=Math.min(items.length,at+limit)
  if(budget!==undefined) {
    let left=Math.min(budget,8200)-180
    for(let i=at;i<end;i++){
      const row=items[i]!
      left-=JSON.stringify(expand?expand(row):row).length+1
      if(left<0&&i>at){end=i;break}
    }
  }
  return {items:items.slice(at,end),total:items.length,partial:p.partial,...(end<items.length?{nextCursor:end+'.'+digest([end,stamp])}:{})}
}
function edgeKey(e:OntologyEdge) { return [e.recordId,e.version,e.status] }
const recordTypes={Event:'共同经历',Claim:'能力判断',Link:'知识关联'}
const personal=(e:OntologyEdge)=>e.kind!=='System'
const relationNode=(e:OntologyEdge)=>({ref:e.recordId,recordId:e.recordId,type:e.kind,label:e.summary,version:String(e.version),scopeRef:e.scopeRef})

export function search(p:Snapshot,args:z.infer<typeof schemas.search>,budget?:number) {
  const {query,type,scopeRef}=args
  const nodes=[...p.nodes.values()].filter(n=>(!args.hideMessages||n.type!=='Message') && (!type||n.type===type) && match(n,query) &&
    (!scopeRef || p.nodes.has(scopeRef) && (p.scopes.get(n.ref)?.has(scopeRef)||n.ref===scopeRef||p.terms.has(n.ref)||n.ref===p.rootRef)))
    .map(n=>({...n,reason:n.ref===query?'ref':normalized(n.label)===normalized(query)?'exact':'text'}))
    .sort((a,b)=>Number(b.reason==='ref')-Number(a.reason==='ref')||Number(b.reason==='exact')-Number(a.reason==='exact'))
  const records=[...p.edges.values()].filter(e=>e.kind!=='System'&&(!type||type===e.kind)&&(!scopeRef||scopeRef===e.scopeRef)&&(
    e.recordId===query || normalized(e.summary+' '+recordTypes[e.kind]).includes(normalized(query)) ||
    [e.subject,e.object].some(ref=>match(p.nodes.get(ref)!,query))
  )).map(e=>({...e,ref:e.recordId,type:e.kind,label:e.summary,reason:'relation'}))
  return page(p,'search',args,[...records,...nodes],n=>n,budget)
}
export function query(p:Snapshot,args:z.infer<typeof schemas.query>,budget?:number) {
  const record=p.edges.get(args.ref)
  if(!p.nodes.has(args.ref)&&!(record&&personal(record))) throw Error('not_found')
  const items=new Map<string,OntologyEdge>()
  let frontier=new Set([args.ref])
  for(let i=0;i<(args.depth??1);i++){
    const next=new Set<string>()
    for(const e of p.edges.values()) {
      if((!frontier.has(e.subject)&&!frontier.has(e.object)&&e!==record) || args.relations&&!args.relations.includes(e.predicate) || args.scopeRef && e.scopeRef!==args.scopeRef) continue
      items.set(e.recordId,e)
      next.add(e.subject)
      next.add(e.object)
    }
    frontier=next
  }
  const expand=(e:OntologyEdge)=>({...e,subjectNode:p.nodes.get(e.subject)!,objectNode:p.nodes.get(e.object)!})
  const result=page(p,'query',args,[...items.values()],edgeKey,budget,expand)
  return {...result,items:result.items.map(expand)}
}
function groupOf(edge:OntologyEdge,types:string[]) {
  if(edge.kind!=='System')return 'insights'
  if(types.includes('Message'))return 'messages'
  if(types.some(t=>t==='Memory'||t==='Experience'))return 'knowledge'
  if(types.some(t=>['Project','Case','Task','Artifact','Delegation'].includes(t)))return 'work'
  if(types.some(t=>['Device','Tool','Engine','Skill','Capability'].includes(t)))return 'resources'
  return 'people'
}
function priority(edge: OntologyEdge) {
  if (edge.kind !== 'System') return 0
  if (['attached', 'in_conversation', 'based_on', 'has_membership'].includes(edge.predicate)) return 3
  return ['owned_by','participates_in','member_of','works_on','hosted_on','remembers','learned','sent'].includes(edge.predicate) ? 1 : 2
}
export function graph(p:Snapshot,args:z.infer<typeof schemas.graph>) {
  const hits=new Set([...p.nodes.values()].filter(n=>(!args.type || args.type===n.type)&&(!args.query || match(n,args.query))).map(n=>n.ref))
  const matching=[...p.edges.values()].filter(e=>(!args.state||e.status===args.state) && (!args.scopeRef||args.scopeRef===e.scopeRef) &&
      (!args.ref||args.ref===e.subject||args.ref===e.object||args.ref===e.recordId) && (hits.has(e.subject)||hits.has(e.object)||
      (args.type===e.kind||!args.type)&&(!args.query||normalized(e.summary).includes(normalized(args.query)))))
  const groups:Record<string,number>={}
  const selected:OntologyEdge[]=[]
  const rank=new Map<OntologyEdge,number>()
  for(const edge of matching.sort((a,b)=>priority(a)-priority(b)||b.asOf-a.asOf)){
    const types=[p.nodes.get(edge.subject)!.type,p.nodes.get(edge.object)!.type]
    if(args.hideMessages&&types.includes('Message')&&!personal(edge))continue
    const group=groupOf(edge,types)
    rank.set(edge,groups[group]??0)
    groups[group]=(groups[group]??0)+1
    if(!args.group||args.group===group)selected.push(edge)
  }
  if(!args.group)selected.sort((a,b)=>rank.get(a)!-rank.get(b)!)
  const result=page(p,'graph',args,selected,edgeKey)
  const endpoint=(e:OntologyEdge)=>args.hideMessages&&p.nodes.get(e.object)?.type==='Message'?e.recordId:e.object
  const nodeIds=(edges:OntologyEdge[])=>new Set([p.rootRef,...edges.flatMap(e=>[e.subject,endpoint(e)])])
  const nodes=[...nodeIds(result.items)].map(ref=>p.nodes.get(ref)??relationNode(p.edges.get(ref)!))
  const edges=result.items.map(e=>endpoint(e)===e.object?e:{...e,object:e.recordId})
  return {rootRef:p.rootRef,nodes,edges,groups,totalEdges:result.total,totalNodes:nodeIds(selected).size,partial:result.partial,nextCursor:result.nextCursor}
}
export function explain(p:Snapshot,args:z.infer<typeof schemas.explain>) {
  const record=p.edges.get(args.recordId)
  if(!record) throw Error('not_found')
  if(args.version && args.version!==record.version) throw Error('conflict')
  const subject=p.nodes.get(record.subject)!
  const object=p.nodes.get(record.object)!
  const evidence=(p.evidence.get(record.recordId) ?? [{ref:object.ref,role:'support'}]).map(row=>({...p.nodes.get(row.ref)!,role:row.role}))
  const uncertainty=record.status==='disputed'?'存在反证，需要复核':record.origin==='declared'?'来自公开声明，未经独立核实':record.status==='stale'?'原依据已变化':undefined
  return {record,subject,object,evidence,uncertainty}
}
