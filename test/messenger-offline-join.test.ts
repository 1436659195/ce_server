import {expect,test} from 'bun:test'
import nacl from 'tweetnacl'
import {issueDeviceAuthorization} from '../src/shared/messaging-event'
import {createKeyPackage,verifyKeyPackage,createOfflineInvite,acceptOfflineInvite} from '../src/cli/messaging/key-packages'
const b64=(v:Uint8Array)=>Buffer.from(v).toString('base64')
const root=nacl.sign.keyPair(),issuer=nacl.sign.keyPair(),recipient=nacl.sign.keyPair(),box=nacl.box.keyPair()
const cert=(sign:typeof issuer,id:string,enc=box.publicKey)=>issueDeviceAuthorization({version:1,ownerId:'owner',accountId:id,deviceId:id,signingPublicKey:b64(sign.publicKey),encryptionPublicKey:b64(enc),serial:1,issuedAt:1,expiresAt:10000},root.secretKey)
const trust={ownerSigningPublicKey:b64(root.publicKey),now:100}
const room={roomId:'room',ownerId:'owner',version:2,membershipEpoch:2,keyEpoch:2,members:['manager','recipient']}
function fixture(){const kp=createKeyPackage({version:1,packageVersion:1,issuedAt:1,expiresAt:5000,certificate:cert(recipient,'recipient')},recipient.secretKey);const groupKey=nacl.randomBytes(32);const invite=createOfflineInvite({version:1,invitationId:'invite',roomId:'room',accountId:'recipient',deviceId:'recipient',membershipEpoch:2,keyEpoch:2,controlVersion:2,expiresAt:5000},kp,groupKey,cert(issuer,'manager'),issuer.secretKey);return{kp,groupKey,invite}}
test('authorized offline slot is bound to invited account, device and committed epochs',()=>{
 const f=fixture();expect(verifyKeyPackage(f.kp,trust)).toBe(true)
 const key=acceptOfflineInvite(f.invite,f.kp,box.secretKey,room,trust)
 expect(key).toEqual(f.groupKey)
 expect(()=>acceptOfflineInvite(f.invite,f.kp,box.secretKey,{...room,members:['manager']},trust)).toThrow('not_current_member')
 expect(()=>acceptOfflineInvite(f.invite,f.kp,box.secretKey,{...room,version:3,membershipEpoch:3,keyEpoch:3},trust)).toThrow('stale_invitation')
})
test('public key card grants no membership and expiration or revocation rejects slots',()=>{
 const f=fixture();expect(()=>acceptOfflineInvite(f.invite,f.kp,box.secretKey,room,{...trust,revokedSerials:[1]})).toThrow()
 expect(verifyKeyPackage(f.kp,{...trust,now:5000})).toBe(false)
 expect(()=>acceptOfflineInvite({...f.invite,accountId:'other'},f.kp,box.secretKey,room,trust)).toThrow()
})
