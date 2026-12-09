import WebSocket from 'ws'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Hub} from '../../src/relay/hub'
import {createRelayServer} from '../../src/relay/server'
import {MessagingControl} from '../../src/relay/messaging/control'
import {LocalSqliteControlStore} from '../../src/relay/messaging/control-store'
import {ChatHub} from '../../src/cli/chat'
import {BotRuntimeService,type RuntimeClient,type RuntimeClientOptions} from '../../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../../src/cli/bot-runtime/store'
import {botPermissionPreset} from '../../src/cli/bot-permissions'
import type {CodexTurn,CodexToolSpec} from '../../src/cli/bot-runtime/codex'
import {issueDeviceAuthorization,messagingEventDigest,signMessagingEvent,signMessagingRequest,type SignedMessagingEvent} from '../../src/shared/messaging-event'
import {seal,open} from '../../src/shared/crypto'
import {FrameType,decodeFrame} from '../../src/shared/frame'
import type {GroupEnvelope,GroupMember,GroupMeta,GroupOp,GroupResult} from '../../src/shared/group'
import {silentMemoryClient} from '../helpers/model-client'

const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64')
export type FixtureActor='owner'|'colleague'
export interface MessengerToolTurn {
  role:'router'|'worker'|'memory'
  threadId:string
  turnId:string
  toolNames:string[]
  payload:any
  call(tool:string,args?:Record<string,unknown>):Promise<any>
  finish(status?:string):void
}
export interface MessengerToolsFixtureOptions {
  profile?:string
  platform?:'codex'|'claude'
  createClient?(role:'router'|'worker'|'memory',options:RuntimeClientOptions):RuntimeClient
}
export async function messengerToolsWaitUntil(check:()=>boolean|Promise<boolean>,description='condition',timeoutMs=10000):Promise<void>{
  const deadline=Date.now()+timeoutMs
  while(Date.now()<deadline){if(await check())return;await Bun.sleep(10)}
  throw new Error(`Timed out waiting for ${description}`)
}

class WirePeer {
  readonly socket:WebSocket
  readonly registration:Promise<{sid:string;token:string}>
  readonly frames:GroupEnvelope[]=[]
  receive?:(envelope:GroupEnvelope)=>void
  private sequence=0
  private readonly pending=new Map<string,{resolve:(result:GroupResult)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>()
  constructor(url:string){
    this.socket=new WebSocket(url)
    this.registration=new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('WebSocket registration timed out')),5000)
      this.socket.on('error',error=>{clearTimeout(timer);reject(error)})
      this.socket.on('message',raw=>{
        const bytes=new Uint8Array(raw as Buffer),wire=JSON.parse(new TextDecoder().decode(bytes))
        if(wire.type==='registered'||wire.type==='joined'){clearTimeout(timer);resolve(wire);return}
        if(wire.type!==FrameType.GroupFrame)return
        const envelope=JSON.parse(new TextDecoder().decode(decodeFrame(bytes).payload)) as GroupEnvelope
        this.frames.push(envelope)
        if(envelope.op==='group-result'){
          const result=envelope.payload as GroupResult,pending=this.pending.get(result.reqId)
          if(pending){clearTimeout(pending.timer);this.pending.delete(result.reqId);pending.resolve(result)}
        }
        this.receive?.(envelope)
      })
    })
  }
  send(envelope:GroupEnvelope):void{this.socket.send(JSON.stringify({type:FrameType.GroupFrame,payload:b64(new TextEncoder().encode(JSON.stringify(envelope)))}))}
  request(op:GroupOp,roomId:string|undefined,payload:unknown):Promise<GroupResult>{
    const reqId=`human_${++this.sequence}`
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(reqId);reject(new Error(`WebSocket request timed out: ${op}`))},5000)
      this.pending.set(reqId,{resolve,reject,timer});this.send({op,groupId:roomId,payload,reqId})
    })
  }
  close():void{for(const pending of this.pending.values()){clearTimeout(pending.timer);pending.reject(new Error('WebSocket closed'))}this.pending.clear();this.socket.terminate()}
}

/** Only setup seeds durable identities. Human messages and model tools use the production transports. */
export async function createMessengerToolsFixture(options:MessengerToolsFixtureOptions={}){
  const directory=mkdtempSync(join(tmpdir(),'messenger-tools-e2e-')),controlStore=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(controlStore)
  const relay=new Hub(join(directory,'relay.json'),100,null,join(directory,'groups.json'),control),server=createRelayServer(relay),peers:WirePeer[]=[],turns:MessengerToolTurn[]=[],toolSets:Array<{role:string;names:string[]}>=[]
  let chat:ChatHub|undefined,runtime:BotRuntimeService|undefined,store:BotRuntimeStore|undefined,closed=false
  const close=async()=>{
    if(closed)return;closed=true
    await runtime?.close();await chat?.close();store?.close()
    for(const peer of peers)peer.close()
    await server.close();relay.close();controlStore.close();rmSync(directory,{recursive:true,force:true})
  }
  try{
    await new Promise<void>(resolve=>server.server.listen(0,'127.0.0.1',resolve))
    const url=`ws://127.0.0.1:${(server.server.address() as {port:number}).port}`,ce=new WirePeer(`${url}/?cid=model-host`);peers.push(ce)
    const ceRegistration=await ce.registration,owner=new WirePeer(`${url}/${ceRegistration.sid}?token=${ceRegistration.token}&phoneId=owner`);peers.push(owner);await owner.registration
    const colleagueHost=new WirePeer(`${url}/?cid=colleague-host`);peers.push(colleagueHost);const colleagueRegistration=await colleagueHost.registration
    const colleague=new WirePeer(`${url}/${colleagueRegistration.sid}?token=${colleagueRegistration.token}&phoneId=colleague`);peers.push(colleague);await colleague.registration
    const botId='messenger-assistant',dmRoomId='owner-private-room',groupRoomId='project-room',keys=nacl.box.keyPair(),ownerRoot=nacl.sign.keyPair(),colleagueRoot=nacl.sign.keyPair()
    const roomKeys=new Map([[dmRoomId,nacl.randomBytes(32)],[groupRoomId,nacl.randomBytes(32)]]),statePath=join(directory,'chat.json')
    const human:GroupMember={memberId:'owner-member',phoneId:'owner',name:'Owner',human:true,joinedAt:1,lastSeenAt:1,readUpTo:0}
    const assistant:GroupMember={memberId:'assistant-member',botId,ownerPhoneId:'owner',machineId:'model-host',name:'Assistant',human:false,joinedAt:1,lastSeenAt:1,readUpTo:0,historyFromSeq:0,membershipWindows:[{epoch:1,fromSeq:0}]}
    const coworker:GroupMember={memberId:'colleague-member',phoneId:'colleague',name:'Colleague',human:true,joinedAt:1,lastSeenAt:1,readUpTo:0}
    const definitions=[{id:dmRoomId,name:'私聊·Assistant',members:[human,assistant]},{id:groupRoomId,name:'项目讨论',members:[human,assistant,coworker]}]
    const groups=Object.fromEntries(definitions.map(room=>[room.id,{memberId:assistant.memberId,groupName:room.name,lastReadSeq:0,botHistorySeq:0,meta:{name:room.name,createdBy:'owner',createdAt:1,protocol:2,membershipEpoch:1,keyEpoch:1} satisfies GroupMeta,botMembers:room.members}]))
    writeFileSync(statePath,JSON.stringify({v:1,keys:Object.fromEntries([...roomKeys].map(([id,key])=>[id,b64(key)])),keyEpochs:Object.fromEntries(definitions.map(room=>[room.id,1])),agents:{Assistant:{platform:options.platform??'codex',cwd:directory,joinedAt:1,bot:{id:botId,sourceSessionId:'source',dmGroupId:dmRoomId,policy:{permissions:botPermissionPreset('readonly'),ownerPhoneId:'owner',revision:1}},groups}},hires:{}}))
    const priorRelays=process.env.CE_MESSAGING_RELAY_URLS;delete process.env.CE_MESSAGING_RELAY_URLS
    try{chat=new ChatHub({cid:'model-host',privKey:keys.secretKey,pubKey:keys.publicKey,statePath,rootDir:directory,primaryRelayUrl:url,syncIntervalMs:60000,procLister:()=>[],sendEnvelope:envelope=>ce.send(envelope)})}
    finally{if(priorRelays!==undefined)process.env.CE_MESSAGING_RELAY_URLS=priorRelays}
    const host=chat;ce.receive=envelope=>host.onEnvelope(envelope)
    for(const [peer,root] of [[owner,ownerRoot],[colleague,colleagueRoot]] as const){const result=await peer.request('group-owner-pin',undefined,{signingPublicKey:b64(root.publicKey)});if(!result.ok)throw new Error(result.error?.code)}
    const now=Date.now(),device=host.messenger.deviceKeys(botId,dmRoomId),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:assistant.memberId,deviceId:device.deviceId,signingPublicKey:device.signingPublicKey,encryptionPublicKey:device.encryptionPublicKey,serial:device.serial,issuedAt:now-1000,expiresAt:now+3600000},ownerRoot.secretKey)
    for(const room of definitions){
      const commit=await control.createRoom('owner',{roomId:room.id,ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:room.members.map(member=>member.memberId),memberOwners:Object.fromEntries(room.members.map(member=>[member.memberId,member.human?member.phoneId!:member.ownerPhoneId!])),memberProfiles:Object.fromEntries(room.members.map(member=>[member.memberId,{name:member.name,human:member.human===true,...(member.human?{accountId:member.phoneId}:{accountId:botId,deviceId:'model-host',signingDeviceId:device.deviceId})}]))},`create-${room.id}`)
      host.messenger.store.saveSetting(`signed-room:${room.id}`,commit)
      host.messenger.importIdentity({account:host.messenger.identity(botId).account,groups:{...host.messenger.identity(botId).groups,[room.id]:{memberId:assistant.memberId,groupName:room.name,meta:groups[room.id]!.meta,members:room.members,active:true,signedOnly:true,messengerApiVersion:1}}})
      host.messenger.deviceAuthorize({accountId:botId,roomId:room.id,certificate,ownerSigningPublicKey:b64(ownerRoot.publicKey)},'owner')
      host.messenger.setKey(room.id,roomKeys.get(room.id)!,1)
    }
    const hostKeys=host.messenger.custodyDeviceKeys('owner'),hostCertificate=issueDeviceAuthorization({version:1,...hostKeys,issuedAt:now-1000,expiresAt:now+3600000},ownerRoot.secretKey)
    const enrollment=await host.messageOperation({op:'custodyDeviceAuthorize',certificate:hostCertificate,ownerSigningPublicKey:b64(ownerRoot.publicKey)},'owner')
    if(!enrollment.ok)throw new Error(enrollment.error)
    await messengerToolsWaitUntil(()=>relay.custody!.hasReadyCustody('owner'),'owner custody registration')
    store=new BotRuntimeStore(join(directory,'runtime.sqlite'));store.saveSettings({...store.settings(botId),mode:'router-worker',revision:1,profile:options.profile??'使用即时通信工具核实真实会话和未读消息。不得把主人私聊资料发到群中。'})
    let clients=0,calls=0
    const createDefaultClient=(role:'router'|'worker'|'memory',clientOptions:RuntimeClientOptions):RuntimeClient=>{
      if(role==='memory')return silentMemoryClient()
      const clientId=++clients;let tools:CodexToolSpec[]=[],current:MessengerToolTurn|undefined
      return {initialize:async()=>{},startThread:async params=>{tools=params.tools;toolSets.push({role,names:tools.map(tool=>tool.name)});return `thread-${clientId}`},resumeThread:async id=>id,
        startTurn:async(threadId,text)=>{
          const turnId=`turn-${++calls}`
          if(!tools.length)return{threadId,turnId,done:Promise.resolve({id:turnId,status:'completed',items:[{type:'agentMessage',text:'{"decision":"relevant"}'}]})}
          let finish!:(turn:CodexTurn)=>void
          const done=new Promise<CodexTurn>(resolve=>{finish=resolve})
          current={role,threadId,turnId,toolNames:tools.map(tool=>tool.name),payload:JSON.parse(text),call:async(tool,args={})=>{try{return await clientOptions.onToolCall({threadId,turnId,callId:`tool-${++calls}`,tool,arguments:args})}catch(error){throw new Error(`${role} ${tool}: ${error instanceof Error?error.message:String(error)}`,{cause:error})}},finish:(status='completed')=>finish({id:turnId,status})}
          turns.push(current);return{threadId,turnId,done}
        },steer:async()=>'',interrupt:async()=>current?.finish('interrupted'),close:async()=>current?.finish('interrupted')}
    }
    runtime=new BotRuntimeService({store,rootDir:directory,routerQuietMs:0,routerMaxWaitMs:0,tickMs:60000,bubbleGapMs:0,getBot:id=>host.runtimeBot(id),sendReply:reply=>host.sendRuntimeReply(reply),revokeGroupMessage:(id,room,seq)=>host.revokeRuntimeMessage(id,room,seq),contextAccepted:(id,room,seqs)=>host.ackModelContext(id,room,seqs),communicationTool:(id,room,tool,args)=>host.runtimeMessagingTool(id,room,tool,args),checkAccess:(bot,member,operation)=>host.checkRuntimeAccess(bot.botId,member,operation),openTools:()=>{throw new Error('filesystem tools are not part of this IM fixture')},createClient:options.createClient??createDefaultClient,purgeSessions:()=>{}})
    const service=runtime;await host.attachBotRuntime(service)
    const humans=new Map<FixtureActor,{peer:WirePeer;certificate:ReturnType<typeof issueDeviceAuthorization>;secret:Uint8Array;counter:number;previous:string|null}>([['owner',{peer:owner,certificate:undefined!,secret:undefined!,counter:0,previous:null}],['colleague',{peer:colleague,certificate:undefined!,secret:undefined!,counter:0,previous:null}]])
    for(const [actor,root,memberId] of [['owner',ownerRoot,human.memberId],['colleague',colleagueRoot,coworker.memberId]] as const){const signing=nacl.sign.keyPair(),box=nacl.box.keyPair(),identity=humans.get(actor)!;identity.secret=signing.secretKey;identity.certificate=issueDeviceAuthorization({version:1,ownerId:actor,accountId:memberId,deviceId:`${actor}-signing-device`,signingPublicKey:b64(signing.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:now-1000,expiresAt:now+3600000},root.secretKey)}
    const humanSend=async(roomId:string,text:string,input:{actor?:FixtureActor;opKey?:string}={})=>{
      const actor=input.actor??'owner',identity=humans.get(actor)!,commit=await control.roomCommit(roomId)
      if(!commit)throw new Error('unknown room')
      const counter=identity.counter+1,event=signMessagingEvent({version:1,roomId,authorAccountId:identity.certificate.accountId,authorDeviceId:identity.certificate.deviceId,opKey:input.opKey??`${actor}-${counter}`,membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:commit.controlIndex,lamportTs:Date.now(),deviceCounter:counter,previousEventDigest:identity.previous,messageClass:'text',routes:[],ciphertext:b64(seal(roomKeys.get(roomId)!,new TextEncoder().encode(JSON.stringify({kind:'text',text,sentAt:Date.now()})))),certificate:identity.certificate},identity.secret)
      const result=await identity.peer.request('group-event-post',roomId,{event})
      if(!result.ok)throw new Error(`Human send rejected: ${result.error?.code}`)
      identity.counter=counter;identity.previous=messagingEventDigest(event);return event
    }
    const humanRead=async(roomId:string,input:{actor?:FixtureActor}={})=>{
      const identity=humans.get(input.actor??'owner')!,payload=signMessagingRequest('group-event-sync',roomId,{accountId:identity.certificate.accountId},identity.certificate,identity.secret)
      const result=await identity.peer.request('group-event-sync',roomId,payload)
      if(!result.ok)throw new Error(`Human sync rejected: ${result.error?.code}`)
      const data=result.data as {events:SignedMessagingEvent[];readState:Array<{accountId:string;eventIds:string[];reason:string}>;revocations:Array<{eventId:string}>;gaps:string[]}
      return{...data,messages:data.events.map(event=>{const plaintext=JSON.parse(new TextDecoder().decode(open(roomKeys.get(roomId)!,Buffer.from(event.ciphertext,'base64'))));return{...event,text:plaintext.text as string,plaintext}})}
    }
    return{directory,url,botId,dmRoomId,groupRoomId,chat:host,runtime:service,store,relay,control,owner,colleague,ce,turns,toolSets,humanSend,humanRead,detach:()=>host.messageOperation({op:'executorUnbind',accountId:botId},'owner'),waitUntil:messengerToolsWaitUntil,close}
  }catch(error){await close();throw error}
}
export type MessengerToolsFixture=Awaited<ReturnType<typeof createMessengerToolsFixture>>
