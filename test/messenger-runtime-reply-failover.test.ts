import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ChatHub} from '../src/cli/chat'
import {Hub} from '../src/relay/hub'
import {createRelayServer} from '../src/relay/server'
import {MessagingControl} from '../src/relay/messaging/control'
import {LocalSqliteControlStore} from '../src/relay/messaging/control-store'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {botPermissionPreset} from '../src/cli/bot-permissions'
import {issueDeviceAuthorization} from '../src/shared/messaging-event'
import type {GroupEnvelope,GroupMeta} from '../src/shared/group'
import type {SendReceipt} from '../src/shared/messaging'
const b64=(value:Uint8Array)=>Buffer.from(value).toString('base64')
async function fixture(){
 const directory=mkdtempSync(join(tmpdir(),'runtime-reply-failover-')),db=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(db),relay=new Hub(join(directory,'relay.json'),100,null,join(directory,'groups.json'),control),server=createRelayServer(relay),keys=nacl.box.keyPair(),root=nacl.sign.keyPair(),key=new Uint8Array(32).fill(7),roomId='signed-room',botId='bot',outgoing:GroupEnvelope[]=[]
 await new Promise<void>(resolve=>server.server.listen(0,'127.0.0.1',resolve))
 const statePath=join(directory,'chat.json'),meta:GroupMeta={name:'私聊·Bot',createdBy:'owner',createdAt:1,protocol:2,membershipEpoch:1,keyEpoch:1},members=[{memberId:'human',phoneId:'owner',name:'Owner',human:true,joinedAt:1,lastSeenAt:1,readUpTo:0},{memberId:'member',botId,ownerPhoneId:'owner',machineId:'machine',name:'Bot',human:false,joinedAt:1,lastSeenAt:1,readUpTo:0}]
 writeFileSync(statePath,JSON.stringify({v:1,keys:{[roomId]:b64(key)},keyEpochs:{[roomId]:1},agents:{Bot:{platform:'codex',cwd:directory,joinedAt:1,bot:{id:botId,sourceSessionId:'source',dmGroupId:roomId,policy:{permissions:botPermissionPreset('readonly'),ownerPhoneId:'owner',revision:1}},groups:{[roomId]:{memberId:'member',groupName:meta.name,lastReadSeq:0,botHistorySeq:7,meta,botMembers:members}}}},hires:{}}))
 const previous=process.env.CE_MESSAGING_RELAY_URLS;process.env.CE_MESSAGING_RELAY_URLS=`ws://127.0.0.1:${(server.server.address() as {port:number}).port}`
 const chat=new ChatHub({cid:'machine',privKey:keys.secretKey,pubKey:keys.publicKey,statePath,rootDir:directory,primaryRelayUrl:'wss://primary.invalid',procLister:()=>[],sendEnvelope:env=>{outgoing.push(env);throw new Error('primary_down')}})
 if(previous===undefined)delete process.env.CE_MESSAGING_RELAY_URLS;else process.env.CE_MESSAGING_RELAY_URLS=previous
 await relay.messagingEvents!.authority.pinOwner('owner',b64(root.publicKey))
 const device=chat.messenger.deviceKeys(botId,roomId),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'member',deviceId:device.deviceId,signingPublicKey:device.signingPublicKey,encryptionPublicKey:device.encryptionPublicKey,serial:device.serial,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},root.secretKey)
 chat.messenger.deviceAuthorize({accountId:botId,roomId,certificate,ownerSigningPublicKey:b64(root.publicKey)},'owner')
 await control.createRoom('owner',{roomId,ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:['human','member'],memberOwners:{human:'owner',member:'owner'},memberProfiles:{human:{name:'Owner',human:true},member:{name:'Bot',accountId:botId,deviceId:'machine',signingDeviceId:device.deviceId}}},'bootstrap')
 chat.messenger.store.saveSetting(`signed-room:${roomId}`,await control.roomCommit(roomId));chat.messenger.importIdentity({account:chat.messenger.identity(botId).account,groups:{[roomId]:{memberId:'member',groupName:meta.name,meta,members,active:true,signedOnly:true,messengerApiVersion:1}}});chat.messenger.setKey(roomId,key,1)
 const store=new BotRuntimeStore(join(directory,'runtime.sqlite'));store.saveSettings({...store.settings(botId),communicationMode:'scoped',mode:'router-worker',revision:1})
 const runtime=new BotRuntimeService({store,rootDir:directory,tickMs:60000,getBot:id=>chat.runtimeBot(id),sendReply:reply=>chat.sendRuntimeReply(reply),checkAccess:(bot,member,operation)=>chat.checkRuntimeAccess(bot.botId,member,operation),openTools:()=>{throw new Error('unexpected model')},createClient:()=>{throw new Error('unexpected model')},purgeSessions:()=>{}})
 await chat.attachBotRuntime(runtime)
 return{chat,store,runtime,relay,control,roomId,botId,outgoing,close:async()=>{await runtime.close();await chat.close();store.close();await server.close();db.close();rmSync(directory,{recursive:true,force:true})}}
}
test('Runtime reply refreshes signed membership and sends through a secondary Relay with stable source aliases',async()=>{
 const f=await fixture()
 try{
  const reply=f.store.reply({botId:f.botId,groupId:f.roomId,author:'router',purpose:'chat',text:'备用中继回复',key:'reply-1',policyRevision:1})
  await f.chat.sendRuntimeReply(reply)
  const receipt=f.chat.messenger.store.outbox(f.botId).find(item=>item.opKey===`runtime_${reply.id}`)!.receipt as SendReceipt
  expect(receipt.state).toBe('accepted');expect(receipt.messageRef).toStartWith('evt_')
  expect(f.chat.messenger.store.resolveAlias({sourceSystem:'runtime-reply',accountId:f.botId,roomId:f.roomId,legacyId:`runtime_${reply.id}`})).toBe(receipt.messageRef)
  expect(f.chat.messenger.store.resolveAlias({sourceSystem:'runtime-reply-id',accountId:f.botId,roomId:f.roomId,legacyId:reply.id})).toBe(receipt.messageRef)
  expect(f.store.messagingSourceRef(f.botId,reply.id)).toBe(receipt.messageRef)
  const seq=f.store.existingRuntimeSequence(f.botId,f.roomId,receipt.messageRef!)!;expect(seq).toBeGreaterThan(7);expect(f.store.runtimeMessageRefForSequence(f.botId,f.roomId,seq)).toBe(receipt.messageRef)
  expect(f.store.messagingSourceRef(f.botId,`${f.roomId}:${seq}`)).toBeUndefined()
  expect(f.outgoing.some(env=>['group-sync','group-post','group-revoke'].includes(env.op))).toBe(false)
  await f.chat.sendRuntimeReply(reply);expect(await f.control.store.query('SELECT event_id FROM messaging_event_receipts WHERE room_id=?',[f.roomId])).toHaveLength(1)
  const state=(await f.control.room(f.roomId))!;await f.control.commitRoom('owner',{roomId:f.roomId,expectedVersion:1,opId:'owner-left',next:{...state,version:2,membershipEpoch:2,keyRotationRequired:true,members:['member'],memberOwners:{member:'owner'},memberProfiles:{member:{name:'Bot',accountId:f.botId,deviceId:'machine'}}}})
  const stale=f.store.reply({botId:f.botId,groupId:f.roomId,author:'router',purpose:'chat',text:'owner已离开',key:'reply-2',policyRevision:1})
  await expect(f.chat.sendRuntimeReply(stale)).rejects.toThrow('owner 已不在聊天中')
  expect(await f.control.store.query('SELECT event_id FROM messaging_event_receipts WHERE room_id=?',[f.roomId])).toHaveLength(1)
 }finally{await f.close()}
},5000)

test('result retry after a lost acknowledgement reuses the signed event and durable message reference',async()=>{
 const f=await fixture()
 try{
  const bot=f.chat.runtimeBot(f.botId)
  const input=f.store.receive({botId:f.botId,groupId:f.roomId,seq:8,senderId:'owner',memberId:'human',text:'交付结果',createdAt:Date.now()})
  const task=f.store.acceptWork({inputId:input.id,newCase:{title:'测试',object:'本机回归',goal:'结果投递'},goal:'交付结果',acceptance:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:bot.directory,allowedOps:['read'],exclusions:[],mode:'execute'},replies:[]})
  f.store.updateTask(task.id,{state:'completed'})
  const source=f.store.reply({botId:f.botId,groupId:f.roomId,author:'worker',purpose:'result',taskId:task.id,taskRevision:1,inputId:input.id,key:'signed-result',text:'结果已完成。',policyRevision:1})
  f.store.presentWorkerReply(f.botId,source.id,['结果已完成。'],'审核通过')
  let loseAck=true
  ;(f.runtime as any).opts.sendReply=async(reply:any)=>{await f.chat.sendRuntimeReply(reply);if(loseAck){loseAck=false;throw Error('lost acknowledgement')}}
  await f.runtime.flush(f.botId)
  const reply=f.store.replies(f.botId).find(r=>r.sourceReplyId===source.id)!,ref=f.store.messagingSourceRef(f.botId,reply.id)
  expect(ref).toStartWith('evt_');expect(f.store.replyRecord(reply.id)?.state).toBe('pending')
  const request={action:'retry_result' as const,taskId:task.id,expectedRevision:1,requestId:'signed-result-retry'}
  await f.runtime.control(f.botId,'owner',request,undefined,f.roomId)
  expect(f.store.replyRecord(reply.id)?.state).toBe('sent')
  expect(f.store.messagingSourceRef(f.botId,reply.id)).toBe(ref)
  expect(await f.control.store.query('SELECT event_id FROM messaging_event_receipts WHERE room_id=?',[f.roomId])).toHaveLength(1)
  await f.runtime.control(f.botId,'owner',{...request,requestId:'signed-again'},undefined,f.roomId)
  expect(await f.control.store.query('SELECT event_id FROM messaging_event_receipts WHERE room_id=?',[f.roomId])).toHaveLength(1)
 }finally{await f.close()}
},5000)
test('Runtime numeric message alias revokes the exact signed event through a secondary Relay',async()=>{
 const f=await fixture()
 try{
  const token=f.chat.messenger.authority.issue({accountIds:[f.botId],actions:['read','send']}),ctx=f.chat.messenger.authority.resolve(token,f.botId,'send',f.roomId)
  const sent=await f.chat.messenger.send(ctx,{roomId:f.roomId,text:'撤回这条签名回复',opKey:'prepared-reply'});expect(sent.state).toBe('accepted')
  const decoy=await f.chat.messenger.send(ctx,{roomId:f.roomId,text:'保留另一条签名回复',opKey:'decoy-reply'});expect(decoy.state).toBe('accepted')
  const seq=f.store.runtimeSequenceForMessage(f.botId,f.roomId,sent.messageRef!,7);f.store.saveMessagingSourceRef(f.botId,`${f.roomId}:${seq}`,decoy.messageRef!)
  await f.chat.revokeRuntimeMessage(f.botId,f.roomId,seq)
  expect((await f.relay.messagingEvents!.authority.revocations(f.roomId)).map(value=>value.eventId)).toEqual([sent.messageRef]);expect(f.chat.messenger.store.visibleMessage(f.botId,sent.messageRef!)?.text).toBe('')
  expect(f.chat.messenger.store.visibleMessage(f.botId,decoy.messageRef!)?.revokedAt).toBeUndefined()
  expect(f.store.messagingSourceRef(f.botId,`${f.roomId}:${seq}`)).toBe(decoy.messageRef)
  await expect(f.chat.revokeRuntimeMessage(f.botId,f.roomId,seq+100)).rejects.toThrow('群消息撤回目标不可用')
  expect(f.outgoing.some(env=>env.op==='group-revoke')).toBe(false)
  f.chat.messenger.authority.revoke(token)
 }finally{await f.close()}
},5000)

test('a legacy row in the old local sequence table cannot authorize a signed revocation',async()=>{
 const f=await fixture()
 try{
  const ref='migrated-legacy-reply'
  f.chat.messenger.store.putMessage({ref,roomId:f.roomId,timestamp:1,authorAccountId:f.botId,text:'旧迁移记录',legacy:true},{accountIds:[f.botId]})
  const seq=f.store.runtimeSequenceForMessage(f.botId,f.roomId,ref,7)
  await expect(f.chat.revokeRuntimeMessage(f.botId,f.roomId,seq)).rejects.toThrow('群消息撤回目标不可用')
  expect(await f.relay.messagingEvents!.authority.revocations(f.roomId)).toHaveLength(0)
 }finally{await f.close()}
},5000)
