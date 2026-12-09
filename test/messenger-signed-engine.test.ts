import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MessengerEngine} from '../src/cli/messaging/engine'
import {MessengerStore} from '../src/cli/messaging/store'
import {LocalSqliteControlStore} from '../src/relay/messaging/control-store'
import {MessagingControl} from '../src/relay/messaging/control'
import {SignedEventAuthority} from '../src/relay/messaging/events'
import {issueDeviceAuthorization} from '../src/shared/messaging-event'
import type {GroupEnvelope} from '../src/shared/group'
const b64=(v:Uint8Array)=>Buffer.from(v).toString('base64')
async function fixture(messageStore?:MessengerStore){
 const db=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(db),authority=new SignedEventAuthority(control),root=nacl.sign.keyPair(),box=nacl.box.keyPair(),sent:GroupEnvelope[]=[]
 await authority.pinOwner('owner',b64(root.publicKey));await control.createRoom('owner',{roomId:'room',ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:['member'],memberOwners:{member:'owner'}},'create')
 let unavailable=false
 const engine=new MessengerEngine({cid:'machine',privateKey:box.secretKey,publicKey:box.publicKey,directory:'/tmp/ce-signed-engine-fixture',store:messageStore??new MessengerStore(':memory:'),requestTimeoutMs:1000,sendEnvelope(envelope){sent.push(envelope);void(async()=>{try{let data:unknown={};switch(envelope.op){case'group-sync':data={msgs:[],seq:0,meta:{name:'Room',createdAt:1,createdBy:'owner'},members:[{memberId:'member',name:'Account',machineId:'machine'}],messengerApiVersion:1,messagingEventVersion:1};break;case'group-control-get':if(unavailable)throw new Error('quota_authority_unavailable');data=await control.roomCommit('room');break;case'group-owner-trust-get':data=await authority.trust('owner');break;case'group-event-sync':data={...await authority.sync('owner','room'),readState:[]};break;case'group-event-proof':data={proof:await authority.proof('room',(envelope.payload as any).eventId)};break;case'group-event-post':data=await authority.accept('owner',(envelope.payload as any).event);break;case'group-event-ack':{const p=envelope.payload as any;await authority.ackRead('room',p.accountId,p.eventIds,p.reason);break}case'group-post':throw new Error('legacy_bypass')}engine.onEnvelope({op:'group-result',payload:{reqId:envelope.reqId,ok:true,data}})}catch(error){engine.onEnvelope({op:'group-result',payload:{reqId:envelope.reqId,ok:false,error:{code:(error as Error).message,message:(error as Error).message}}})}})()}})
 engine.importIdentity({account:{id:'account',name:'Account',ownerId:'owner',createdAt:1},groups:{room:{memberId:'member',groupName:'Room',active:true}}});engine.setKey('room',new Uint8Array(32).fill(7))
 const token=engine.authority.issue({accountIds:['account'],actions:['send','read','ack']});const ctx=engine.authority.resolve(token,'account','read')
 return{engine,db,authority,root,ctx,sent,setUnavailable(){unavailable=true},close(){engine.close();db.close()}}
}
test('CE signs and publishes through actual control authority after owner authorizes independent device keys',async()=>{
 const f=await fixture();try{
  const input={roomId:'room',text:'signed message',opKey:'stable'}
  expect((await f.engine.send(f.ctx,input)).state).toBe('local-pending')
  expect(f.sent.some(e=>e.op==='group-post')).toBe(false)
  const keys=f.engine.deviceKeys('account','room'),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:keys.memberId!,deviceId:keys.deviceId,serial:keys.serial,signingPublicKey:keys.signingPublicKey,encryptionPublicKey:keys.encryptionPublicKey,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},f.root.secretKey)
  expect(()=>f.engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(f.root.publicKey)},'imposter')).toThrow('invalid_device_authorization')
  f.engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(f.root.publicKey)},'owner')
  const receipt=await f.engine.send(f.ctx,input);expect(receipt.state).toBe('accepted');expect(receipt.messageRef).toStartWith('evt_')
  expect(await f.engine.send(f.ctx,input)).toEqual(receipt)
  const page=await f.engine.read(f.ctx,'room');expect(page.items.map(m=>m.text)).toEqual(['signed message'])
  await f.engine.ack(f.ctx,{roomId:'room',coverageToken:page.coverageToken})
  expect(f.sent.some(e=>e.op==='group-event-ack')).toBe(true)
  f.setUnavailable();expect((await f.engine.send(f.ctx,{...input,opKey:'pending'})).state).toBe('local-pending')
  expect(f.sent.some(e=>e.op==='group-post')).toBe(false)
 }finally{f.close()}
})
test('send permission does not grant access to host filesystem paths',async()=>{const f=await fixture();try{await expect(f.engine.send(f.ctx,{roomId:'room',text:'file',files:['/etc/passwd'],opKey:'file'})).rejects.toThrow('not_authorized')}finally{f.close()}})

test('signed quotes survive pending outbox, authorization and authenticated history',async()=>{
 const f=await fixture();try{
  const quote={author:'搭档',text:'签名引用快照'},input={roomId:'room',text:'回复',quote,opKey:'signed-quote'}
  expect((await f.engine.send(f.ctx,input)).state).toBe('local-pending')
  expect(f.engine.store.outbox()[0].message.quote).toEqual(quote)
  const keys=f.engine.deviceKeys('account','room'),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:keys.memberId!,deviceId:keys.deviceId,serial:keys.serial,signingPublicKey:keys.signingPublicKey,encryptionPublicKey:keys.encryptionPublicKey,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},f.root.secretKey)
  f.engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(f.root.publicKey)},'owner')
  const receipt=await f.engine.send(f.ctx,input)
  expect(receipt.state).toBe('accepted')
  expect((await f.engine.read(f.ctx,'room')).items[0].quote).toEqual(quote)
  expect(JSON.stringify(f.sent.find(e=>e.op==='group-event-post')?.payload)).not.toContain(quote.text)
 }finally{f.close()}
})

test('signed opaque applications persist before authorization and retain authenticated identity on delivery',async()=>{
 const f=await fixture();try{
  const application={namespace:'example.opaque-app',version:1,payload:{body:'加密应用状态'}}
  const input={roomId:'room',text:'',application,opKey:'application'}
  expect((await f.engine.send(f.ctx,input)).state).toBe('local-pending')
  expect(f.engine.store.outbox()[0].message.application).toEqual(application)
  const keys=f.engine.deviceKeys('account','room'),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:keys.memberId!,deviceId:keys.deviceId,serial:keys.serial,signingPublicKey:keys.signingPublicKey,encryptionPublicKey:keys.encryptionPublicKey,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},f.root.secretKey)
  f.engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(f.root.publicKey)},'owner')
  const receipt=await f.engine.send(f.ctx,input)
  expect(receipt.state).toBe('accepted')
  const received=(await f.engine.read(f.ctx,'room')).items[0]
  expect(received.application).toEqual(application)
  expect(received.authorAccountId).toBe('account')
  expect(received.authorMemberId).toBe('member')
  expect(JSON.stringify(f.sent.find(e=>e.op==='group-event-post')?.payload)).not.toContain(application.namespace)
 }finally{f.close()}
})

test('Runtime subscribers see committed IM facts from an independent database connection',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'signed-im-commit-')),path=join(directory,'im.sqlite'),store=new MessengerStore(path),reader=new MessengerStore(path),f=await fixture(store)
 try{const keys=f.engine.deviceKeys('account','room'),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:keys.memberId!,deviceId:keys.deviceId,serial:keys.serial,signingPublicKey:keys.signingPublicKey,encryptionPublicKey:keys.encryptionPublicKey,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},f.root.secretKey);f.engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(f.root.publicKey)},'owner');let observed:string|undefined;f.engine.subscribe(event=>{if(event.kind==='message')observed=reader.message(event.messageRef!)?.text});expect((await f.engine.send(f.ctx,{roomId:'room',text:'committed before notification',opKey:'commit-boundary'})).state).toBe('accepted');expect(observed).toBe('committed before notification')}finally{reader.close();f.close();rmSync(directory,{recursive:true,force:true})}
})
