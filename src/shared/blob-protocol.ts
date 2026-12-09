import { createHash } from 'node:crypto'
import nacl from 'tweetnacl'
import { open, seal } from './crypto'
export const BLOB_V2_CIPHER = 'xsalsa20-poly1305' as const
export const BLOB_CHUNK_BYTES = 256 * 1024
export interface BlobHost { deviceId: string; locatorVersion: number }
export interface BlobReadCapability { deviceId: string; token: string; expiresAt: number }
/** This whole manifest belongs only inside the room ciphertext. Vaults receive ciphertext, never this value. */
export interface GroupAttachmentV2 {
  v: 2; kind: 'blob'; cipher: typeof BLOB_V2_CIPHER
  cipherHash: string; plainHash: string; fileKey: string; cipherSize: number; plainSize: number
  name: string; mime: string; hosts: BlobHost[]; access: BlobReadCapability[]
}
export interface BlobCustodyReceipt { deviceId: string; ownerId: string; cipherHash: string; cipherSize: number; storedAt: number }
export function blobHash(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex') }
function metadata(name: string, mime: string): void {
  if(typeof name!=='string'||!name.trim()||name.length>180||/[/\\\x00-\x1f\x7f]/.test(name)||name==='.'||name==='..')throw new Error('invalid_blob_name')
  if(typeof mime!=='string'||!mime||mime.length>160||/[\x00-\x1f\x7f]/.test(mime))throw new Error('invalid_blob_mime')
}
export function encryptBlob(plainBytes: Uint8Array, options: { name: string; mime: string; hosts?: BlobHost[]; access?: BlobReadCapability[] }): { manifest: GroupAttachmentV2; cipherBytes: Uint8Array } {
  metadata(options.name,options.mime)
  const key=nacl.randomBytes(32),cipherBytes=seal(key,plainBytes)
  return {cipherBytes,manifest:{v:2,kind:'blob',cipher:BLOB_V2_CIPHER,cipherHash:blobHash(cipherBytes),plainHash:blobHash(plainBytes),fileKey:Buffer.from(key).toString('base64'),cipherSize:cipherBytes.length,plainSize:plainBytes.length,name:options.name,mime:options.mime,hosts:options.hosts??[],access:options.access??[]}}
}
export function decryptBlob(manifest: GroupAttachmentV2, cipherBytes: Uint8Array): Uint8Array {
  if(manifest.v!==2||manifest.kind!=='blob'||manifest.cipher!==BLOB_V2_CIPHER||!Number.isSafeInteger(manifest.cipherSize)||!Number.isSafeInteger(manifest.plainSize)||manifest.plainSize<0||manifest.cipherSize!==manifest.plainSize+40)throw new Error('invalid_blob_manifest')
  metadata(manifest.name,manifest.mime)
  if(cipherBytes.length!==manifest.cipherSize||blobHash(cipherBytes)!==manifest.cipherHash)throw new Error('cipher_hash_mismatch')
  if(!/^[A-Za-z0-9+/]{43}=$/.test(manifest.fileKey))throw new Error('invalid_file_key')
  const key=Buffer.from(manifest.fileKey,'base64')
  const plain=open(key,cipherBytes)
  if(plain.length!==manifest.plainSize||blobHash(plain)!==manifest.plainHash)throw new Error('plain_hash_mismatch')
  return plain
}
