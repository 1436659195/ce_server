import nacl from 'tweetnacl'
import { generateKeyPair, open, seal, sharedSecret } from '../../shared/crypto'
export interface GroupCryptoProvider {
  createGroup(): Uint8Array
  exportInvite(groupKey: Uint8Array, publicKey: Uint8Array): string
  acceptInvite(slot: string, privateKey: Uint8Array): Uint8Array
  rotateEpoch(): Uint8Array
  sealPayload(groupKey: Uint8Array, payload: unknown): string
  openPayload<T = unknown>(groupKey: Uint8Array, ciphertext: string): T
}
/** Existing ephemeral X25519 public key || NaCl secretbox key-slot format. */
export class EpochKeySlotProvider implements GroupCryptoProvider {
  createGroup(): Uint8Array { return nacl.randomBytes(32) }
  rotateEpoch(): Uint8Array { return this.createGroup() }
  exportInvite(groupKey: Uint8Array, publicKey: Uint8Array): string {
    const ephemeral = generateKeyPair(), ciphertext = seal(sharedSecret(ephemeral.privateKey, publicKey), groupKey)
    return Buffer.concat([ephemeral.publicKey, ciphertext]).toString('base64')
  }
  acceptInvite(slot: string, privateKey: Uint8Array): Uint8Array {
    const bytes = Buffer.from(slot, 'base64')
    if (bytes.length !== 32 + 24 + 16 + 32) throw new Error('invalid_key_slot')
    const key = open(sharedSecret(privateKey, bytes.subarray(0, 32)), bytes.subarray(32))
    if (key.length !== 32) throw new Error('invalid_group_key')
    return key
  }
  sealPayload(groupKey: Uint8Array, payload: unknown): string { return Buffer.from(seal(groupKey, new TextEncoder().encode(JSON.stringify(payload)))).toString('base64') }
  openPayload<T = unknown>(groupKey: Uint8Array, ciphertext: string): T { return JSON.parse(new TextDecoder().decode(open(groupKey, Buffer.from(ciphertext, 'base64')))) as T }
}
