import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import type { OntologyNode } from '../src/cli/bot-runtime/ontology'

const cleanup:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const fn of cleanup.splice(0)) await fn()})
async function until(predicate:()=>boolean){
  const end=Date.now()+3500
  while(!predicate() && Date.now()<end)await Bun.sleep(10)
  expect(predicate()).toBe(true)
}
function setup() {
  const dir=mkdtempSync(join(tmpdir(),'mori-review-'))
  const old=process.env.CE_ONTOLOGY_MODE
  process.env.CE_ONTOLOGY_MODE='managed'
  const file=join(dir,'data.sqlite')
  let store=new BotRuntimeStore(file)
  const bot={ botId:'b', name:'小花', ownerPhoneId:'owner', groupId:'dm', platform:'codex', directory:dir, sourceCwd:dir, policyRevision:1, commandSandbox:false, permissions:botPermissionPreset('readonly') }
  store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1})
  const input=(seq:number,id='b')=>{
    const row=store.receive({botId:id,groupId:'dm',seq,senderId:'owner',memberId:'o',text:'历史方案'+seq,createdAt:seq})
    store.markInput(row.id,'routed')
    return row
  }
  const first=input(1)
  const ctx={bot,owner:true}
  const knowledge=store.ontology.anchors(ctx,{messageIds:[first.id]})
  const who=knowledge.find(n=>n.type==='DigitalPerson')!
  const msg=knowledge.find(n=>n.type==='Message')!
  const candidate={requestId:'review-first',kind:'Event',predicate:'participated_in',subject:who.ref,object:msg.ref,summary:'确认范围',scopeRef:msg.scopeRef,expectedVersion:0,
    evidence:[{ref:msg.ref,version:msg.version,role:'support'}]}
  let fail=false,hold=false,release=()=>{}
  const calls:OntologyNode[][]=[]
  const service=()=>new BotRuntimeService({
    rootDir:dir,store,getBot:()=>bot,tickMs:60000,
    openTools:()=>{throw Error('unexpected execution')},checkAccess:async()=>{throw Error('unexpected file')},
    sendReply:async()=>{throw Error('unexpected send')},
    createClient(role,opts){
      expect(role).toBe('memory')
      return {
        async initialize(){},async startThread(options){
          expect(options.ephemeral).toBe(true)
          expect(options.tools.map(t=>t.name)).toEqual(['history_review'])
          return 'thread'
        },
        async resumeThread(){throw Error('unexpected reuse')},
        async startTurn(threadId,text){
          const turnId='turn'
          calls.push(JSON.parse(text).knowledge)
          if(fail)throw Error('private model error')
          const call=(tool:string,args:Record<string,unknown>)=>opts.onToolCall({tool,arguments:args,callId:'call',threadId,turnId})
          await expect(call('run_command',{})).rejects.toThrow()
          await call('history_review',{knowledgeCandidates:[candidate]})
          return {threadId,turnId,done:(async()=>{
            if(hold)await new Promise<void>(resolve=>{release=resolve})
            return {id:turnId,status:'completed' as const}
          })()}
        },
        async steer(){throw Error('no')},async interrupt(){},async close(){},
      }
    },
  })
  let runtime=service()
  cleanup.push(async()=>{
    release()
    await runtime.close()
    store.close()
    rmSync(dir,{recursive:true,force:true})
    if(old===undefined)delete process.env.CE_ONTOLOGY_MODE
    else process.env.CE_ONTOLOGY_MODE=old
  })
  return {input,first,candidate,calls,ctx,get store(){return store},get runtime(){return runtime},
    async restart(){await runtime.close();store.close();store=new BotRuntimeStore(file);runtime=service()},
    control:(op:string,actor='owner')=>runtime.ontologyControl('b',actor,'history',{op}) as {state:string;saved:number;processed:number;total:number;error?:string},
    hold(){hold=true},release(){hold=false;release()},fail(value:boolean){fail=value} }
}
test('history review is owner-only, managed-only and checkpoints verified receipts per bot',async()=>{
  const f=setup()
  f.input(88,'another')
  expect(f.control('status')).toMatchObject({state:'idle'})
  expect(()=>f.control('start','stranger')).toThrow()
  expect(()=>f.control('bad')).toThrow()
  for(const mode of ['read','shadow','off']){
    process.env.CE_ONTOLOGY_MODE=mode
    expect(()=>f.control('start')).toThrow()
  }
  process.env.CE_ONTOLOGY_MODE='managed'
  expect(f.control('start')).toMatchObject({state:'running',total:1})
  expect(f.control('start')).toMatchObject({state:'running',total:1})
  await until(()=>f.control('status').state==='done')
  expect(f.control('status')).toMatchObject({saved:1,processed:1})
  expect(JSON.stringify(f.calls)).not.toContain('历史方案88')
  await f.restart()
  expect(f.control('start')).toMatchObject({state:'done',saved:1})
  expect(f.calls).toHaveLength(1)
})
test('stop rejects late proposals, then failure and restart retry the same records',async()=>{
  const f=setup()
  f.hold()
  f.control('start')
  await until(()=>f.calls.length===1)
  expect(f.control('stop')).toMatchObject({state:'paused',processed:0})
  f.release()
  await Bun.sleep(25)
  await f.restart()
  f.fail(true)
  f.control('start')
  await until(()=>f.control('status').state==='failed')
  expect(f.control('status').error).not.toContain('private model error')
  expect(f.control('status').processed).toBe(0)
  f.fail(false)
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.control('status').saved).toBe(1)
})
test('forgotten relationships stay suppressed, stale references never count as saved', async()=>{
  const f=setup()
  const record=f.store.ontology.tool(f.ctx,'ontology_upsert',f.candidate) as {recordId:string}
  f.store.ontology.owner(f.ctx,'remove',{recordId:record.recordId,expectedVersion:1,requestId:'forget-me',reason:'owner_forget'})
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.control('status')).toMatchObject({saved:0,skipped:1})
  expect(()=>f.store.ontology.tool(f.ctx,'ontology_upsert',{...f.candidate,requestId:'retry'})).toThrow()
})
test('multi-batch review can resume after service shutdown without replaying a batch',async()=>{
  const f=setup()
  for(let i=2;i<=9;i++)f.input(i)
  f.control('start')
  await until(()=>f.control('status').processed===8)
  await f.restart()
  expect(f.control('status').state).toBe('paused')
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.control('status')).toMatchObject({saved:1,processed:9,total:9})
  expect(f.calls).toHaveLength(2)
})

test('a memory reviewed alone brings its original message and completed status exposes later sources',async()=>{
  const f=setup()
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.control('status')).toMatchObject({hasMore:false})
  f.store.saveMemory({id:'m1',botId:'b',channel:'dm',senderId:'owner',tier:'long',status:'active',prompt:'私有偏好',
    source:{inboxId:f.first.id,quote:f.first.text,context:'',sentAt:f.first.createdAt},triggers:{count:0},createdAt:1,updatedAt:1})
  expect(f.control('status')).toMatchObject({hasMore:true})
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.calls.at(-1)?.map(n=>n.type)).toContain('Memory')
  expect(f.calls.at(-1)?.map(n=>n.type)).toContain('Message')
  expect(f.control('status')).toMatchObject({saved:0,hasMore:false})
})

test('historical source window is bounded, scoped to one bot and does not replace unrelated controls',async()=>{
  const f=setup()
  for(let i=2;i<=100;i++) f.input(i)
  f.store.control('b','existing',()=>({ok:true}))
  f.store.control('third','unrelated',()=>({ok:true}))
  const page=f.store.historyReviewSources('b')
  expect(page).toHaveLength(96)
  f.store.saveHistoryReview('b',{owner:'owner',processed:96,saved:0,sources:page,state:'done',skipped:0},page)
  expect(f.control('status')).toMatchObject({hasMore:true})
  expect(f.store.historyReviewSources('b')).toHaveLength(4)
  expect(f.store.hasControl('b','existing')).toBe(true)
  f.store.purgeBot('b')
  expect(f.store.historyReview('b')).toBeUndefined()
  expect(f.store.hasControl('third','unrelated')).toBe(true)
})

test('an experience includes the source task and its direct message',async()=>{
  const f=setup()
  const input=f.store.receive({botId:'b',groupId:'dm',seq:2,senderId:'owner',memberId:'o',text:'复核',createdAt:2})
  const task=f.store.acceptWork({inputId:input.id,newCase:{title:'复核',object:'材料',goal:'复核'},goal:'复核',acceptance:[],
    mandate:{ownerPhoneId:'owner',policyRevision:1,directory:f.ctx.bot.directory,allowedOps:['read'],exclusions:[],mode:'execute'},replyText:'收到'})
  f.store.updateTask(task.id,{state:'completed'})
  f.store.saveExperience({botId:'b',id:'e1',state:'active',object:'经验',scope:{project:'Mori'},goal:'g',approach:'a',detail:'d',checks:[],verified:true,sourceTaskId:task.id,sourceCaseId:task.caseId,uses:0,platform:'codex',toolFingerprint:'f',createdAt:2,updatedAt:2})
  f.control('start')
  await until(()=>f.control('status').state==='done')
  expect(f.calls[0]?.map(n=>n.type)).toContain('Task')
  expect(f.calls[0]?.map(n=>n.type)).toContain('Experience')
})
