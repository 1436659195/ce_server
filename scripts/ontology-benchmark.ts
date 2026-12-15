import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { cpus,tmpdir } from 'node:os'
import { strict as assert } from 'node:assert'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { ontologyRef,digest,type OntologyContext } from '../src/cli/bot-runtime/ontology-projection'

const rounds=Number(process.argv[2] ?? 500)
const warmup=Number(process.argv[3] ?? 50)
assert(Number.isSafeInteger(rounds)&&rounds>0&&Number.isSafeInteger(warmup)&&warmup>=0)
const botId='benchmark'
function benchmark(count:number) {
  const root=mkdtempSync(join(tmpdir(),'mori-benchmark-'))
  const path=join(root,'runtime.sqlite')
  let store=new BotRuntimeStore(path)
  const im=new MessengerEngine({cid:'pc',directory:root,privateKey:new Uint8Array(32),publicKey:new Uint8Array(32),sendEnvelope(){}})
  try {
    im.createAccount({id:botId,name:'实测数字人',ownerId:'owner',deviceId:'pc'})
    im.importBinding(botId,'dm',{memberId:botId,groupName:'项目私聊',active:true})
    const ctx:OntologyContext={owner:true,im,groupId:'dm',bot:{name:'实测数字人',botId,ownerPhoneId:'owner',platform:'codex',sourceCwd:root,directory:root,groupId:'dm',
      permissions:botPermissionPreset('readonly'),policyRevision:1,commandSandbox:false}}
    const inputs:string[]=[]
    const exp=(i:number)=>ontologyRef(botId,'Experience','e'+i)
    const scope=ontologyRef(botId,'Conversation','dm')
    store.transaction(()=>{
      for(let i=0;i<count;i++)store.saveExperience({botId,id:'e'+i,state:'active',object:'构建经验'+i,goal:'快速恢复',approach:'复核',detail:'过程',checks:[],verified:true,sourceTaskId:'legacy',sourceCaseId:'legacy',uses:0,platform:'codex',toolFingerprint:'f',version:1,createdAt:i,updatedAt:i})
      for(let i=1;i<=Math.min(count*2,100);i++){
        const text='核对构建结果'+i
        im.store.putMessage({ref:'m'+i,roomId:'dm',authorAccountId:'owner',seq:i,timestamp:i,text},{accountIds:[botId]})
        inputs.push(store.receive({botId,groupId:'dm',memberId:'owner',senderId:'owner',sourceMessageRef:'m'+i,seq:i,createdAt:i,text}).id)
      }
    })
    const caps=store.ontology.anchors(ctx).filter(n=>n.type==='Capability')
    assert.equal(caps.length,10)
    const data:Parameters<typeof store.ontology.import>[1]={protocol:1,records:[],proofs:[],receipts:[],anchors:[],private:[],purges:[],suppressed:[]}
    for(let i=0;i<count;i++)for(const c of caps){
      const id='link-'+data.records.length, key=digest(['Link',exp(i),'relevant_to',c.ref,scope])
      data.records.push({bot_id:botId,id,version:1,key_hash:key,kind:'Link',subject:exp(i),predicate:'relevant_to',object_ref:c.ref,scope_ref:scope,
        summary:'构建经验'+i+'适用于'+c.label,state:'active',reason:null,updated_at:i})
      data.private.push({bot_id:botId,id})
      data.receipts.push({bot_id:botId,request_id:id,payload_hash:key,record_id:id,version:1})
      for(let j=1;j<=5;j++)data.proofs.push({bot_id:botId,record_id:id,version:1,source_ref:exp((i+j)%count),source_version:'1',role:'support'})
    }
    store.ontology.import(botId,data)
    store.close()
    store=new BotRuntimeStore(path)
    let seed=12345
    const random=()=>((seed=(seed*16807)%2147483647)%count)
    const actions={
      graph:()=>store.ontology.owner(ctx,'graph',{limit:100}),
      query:()=>store.ontology.tool(ctx,'ontology_query',{ref:exp(random()),depth:1,limit:10}),
      anchors:()=>store.ontology.anchors(ctx,{messageIds:inputs.slice(-6),experienceIds:['e'+random()]}),
    }
    const run=(name:keyof typeof actions)=>{
      const start=performance.now()
      const v=actions[name]()
      const json=JSON.stringify(v)
      const ms=performance.now()-start
      assert(json.length>300)
      if(name==='graph')assert((v as {totalEdges:number}).totalEdges>=count*10)
      if(name==='query')assert((v as {total:number}).total>=10)
      if(name==='anchors')assert((v as unknown[]).length>=9)
      return ms
    }
    const cold=run('graph')
    console.log(JSON.stringify({records:data.records.length,proofs:data.proofs.length,coldGraphMs:+cold.toFixed(2)}))
    const names=['graph','query','anchors'] as const
    for(let i=0;i<warmup;i++)run(names[i%3])
    const samples={graph:[] as number[],query:[] as number[],anchors:[] as number[]}
    const usage=process.cpuUsage(),start=performance.now()
    for(let i=0;i<rounds;i++){
      for(const name of names)samples[name].push(run(name))
    }
    for(const name of names){
      const list=samples[name].sort((a,b)=>a-b)
      const at=(f:number)=>+list[Math.ceil(f*list.length)-1].toFixed(2)
      console.log(JSON.stringify({name,n:list.length,p50:at(.5),p95:at(.95),max:at(1)}))
    }
    const cpu=process.cpuUsage(usage)
    console.log(JSON.stringify({elapsedMs:Math.round(performance.now()-start),cpuMs:Math.round((cpu.user+cpu.system)/1000)}))
  } finally { im.close();store.close();rmSync(root,{recursive:true,force:true}) }
}
console.log(JSON.stringify({bun:Bun.version,cpu:cpus()[0]?.model,warmup,rounds}))
benchmark(10)
benchmark(1000)
