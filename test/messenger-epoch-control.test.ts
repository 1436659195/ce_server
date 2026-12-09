import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {LocalSqliteControlStore} from '../src/relay/messaging/control-store'
import {MessagingControl} from '../src/relay/messaging/control'
import {SignedEventAuthority} from '../src/relay/messaging/events'
import {issueDeviceAuthorization,signMessagingEvent} from '../src/shared/messaging-event'
const b64=(v:Uint8Array)=>Buffer.from(v).toString('base64')
test('accepted old epoch remains idempotent but a removed member cannot submit a stale draft',async()=>{
 const store=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(store),authority=new SignedEventAuthority(control,{now:()=>100})
 try{
  await authority.initialize();const owner=nacl.sign.keyPair(),device=nacl.sign.keyPair(),box=nacl.box.keyPair()
  await authority.pinOwner('owner',b64(owner.publicKey))
  await control.createRoom('owner',{roomId:'room',ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:['author']},'create')
  const certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'author',deviceId:'device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:1,expiresAt:10000},owner.secretKey)
  const make=(opKey:string,counter:number)=>signMessagingEvent({version:1,roomId:'room',authorAccountId:'author',authorDeviceId:'device',opKey,membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:1,lamportTs:counter,deviceCounter:counter,previousEventDigest:null,messageClass:'text',routes:[],ciphertext:b64(new Uint8Array([counter])),certificate},device.secretKey)
  const e=make('one',1);expect((await authority.accept('owner',e)).duplicate).toBe(false)
  await control.commitRoom('owner',{opId:'remove',roomId:'room',expectedVersion:1,next:{roomId:'room',ownerId:'owner',version:2,membershipEpoch:2,keyEpoch:2,members:[]}})
  expect((await authority.accept('owner',e)).duplicate).toBe(true)
  await expect(authority.accept('owner',make('stale',2))).rejects.toThrow('stale_control_state')
  await expect(authority.pinOwner('owner',b64(device.publicKey))).rejects.toThrow('owner_pin_conflict')
 }finally{store.close()}
})
test('signed attachment acceptance requires actual owner custody before CAS, leaves no Relay body and hydrates after release',async()=>{
 const store=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(store),authority=new SignedEventAuthority(control,{now:()=>100})
 try{
  const owner=nacl.sign.keyPair(),device=nacl.sign.keyPair(),box=nacl.box.keyPair();await authority.pinOwner('owner',b64(owner.publicKey))
  await control.createRoom('owner',{roomId:'room',ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:['author']},'create')
  const certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'author',deviceId:'device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(box.publicKey),serial:1,issuedAt:1,expiresAt:10000},owner.secretKey)
  const input={version:1 as const,roomId:'room',authorAccountId:'author',authorDeviceId:'device',opKey:'file',membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:1,lamportTs:1,deviceCounter:1,previousEventDigest:null,messageClass:'file' as const,routes:[],ciphertext:b64(new Uint8Array([1,2,3])),certificate},event=signMessagingEvent(input,device.secretKey)
  await expect(authority.accept('owner',event)).rejects.toThrow('offline_files_unavailable')
  await expect(authority.accept('owner',event,async()=>{throw new Error('storage_failed')})).rejects.toThrow('storage_failed')
  expect(await authority.inventory('owner','room')).toEqual([])
  let saved:import('../src/shared/custody').CustodyEnvelope|undefined
  expect((await authority.accept('owner',event,async envelope=>{saved=envelope})).status).toBe('accepted')
  expect(await control.pending('owner','room')).toEqual([]);expect((await control.status('owner','room')).used).toBe(0)
  expect(saved?.metadata?.signedEvent).not.toHaveProperty('ciphertext')
  const result=await authority.sync('owner','room',async()=>saved!);expect(result.events).toEqual([event]);expect(result.gaps).toEqual([])
  expect((await authority.sync('owner','room')).gaps).toEqual([event.eventId])
  await authority.ackRead('room','reader',[event.eventId,'unknown'],'context_read');expect((await authority.readState('room'))[0].eventIds).toEqual([event.eventId])
  await expect(authority.accept('owner',signMessagingEvent({...input,opKey:'fork'},device.secretKey),async()=>{})).rejects.toThrow('device_event_fork')
 }finally{store.close()}
})
