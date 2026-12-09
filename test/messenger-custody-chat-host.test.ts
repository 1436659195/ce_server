import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {ChatHub} from '../src/cli/chat'
import {Hub} from '../src/relay/hub'
import {createRelayServer} from '../src/relay/server'
import {issueDeviceAuthorization,verifyMessagingRequest} from '../src/shared/messaging-event'
import {custodyEnvelopeForMessage} from '../src/shared/custody'
import type {GroupEnvelope} from '../src/shared/group'
const b64=(value:Uint8Array)=>Buffer.from(value).toString('base64')
async function until(check:()=>boolean){for(let i=0;i<100&&!check();i++)await Bun.sleep(5);expect(check()).toBe(true)}
test('ChatHub authorizes and renews a roomless host on the primary for multiple owners and after restart',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'custody-chat-host-')),box=nacl.box.keyPair(),roots=new Map(['a','b'].map(owner=>[owner,nacl.sign.keyPair()]));let chat!:ChatHub,challenge='',sequence=0,accepted=0,rejected=0
 const options={cid:'host',privKey:box.secretKey,pubKey:box.publicKey,statePath:join(directory,'chat.json'),sendEnvelope(env:GroupEnvelope){queueMicrotask(()=>{let ok=true,data:unknown={envelopes:[],items:[]};if(env.op==='custody-device-challenge'){challenge=`challenge-${++sequence}`;data={challenge,deviceId:'host',expiresAt:Date.now()+1000}}else if(env.op==='custody-device-hello'){const payload=env.payload as any,root=roots.get(payload.ownerId);ok=!!root&&payload.challenge===challenge&&verifyMessagingRequest(env.op,undefined,payload,{ownerSigningPublicKey:b64(root.publicKey),now:Date.now()});if(ok)accepted++;else rejected++}chat.onEnvelope({op:'group-result',payload:{reqId:env.reqId!,ok,data,error:ok?undefined:{code:'not_authorized',message:'invalid hello'}}})})}}
 chat=new ChatHub(options)
 try{
  expect((await chat.messageOperation({op:'custodyDeviceKeys'},'')).ok).toBe(false)
  for(const [owner,root] of roots){const keys=await chat.messageOperation({op:'custodyDeviceKeys'},owner);expect(keys.ok).toBe(true);const certificate=issueDeviceAuthorization({version:1,...keys.data as any,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},root.secretKey);expect(await chat.messageOperation({op:'custodyDeviceAuthorize',certificate,ownerSigningPublicKey:b64(root.publicKey)},owner)).toEqual({ok:true,data:{authorized:true}})}
  expect(chat.messenger.store.accounts()).toEqual([]);await until(()=>accepted===2)
  chat.custody.reconnect();await until(()=>accepted===4);expect(rejected).toBe(0)
  await chat.close();chat=new ChatHub(options);await until(()=>accepted===6);expect(chat.messenger.store.accounts()).toEqual([]);expect(rejected).toBe(0)
 }finally{await chat.close();rmSync(directory,{recursive:true,force:true})}
})
test('ChatHub signs the secondary custody handshake and returns released history on its source socket',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'custody-chat-secondary-')),box=nacl.box.keyPair(),root=nacl.sign.keyPair(),hub=new Hub(join(directory,'relay.json'),100,null,join(directory,'groups.json')),server=createRelayServer(hub)
 await new Promise<void>(resolve=>server.server.listen(0,'127.0.0.1',resolve))
 const url=`ws://127.0.0.1:${(server.server.address() as {port:number}).port}`,previous=process.env.CE_MESSAGING_RELAY_URLS;process.env.CE_MESSAGING_RELAY_URLS=url
 const chat=new ChatHub({cid:'host',privKey:box.secretKey,pubKey:box.publicKey,statePath:join(directory,'chat.json'),primaryRelayUrl:'wss://primary.invalid',sendEnvelope(){throw new Error('primary_down')}})
 if(previous===undefined)delete process.env.CE_MESSAGING_RELAY_URLS;else process.env.CE_MESSAGING_RELAY_URLS=previous
 try{
  const keys=await chat.messageOperation({op:'custodyDeviceKeys'},'owner');expect(keys.ok).toBe(true)
  await hub.messagingEvents!.authority.pinOwner('owner',b64(root.publicKey))
  const certificate=issueDeviceAuthorization({version:1,...keys.data as any,issuedAt:Date.now()-10,expiresAt:Date.now()+100000},root.secretKey)
  expect((await chat.messageOperation({op:'custodyDeviceAuthorize',certificate,ownerSigningPublicKey:b64(root.publicKey)},'owner')).ok).toBe(true)
  expect((await chat.messenger.request('custody-pending',undefined,{ownerId:'owner'})).ok).toBe(true);expect(hub.custody!.historySources('owner')).toEqual(['host'])
  const envelope=custodyEnvelopeForMessage('owner','room',{seq:1,ts:1,ct:'AQ==',from:{memberId:'m',name:'Member'}});chat.custody.store('owner').put('owner',envelope)
  expect((await hub.custody!.readPublished('owner','room',envelope.eventId,envelope.digest)).ciphertext).toBe(envelope.ciphertext)
 }finally{await chat.close();await server.close();rmSync(directory,{recursive:true,force:true})}
},5000)
