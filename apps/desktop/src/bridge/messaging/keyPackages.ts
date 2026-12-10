import nacl from 'tweetnacl'
import {bytesToBase64} from '../relay/base64'
import {deviceAuthorizationBytes,decodeCanonicalBase64,messagingDigest,verifyDeviceAuthorization,type DeviceAuthorization,type DeviceTrust} from './events'
import {generateKeyPair,open,seal,sharedSecret} from '../relay/crypto'
export interface KeyPackageLite {version:1;packageVersion:number;issuedAt:number;expiresAt:number;certificate:DeviceAuthorization;signature:string}
export interface OfflineInviteBinding {version:1;invitationId:string;roomId:string;accountId:string;deviceId:string;membershipEpoch:number;keyEpoch:number;controlVersion:number;expiresAt:number}
export interface OfflineInvite extends OfflineInviteBinding {packageDigest:string;slot:string;issuerCertificate:DeviceAuthorization;signature:string}
export interface InviteRoomState {roomId:string;ownerId:string;version:number;membershipEpoch:number;keyEpoch:number;members:string[];memberOwners?:Record<string,string>;memberProfiles?:Record<string,{accountId:string;name:string;deviceId?:string;signingDeviceId?:string;human:boolean;ownerId:string;roleCt?:string;roleRevision?:number;roleKeyEpoch?:number}>}
const utf8=(v:unknown)=>new TextEncoder().encode(JSON.stringify(v))
const b64=bytesToBase64
const concat=(a:Uint8Array,b:Uint8Array)=>{const out=new Uint8Array(a.length+b.length);out.set(a);out.set(b,a.length);return out}
const certificateTuple=(c:DeviceAuthorization)=>[...JSON.parse(new TextDecoder().decode(deviceAuthorizationBytes(c))),c.signature]
export function keyPackageSigningBytes(k:Omit<KeyPackageLite,'signature'>):Uint8Array{return utf8(['ce.im.key-package',k.version,k.packageVersion,k.issuedAt,k.expiresAt,certificateTuple(k.certificate)])}
export function createKeyPackage(input:Omit<KeyPackageLite,'signature'>,secret:Uint8Array):KeyPackageLite{if(b64(nacl.sign.keyPair.fromSecretKey(secret).publicKey)!==input.certificate.signingPublicKey)throw new Error('signing_key_mismatch');return{...input,signature:b64(nacl.sign.detached(keyPackageSigningBytes(input),secret))}}
export function verifyKeyPackage(k:KeyPackageLite,trust:DeviceTrust):boolean{try{return k.version===1&&Number.isSafeInteger(k.packageVersion)&&k.packageVersion>0&&Number.isSafeInteger(k.issuedAt)&&k.issuedAt<=trust.now&&Number.isSafeInteger(k.expiresAt)&&k.expiresAt>trust.now&&k.expiresAt<=k.certificate.expiresAt&&verifyDeviceAuthorization(k.certificate,trust)&&nacl.sign.detached.verify(keyPackageSigningBytes(k),decodeCanonicalBase64(k.signature,64),decodeCanonicalBase64(k.certificate.signingPublicKey,32))}catch{return false}}
export async function keyPackageDigest(k:KeyPackageLite):Promise<string>{return messagingDigest(utf8([b64(keyPackageSigningBytes(k)),k.signature]))}
function bindingTuple(i:OfflineInviteBinding):unknown[]{return[i.version,i.invitationId,i.roomId,i.accountId,i.deviceId,i.membershipEpoch,i.keyEpoch,i.controlVersion,i.expiresAt]}
export function offlineInviteSigningBytes(i:Omit<OfflineInvite,'signature'>):Uint8Array{return utf8(['ce.im.offline-invite',...bindingTuple(i),i.packageDigest,i.slot,certificateTuple(i.issuerCertificate)])}
export async function createOfflineInvite(binding:OfflineInviteBinding,k:KeyPackageLite,groupKey:Uint8Array,issuerCertificate:DeviceAuthorization,issuerSecret:Uint8Array):Promise<OfflineInvite> {
 if(groupKey.length!==32||binding.accountId!==k.certificate.accountId||binding.deviceId!==k.certificate.deviceId||binding.expiresAt>k.expiresAt||b64(nacl.sign.keyPair.fromSecretKey(issuerSecret).publicKey)!==issuerCertificate.signingPublicKey)throw new Error('invalid_invitation')
 const packageDigest=await keyPackageDigest(k),ephemeral=generateKeyPair(),payload=utf8(['ce.im.offline-slot',...bindingTuple(binding),packageDigest,b64(groupKey)])
 const slot=b64(concat(ephemeral.publicKey,seal(sharedSecret(ephemeral.privateKey,decodeCanonicalBase64(k.certificate.encryptionPublicKey,32)),payload)))
 const input={...binding,packageDigest,slot,issuerCertificate}
 return{...input,signature:b64(nacl.sign.detached(offlineInviteSigningBytes(input),issuerSecret))}
}
export async function verifyOfflineInvite(i:OfflineInvite,k:KeyPackageLite,room:InviteRoomState,trust:DeviceTrust,recipientTrust:DeviceTrust=trust):Promise<boolean> {try{
 if(i.version!==1||i.roomId!==room.roomId||i.controlVersion!==room.version||i.membershipEpoch!==room.membershipEpoch||i.keyEpoch!==room.keyEpoch||i.expiresAt<=trust.now||i.expiresAt>k.expiresAt||!room.members.includes(i.accountId)||!room.members.includes(i.issuerCertificate.accountId)||i.issuerCertificate.ownerId!==room.ownerId||i.accountId!==k.certificate.accountId||i.deviceId!==k.certificate.deviceId||i.packageDigest!==await keyPackageDigest(k)||!verifyKeyPackage(k,recipientTrust)||!verifyDeviceAuthorization(i.issuerCertificate,trust))return false
 return nacl.sign.detached.verify(offlineInviteSigningBytes(i),decodeCanonicalBase64(i.signature,64),decodeCanonicalBase64(i.issuerCertificate.signingPublicKey,32))
 }catch{return false}}
export async function acceptOfflineInvite(i:OfflineInvite,k:KeyPackageLite,recipientPrivateKey:Uint8Array,room:InviteRoomState,trust:DeviceTrust,recipientTrust:DeviceTrust=trust):Promise<Uint8Array> {
 if(!room.members.includes(i.accountId))throw new Error('not_current_member')
 if(i.controlVersion!==room.version||i.membershipEpoch!==room.membershipEpoch||i.keyEpoch!==room.keyEpoch)throw new Error('stale_invitation')
 if(!await verifyOfflineInvite(i,k,room,trust,recipientTrust)||b64(nacl.box.keyPair.fromSecretKey(recipientPrivateKey).publicKey)!==k.certificate.encryptionPublicKey)throw new Error('invalid_invitation')
 const bytes=decodeCanonicalBase64(i.slot);if(bytes.length<72)throw new Error('invalid_key_slot')
 const payload=JSON.parse(new TextDecoder().decode(open(sharedSecret(recipientPrivateKey,bytes.subarray(0,32)),bytes.subarray(32)))) as unknown[]
 const expected=['ce.im.offline-slot',...bindingTuple(i),i.packageDigest]
 if(!Array.isArray(payload)||JSON.stringify(payload.slice(0,-1))!==JSON.stringify(expected))throw new Error('invalid_key_slot_binding')
 return decodeCanonicalBase64(String(payload.at(-1)),32)
}
