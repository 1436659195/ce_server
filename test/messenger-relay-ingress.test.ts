import {expect,test} from 'bun:test'
import WebSocket from 'ws'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Hub} from '../src/relay/hub'
import {createRelayServer} from '../src/relay/server'
import {MessagingControl} from '../src/relay/messaging/control'
import {RqliteControlStore} from '../src/relay/messaging/control-store'
import {issueDeviceAuthorization,messagingEventDigest,signMessagingEvent,signMessagingRequest} from '../src/shared/messaging-event'
import {FrameType,decodeFrame} from '../src/shared/frame'
import type {GroupEnvelope,GroupOp,GroupResult} from '../src/shared/group'
import {hasRqlited,RqliteTestCluster} from './support/rqlite-cluster'
import {CustodyClient} from '../src/cli/messaging/custody-client'
import {VaultApi} from '../src/cli/messaging/vault-api'
import {MessengerEngine} from '../src/cli/messaging/engine'
import {MessagingRelayConnections,type MessagingRelayChannel} from '../src/cli/messaging/relay-connections'
import {encryptBlob,decryptBlob} from '../src/shared/blob-protocol'
import {seal} from '../src/shared/crypto'
const b64=(value:Uint8Array)=>Buffer.from(value).toString('base64')
class Peer {
 readonly socket:WebSocket
 readonly registered:Promise<{sid:string;token:string}>
 private sequence=0
 private pending=new Map<string,{resolve:(result:GroupResult)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>()
 constructor(url:string){
  this.socket=new WebSocket(url);this.socket.on('error',()=>{})
  this.registered=new Promise(resolve=>this.socket.on('message',raw=>{
   const data=new Uint8Array(raw as Buffer),frame=JSON.parse(new TextDecoder().decode(data))
   if(frame.type==='registered'||frame.type==='joined')resolve(frame)
   if(frame.type!==FrameType.GroupFrame)return
   const envelope=JSON.parse(new TextDecoder().decode(decodeFrame(data).payload)) as GroupEnvelope
   if(envelope.op!=='group-result')return
   const result=envelope.payload as GroupResult,pending=this.pending.get(result.reqId)
   if(pending){clearTimeout(pending.timer);this.pending.delete(result.reqId);pending.resolve(result)}
  }))
 }
 request(op:GroupOp,roomId:string|undefined,payload:unknown):Promise<GroupResult>{const reqId=`request-${++this.sequence}`;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(reqId);reject(new Error(`timeout:${op}`))},5000);this.pending.set(reqId,{resolve,reject,timer});this.socket.send(JSON.stringify({type:FrameType.GroupFrame,payload:b64(new TextEncoder().encode(JSON.stringify({op,groupId:roomId,payload,reqId})))}))})}
 close(){for(const pending of this.pending.values()){clearTimeout(pending.timer);pending.reject(new Error('closed'))}this.pending.clear();this.socket.terminate()}
}

test.skipIf(!hasRqlited)('three real Relay entrances preserve signed identity, history and the global 20 limit after entrance and control-leader failure',async()=>{
 const root=mkdtempSync(join(tmpdir(),'messenger-relay-ingress-')),cluster=new RqliteTestCluster(),relays:ReturnType<typeof createRelayServer>[]=[],hubs:Hub[]=[],peers:Peer[]=[]
 const closePeer=(peer:Peer)=>{peer.close();peers.splice(peers.indexOf(peer),1)}
 try{
  await cluster.start()
  const urls:string[]=[]
  for(let index=0;index<3;index++){
   const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints,timeoutMs:1500})),hub=new Hub(join(root,`relay-${index}.json`),100,null,join(root,`groups-${index}.json`),control),relay=createRelayServer(hub)
   await new Promise<void>(resolve=>relay.server.listen(0,'127.0.0.1',resolve));hubs.push(hub);relays.push(relay);urls.push(`ws://127.0.0.1:${(relay.server.address() as {port:number}).port}`)
  }
  const cli=new Peer(`${urls[0]}/?cid=client-0`);peers.push(cli);const registration=await cli.registered
  const phone=new Peer(`${urls[0]}/${registration.sid}?token=${registration.token}&phoneId=owner`);peers.push(phone);await phone.registered
  const created=await phone.request('group-create',undefined,{meta:{name:'跨入口签名通信'},ownerName:'主人'});expect(created.ok).toBe(true)
  const roomId=(created.data as {groupId:string}).groupId,state=hubs[0]!.groups!.controlRoomState(roomId)!,owner=nacl.sign.keyPair(),device=nacl.sign.keyPair(),box=nacl.box.keyPair(),now=Date.now()
  expect((await phone.request('group-owner-pin',undefined,{signingPublicKey:b64(owner.publicKey)})).ok).toBe(true)
  const bootstrap=await phone.request('group-control-bootstrap',roomId,{state,opId:'create-signed-room'});expect(bootstrap.ok).toBe(true)
  const certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:state.members[0]!,deviceId:'signed-device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  let previous:string|null=null
  const event=(counter:number)=>signMessagingEvent({version:1,roomId,authorAccountId:certificate.accountId,authorDeviceId:certificate.deviceId,opKey:`operation-${counter}`,membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:(bootstrap.data as {controlIndex:number}).controlIndex,deviceCounter:counter,previousEventDigest:previous,lamportTs:counter,messageClass:'text',routes:[],ciphertext:b64(new TextEncoder().encode(`opaque-${counter}`)),certificate},device.secretKey)
  const first=event(1);previous=messagingEventDigest(first)
  expect((await cli.request('group-event-post',roomId,{event:first})).data).toMatchObject({status:'accepted',duplicate:false,offlineBuffer:{used:1,limit:20}})
  closePeer(phone);closePeer(cli);await relays[0]!.close()
  const leader=await cluster.leader();await cluster.stop(leader);await cluster.until(async()=>await cluster.leader()!==leader)
  const second=new Peer(`${urls[1]}/?cid=client-1`),third=new Peer(`${urls[2]}/?cid=client-2`);peers.push(second,third);await Promise.all([second.registered,third.registered])
  expect(hubs[1]!.groups!.controlRoomState(roomId)).toBeUndefined()
  expect((await second.request('group-event-post',roomId,{event:first})).data).toMatchObject({status:'accepted',duplicate:true,offlineBuffer:{used:1,limit:20}})
  for(let counter=2;counter<=20;counter++){const next=event(counter),result=await(counter%2?second:third).request('group-event-post',roomId,{event:next});expect(result.data).toMatchObject({status:'accepted',offlineBuffer:{used:counter,limit:20}});previous=messagingEventDigest(next)}
  expect((await third.request('group-event-post',roomId,{event:event(21)})).error?.code).toBe('offline_buffer_full')
  const synced=await third.request('group-event-sync',roomId,signMessagingRequest('group-event-sync',roomId,{ownerId:'owner',accountId:certificate.accountId},certificate,device.secretKey))
  expect(synced.ok).toBe(true);expect((synced.data as {events:unknown[]}).events).toHaveLength(20);expect((synced.data as {gaps:unknown[]}).gaps).toEqual([])
  const secondSession=await second.registered,recoveredOwner=new Peer(`${urls[1]}/${secondSession.sid}?token=${secondSession.token}&phoneId=owner`);peers.push(recoveredOwner);await recoveredOwner.registered
  const controlCommit=await recoveredOwner.request('group-control-commit',roomId,{opId:'owner-control-after-entry-failover',expectedVersion:1,next:{...state,version:2}})
  expect(controlCommit).toMatchObject({ok:true,data:{state:{version:2}}})
 }finally{for(const peer of peers)peer.close();await Promise.all(relays.map(relay=>relay.close().catch(()=>{})));for(const hub of hubs)hub.close();await cluster.close();rmSync(root,{recursive:true,force:true})}
},30000)

test.skipIf(!hasRqlited)('an owner-authorized CE without accounts serves released history and encrypted files through a secondary real Relay',async()=>{
 const root=mkdtempSync(join(tmpdir(),'messenger-custody-ingress-')),cluster=new RqliteTestCluster(),relays:ReturnType<typeof createRelayServer>[]=[],hubs:Hub[]=[],peers:Peer[]=[],controls:MessagingControl[]=[]
 let network:MessagingRelayConnections|undefined,custody:CustodyClient|undefined,vault:VaultApi|undefined,engine:MessengerEngine|undefined
 try{
  await cluster.start();const urls:string[]=[]
  for(let index=0;index<2;index++){
   const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints,timeoutMs:1500})),hub=new Hub(join(root,`relay-${index}.json`),100,null,join(root,`groups-${index}.json`),control),relay=createRelayServer(hub)
   await new Promise<void>(resolve=>relay.server.listen(0,'127.0.0.1',resolve));controls.push(control);hubs.push(hub);relays.push(relay);urls.push(`ws://127.0.0.1:${(relay.server.address() as {port:number}).port}`)
  }
  const sender=new Peer(`${urls[0]}/?cid=phone-pairing-host`);peers.push(sender);const registration=await sender.registered
  const phone=new Peer(`${urls[0]}/${registration.sid}?token=${registration.token}&phoneId=owner`);peers.push(phone);await phone.registered
  const created=await phone.request('group-create',undefined,{meta:{name:'独立盲托管恢复'},ownerName:'主人'}),roomId=(created.data as {groupId:string}).groupId,state=hubs[0]!.groups!.controlRoomState(roomId)!,owner=nacl.sign.keyPair(),signer=nacl.sign.keyPair(),box=nacl.box.keyPair(),now=Date.now()
  expect((await phone.request('group-owner-pin',undefined,{signingPublicKey:b64(owner.publicKey)})).ok).toBe(true)
  const bootstrap=await phone.request('group-control-bootstrap',roomId,{state,opId:'blind-host-room'});expect(bootstrap.ok).toBe(true)
  const certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:state.members[0]!,deviceId:'owner-signing-device',signingPublicKey:b64(signer.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  const hostKeys=nacl.box.keyPair(),channels=new Map<string,MessagingRelayChannel>()
  engine=new MessengerEngine({cid:'blind-CE',directory:join(root,'CE'),privateKey:hostKeys.secretKey,publicKey:hostKeys.publicKey,sendEnvelope(){throw new Error('blind custodian has no chat transport')}})
  expect(engine.store.accounts()).toEqual([])
  const keys=engine.custodyDeviceKeys('owner'),hostCertificate=issueDeviceAuthorization({version:1,...keys,issuedAt:now-1000,expiresAt:now+100000},owner.secretKey)
  expect(engine.custodyDeviceAuthorize({certificate:hostCertificate,ownerSigningPublicKey:b64(owner.publicKey)},'owner')).toEqual({authorized:true})
  vault=new VaultApi({directory:join(root,'CE'),deviceId:'blind-CE'});vault.authorizeOwner('owner')
  let suppressPrimaryPublication=true
  network=new MessagingRelayConnections({urls,cid:'blind-CE',timeoutMs:4000,
   async onConnected(channel){
    channels.set(channel.relayId,channel)
    const challenge=await channel.request('custody-device-challenge',undefined,{})
    expect(challenge.ok).toBe(true)
    for(const hello of engine!.custodyDeviceHellos(challenge.data as {challenge:string;deviceId:string;expiresAt:number},{custodyReady:true,blobReady:true})){
     expect((await channel.request('custody-device-hello',undefined,hello)).ok).toBe(true)
     custody!.authorizeOwner(String(hello.ownerId),false)
     await custody!.restore(String(hello.ownerId),channel)
    }
   },
   onEnvelope(envelope,send,relayId){
    // Model a crash after the control CAS, before CE receives either publication signal.
    if(suppressPrimaryPublication&&relayId===network!.sources[0]!.id&&(envelope.op==='custody-commit'||envelope.op==='custody-put'&&(envelope.payload as {metadata?:{pendingPublication?:boolean}}).metadata?.pendingPublication!==true))return
    custody!.onEnvelope(envelope,send)
    if(envelope.op==='vault-read')send({op:'vault-response',reqId:envelope.reqId,payload:vault!.execute('capability-reader',{...envelope.payload as object,op:'read'})})
   }
  })
  custody=new CustodyClient({directory:join(root,'CE'),deviceId:'blind-CE',send:envelope=>channels.values().next().value!.send(envelope),request:(op,room,payload)=>network!.request(0,op,room,payload)})
  custody.authorizeOwner('owner',false)
  expect((await network.request(0,'custody-pending',undefined,{ownerId:'owner'})).ok).toBe(true)
  const signed=(counter:number,messageClass:'text'|'file',ciphertext:string,previousEventDigest:string|null)=>signMessagingEvent({version:1,roomId,authorAccountId:certificate.accountId,authorDeviceId:certificate.deviceId,opKey:`live-${counter}`,membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:(bootstrap.data as {controlIndex:number}).controlIndex,deviceCounter:counter,previousEventDigest,lamportTs:counter,messageClass,routes:[],ciphertext,certificate},signer.secretKey)
  const first=signed(1,'text',b64(new TextEncoder().encode('opaque signed online message')),null)
  expect((await sender.request('group-event-post',roomId,{event:first})).data).toMatchObject({status:'accepted',offlineBuffer:{used:0}})
  expect(custody.store('owner').get('owner',roomId,first.eventId)).toBeUndefined()
  expect(custody.store('owner').pendingPublications('owner')).toHaveLength(1)
  expect(await controls[0]!.store.query('SELECT state,envelope FROM control_offline_events WHERE room_id=?',[roomId])).toEqual([{state:'released',envelope:null}])
  phone.close();sender.close();peers.length=0;await relays[0]!.close();suppressPrimaryPublication=false
  expect(hubs[1]!.groups!.controlRoomState(roomId)).toBeUndefined()
  expect((await network.request(1,'custody-pending',undefined,{ownerId:'owner'})).ok).toBe(true)
  const syncPayload=()=>signMessagingRequest('group-event-sync',roomId,{accountId:certificate.accountId},certificate,signer.secretKey)
  const recovered=await network.request(1,'group-event-sync',roomId,syncPayload())
  expect(recovered).toMatchObject({ok:true,data:{events:[{eventId:first.eventId,ciphertext:first.ciphertext}],gaps:[]}})
  const plain=new TextEncoder().encode('private attachment after the primary entrance stopped'),{manifest,cipherBytes}=encryptBlob(plain,{name:'secret.txt',mime:'text/plain'})
  const upload=vault.execute('owner',{op:'begin',roomId,requestId:'file-after-failover',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize}) as {ok:boolean;data:{uploadId:string;token:string}}
  expect(upload.ok).toBe(true)
  expect(vault.execute('owner',{op:'chunk',token:upload.data.token,uploadId:upload.data.uploadId,offset:0,data:b64(cipherBytes)}).ok).toBe(true)
  expect(vault.execute('owner',{op:'finish',token:upload.data.token,uploadId:upload.data.uploadId}).ok).toBe(true)
  const capability=vault.execute('owner',{op:'capability',roomId,cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize}) as {ok:boolean;data:{token:string;deviceId:string;expiresAt:number}}
  expect(capability.ok).toBe(true)
  const secretManifest={...manifest,hosts:[{deviceId:'blind-CE',locatorVersion:1}],access:[capability.data]},roomKey=nacl.randomBytes(32),file=signed(2,'file',b64(seal(roomKey,new TextEncoder().encode(JSON.stringify({attachments:[secretManifest]})))),messagingEventDigest(first))
  expect((await network.request(1,'group-event-post',roomId,{event:file})).data).toMatchObject({status:'accepted',offlineBuffer:{used:0}})
  await cluster.until(async()=>!!custody!.store('owner').get('owner',roomId,file.eventId))
  const reader=new Peer(`${urls[1]}/?cid=recipient-CE`);peers.push(reader);await reader.registered
  const downloaded:Buffer[]=[]
  for(let offset=0;offset<cipherBytes.length;offset+=17){const length=Math.min(17,cipherBytes.length-offset),range=await reader.request('vault-read',roomId,{deviceId:'blind-CE',token:capability.data.token,offset,length});expect(range.ok).toBe(true);downloaded.push(Buffer.from((range.data as {data:string}).data,'base64'))}
  expect(decryptBlob(secretManifest,Buffer.concat(downloaded))).toEqual(plain)
  expect((await network.request(1,'group-event-sync',roomId,syncPayload())).data).toMatchObject({events:[{eventId:first.eventId},{eventId:file.eventId}],gaps:[]})
  expect((await controls[1]!.store.query<{state:string;envelope:string|null}>('SELECT state,envelope FROM control_offline_events WHERE room_id=?',[roomId])).every(row=>row.state==='released'&&row.envelope===null)).toBe(true)
  expect(engine.store.accounts()).toEqual([])
 }finally{network?.close();custody?.close();vault?.close();engine?.close();for(const peer of peers)peer.close();await Promise.all(relays.map(relay=>relay.close().catch(()=>{})));for(const hub of hubs)hub.close();await cluster.close();rmSync(root,{recursive:true,force:true})}
},30000)
