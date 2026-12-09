import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ChatHub} from '../src/cli/chat'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {botPermissionPreset} from '../src/cli/bot-permissions'
import {generateKeyPair} from '../src/shared/crypto'
import type {GroupStoredMsg} from '../src/shared/group'

test('an accepted legacy reply finishes Runtime delivery despite a polluted numeric source and retries never post twice',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'runtime-sequence-recovery-')),keys=generateKeyPair(),key=new Uint8Array(32).fill(7),roomId='legacy-room',botId='bot',memberId='member',seq=38
 const members=[{memberId:'human',phoneId:'owner',name:'Owner',human:true,joinedAt:1,lastSeenAt:1,readUpTo:0},{memberId,botId,ownerPhoneId:'owner',machineId:'machine',name:'Bot',human:false,joinedAt:1,lastSeenAt:1,readUpTo:0}]
 const meta={name:'Private chat',createdBy:'owner',createdAt:1},statePath=join(directory,'chat.json'),posted:GroupStoredMsg[]=[]
 writeFileSync(statePath,JSON.stringify({v:1,keys:{[roomId]:Buffer.from(key).toString('base64')},agents:{Bot:{platform:'codex',cwd:directory,joinedAt:1,bot:{id:botId,sourceSessionId:'source',dmGroupId:roomId,policy:{permissions:botPermissionPreset('readonly'),ownerPhoneId:'owner',revision:1}},groups:{[roomId]:{memberId,groupName:meta.name,lastReadSeq:0,botHistorySeq:0,meta,botMembers:members}}}},hires:{}}))
 let chat:ChatHub
 const previousRelays=process.env.CE_MESSAGING_RELAY_URLS;process.env.CE_MESSAGING_RELAY_URLS=''
 try{chat=new ChatHub({cid:'machine',privKey:keys.privateKey,pubKey:keys.publicKey,statePath,rootDir:directory,syncIntervalMs:60000,procLister:()=>[],sendEnvelope:envelope=>queueMicrotask(()=>{
  let data:unknown
  if(envelope.op==='group-sync')data={messengerApiVersion:1,meta,members,msgs:posted,seq:posted.length?seq:0}
  else if(envelope.op==='group-storage-capabilities')data={stored:true}
  else if(envelope.op==='group-post'){
   const payload=envelope.payload as {ct:string;opKey:string}
   const message:GroupStoredMsg={seq,ts:Date.now(),from:{memberId,name:'Bot',botId},ct:payload.ct,opKey:payload.opKey}
   posted.push(message);chat.onEnvelope({op:'group-msg',groupId:roomId,payload:message});data={seq}
  }else throw new Error(`unexpected operation ${envelope.op}`)
  chat.onEnvelope({op:'group-result',payload:{reqId:envelope.reqId!,ok:true,data}})
 })})}finally{if(previousRelays===undefined)delete process.env.CE_MESSAGING_RELAY_URLS;else process.env.CE_MESSAGING_RELAY_URLS=previousRelays}
 const store=new BotRuntimeStore(join(directory,'runtime.sqlite'))
 store.saveSettings({...store.settings(botId),mode:'router-worker',revision:1})
 const runtime=new BotRuntimeService({store,rootDir:directory,tickMs:60000,getBot:id=>chat.runtimeBot(id),sendReply:reply=>chat.sendRuntimeReply(reply),checkAccess:async()=>{throw new Error('unexpected project access')},openTools:()=>{throw new Error('unexpected tool')},createClient:()=>{throw new Error('unexpected model')},purgeSessions:()=>{}})
 try{
  const old=store.reply({botId,groupId:roomId,author:'router',purpose:'chat',text:'previously migrated legacy reply',key:'old',policyRevision:1});store.markReplySent(old.id)
  const oldRef=`msg_${createHash('sha256').update(JSON.stringify([roomId,memberId,`runtime_${old.id}`])).digest('hex')}`
  chat.messenger.store.putMessage({ref:oldRef,roomId,timestamp:1,authorAccountId:botId,text:old.text,opKey:`runtime_${old.id}`,legacy:true},{accountIds:[botId]})
  expect(store.runtimeSequenceForMessage(botId,roomId,oldRef,37)).toBe(seq)
  store.saveMessagingSourceRef(botId,`${roomId}:${seq}`,oldRef)
  await chat.attachBotRuntime(runtime)
  const reply=store.reply({botId,groupId:roomId,author:'router',purpose:'chat',text:'new durable legacy reply',key:'new',policyRevision:1})
  await chat.sendRuntimeReply(reply)
  expect(posted).toHaveLength(1)
  const receipt=chat.messenger.store.outbox(botId).find(item=>item.opKey===`runtime_${reply.id}`)!
  expect(receipt.state).toBe('accepted')
  expect(store.replyRecord(reply.id)?.state).toBe('pending')
  expect(store.messagingSourceRef(botId,reply.id)).toBe(receipt.message.ref)
  expect(store.messagingSourceRef(botId,`runtime_${reply.id}`)).toBe(receipt.message.ref)
  expect(store.messagingSourceRef(botId,`${roomId}:${seq}`)).toBe(oldRef)
  expect(chat.messenger.store.resolveAlias({sourceSystem:'relay',accountId:botId,roomId,legacyId:`${roomId}:${seq}`})).toBe(receipt.message.ref)
  await runtime.flush(botId)
  expect(store.replyRecord(reply.id)?.state).toBe('sent')
  expect(posted).toHaveLength(1)
  expect(chat.messenger.store.visibleMessage(botId,oldRef)?.ref).toBe(oldRef)
  expect(()=>store.saveMessagingSourceRef(botId,reply.id,oldRef)).toThrow('messaging_source_conflict')
 }finally{await runtime.close();await chat.close();store.close();rmSync(directory,{recursive:true,force:true})}
},5000)
