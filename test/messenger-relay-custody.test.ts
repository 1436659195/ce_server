import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { CustodyStore } from '../src/cli/messaging/custody'
import { FrameType, decodeFrame } from '../src/shared/frame'
import type { GroupEnvelope, GroupResult } from '../src/shared/group'
import type { CustodyEnvelope } from '../src/shared/custody'
import { MessagingControl } from '../src/relay/messaging/control'
import { LocalSqliteControlStore } from '../src/relay/messaging/control-store'
import nacl from 'tweetnacl'
import {issueDeviceAuthorization,messagingEventDigest,signMessagingEvent,signMessagingRequest} from '../src/shared/messaging-event'
import {createKeyPackage,createOfflineInvite,acceptOfflineInvite} from '../src/shared/key-packages'
import { VaultApi } from '../src/cli/messaging/vault-api'

const cleanup:Array<()=>void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const b64 = (value:string) => Buffer.from(value).toString('base64')
class Socket {
  events:GroupEnvelope[]=[]
  receive?:(envelope:GroupEnvelope)=>void
  send(wire:string):void { try { const frame=decodeFrame(new TextEncoder().encode(wire));if (frame.type===FrameType.GroupFrame) { const envelope=JSON.parse(new TextDecoder().decode(frame.payload));this.events.push(envelope);this.receive?.(envelope) } } catch {} }
}
function fixture(control?:MessagingControl) {
  const root=mkdtempSync(join(tmpdir(),'messenger-relay-custody-'))
  const hub=new Hub(join(root,'state.json'),100,null,join(root,'groups.json'),control)
  const store=new CustodyStore(join(root,'L20.sqlite'),{ownerId:'owner',deviceId:'L20'})
  let cli=new Socket();const session=hub.register('L20',cli);const phone=new Socket()
  expect(hub.joinPhone(session.sid,session.token,phone,'owner')).toBe(true)
  cleanup.push(()=>{ hub.close();store.close();rmSync(root,{recursive:true,force:true}) })
  let sequence=0
  const send=(socket:Socket,envelope:GroupEnvelope)=>hub.onMessage(socket,JSON.stringify({type:9,payload:b64(JSON.stringify(envelope))}))
  const request=async(socket:Socket,envelope:GroupEnvelope):Promise<GroupResult>=>{
    const reqId=`request-${++sequence}`;send(socket,{...envelope,reqId})
    const end=Date.now()+4000
    while(Date.now()<end) { const result=socket.events.find(event=>event.op==='group-result'&&(event.payload as GroupResult).reqId===reqId)?.payload as GroupResult|undefined;if(result)return result;await new Promise(resolve=>setTimeout(resolve,2)) }
    throw new Error(`request timed out: ${envelope.op}`)
  }
  const attachStorage=(socket:Socket,automatic=true)=>{socket.receive=envelope=>{
    if(envelope.op==='custody-put'&&automatic) send(socket,{op:'custody-ack',payload:store.put('owner',envelope.payload as CustodyEnvelope)})
    if(envelope.op==='custody-commit'){const p=envelope.payload as CustodyEnvelope;store.publish(p.ownerId,p.roomId,p.eventId,p.digest)}
    if(envelope.op==='custody-get') { const p=envelope.payload as {ownerId:string;roomId:string;eventId:string};send(socket,{op:'custody-response',reqId:envelope.reqId,payload:{ok:true,data:store.get(p.ownerId,p.roomId,p.eventId)}}) }
    if(envelope.op==='custody-inventory') { const p=envelope.payload as {ownerId:string};send(socket,{op:'custody-response',reqId:envelope.reqId,payload:{ok:true,data:store.inventory(p.ownerId)}}) }
  }}
  return {root,hub,store,phone,get cli(){return cli},send,request,attachStorage,reconnect(){const old=cli;cli=new Socket();hub.register('L20',cli);attachStorage(cli);hub.onClose(old);return cli}}
}
function readCapability(f:ReturnType<typeof fixture>):string {
  const vault=new VaultApi({directory:f.root,deviceId:'L20'});cleanup.unshift(()=>vault.close())
  return vault.vault.issueCapability({ownerId:'owner',roomId:'room',cipherHash:'a'.repeat(64),cipherSize:64,actions:['read'],expiresAt:Date.now()+60000})
}
async function group(f:ReturnType<typeof fixture>) {
  const created=await f.request(f.phone,{op:'group-create',payload:{meta:{name:'私聊'},ownerName:'主人'}})
  return (created.data as {groupId:string}).groupId
}
async function authorize(f:ReturnType<typeof fixture>) {
  expect((await f.request(f.phone,{op:'custody-authorize',payload:{v:1}})).ok).toBe(true)
  expect((await f.request(f.cli,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})).ok).toBe(true)
}
async function upgrade(f:ReturnType<typeof fixture>,groupId:string) {
  expect((await f.request(f.phone,{op:'group-storage-capabilities',groupId,payload:{custody:1,readCoverage:1}})).ok).toBe(true)
  const exported=await f.request(f.cli,{op:'custody-migrate',payload:{ownerId:'owner',roomId:groupId}})
  const manifest=exported.data as {envelopes:CustodyEnvelope[];throughSeq:number;inventoryDigest:string}
  const receipts=manifest.envelopes.map(envelope=>f.store.put('owner',envelope))
  expect((await f.request(f.cli,{op:'custody-migration-ack',payload:{ownerId:'owner',roomId:groupId,throughSeq:manifest.throughSeq,inventoryDigest:manifest.inventoryDigest,receipts}})).ok).toBe(true)
  expect((await f.request(f.phone,{op:'group-storage-upgrade',groupId,payload:{v:1,migration:{throughSeq:manifest.throughSeq,inventoryDigest:manifest.inventoryDigest,deviceId:'L20'}}})).ok).toBe(true)
}
const post=(groupId:string,opKey:string):GroupEnvelope=>({op:'group-post',groupId,payload:{ct:b64('opaque ciphertext '+opKey),opKey,readMode:'explicit',storageVersion:1,messageClass:'text'}})

async function signedRoom(f:ReturnType<typeof fixture>,groupId:string) {
  const owner=nacl.sign.keyPair(),device=nacl.sign.keyPair(),encryption=nacl.box.keyPair()
  const encode=(value:Uint8Array)=>Buffer.from(value).toString('base64')
  const state=f.hub.groups!.controlRoomState(groupId)!
  expect((await f.request(f.phone,{op:'group-owner-pin',payload:{signingPublicKey:encode(owner.publicKey)}})).ok).toBe(true)
  const committed=await f.request(f.phone,{op:'group-control-bootstrap',groupId,payload:{state,opId:`bootstrap-${groupId}`}})
  expect(committed.ok).toBe(true)
  const certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:state.members[0]!,deviceId:'phone-signing-device',signingPublicKey:encode(device.publicKey),encryptionPublicKey:encode(encryption.publicKey),serial:1,issuedAt:Date.now()-1000,expiresAt:Date.now()+100000},owner.secretKey)
  return {state,owner,device,certificate,event(messageClass:'text'|'file'='text') {return signMessagingEvent({version:1,roomId:groupId,authorAccountId:certificate.accountId,authorDeviceId:certificate.deviceId,opKey:'signed-operation',membershipEpoch:state.membershipEpoch,keyEpoch:state.keyEpoch,controlVersion:state.version,controlIndex:(committed.data as {controlIndex:number}).controlIndex,lamportTs:1,deviceCounter:1,previousEventDigest:null,messageClass,routes:[],ciphertext:b64('opaque signed ciphertext'),certificate},device.secretKey)}}
}

test('a locally configured signed room fences every legacy write after control bootstrap',async()=>{
  const f=fixture(),roomId=await group(f)
  const projection=f.hub.groups!.controlRoomState(roomId)!
  expect(projection.memberProfiles).toMatchObject({[projection.members[0]!]:{name:'主人',human:true,accountId:'owner'}})
  await signedRoom(f,roomId)
  expect((await f.request(f.phone,post(roomId,'unsigned-bypass'))).error?.code).toBe('upgrade_required')
  expect((await f.request(f.phone,{op:'group-key-rotate',groupId:roomId,payload:{keyEpoch:99}})).error?.code).toBe('upgrade_required')
})

test('signed delivery uses the same durable authority as custody acknowledgments and recovers publication status',async()=>{
  const f=fixture(),roomId=await group(f);await authorize(f);f.attachStorage(f.cli)
  const signed=await signedRoom(f,roomId),event=signed.event()
  expect((await f.request(f.phone,{op:'group-event-post',groupId:roomId,payload:{event}})).ok).toBe(true)
  const end=Date.now()+1000
  while(Date.now()<end&&!f.store.get('owner',roomId,event.eventId))await new Promise(resolve=>setTimeout(resolve,2))
  expect(f.store.get('owner',roomId,event.eventId)?.ciphertext).toBe(event.ciphertext)
  await f.hub.custody!.refreshStatus('owner',roomId)
  expect(f.hub.custody!.status('owner',roomId).used).toBe(0)
  const recovery=await f.request(f.cli,{op:'custody-publication-status',payload:{ownerId:'owner',items:[{roomId,eventId:event.eventId,digest:event.ciphertextDigest}]}})
  expect(recovery.data).toMatchObject({items:[{eventId:event.eventId,published:true}]})
  expect(f.cli.events.some(envelope=>envelope.op==='custody-commit'&&(envelope.payload as {eventId:string}).eventId===event.eventId)).toBe(true)
})

test('signed file messages remain unpublished until the real storage receipt precedes the control commit',async()=>{
  const f=fixture(),roomId=await group(f);await authorize(f);f.attachStorage(f.cli,false)
  const signed=await signedRoom(f,roomId),event=signed.event('file')
  let done=false
  const sending=f.request(f.phone,{op:'group-event-post',groupId:roomId,payload:{event}}).then(result=>{done=true;return result})
  await new Promise(resolve=>setTimeout(resolve,15))
  expect(done).toBe(false)
  const put=f.cli.events.find(envelope=>envelope.op==='custody-put')!
  expect((put.payload as CustodyEnvelope).metadata?.pendingPublication).toBe(true)
  const ack=f.store.put('owner',put.payload as CustodyEnvelope)
  expect(f.store.get('owner',roomId,event.eventId)).toBeUndefined()
  f.send(f.cli,{op:'custody-ack',payload:ack})
  expect((await sending).ok).toBe(true)
  expect(f.store.get('owner',roomId,event.eventId)?.ciphertext).toBe(event.ciphertext)
  expect((await f.request(f.phone,{op:'group-event-sync',groupId:roomId,payload:{ownerId:'owner',accountId:event.authorAccountId}})).data).toMatchObject({events:[{eventId:event.eventId,ciphertext:event.ciphertext}],gaps:[]})
})

test('a signed online send that loses its custodian cannot bypass the control transaction through an offline fallback',async()=>{
  const f=fixture(),roomId=await group(f);await authorize(f);f.attachStorage(f.cli,false)
  const issuer=await signedRoom(f,roomId),event=issuer.event()
  const sending=f.request(f.phone,{op:'group-event-post',groupId:roomId,payload:{event}})
  await new Promise(resolve=>setTimeout(resolve,15));expect(f.cli.events.some(envelope=>envelope.op==='custody-put')).toBe(true)
  f.hub.onClose(f.cli)
  expect((await sending).error?.code).toBe('custody_pending')
  expect(await f.hub.messagingEvents!.control.status('owner',roomId)).toEqual({used:0,limit:20})
  expect(await f.hub.messagingEvents!.authority.inventory('owner',roomId)).toEqual([])
  expect(f.store.get('owner',roomId,event.eventId)).toBeUndefined()
})

test('secondary custody requires a fresh signed socket challenge and cannot reuse a revoked or replayed grant',async()=>{
  const f=fixture(),roomId=await group(f),issuer=await signedRoom(f,roomId),secondary=new Socket()
  f.hub.register('secondary',secondary)
  expect((await f.request(secondary,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})).error?.code).toBe('owner_authorization_required')
  const challenged=await f.request(secondary,{op:'custody-device-challenge',payload:{}})
  expect(challenged.ok).toBe(true)
  const payload={ownerId:'owner',deviceId:'secondary',challenge:(challenged.data as {challenge:string}).challenge,custodyReady:true,blobReady:true}
  const signed=signMessagingRequest('custody-device-hello',undefined,payload,issuer.certificate,issuer.device.secretKey)
  expect((await f.request(secondary,{op:'custody-device-hello',payload:signed})).ok).toBe(true)
  expect((await f.request(secondary,{op:'custody-pending',payload:{ownerId:'owner'}})).ok).toBe(true)
  const current=new Socket();f.hub.register('secondary',current);f.hub.onClose(secondary)
  expect((await f.request(current,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})).error?.code).toBe('owner_authorization_required')
  expect((await f.request(current,{op:'custody-device-hello',payload:signed})).error?.code).toBe('owner_authorization_required')
  const challenge=await f.request(current,{op:'custody-device-challenge',payload:{}})
  expect((await f.request(current,{op:'custody-device-hello',payload:signMessagingRequest('custody-device-hello',undefined,{...payload,challenge:(challenge.data as {challenge:string}).challenge},issuer.certificate,issuer.device.secretKey)})).ok).toBe(true)
  expect((await f.request(f.phone,{op:'group-device-revoke',payload:{serial:issuer.certificate.serial}})).ok).toBe(true)
  expect((await f.request(current,{op:'custody-pending',payload:{ownerId:'owner'}})).error?.code).toBe('device_not_authorized')
})

test('an offline member joins through a signed slot without a legacy seat and is fenced immediately on removal',async()=>{
  const f=fixture(),roomId=await group(f),issuer=await signedRoom(f,roomId)
  const ownerMessage=issuer.event()
  expect((await f.request(f.phone,{op:'group-event-post',groupId:roomId,payload:{event:ownerMessage}})).ok).toBe(true)
  const encode=(value:Uint8Array)=>Buffer.from(value).toString('base64'),recipientOwner=nacl.sign.keyPair(),recipient=nacl.sign.keyPair(),box=nacl.box.keyPair()
  const recipientCli=new Socket(),session=f.hub.register('recipient-device',recipientCli),recipientPhone=new Socket()
  expect(f.hub.joinPhone(session.sid,session.token,recipientPhone,'recipient-owner')).toBe(true)
  expect((await f.request(recipientPhone,{op:'group-owner-pin',payload:{signingPublicKey:encode(recipientOwner.publicKey)}})).ok).toBe(true)
  const now=Date.now(),certificate=issueDeviceAuthorization({version:1,ownerId:'recipient-owner',accountId:'offline-recipient',deviceId:'recipient-device',signingPublicKey:encode(recipient.publicKey),encryptionPublicKey:encode(box.publicKey),serial:1,issuedAt:now-1000,expiresAt:now+100000},recipientOwner.secretKey)
  const keyPackage=createKeyPackage({version:1,packageVersion:1,issuedAt:now-500,expiresAt:now+90000,certificate},recipient.secretKey)
  expect((await f.request(recipientPhone,{op:'group-key-package-put',payload:{keyPackage}})).ok).toBe(true)
  f.hub.onClose(recipientCli)
  const next={...issuer.state,version:2,membershipEpoch:2,keyEpoch:2,members:[...issuer.state.members,certificate.accountId]}
  const commit=await f.request(f.phone,{op:'group-control-commit',groupId:roomId,payload:{opId:'add-offline-recipient',expectedVersion:1,next}})
  expect(commit.ok).toBe(true)
  const groupKey=nacl.randomBytes(32),invite=createOfflineInvite({version:1,invitationId:'invite-offline-recipient',roomId,accountId:certificate.accountId,deviceId:certificate.deviceId,controlVersion:2,membershipEpoch:2,keyEpoch:2,expiresAt:now+80000},keyPackage,groupKey,issuer.certificate,issuer.device.secretKey)
  expect((await f.request(f.phone,{op:'group-offline-invite-put',groupId:roomId,payload:{invite}})).ok).toBe(true)
  expect(f.hub.groups!.controlRoomState(roomId)!.members).not.toContain(certificate.accountId)
  const reconnected=new Socket();f.hub.register('recipient-device',reconnected)
  const request=async(op:'group-control-get'|'group-offline-invite-get'|'group-offline-invite-ack'|'group-event-sync',payload:Record<string,unknown>)=>f.request(reconnected,{op,groupId:roomId,payload:signMessagingRequest(op,roomId,payload,certificate,recipient.secretKey)})
  const current=await request('group-control-get',{accountId:certificate.accountId})
  expect(current.ok).toBe(true)
  const invitations=await request('group-offline-invite-get',{ownerId:'recipient-owner',accountId:certificate.accountId,deviceId:certificate.deviceId})
  expect(invitations.data).toMatchObject({invites:[{invitationId:invite.invitationId}]})
  expect(acceptOfflineInvite(invite,keyPackage,box.secretKey,next,{ownerSigningPublicKey:encode(issuer.owner.publicKey),now},{ownerSigningPublicKey:encode(recipientOwner.publicKey),now})).toEqual(groupKey)
  expect((await request('group-offline-invite-ack',{ownerId:'recipient-owner',accountId:certificate.accountId,deviceId:certificate.deviceId,invitationId:invite.invitationId})).ok).toBe(true)
  const message=signMessagingEvent({version:1,roomId,authorAccountId:certificate.accountId,authorDeviceId:certificate.deviceId,opKey:'offline-member-post',membershipEpoch:2,keyEpoch:2,controlVersion:2,controlIndex:(commit.data as {controlIndex:number}).controlIndex,lamportTs:2,deviceCounter:1,previousEventDigest:null,messageClass:'text',routes:[],ciphertext:b64('new member ciphertext'),certificate},recipient.secretKey)
  expect((await f.request(reconnected,{op:'group-event-post',groupId:roomId,payload:{event:message}})).ok).toBe(true)
  const history=await request('group-event-sync',{ownerId:'recipient-owner',accountId:certificate.accountId})
  expect(history.ok).toBe(true)
  expect((history.data as {events:Array<{eventId:string}>}).events.map(event=>event.eventId).sort()).toEqual([ownerMessage.eventId,message.eventId].sort())
  const forgedCertificate=issueDeviceAuthorization({...certificate,accountId:issuer.certificate.accountId,deviceId:'forged-device'},recipientOwner.secretKey)
  const forged=signMessagingEvent({...message,certificate:forgedCertificate,authorAccountId:forgedCertificate.accountId,authorDeviceId:forgedCertificate.deviceId,opKey:'owner-namespace-forgery'},recipient.secretKey)
  expect((await f.request(reconnected,{op:'group-event-post',groupId:roomId,payload:{event:forged}})).error?.code).toBe('not_member')
  const removed={...next,version:3,membershipEpoch:3,keyEpoch:3,members:issuer.state.members}
  const removal=await f.request(f.phone,{op:'group-control-commit',groupId:roomId,payload:{opId:'remove-offline-recipient',expectedVersion:2,next:removed}})
  expect(removal.ok).toBe(true)
  expect((await request('group-event-sync',{ownerId:'recipient-owner',accountId:certificate.accountId})).ok).toBe(false)
  const stale=signMessagingEvent({...message,opKey:'removed-post',deviceCounter:2,previousEventDigest:messagingEventDigest(message),controlVersion:3,membershipEpoch:3,keyEpoch:3,controlIndex:(removal.data as {controlIndex:number}).controlIndex},recipient.secretKey)
  expect((await f.request(reconnected,{op:'group-event-post',groupId:roomId,payload:{event:stale}})).ok).toBe(false)
})

test('legacy rooms retain history; migration requires individual durable receipts before opting into the new cache',async()=>{
  const f=fixture();const groupId=await group(f);await authorize(f)
  for(let i=0;i<3;i++) expect((await f.request(f.phone,post(groupId,`legacy-${i}`))).ok).toBe(true)
  await f.request(f.phone,{op:'group-storage-capabilities',groupId,payload:{custody:1,readCoverage:1}})
  const exported=await f.request(f.cli,{op:'custody-migrate',payload:{ownerId:'owner',roomId:groupId}})
  const manifest=exported.data as {throughSeq:number;inventoryDigest:string;envelopes:CustodyEnvelope[]}
  expect(manifest.envelopes).toHaveLength(3)
  const rejected=await f.request(f.phone,{op:'group-storage-upgrade',groupId,payload:{v:1,migration:{throughSeq:manifest.throughSeq,inventoryDigest:manifest.inventoryDigest,deviceId:'L20'}}})
  expect(rejected.error?.code).toBe('storage_migration_required')
  expect(((await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,markRead:false}})).data as {msgs:unknown[]}).msgs).toHaveLength(3)
  await upgrade(f,groupId)
  const sync=await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,markRead:false,storageVersion:1}})
  expect(sync.data).toMatchObject({meta:{storageMode:'custody-v1'},historyIncomplete:true,historySources:['L20'],offlineBuffer:{used:0,limit:20,allOffline:false}})
  expect((await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,markRead:false}})).error?.code).toBe('upgrade_required')
})

test('nonmember L20 saves private ciphertext; online presence alone never acknowledges the send',async()=>{
  const f=fixture();const groupId=await group(f);await authorize(f);await upgrade(f,groupId)
  f.attachStorage(f.cli,false)
  let completed=false
  const sending=f.request(f.phone,post(groupId,'pending')).then(result=>{completed=true;return result})
  await new Promise(resolve=>setTimeout(resolve,10))
  expect(completed).toBe(false)
  const put=f.cli.events.find(event=>event.op==='custody-put')!
  expect(put).toBeDefined()
  const sync=await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,storageVersion:1,markRead:false}})
  expect((sync.data as {seq:number}).seq).toBe(0)
  f.send(f.cli,{op:'custody-ack',payload:f.store.put('owner',put.payload as CustodyEnvelope)})
  expect((await sending).ok).toBe(true)
  const envelope=put.payload as CustodyEnvelope
  const pulled=await f.request(f.phone,{op:'custody-get',payload:{ownerId:'forged',roomId:groupId,eventId:envelope.eventId,deviceId:'L20'}})
  expect(pulled.data).toEqual({...envelope,metadata:{...envelope.metadata,pendingPublication:false}})
})

test('all-offline sends stop at 20, reconnect drains only durable receipts and stale CLI close is fenced',async()=>{
  const f=fixture();const groupId=await group(f);await authorize(f);await upgrade(f,groupId)
  f.hub.onClose(f.cli)
  for(let i=0;i<20;i++) expect((await f.request(f.phone,post(groupId,`offline-${i}`))).data).toMatchObject({offlineBuffer:{used:i+1,limit:20,allOffline:true}})
  expect((await f.request(f.phone,post(groupId,'offline-21'))).error?.code).toBe('offline_buffer_full')
  const current=f.reconnect()
  expect((await f.request(current,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})).ok).toBe(true)
  const drainDeadline=Date.now()+2000
  while(f.hub.custody!.status('owner',groupId).used>0&&Date.now()<drainDeadline)await new Promise(resolve=>setTimeout(resolve,2))
  const synced=await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,storageVersion:1,markRead:false}})
  expect(synced.data).toMatchObject({offlineBuffer:{used:0,allOffline:false}})
  expect(f.store.inventory('owner',{roomId:groupId}).items).toHaveLength(20)
})

test('nonmember ciphertext access requires both owner authorization and an authenticated current device session',async()=>{
  const f=fixture();const groupId=await group(f)
  expect((await f.request(f.cli,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})).error?.code).toBe('owner_authorization_required')
  await authorize(f)
  expect((await f.request(f.cli,{op:'custody-device-hello',payload:{ownerId:'another-owner',custodyReady:true,blobReady:true}})).ok).toBe(false)
  const stranger=new Socket();const session=f.hub.register('stranger',new Socket())
  expect(f.hub.joinPhone(session.sid,session.token,stranger,'stranger-owner')).toBe(true)
  expect((await f.request(stranger,{op:'custody-get',payload:{ownerId:'owner',roomId:groupId,eventId:'unknown',deviceId:'L20'}})).ok).toBe(false)
})

test('configured quorum authority receives real Relay offline writes and releases; authority failure cannot fall back',async()=>{
  const database=new LocalSqliteControlStore(':memory:');const control=new MessagingControl(database)
  let closed=false;cleanup.push(()=>{if(!closed)database.close()})
  const f=fixture(control);const groupId=await group(f);await authorize(f);await upgrade(f,groupId)
  f.hub.onClose(f.cli)
  expect((await f.request(f.phone,post(groupId,'quorum'))).ok).toBe(true)
  expect(await control.status('owner',groupId)).toEqual({used:1,limit:20})
  const current=f.reconnect()
  await f.request(current,{op:'custody-device-hello',payload:{ownerId:'owner',custodyReady:true,blobReady:true}})
  await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,storageVersion:1,markRead:false}})
  expect(await control.status('owner',groupId)).toEqual({used:0,limit:20})
  f.hub.onClose(current);database.close();closed=true
  expect((await f.request(f.phone,post(groupId,'unavailable'))).ok).toBe(false)
  expect(f.hub.custody!.ledger.pending('owner',groupId)).toHaveLength(0)
})

test('a stable send retry cannot replace accepted ciphertext and old clients cannot post to upgraded rooms',async()=>{
  const f=fixture();const groupId=await group(f);await authorize(f);await upgrade(f,groupId);f.attachStorage(f.cli)
  const sent=await f.request(f.phone,post(groupId,'stable'))
  expect(sent.ok).toBe(true)
  expect((await f.request(f.phone,post(groupId,'stable'))).data).toMatchObject({seq:1,dedup:true})
  const conflict=post(groupId,'stable');(conflict.payload as {ct:string}).ct=b64('different')
  expect((await f.request(f.phone,conflict)).error?.code).toBe('event_conflict')
  const old=post(groupId,'old');delete(old.payload as {storageVersion?:number}).storageVersion
  expect((await f.request(f.phone,old)).error?.code).toBe('upgrade_required')
})

test('cross-owner file readers proxy only bounded ciphertext ranges to the capability host',async()=>{
  const f=fixture();await authorize(f);const token=readCapability(f)
  const reader=new Socket(),other=f.hub.register('reader-computer',new Socket())
  expect(f.hub.joinPhone(other.sid,other.token,reader,'another-owner')).toBe(true)
  f.cli.receive=envelope=>{
    if(envelope.op!=='vault-read')return
    expect(envelope.payload).toEqual({deviceId:'L20',token,offset:7,length:3})
    f.send(f.cli,{op:'vault-response',reqId:envelope.reqId,payload:{ok:true,data:{data:b64('xyz'),offset:7,fileKey:'must-not-forward'}}})
  }
  expect(await f.request(reader,{op:'vault-read',payload:{deviceId:'L20',token,offset:7,length:3}})).toMatchObject({ok:true,data:{data:b64('xyz'),offset:7}})
  const response=(reader.events.at(-1)!.payload as GroupResult).data as object
  expect(response).not.toHaveProperty('fileKey')
  expect((await f.request(reader,{op:'vault-read',payload:{deviceId:'L20',token,offset:0,length:262145}})).ok).toBe(false)
  expect((await f.request(reader,{op:'vault-read',payload:{deviceId:'L20',token:'',offset:0,length:3}})).ok).toBe(false)
})

test('a different device cannot forge the capability host reply and oversized host replies are rejected',async()=>{
  const f=fixture();await authorize(f);const token=readCapability(f),attacker=new Socket();f.hub.register('attacker',attacker)
  f.cli.receive=envelope=>{
    if(envelope.op!=='vault-read')return
    f.send(attacker,{op:'vault-response',reqId:envelope.reqId,payload:{ok:true,data:{data:b64('bad'),offset:0}}})
    f.send(f.cli,{op:'vault-response',reqId:envelope.reqId,payload:{ok:true,data:{data:b64('too large'),offset:0}}})
  }
  expect((await f.request(f.phone,{op:'vault-read',payload:{deviceId:'L20',token,offset:0,length:3}})).ok).toBe(false)
  expect((attacker.events.find(event=>event.op==='group-result')!.payload as GroupResult).error?.code).toBe('custody_forbidden')
})

test('re-registering a capability host CID does not disclose the bearer token to an unauthenticated socket',async()=>{
  const f=fixture();await authorize(f);const token=readCapability(f),impostor=new Socket();f.hub.register('L20',impostor)
  expect((await f.request(f.phone,{op:'vault-read',payload:{deviceId:'L20',token,offset:0,length:3}})).error?.code).toBe('blob_unavailable')
  expect(impostor.events.filter(envelope=>envelope.op==='vault-read')).toHaveLength(0)
})

test('sync hydrates migrated and newly stored history through the owner device without restoring Relay ciphertext',async()=>{
  const f=fixture();const groupId=await group(f);await authorize(f)
  for(let i=0;i<3;i++)await f.request(f.phone,post(groupId,`history-${i}`))
  await upgrade(f,groupId);f.attachStorage(f.cli)
  await f.request(f.phone,post(groupId,'new-history'))
  const synced=await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,storageVersion:1,markRead:false}})
  expect(synced.data).toMatchObject({historyIncomplete:false,msgs:[{seq:1,ct:b64('opaque ciphertext history-0')},{seq:2},{seq:3},{seq:4,ct:b64('opaque ciphertext new-history')}]})
  const history=(f.hub.groups as unknown as {groups:Map<string,{msgs:Array<{ct:string}>}>}).groups.get(groupId)!
  expect(history.msgs.every(message=>message.ct==='')).toBe(true)
  f.hub.onClose(f.cli)
  const missing=await f.request(f.phone,{op:'group-sync',groupId,payload:{groupId,storageVersion:1,markRead:false}})
  expect(missing.data).toMatchObject({msgs:[],historyIncomplete:true,gaps:[{from:1,to:4}]})
})
