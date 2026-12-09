import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {MessengerEngine} from '../src/cli/messaging/engine'
import {MessengerStore} from '../src/cli/messaging/store'
import {issueDeviceAuthorization,verifyMessagingRequest} from '../src/shared/messaging-event'
const b64=(v:Uint8Array)=>Buffer.from(v).toString('base64')
test('roomless custodian has owner-authorized signing keys and can authenticate a physical host without any chat account',()=>{
 const box=nacl.box.keyPair(),root=nacl.sign.keyPair(),engine=new MessengerEngine({cid:'L20',directory:'/tmp/ce-custody-host-test',privateKey:box.secretKey,publicKey:box.publicKey,store:new MessengerStore(':memory:'),sendEnvelope(){}})
 try{
  const keys=engine.custodyDeviceKeys('owner');expect(engine.store.accounts()).toEqual([]);expect(engine.custodyDeviceKeys('owner')).toEqual(keys)
  const certificate=issueDeviceAuthorization({version:1,...keys,issuedAt:Date.now()-100,expiresAt:Date.now()+10000},root.secretKey)
  expect(()=>engine.custodyDeviceAuthorize({certificate,ownerSigningPublicKey:b64(root.publicKey)},'other-owner')).toThrow('invalid_device_authorization')
  expect(engine.custodyDeviceAuthorize({certificate,ownerSigningPublicKey:b64(root.publicKey)},'owner')).toEqual({authorized:true})
  const challenge={challenge:'socket-bound',deviceId:'L20',expiresAt:Date.now()+1000},hellos=engine.custodyDeviceHellos(challenge,{custodyReady:true,blobReady:true})
  expect(hellos).toHaveLength(1);expect(verifyMessagingRequest('custody-device-hello',undefined,hellos[0],{ownerSigningPublicKey:b64(root.publicKey),now:Date.now()})).toBe(true)
  expect(verifyMessagingRequest('custody-device-hello',undefined,{...hellos[0],challenge:'other-socket'},{ownerSigningPublicKey:b64(root.publicKey),now:Date.now()})).toBe(false)
  expect(()=>engine.custodyDeviceHellos({...challenge,deviceId:'other-host'},{custodyReady:true,blobReady:true})).toThrow('invalid_custody_challenge')
 }finally{engine.close()}
})
