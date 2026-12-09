import { createHash } from 'node:crypto'
import type { GroupStoredMsg } from './group'

/** Opaque message envelope. Custody authorization does not grant room membership or any decryption key. */
export interface CustodyEnvelope {
  ownerId: string
  roomId: string
  eventId: string
  digest: string
  ciphertext: string
  messageClass: 'text' | 'attachment' | 'control'
  metadata?: Record<string, unknown>
}
/** Only meaningful when received on the named device's authenticated current session. */
export interface CustodyAck {
  ownerId: string
  deviceId: string
  roomId: string
  eventId: string
  digest: string
  storedAt: number
}
export interface CustodyDeviceSession { ownerId: string; deviceId: string; sessionId: string }
export interface CustodyCapabilities { custodyReady: boolean; blobReady: boolean; capacityBytes?: number }
export interface OfflineBufferState { used: number; limit: 20 }
export interface OfflineRoomState extends OfflineBufferState { allOffline: boolean; storageReady: boolean; blobReady: boolean }
export type CustodyOp = 'custody-authorize' | 'custody-device-challenge' | 'custody-device-hello' | 'custody-heartbeat' | 'custody-pending'
  | 'custody-put' | 'custody-ack' | 'custody-get' | 'custody-inventory' | 'custody-response'
  | 'custody-migrate' | 'custody-migration-ack' | 'custody-commit' | 'custody-publication-status';
export interface CustodyMigrationManifest { throughSeq: number; baseSeq: number; count: number; inventoryDigest: string }

export class CustodyError extends Error {
  constructor(readonly code: string, message = code) { super(`${code}: ${message}`); this.name = 'CustodyError' }
}
export function custodyIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value)
}
function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 16) throw new CustodyError('invalid_envelope', 'metadata nesting exceeds limit')
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item, depth + 1)).join(',')}]`
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return `{${Object.keys(value).sort().filter(key => (value as Record<string,unknown>)[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string,unknown>)[key],depth + 1)}`).join(',')}}`
  }
  throw new CustodyError('invalid_envelope', 'metadata must contain JSON values')
}
export function validateCustodyEnvelope(envelope: CustodyEnvelope, maxCipherBytes: number): { metadataJson: string; fingerprint: string } {
  if (!envelope || !custodyIdentity(envelope.ownerId) || !custodyIdentity(envelope.roomId) || !custodyIdentity(envelope.eventId)
    || !['text','attachment','control'].includes(envelope.messageClass)) throw new CustodyError('invalid_envelope')
  if (typeof envelope.ciphertext !== 'string' || !envelope.ciphertext.length && envelope.messageClass !== 'control' || envelope.ciphertext.length > Math.ceil(maxCipherBytes / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(envelope.ciphertext)) throw new CustodyError('invalid_ciphertext')
  const bytes = Buffer.from(envelope.ciphertext,'base64')
  if (!bytes.length && envelope.messageClass !== 'control' || bytes.length > maxCipherBytes) throw new CustodyError('ciphertext_too_large')
  if (typeof envelope.digest !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.digest)
    || createHash('sha256').update(bytes).digest('hex') !== envelope.digest) throw new CustodyError('ciphertext_digest_mismatch')
  const metadataJson = canonicalJson(envelope.metadata ?? {})
  if (Buffer.byteLength(metadataJson) > 4096) throw new CustodyError('invalid_envelope', 'metadata exceeds limit')
  const {pendingPublication:_,...semanticMetadata}=envelope.metadata ?? {}
  const fingerprint = createHash('sha256').update(JSON.stringify([envelope.ownerId,envelope.roomId,envelope.eventId,envelope.messageClass,envelope.digest,canonicalJson(semanticMetadata)])).digest('hex')
  return { metadataJson, fingerprint }
}

/** The ciphertext and original public routing metadata are preserved without a room key. */
export function custodyEnvelopeForMessage(ownerId: string, roomId: string, message: GroupStoredMsg): CustodyEnvelope {
  const { ct, ...metadata } = message
  const baseId = message.eventId ?? `legacy:${roomId}:${message.seq}`
  return { ownerId,roomId,eventId:message.revokedAt ? `${baseId}:revoke:${message.revokedAt}` : baseId,
    digest:createHash('sha256').update(Buffer.from(ct,'base64')).digest('hex'),ciphertext:ct,
    messageClass:message.revokedAt ? 'control' : message.messageClass ?? 'control',metadata:{message:metadata} }
}

/** Canonical complete inventory digest; independent of page order and local receive order. */
export function custodyInventoryDigest(envelopes: CustodyEnvelope[]): string {
  const entries = envelopes.map(envelope => [envelope.roomId,envelope.eventId,validateCustodyEnvelope(envelope,64 * 1024).fingerprint])
    .sort((a,b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}
