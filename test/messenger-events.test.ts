import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {issueDeviceAuthorization,signMessagingEvent,verifyMessagingEvent,messagingEventId,messagingEventSigningBytes} from '../src/shared/messaging-event'
const b64=(bytes:Uint8Array)=>Buffer.from(bytes).toString('base64')
const owner=nacl.sign.keyPair.fromSeed(new Uint8Array(32)),device=nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1)),encryption=nacl.box.keyPair.fromSecretKey(new Uint8Array(32).fill(2))
export const certificate=()=>issueDeviceAuthorization({version:1,ownerId:'owner',accountId:'account',deviceId:'device',signingPublicKey:b64(device.publicKey),encryptionPublicKey:b64(encryption.publicKey),serial:1,issuedAt:100,expiresAt:10000},owner.secretKey)
export const event=()=>signMessagingEvent({version:1,roomId:'room',authorAccountId:'account',authorDeviceId:'device',opKey:'operation',membershipEpoch:1,keyEpoch:1,controlVersion:1,controlIndex:1,lamportTs:1,deviceCounter:1,previousEventDigest:null,messageClass:'text',routes:['member'],ciphertext:b64(new Uint8Array([1,2,3])),certificate:certificate()},device.secretKey)
const trust={ownerSigningPublicKey:b64(owner.publicKey),now:1000}
test('event author is independently authorized by pinned owner and every semantic byte is signed',()=>{
 const e=event();expect(verifyMessagingEvent(e,trust)).toBe(true)
 expect(verifyMessagingEvent({...e,routes:['other']},trust)).toBe(false)
 expect(verifyMessagingEvent({...e,ciphertext:b64(new Uint8Array([1,2,4]))},trust)).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,ownerSigningPublicKey:b64(device.publicKey)})).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,revokedSerials:[1]})).toBe(false)
 expect(verifyMessagingEvent(e,{...trust,now:10000})).toBe(false)
})
test('event IDs use unambiguous tuple encoding and are stable for a persistent author operation',()=>{
 const e=event();expect(e.eventId).toBe(messagingEventId('room',b64(device.publicKey),'operation'))
 expect(messagingEventId('ab','c','d')).not.toBe(messagingEventId('a','bc','d'))
 expect(new TextDecoder().decode(messagingEventSigningBytes(e))).toContain('ce.im.event')
})
