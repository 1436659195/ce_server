import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Hub} from '../src/relay/hub'
import {createRelayServer} from '../src/relay/server'
import {LocalSqliteControlStore} from '../src/relay/messaging/control-store'
import {MessagingControl} from '../src/relay/messaging/control'
import {SignedEventAuthority} from '../src/relay/messaging/events'
import {MessengerEngine} from '../src/cli/messaging/engine'
import {MessengerStore} from '../src/cli/messaging/store'
import {MessagingRelayConnections} from '../src/cli/messaging/relay-connections'
import {issueDeviceAuthorization} from '../src/shared/messaging-event'
const b64=(v:Uint8Array)=>Buffer.from(v).toString('base64')
test('production CE pool uses real secondary GroupFrame socket after primary transport is unavailable',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'ce-relay-pool-')),db=new LocalSqliteControlStore(':memory:'),control=new MessagingControl(db),authority=new SignedEventAuthority(control),root=nacl.sign.keyPair(),box=nacl.box.keyPair(),hub=new Hub(join(directory,'relay.json'),100,null,join(directory,'groups.json'),control),server=createRelayServer(hub)
 await new Promise<void>(resolve=>server.server.listen(0,'127.0.0.1',resolve))
 const url=`ws://127.0.0.1:${(server.server.address() as {port:number}).port}`,connections=new MessagingRelayConnections({urls:[url],cid:'CE',timeoutMs:500}),engine=new MessengerEngine({cid:'CE',directory:join(directory,'ce'),privateKey:box.secretKey,publicKey:box.publicKey,store:new MessengerStore(':memory:'),relayPool:connections.pool,requestTimeoutMs:500,sendEnvelope(){throw new Error('primary_disconnected')}})
 try{
  engine.importIdentity({account:{id:'account',ownerId:'owner',name:'Account',createdAt:1},groups:{room:{memberId:'member',groupName:'Room',active:true,signedOnly:true,messengerApiVersion:1}}});engine.setKey('room',new Uint8Array(32).fill(3),1)
  const keys=engine.deviceKeys('account','room'),certificate=issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'member',deviceId:keys.deviceId,signingPublicKey:keys.signingPublicKey,encryptionPublicKey:keys.encryptionPublicKey,serial:keys.serial,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},root.secretKey)
  engine.deviceAuthorize({accountId:'account',roomId:'room',certificate,ownerSigningPublicKey:b64(root.publicKey)},'owner');await authority.pinOwner('owner',b64(root.publicKey));await control.createRoom('owner',{roomId:'room',ownerId:'owner',version:1,membershipEpoch:1,keyEpoch:1,members:['member'],memberOwners:{member:'owner'}},'bootstrap')
  engine.store.saveSetting('signed-room:room',await control.roomCommit('room'))
  const token=engine.authority.issue({accountIds:['account'],actions:['send','read','ack']}),ctx=engine.authority.resolve(token,'account','read')
  const receipt=await engine.send(ctx,{roomId:'room',text:'real secondary transport',opKey:'stable'})
  expect(receipt.state).toBe('accepted');expect(receipt.messageRef).toStartWith('evt_')
  const page=await engine.read(ctx,'room');expect(page.items.map(m=>m.text)).toEqual(['real secondary transport'])
  await engine.ack(ctx,{roomId:'room',coverageToken:page.coverageToken});expect((await authority.readState('room'))[0].eventIds).toEqual([receipt.messageRef])
  expect((await engine.send(ctx,{roomId:'room',text:'real secondary transport',opKey:'stable'})).messageRef).toBe(receipt.messageRef)
  const original=engine.store.message(receipt.messageRef)!.transport as import('../src/shared/messaging-event').SignedMessagingEvent
  await engine.revoke(ctx,{roomId:'room',messageRef:receipt.messageRef,opKey:'withdraw'})
  expect((await authority.revocations('room'))).toHaveLength(1);expect((await control.status('owner','room')).used).toBe(0)
  await engine.ingestSigned(original);expect(engine.store.message(receipt.messageRef)?.text).toBe('')
  expect((await engine.read(ctx,'room')).items[0].revokedAt).toBeGreaterThan(0)
 }finally{engine.close();connections.close();await server.close();db.close();rmSync(directory,{recursive:true,force:true})}
},5000)
test('pool configuration excludes duplicate primary address including default port and protocol spelling',async()=>{
 const {configuredMessagingRelayPool}=await import('../src/cli/messaging/relay-connections')
 expect(configuredMessagingRelayPool('CE',{CE_MESSAGING_RELAY_URLS:'["wss://relay.example/","wss://relay.example:443/"]'},'wss://relay.example')).toBeUndefined()
 expect(configuredMessagingRelayPool('CE',{CE_MESSAGING_RELAY_URLS:'["ws://relay.example:443/"]'},'wss://relay.example')).toBeUndefined()
})
test('concurrent authorization renewals share one handshake on each Relay socket',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'ce-relay-auth-')),hub=new Hub(join(directory,'relay.json'),100,null,join(directory,'groups.json')),server=createRelayServer(hub)
 await new Promise<void>(resolve=>server.server.listen(0,'127.0.0.1',resolve))
 let active=0,peak=0,calls=0
 const connections=new MessagingRelayConnections({urls:[`ws://127.0.0.1:${(server.server.address() as {port:number}).port}`],cid:'host',timeoutMs:500,onConnected:async channel=>{active++;peak=Math.max(peak,active);calls++;await channel.request('custody-device-challenge',undefined,{});await Bun.sleep(10);active--}})
 try{expect((await connections.request(0,'custody-device-challenge',undefined,{})).ok).toBe(true);await Promise.all([connections.pool.refreshAuthorization(),connections.pool.refreshAuthorization()]);expect(peak).toBe(1);expect(calls).toBe(2)}finally{connections.close();await server.close();rmSync(directory,{recursive:true,force:true})}
})
