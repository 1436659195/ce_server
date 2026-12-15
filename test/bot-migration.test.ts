import { expect,test } from 'bun:test'
import { join } from 'node:path'
import { mkdirSync,mkdtempSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { ChatHub } from '../src/cli/chat'
import { Hub } from '../src/relay/hub'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { generateKeyPair } from '../src/shared/crypto'

test('two CE hosts move a bot without its execution grants and resume a committed transfer',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'ce-move-'))
  const relay=new Hub(join(dir,'relay.json'),100,null,join(dir,'groups.json'))
  const botId='movebot',owner='owner'
  const keysByHost=new Map<string,ReturnType<typeof generateKeyPair>>()
  function socket(receive?:(e:any)=>void) {
    const events:any[]=[]
    return {
      send(text:string) {
        const frame=JSON.parse(text)
        if(frame.type===9) {
          const e=JSON.parse(Buffer.from(frame.payload,'base64').toString())
          events.push(e)
          receive?.(e)
        }
      },
      post(e:object) { relay.onMessage(this,JSON.stringify({type:9,payload:Buffer.from(JSON.stringify(e)).toString('base64')})) },
      async call(op:string,payload:object,groupId?:string) {
        const reqId=crypto.randomUUID()
        this.post({op,payload,groupId,reqId})
        for(let n=0;n<100;n++) {
          const response=events.find(e=>e.op==='group-result'&&e.payload.reqId===reqId)
          if(response)return response.payload
          await Bun.sleep(5)
        }
        throw Error('missing '+op)
      },
    }
  }
  async function host(cid:string) {
    const cwd=join(dir,cid),statePath=join(cwd,'chat.json')
    mkdirSync(cwd,{recursive:true})
    const keys=keysByHost.get(cid) ?? generateKeyPair()
    keysByHost.set(cid,keys)
    const agent={cwd,joinedAt:Date.now(),platform:'codex',groups:{},bot:{id:botId,sourceSessionId:'keep-private',computers:[{token:'local-only'}],policy:{ownerPhoneId:owner,permissions:botPermissionPreset('developer'),revision:2}}}
    if(cid==='A')writeFileSync(statePath,JSON.stringify({v:1,agents:{小李:agent},keys:{},hires:{}}))
    const ce=socket(e=>chat.onEnvelope(e)),phone=socket()
    const {sid,token}=relay.register(cid,ce)
    expect(relay.joinPhone(sid,token,phone,owner)).toBe(true)
    const chat=new ChatHub({cid,rootDir:cwd,statePath,pubKey:keys.publicKey,privKey:keys.privateKey,sendEnvelope:e=>ce.post(e)})
    const store=new BotRuntimeStore(join(cwd,'runtime.sqlite'))
    const runtime=new BotRuntimeService({store,rootDir:cwd,getBot:id=>chat.runtimeBot(id),sendReply:async()=>{throw Error()},checkAccess:async()=>{throw Error()},openTools:()=>{throw Error()}})
    await chat.attachBotRuntime(runtime)
    const call=async(req:any,actor=owner):Promise<any>=>{
      const result=await chat.botMigrate(req,actor)
      if(!result.ok)throw Error(result.error)
      return result.data
    }
    return {ce,phone,chat,store,call,pubKey:Buffer.from(keys.publicKey).toString('base64'),
      async close(){await chat.close();await runtime.close();store.close()}}
  }
  const a=await host('A')
  let b=await host('B')
  try {
    const room=(await a.phone.call('group-create',{meta:{name:'项目',protocol:2},ownerName:'主人'})).data.groupId
    const inviteCode=(await a.phone.call('group-invite',{},room)).data.code
    const {snapshot}= (await a.ce.call('group-join',{inviteCode,member:{name:'小李',botId,ownerPhoneId:owner,protocol:2,pubKey:a.pubKey}})).data
    const memberId=snapshot.members[1].memberId
    a.chat.messenger.importBinding(botId,room,{memberId,groupName:'项目',meta:snapshot.meta,members:snapshot.members,active:true})
    a.chat.messenger.setKey(room,new Uint8Array(32).fill(1),snapshot.meta.keyEpoch)
    a.store.saveSettings({...a.store.settings(botId),profile:'产品经理',revision:1})
    a.store.saveMemory({id:'memory',botId,channel:room,senderId:owner,prompt:'周五汇报',tier:'long',status:'active',source:{inboxId:'1',quote:'周五汇报',context:'',sentAt:1},triggers:{count:1},createdAt:1,updatedAt:1})
    a.store.saveExperience({id:'exp',botId,state:'active',object:'任务',goal:'汇报',approach:'整理',detail:'总结',checks:[],verified:true,sourceTaskId:'t',sourceCaseId:'c',uses:0,platform:'codex',toolFingerprint:'f',createdAt:1,updatedAt:1})
    const send={action:'export',botId,migrationId:'id-1',targetCid:'B'}
    const context={bot:a.chat.runtimeBot(botId),owner:true,im:a.chat.messenger}
    const anchors=a.store.ontology.anchors(context,{memoryIds:['memory'],experienceIds:['exp']})
    const memory=anchors.find(n=>n.type==='Memory')!,lesson=anchors.find(n=>n.type==='Experience')!
    const cognition=a.store.ontology.tool(context,'ontology_upsert',{kind:'Link',subject:lesson.ref,object:anchors.find(n=>n.type==='Capability')!.ref,
      scopeRef:memory.scopeRef,predicate:'relevant_to',summary:'用这次经验复查',evidence:[{ref:memory.ref,version:memory.version,role:'support'}],requestId:'x',expectedVersion:0}) as {recordId:string}
    await expect(a.call(send,'other')).rejects.toThrow()
    const pending=a.store.receive({botId,groupId:room,seq:1,senderId:owner,memberId:snapshot.members[0].memberId,text:'待处理',createdAt:1})
    await expect(a.call(send)).rejects.toThrow()
    a.store.markInput(pending.id,'routed')
    a.chat.messenger.store.restoreHistory(botId,room,[{message:{ref:'old',roomId:room,seq:1,timestamp:1,authorAccountId:owner,text:'历史消息'},reason:'human_read'}])
    const cancelledExport=await a.call(send)
    const cancelStage=await b.call({action:'stage',...cancelledExport})
    const cancel={action:'cancel',botId,migrationId:send.migrationId}
    await expect(b.call(cancel)).rejects.toThrow()
    await b.call({...cancel,...await a.call(cancel)})
    await expect(a.call({...cancelStage,action:'commit'})).rejects.toThrow()
    const migrationId='id-2'
    const {bundle}=await a.call({...send,migrationId})
    expect(JSON.stringify(bundle)).not.toContain('local-only')
    expect(JSON.stringify(bundle)).not.toContain('keep-private')
    const {staged}=await b.call({action:'stage',bundle})
    expect(b.chat.messenger.store.account(botId)).toBeUndefined()
    await expect(b.call({action:'stage',bundle:{...bundle,migrationId:'other'}})).rejects.toThrow()
    const commit={action:'commit',botId,migrationId}
    await expect(a.call(commit)).rejects.toThrow()
    await expect(a.call({...commit,staged:{...staged,ontologyProtocol:undefined}})).rejects.toThrow('本体迁移')
    await expect(b.call({action:'activate',receipt:{...bundle,token:'wrong'}})).rejects.toThrow()
    const {receipt}=await a.call({...commit,staged})
    expect((await a.call(commit)).receipt).toEqual(receipt)
    expect(a.chat.messenger.store.account(botId)?.disabled).toBe(true)
    expect((await a.ce.call('group-sync',{memberId,afterSeq:0},room)).ok).toBe(false)
    await b.close()
    b=await host('B')
    expect(await b.call({action:'activate',receipt})).toEqual({name:'小李',botId})
    expect(await b.call({action:'activate',receipt})).toEqual({name:'小李',botId})
    expect(b.store.settings(botId)).toMatchObject({profile:'产品经理',mode:'disabled'})
    expect(b.store.memories(botId)[0]?.prompt).toBe('周五汇报')
    expect(b.chat.messenger.store.visibleMessage(botId,'old')?.text).toBe('历史消息')
    expect(b.chat.messenger.store.readState(botId,room).readRefs).toContain('old')
    expect(b.store.experiences(botId)[0]?.detail).toBe('总结')
    const moved=b.store.ontology.tool({bot:b.chat.runtimeBot(botId),owner:true,im:b.chat.messenger},'ontology_explain',{recordId:cognition.recordId})
    expect(moved).toMatchObject({record:{summary:'用这次经验复查'}})
    expect(b.chat.messenger.store.setting<boolean>('executor-detached:'+botId)).toBe(true)
    expect(b.chat.runtimeBot(botId).computers).toBeUndefined()
    const after=await b.ce.call('group-sync',{memberId,afterSeq:0},room)
    expect(after.ok).toBe(true)
    expect(after.data.members.find((m:any)=>m.botId===botId)).toMatchObject({machineId:'B',memberId,pubKey:b.pubKey})
  } finally {
    await a.close()
    await b.close()
    relay.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
