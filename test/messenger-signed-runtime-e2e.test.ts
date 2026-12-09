import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import nacl from 'tweetnacl'
import {Hub} from '../src/relay/hub'
import {ChatHub} from '../src/cli/chat'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {generateKeyPair,seal,open} from '../src/shared/crypto'
import {issueDeviceAuthorization,signMessagingEvent,signMessagingRequest} from '../src/shared/messaging-event'
import {decodeFrame,FrameType} from '../src/shared/frame'
import type {GroupEnvelope,GroupResult} from '../src/shared/group'
import type {CodexActiveTurn,CodexTurn} from '../src/cli/bot-runtime/codex'
import {silentMemoryClient} from './helpers/model-client'
const b64=(value:Uint8Array)=>Buffer.from(value).toString('base64')
class Socket{receive?:(envelope:GroupEnvelope)=>void;events:GroupEnvelope[]=[];send(wire:string){try{const frame=decodeFrame(new TextEncoder().encode(wire));if(frame.type===FrameType.GroupFrame){const envelope=JSON.parse(new TextDecoder().decode(frame.payload)) as GroupEnvelope;this.events.push(envelope);this.receive?.(envelope)}}catch{}}}
async function until(check:()=>boolean|Promise<boolean>){for(let count=0;count<200&&!await check();count++)await Bun.sleep(5);expect(await check()).toBe(true)}

test('actual ChatHub delivers a signed message to Runtime and acknowledges its exact event only after model acceptance',async()=>{
 const root=mkdtempSync(join(tmpdir(),'messenger-signed-runtime-e2e-')),relay=new Hub(join(root,'relay.json'),100,null,join(root,'groups.json')),cli=new Socket(),phone=new Socket(),session=relay.register('machine',cli)
 expect(relay.joinPhone(session.sid,session.token,phone,'owner')).toBe(true)
 let requestId=0
 const send=(socket:Socket,envelope:GroupEnvelope)=>relay.onMessage(socket,JSON.stringify({type:FrameType.GroupFrame,payload:b64(new TextEncoder().encode(JSON.stringify(envelope)))}))
 const request=async(envelope:GroupEnvelope)=>{const id=`owner-${++requestId}`;send(phone,{...envelope,reqId:id});await until(()=>phone.events.some(event=>event.op==='group-result'&&(event.payload as GroupResult).reqId===id));return phone.events.find(event=>event.op==='group-result'&&(event.payload as GroupResult).reqId===id)!.payload as GroupResult}
 const outgoing:GroupEnvelope[]=[],ceKeys=generateKeyPair(),key=new Uint8Array(32).fill(7),chat=new ChatHub({cid:'machine',privKey:ceKeys.privateKey,pubKey:ceKeys.publicKey,statePath:join(root,'chat.json'),rootDir:root,procLister:()=>[],botCliAvailable:async()=>true,rosterSessions:async()=>({terminals:[{name:'source',cwd:root}],agentSessions:[]}),sendEnvelope:envelope=>{outgoing.push(envelope);send(cli,envelope)}})
 cli.receive=envelope=>chat.onEnvelope(envelope)
 const store=new BotRuntimeStore(join(root,'runtime.sqlite'))
 let runtime:BotRuntimeService|undefined,accept:((turn:CodexActiveTurn)=>void)|undefined,finish:((turn:CodexTurn)=>void)|undefined,started=0
 try{
  const created=await request({op:'group-create',payload:{meta:{name:'私聊·Test'},ownerName:'Owner'}}),roomId=(created.data as {groupId:string}).groupId
  expect(created.ok).toBe(true);chat.setKey(roomId,b64(key));chat.messenger.setKey(roomId,key,1)
  const invited=await request({op:'group-invite',groupId:roomId,payload:{groupId:roomId}})
  const added=await chat.addAgent({code:(invited.data as {code:string}).code,groupId:roomId,name:'Test',platform:'codex',sourceSessionId:'source',botProtocol:1,botPolicyProtocol:1,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}},'owner')
  expect(added.ok).toBe(true)
  const helperInvite=await request({op:'group-invite',groupId:roomId,payload:{groupId:roomId}})
  expect((await chat.addAgent({code:(helperInvite.data as {code:string}).code,groupId:roomId,name:'Helper',platform:'codex',sourceSessionId:'source',botProtocol:1,botPolicyProtocol:1,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}},'owner')).ok).toBe(true)
  const helper=chat.runtimeBot('Helper')
  const bot=chat.runtimeBot('Test');store.saveSettings({...store.settings(bot.botId),mode:'router-worker',revision:1})
  runtime=new BotRuntimeService({store,rootDir:root,routerQuietMs:0,tickMs:10,getBot:id=>chat.runtimeBot(id),sendReply:reply=>chat.sendRuntimeReply(reply),contextAccepted:(accountId,id,seqs)=>chat.ackModelContext(accountId,id,seqs),checkAccess:(value,member,operation)=>chat.checkRuntimeAccess(value.botId,member,operation),openTools:()=>{throw new Error('unexpected worker')},createClient:role=>role==='memory'?silentMemoryClient():({initialize:async()=>{},startThread:async()=>'thread',resumeThread:async id=>id,startTurn:async()=>{started++;return new Promise<CodexActiveTurn>(resolve=>{accept=resolve})},steer:async()=>'',interrupt:async()=>{},close:async()=>{finish?.({id:'turn',status:'interrupted'})}}),purgeSessions:()=>{}})
  await chat.attachBotRuntime(runtime)
  chat.custody.authorizeOwner('owner');expect((await request({op:'custody-authorize',payload:{v:1}})).ok).toBe(true);await until(()=>relay.custody!.hasReadyCustody('owner'))
  const owner=nacl.sign.keyPair(),device=nacl.sign.keyPair(),box=nacl.box.keyPair(),now=Date.now(),state=relay.groups!.controlRoomState(roomId)!
  expect((await request({op:'group-owner-pin',payload:{signingPublicKey:b64(owner.publicKey)}})).ok).toBe(true)
  const deviceKeys=chat.messenger.deviceKeys(bot.botId,roomId),botCertificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:deviceKeys.memberId!,deviceId:deviceKeys.deviceId,signingPublicKey:deviceKeys.signingPublicKey,encryptionPublicKey:deviceKeys.encryptionPublicKey,serial:deviceKeys.serial,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  const authorized=chat.messenger.deviceAuthorize({accountId:bot.botId,roomId,certificate:botCertificate,ownerSigningPublicKey:b64(owner.publicKey)},'owner')
  expect((await request({op:'group-key-package-put',payload:{keyPackage:authorized.keyPackage}})).ok).toBe(true)
  const helperKeys=chat.messenger.deviceKeys(helper.botId,roomId),helperCertificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:helperKeys.memberId!,deviceId:helperKeys.deviceId,signingPublicKey:helperKeys.signingPublicKey,encryptionPublicKey:helperKeys.encryptionPublicKey,serial:helperKeys.serial,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  const helperAuthorization=chat.messenger.deviceAuthorize({accountId:helper.botId,roomId,certificate:helperCertificate,ownerSigningPublicKey:b64(owner.publicKey)},'owner')
  expect((await request({op:'group-key-package-put',payload:{keyPackage:helperAuthorization.keyPackage}})).ok).toBe(true)
  state.memberProfiles=Object.fromEntries(state.members.map(memberId=>[memberId,memberId===deviceKeys.memberId?{name:'Test',accountId:bot.botId,deviceId:'machine',signingDeviceId:deviceKeys.deviceId}:memberId===helperKeys.memberId?{name:'Helper',accountId:helper.botId,deviceId:'machine',signingDeviceId:helperKeys.deviceId}:{name:'Owner',human:true}]))
  const bootstrapped=await request({op:'group-control-bootstrap',groupId:roomId,payload:{state,opId:'bootstrap-runtime'}});expect(bootstrapped).toMatchObject({ok:true})
  const human=state.members.find(member=>member!==deviceKeys.memberId)!,certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:human,deviceId:'human-device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  const event=signMessagingEvent({version:1,roomId,authorAccountId:human,authorDeviceId:certificate.deviceId,opKey:'signed-runtime-message',membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:(bootstrapped.data as {controlIndex:number}).controlIndex,lamportTs:now,deviceCounter:1,previousEventDigest:null,messageClass:'text',routes:[],ciphertext:b64(seal(key,new TextEncoder().encode(JSON.stringify({kind:'text',text:'请阅读这条签名消息',sentAt:now})))),certificate},device.secretKey)
  expect((await request({op:'group-event-post',groupId:roomId,payload:{event}})).ok).toBe(true)
  await until(()=>started===1)
  const inbox=store.messages(bot.botId);expect(inbox).toHaveLength(1);expect(inbox[0]).toMatchObject({sourceMessageRef:event.eventId,text:'请阅读这条签名消息'});expect(inbox[0]!.seq).toBeGreaterThan(0)
  expect(await relay.messagingEvents!.authority.readState(roomId)).toEqual([])
  const done=new Promise<CodexTurn>(resolve=>{finish=resolve});accept!({threadId:'thread',turnId:'turn',done})
  await until(async()=>!!(await relay.messagingEvents!.authority.readState(roomId)).length)
  expect(store.pendingContextReads()).toEqual([]);expect(chat.messenger.store.inbox(bot.botId).items[0]?.unread).toBe(0)
  expect(await relay.messagingEvents!.authority.readState(roomId)).toEqual([{accountId:deviceKeys.memberId!,eventIds:[event.eventId],reason:'context_read'}])
  expect(store.messages(bot.botId)).toHaveLength(1)
  await chat.sendPeer(bot.botId,roomId,helper.botId,{id:'signed-peer-ack',kind:'ack',ackId:'earlier-peer-message'})
  expect(outgoing.some(envelope=>envelope.op==='group-post')).toBe(false)
  const signedPeer=(outgoing.findLast(envelope=>envelope.op==='group-event-post')!.payload as {event:{routes:string[];ciphertext:string}}).event
  expect(signedPeer.routes).toEqual([helperKeys.memberId!])
  expect(JSON.parse(new TextDecoder().decode(open(key,Buffer.from(signedPeer.ciphertext,'base64'))))).toMatchObject({kind:'peer_event',event:{id:'signed-peer-ack',kind:'ack'}})
  expect(store.messages(bot.botId)).toHaveLength(1)
  const source=store.conversations.history(bot.botId,'owner',{conversationId:roomId}).messages.find(message=>message.seq===inbox[0]!.seq)
  expect(source).toBeDefined()
  expect((await request({op:'group-event-revoke',groupId:roomId,payload:signMessagingRequest('group-event-revoke',roomId,{accountId:human,eventId:event.eventId,opKey:'revoke-runtime-source'},certificate,device.secretKey)})).ok).toBe(true)
  const syncToken=chat.messenger.authority.issue({accountIds:[bot.botId],actions:['read']})
  try{await chat.messenger.sync(chat.messenger.authority.resolve(syncToken,bot.botId,'read'),roomId)}finally{chat.messenger.authority.revoke(syncToken)}
  await until(()=>!!store.inbox(inbox[0]!.id)?.revokedAt)
  expect(store.inbox(inbox[0]!.id)?.text).toBe('')
  expect(store.conversations.canUse(bot.botId,source!.id,'owner')).toBe(false)
 }finally{finish?.({id:'turn',status:'interrupted'});await runtime?.close();await chat.close();store.close();relay.close();rmSync(root,{recursive:true,force:true})}
},10000)
