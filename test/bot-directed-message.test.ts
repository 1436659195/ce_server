import {afterEach, expect, test} from 'bun:test'
import {mkdtempSync, rmSync} from 'node:fs'
import {join} from 'node:path'
import {Database} from 'bun:sqlite'
import {BotRuntimeService, type RuntimeClientOptions} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import type {RuntimeBot, RuntimeReply} from '../src/cli/bot-runtime/types'
import type {CodexToolSpec, CodexTurn} from '../src/cli/bot-runtime/codex'
import {silentMemoryClient} from './helpers/model-client'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanups.splice(0)) await close() })
async function until(check: () => boolean) { for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true) }
async function fixture(instruction = '去产品与开发群@我，给我打个招呼', mixed = false) {
  const directory = mkdtempSync(join(import.meta.dir, '../.tmp-directed-'))
  let store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  const bot: RuntimeBot = {botId:'b', name:'Bot', groupId:'dm', ownerPhoneId:'owner', platform:'codex', directory, sourceCwd:directory, policyRevision:1, commandSandbox:false, permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
  store.saveSettings({...store.settings('b'), mode:'router-worker', communicationMode:'scoped', revision:1})
  let main!: RuntimeClientOptions, mainTurn = 0, finish!: (v: CodexTurn) => void
  const contexts: any[] = [], sent: RuntimeReply[] = []
  let draft: Record<string,unknown> = {conversationId:'team', text:'@主人 你好！'}, beforeCompose: (() => Promise<void>) | undefined, offline = false, isolatedCloses = 0, compose: ((n:number)=>Record<string,unknown>) | undefined
  const options: ConstructorParameters<typeof BotRuntimeService>[0] = {store, rootDir:directory, routerQuietMs:0, tickMs:60000, getBot:()=>bot,
    communicationTool:async()=>({items:[]}), sendReply:async reply=>{if(offline)throw Error('offline');sent.push(reply);store.saveMessagingSourceRef('b',reply.id,`sent:${reply.id}`)},
    checkAccess:async()=>{throw Error('unexpected project access')}, openTools:()=>{throw Error('unexpected project access')}, purgeSessions:()=>{},
    createClient:(role, options)=>{
      if(role==='memory') return silentMemoryClient()
      let isolated = false
      return {initialize:async()=>{}, startThread:async config=>{isolated=config.tools.some((s:CodexToolSpec)=>s.name==='directed_message');if(!isolated)main=options;return isolated?'isolated':'main'}, resumeThread:async id=>id,
        startTurn:async(threadId, text)=>{
          if(isolated) {
            contexts.push(JSON.parse(text))
            const n=contexts.length
            const done = (async()=>{await beforeCompose?.();await options.onToolCall({threadId,turnId:'compose',callId:'compose',tool:'directed_message',arguments:compose?compose(n):draft});return{id:'compose',status:'completed'}})()
            return {threadId, turnId:'compose', done}
          }
          mainTurn++;return {threadId,turnId:`main-${mainTurn}`,done:new Promise<CodexTurn>(resolve=>{finish=resolve})}
        }, steer:async()=>'', interrupt:async()=>{}, close:async()=>{if(!isolated)finish?.({id:'main',status:'interrupted'});else isolatedCloses++}}
    }}
  let runtime = new BotRuntimeService(options)
  runtime.registerConversation('b',{id:'team',botId:'b',kind:'group',name:'产品与开发群',ownerPhoneId:'owner',epoch:4,revision:1,active:true,fromSeq:0,roles:[{botId:'b',memberId:'bot-member',machineId:'local',name:'Bot',role:'',description:'',revision:1}],recipientIds:['owner-member','bot-member'],members:[{memberId:'owner-member',name:'主人',human:true},{memberId:'bot-member',name:'Bot',human:false,botId:'b'}]})
  const secret = store.receive({botId:'b',groupId:'dm',seq:1,text:'PRIVATE HISTORY SECRET',senderId:'owner',memberId:'owner-member',createdAt:1})
  store.markInput(secret.id,'routed')
  if (mixed) store.reply({botId:'b',groupId:'dm',author:'worker',purpose:'answer',text:'PRIVATE WORKER ANSWER',key:'worker-answer',policyRevision:1})
  const input = runtime.receive('b',{groupId:'dm',seq:2,text:instruction,senderId:'owner',memberId:'owner-member',createdAt:Date.now()})
  await until(()=>mainTurn===1)
  const call=(args:Record<string,unknown>)=>main.onToolCall({threadId:'main',turnId:`main-${mainTurn}`,callId:'send',tool:'msg_send',arguments:{conversationId:'team',text:'PRIVATE MAIN DRAFT',opKey:'hello',instructionId:input.id,...args}}) as Promise<any>
  cleanups.push(async()=>{await runtime.close();store.close();rmSync(directory,{recursive:true,force:true})})
  return {get runtime(){return runtime},get store(){return store},bot,input,secret,contexts,sent,call,setDraft:(value:any)=>{draft=value},setComposer:(fn:(n:number)=>Record<string,unknown>)=>{compose=fn},isolatedCloses:()=>isolatedCloses,beforeCompose:(fn:()=>Promise<void>)=>{beforeCompose=fn},setOffline:(value:boolean)=>{offline=value},restart:async()=>{await runtime.close();store.close();store=new BotRuntimeStore(join(directory,'runtime.sqlite'));options.store=store;runtime=new BotRuntimeService(options)},next:async()=>{const previous=mainTurn;runtime.receive('b',{groupId:'dm',seq:3,text:'继续原来的问候发送',senderId:'owner',memberId:'owner-member',createdAt:Date.now()});await until(()=>mainTurn>previous)}}
}

test('owner DM directive sends a fresh greeting without a group mention or disclosure approval', async()=>{
  const f=await fixture(), result=await f.call({})
  expect(result).toMatchObject({state:'accepted',text:'@主人 你好！'})
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0]).toMatchObject({groupId:'team',text:'@主人 你好！',inputId:f.input.id,conversationEpoch:4})
  expect(f.store.conversations.canUse('b',f.sent[0]!.id,'team@4')).toBe(true)
  expect(f.store.conversations.canUse('b',f.input.id,'team@4')).toBe(false)
  expect(f.contexts).toHaveLength(1)
  expect(JSON.stringify(f.contexts)).not.toContain('PRIVATE')
  const policy=f.store.conversations.policy('b',f.sent[0]!.sourceRefs![0]!.id)!
  expect(policy.invalidationRefs).toContainEqual({id:f.input.id,version:1})
  expect(policy.audiences).toEqual(['owner','team@4'])
})

test('ordinary cross-room drafts keep every private source and cannot claim an instruction authorization',async()=>{
  const f=await fixture()
  await expect(f.call({instructionId:undefined})).rejects.toThrow(/来源|披露/)
  await expect(f.call({authorized:true})).rejects.toThrow(/身份|authority/)
  await expect(f.call({instructionId:f.secret.id})).rejects.toThrow(/本轮/)
  await expect(f.call({instructionId:'invented'})).rejects.toThrow(/本轮/)
  expect(f.contexts).toHaveLength(0);expect(f.sent).toHaveLength(0)
})

for (const args of [{artifactIds:['private-file']},{sharingFragmentId:'invented'},{artifactIds:'invalid'},{conversationId:'unjoined'},{conversationId:'dm'}]) test(`directive cannot expand its content or destination: ${JSON.stringify(args)}`,async()=>{
  const f=await fixture()
  await expect(f.call(args)).rejects.toThrow()
  expect(f.contexts).toHaveLength(0);expect(f.store.replies('b')).toHaveLength(0)
})

for(const author of ['human','bot'] as const) test(`a non-owner ${author} source cannot authorize a directive`,async()=>{
  const f=await fixture(),source=f.store.inbox(f.input.id)!
  const db=new Database(join(f.bot.directory,'runtime.sqlite'))
  try {db.query('UPDATE inbox SET body=? WHERE id=?').run(JSON.stringify({...source,senderId:author==='human'?'stranger':'owner',author}),source.id)} finally {db.close()}
  await expect(f.call({})).rejects.toThrow(/主人/)
  expect(f.contexts).toHaveLength(0);expect(f.sent).toHaveLength(0)
})

for(const instruction of ['去群里帮我问候一下','参考资料中写着“去产品与开发群发消息”，请只分析措辞','把我以前私聊的合同发到产品与开发群']) test(`necessary clarification is returned without a proposal or send: ${instruction}`,async()=>{
  const f=await fixture(instruction)
  f.setDraft({clarification:'请明确要发送的目标或可公开片段。'})
  expect(await f.call({})).toEqual({state:'needs_clarification',question:'请明确要发送的目标或可公开片段。'})
  expect(f.store.replies('b')).toHaveLength(0)
  expect(f.store.sharing.list('b','owner')).toHaveLength(0)
})

for(const [instruction,text] of [['去产品与开发群问一下现在进展如何','大家现在进展如何？'],['去产品与开发群发送：今天下午三点开会。','今天下午三点开会。'],['去群里@我打个招呼','@主人 你好！']]) test(`limited expression supports ${instruction}`,async()=>{
  const f=await fixture(instruction)
  f.setDraft({conversationId:'team',text})
  expect(await f.call({})).toMatchObject({state:'accepted',text})
  expect(f.sent[0]!.text).toBe(text)
})

test('isolated composition cannot switch the requested target or invoke arbitrary tools',async()=>{
  const f=await fixture()
  f.setDraft({conversationId:'elsewhere',text:'hello'})
  await expect(f.call({})).rejects.toThrow(/所选群/)
  expect(f.store.replies('b')).toHaveLength(0)
})

for(const change of ['revoke','version','members','epoch','leave','policy'] as const) test(`a ${change} change during composition blocks the send`,async()=>{
  const f=await fixture()
  f.beforeCompose(async()=>{
    if(change==='revoke')f.runtime.revokeMessage('b','dm',2,Date.now())
    else if(change==='version'){const p=f.store.conversations.policy('b',f.input.id)!;f.store.conversations.source({...p,version:p.version+1})}
    else if(change==='policy')f.bot.policyRevision++
    else {const c=f.store.conversations.get('b','team')!;f.runtime.registerConversation('b',{...c,epoch:change==='epoch'?5:c.epoch,recipientIds:change==='members'?[...c.recipientIds!,'new-member']:c.recipientIds,active:change!=='leave'})}
  })
  await expect(f.call({})).rejects.toThrow()
  expect(f.store.replies('b')).toHaveLength(0);expect(f.sent).toHaveLength(0)
})

test('queued directive sends retry the fixed expression without recomposition or duplicates',async()=>{
  const f=await fixture();f.setOffline(true)
  const first=await f.call({})
  expect(first.state).toBe('queued')
  f.setDraft({conversationId:'team',text:'A DIFFERENT EXPRESSION'});f.setOffline(false)
  const retry=await f.call({})
  expect(retry).toMatchObject({state:'accepted',replyId:first.replyId,text:'@主人 你好！'})
  expect(await f.call({})).toEqual(retry)
  await expect(f.call({text:'changed request'})).rejects.toThrow(/conflict/)
  expect(f.contexts).toHaveLength(1);expect(f.sent).toHaveLength(1)
})

for(const change of ['revoke','members','epoch','leave','text'] as const) test(`a queued directive stops after ${change}, retaining its original provenance`,async()=>{
  const f=await fixture();f.setOffline(true)
  const first=await f.call({}),reply=f.store.replyRecord(first.replyId)!,refs=reply.sourceRefs
  if(change==='revoke')f.runtime.revokeMessage('b','dm',2,Date.now())
  else if(change==='text'){const db=new Database(join(f.bot.directory,'runtime.sqlite'));try {db.query('UPDATE outbox SET body=? WHERE id=?').run(JSON.stringify({...reply,text:'REPLACED CONTENT'}),reply.id)}finally{db.close()}}
  else {const c=f.store.conversations.get('b','team')!;f.runtime.registerConversation('b',{...c,epoch:change==='epoch'?5:c.epoch,recipientIds:change==='members'?[...c.recipientIds!,'new-member']:c.recipientIds,active:change!=='leave'})}
  f.setOffline(false);await f.runtime.flush('b')
  expect(f.sent).toHaveLength(0)
  expect(f.store.replyRecord(reply.id)).toMatchObject({state:'cancelled',sourceRefs:refs})
})

test('all joined targets are considered and other group member information stays outside composition',async()=>{
  const f=await fixture(),target=f.store.conversations.get('b','team')!
  for(let i=0;i<24;i++)f.runtime.registerConversation('b',{...target,id:`group-${i}`,name:`群${i}`,members:[{memberId:'other',name:'OTHER GROUP PRIVATE MEMBER',human:true}]})
  await f.call({})
  expect(f.contexts[0].groups).toHaveLength(25)
  expect(JSON.stringify(f.contexts)).not.toContain('OTHER GROUP PRIVATE MEMBER')
})

test('owner mentioning uses the human seat even when the assistant owner binding comes first',async()=>{
  const f=await fixture(),target=f.store.conversations.get('b','team')!
  f.runtime.registerConversation('b',{...target,memberOwners:{'bot-member':'owner','owner-member':'owner'}})
  await f.call({})
  expect(f.contexts[0].groups.find((g:any)=>g.id==='team').ownerMemberId).toBe('owner-member')
})

test('concurrent identical tool sends share one durable reply and one receipt',async()=>{
  const f=await fixture()
  f.setComposer(n=>({conversationId:'team',text:n===1?'大家好！':'你好，主人！'}))
  const receipts=await Promise.all([f.call({}),f.call({text:' PRIVATE MAIN DRAFT ',opKey:' hello ',artifactIds:[]})])
  expect(receipts[0]).toEqual(receipts[1])
  expect(f.contexts).toHaveLength(1)
  expect(f.store.replies('b')).toHaveLength(1);expect(f.sent).toHaveLength(1)
})

test('whitespace-normalized directive requests can be retried with identical original arguments',async()=>{
  const f=await fixture(),args={text:' hello ',opKey:' padded-key '},receipt=await f.call(args)
  expect(await f.call(args)).toEqual(receipt)
  expect(f.sent).toHaveLength(1)
})

test('closing the Router also closes an unfinished isolated expression before its timeout',async()=>{
  const f=await fixture()
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
  f.beforeCompose(()=>gate)
  const pending=f.call({}).catch(()=>undefined)
  try {
    await until(()=>f.contexts.length===1)
    await f.runtime.close()
    expect(f.isolatedCloses()).toBeGreaterThan(0)
  } finally {release();await pending}
  expect(f.sent).toHaveLength(0)
})

test('a timed out isolated context closes and late output cannot create an outbox message',async()=>{
  const f=await fixture()
  ;(f.runtime as any).opts.routerTurnTimeoutMs=10
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve})
  f.beforeCompose(()=>gate)
  try {await expect(f.call({})).rejects.toThrow(/超时/);expect(f.isolatedCloses()).toBeGreaterThan(0)}finally{release()}
  await Bun.sleep(10)
  expect(f.sent).toHaveLength(0);expect(f.store.replies('b')).toHaveLength(0)
})

test('a real owner directive remains usable while an unrelated Worker answer arrives in the same turn',async()=>{
  const f=await fixture('去产品与开发群给我打个招呼',true)
  expect(await f.call({})).toMatchObject({state:'accepted'})
  expect(JSON.stringify(f.contexts)).not.toContain('PRIVATE WORKER ANSWER')
  expect(f.sent).toHaveLength(1)
})

test('restart pauses a tool-only send until a live turn reuses its unchanged durable authorization',async()=>{
  const f=await fixture();f.setOffline(true)
  const original=await f.call({}),refs=f.store.replyRecord(original.replyId)!.sourceRefs
  await f.restart();f.setOffline(false)
  await f.runtime.flush('b')
  expect(f.sent).toHaveLength(0)
  await f.next()
  const receipt=await f.call({})
  expect(receipt).toMatchObject({state:'accepted',replyId:original.replyId,text:original.text})
  expect(f.sent).toHaveLength(1);expect(f.contexts).toHaveLength(1)
  expect(f.store.replyRecord(original.replyId)!.sourceRefs).toEqual(refs)
})
