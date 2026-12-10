import nacl from 'tweetnacl';
import { base64ToBytes, bytesToBase64 } from '../relay/base64';

/** Wire contract mirrored from CE shared/messaging-event.ts; canonical bytes are cross-platform golden tested. */
export interface DeviceAuthorization {
  version: 1; ownerId: string; accountId: string; deviceId: string;
  signingPublicKey: string; encryptionPublicKey: string; serial: number; issuedAt: number; expiresAt: number; signature: string;
}
export interface MessagingEventInput {
  version: 1; roomId: string; authorAccountId: string; authorDeviceId: string; opKey: string;
  membershipEpoch: number; keyEpoch: number; controlVersion: number; controlIndex: number; lamportTs: number;
  deviceCounter: number; previousEventDigest: string | null; messageClass: 'text' | 'file'; routes: string[];
  ciphertext: string; certificate: DeviceAuthorization; supersedes?: string;
}
export interface SignedMessagingEvent extends MessagingEventInput { eventId: string; ciphertextDigest: string; signature: string }
export interface DeviceTrust { ownerSigningPublicKey: string; now: number; revokedSerials?: number[] }
export type MessagingEventOp = 'group-owner-pin' | 'group-owner-trust-get' | 'group-device-revoke' | 'group-key-package-put' | 'group-key-package-get' | 'group-control-bootstrap' | 'group-control-commit' | 'group-control-get' | 'group-control-leave' | 'group-event-post' | 'group-event-sync' | 'group-event-inventory' | 'group-event-ack' | 'group-event-revoke' | 'group-event-proof' | 'group-offline-invite-put' | 'group-offline-invite-get' | 'group-offline-invite-ack';
const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
export async function messagingDigest(value: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', value as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}
export function decodeCanonicalBase64(value: string, length?: number): Uint8Array {
  if (typeof value !== 'string' || value.length > 2 * 1024 * 1024) throw new Error('invalid_base64');
  const bytes = base64ToBytes(value);
  if (bytesToBase64(bytes) !== value || length !== undefined && bytes.length !== length) throw new Error('invalid_base64');
  return bytes;
}
export function deviceAuthorizationBytes(c: Omit<DeviceAuthorization, 'signature'>): Uint8Array {
  return utf8(['ce.im.device-authorization', c.version, c.ownerId, c.accountId, c.deviceId, c.signingPublicKey, c.encryptionPublicKey, c.serial, c.issuedAt, c.expiresAt]);
}
export function issueDeviceAuthorization(c: Omit<DeviceAuthorization, 'signature'>, ownerSecret: Uint8Array): DeviceAuthorization {
  return { ...c, signature: bytesToBase64(nacl.sign.detached(deviceAuthorizationBytes(c), ownerSecret)) };
}
const identity = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\u0000-\u001f]/.test(v);
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;
export function verifyDeviceAuthorization(c: DeviceAuthorization, trust: DeviceTrust): boolean {
  try {
    return c.version === 1 && [c.ownerId, c.accountId, c.deviceId].every(identity) && positive(c.serial) &&
      Number.isSafeInteger(c.issuedAt) && c.issuedAt <= trust.now && Number.isSafeInteger(c.expiresAt) && c.expiresAt > trust.now &&
      !trust.revokedSerials?.includes(c.serial) && decodeCanonicalBase64(c.encryptionPublicKey, 32).length === 32 &&
      decodeCanonicalBase64(c.signingPublicKey, 32).length === 32 && nacl.sign.detached.verify(
        deviceAuthorizationBytes(c), decodeCanonicalBase64(c.signature, 64), decodeCanonicalBase64(trust.ownerSigningPublicKey, 32),
      );
  } catch { return false; }
}
export async function messagingEventId(roomId: string, authorSigningPublicKey: string, opKey: string): Promise<string> {
  return `evt_${await messagingDigest(utf8(['ce.im.event-id', 1, roomId, authorSigningPublicKey, opKey]))}`;
}
/** Fixed tuple order, UTF-8 JSON, no whitespace; every optional field has explicit null. */
export function messagingEventSigningBytes(e: Omit<SignedMessagingEvent, 'signature'>): Uint8Array {
  return utf8(['ce.im.event', e.version, e.eventId, e.roomId, e.authorAccountId, e.authorDeviceId, e.opKey,
    e.membershipEpoch, e.keyEpoch, e.controlVersion, e.controlIndex, e.lamportTs, e.deviceCounter, e.previousEventDigest,
    e.messageClass, e.routes, e.ciphertextDigest, e.ciphertext, e.supersedes ?? null,
    [...JSON.parse(new TextDecoder().decode(deviceAuthorizationBytes(e.certificate))), e.certificate.signature]]);
}
export async function signMessagingEvent(input: MessagingEventInput, secret: Uint8Array): Promise<SignedMessagingEvent> {
  const event = {
    ...input,
    eventId: await messagingEventId(input.roomId, input.certificate.signingPublicKey, input.opKey),
    ciphertextDigest: await messagingDigest(decodeCanonicalBase64(input.ciphertext)),
  };
  if (bytesToBase64(nacl.sign.keyPair.fromSecretKey(secret).publicKey) !== input.certificate.signingPublicKey) throw new Error('signing_key_mismatch');
  return { ...event, signature: bytesToBase64(nacl.sign.detached(messagingEventSigningBytes(event), secret)) };
}
export async function verifyMessagingEvent(e: SignedMessagingEvent, trust: DeviceTrust): Promise<boolean> {
  try {
    if (e.version !== 1 || ![e.roomId, e.authorAccountId, e.authorDeviceId, e.opKey].every(identity) ||
      ![e.membershipEpoch, e.keyEpoch, e.controlVersion, e.controlIndex, e.lamportTs, e.deviceCounter].every(positive) ||
      e.previousEventDigest !== null && !/^[a-f0-9]{64}$/.test(e.previousEventDigest) || !['text', 'file'].includes(e.messageClass) ||
      !Array.isArray(e.routes) || e.routes.length > 500 || !e.routes.every(identity) || new Set(e.routes).size !== e.routes.length ||
      e.supersedes !== undefined && !/^evt_[a-f0-9]{64}$/.test(e.supersedes)) return false;
    if (!verifyDeviceAuthorization(e.certificate, trust) || e.certificate.accountId !== e.authorAccountId ||
      e.certificate.deviceId !== e.authorDeviceId || e.eventId !== await messagingEventId(e.roomId, e.certificate.signingPublicKey, e.opKey) ||
      e.ciphertextDigest !== await messagingDigest(decodeCanonicalBase64(e.ciphertext))) return false;
    return nacl.sign.detached.verify(messagingEventSigningBytes(e), decodeCanonicalBase64(e.signature, 64), decodeCanonicalBase64(e.certificate.signingPublicKey, 32));
  } catch { return false; }
}
export async function messagingEventDigest(event: SignedMessagingEvent): Promise<string> {
  return messagingDigest(utf8([bytesToBase64(messagingEventSigningBytes(event)), event.signature]));
}

export interface MessagingRequestProof { certificate: DeviceAuthorization; issuedAt: number; nonce: string; signature: string }
export interface SignedMessagingRevocation { roomId: string; eventId: string; accountId: string; opKey: string; requestAuth: MessagingRequestProof; revokedAt: number; controlVersion: number; controlIndex: number }
function canonicalPayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalPayload);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== 'requestAuth' && item !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonicalPayload(item)]));
  return value;
}
export function messagingRequestSigningBytes(op: string, roomId: string | undefined, payload: Record<string, unknown>, proof: Omit<MessagingRequestProof, 'signature'>): Uint8Array {
  return utf8(['ce.im.request', 1, op, roomId ?? null, canonicalPayload(payload), proof.issuedAt, proof.nonce, [...JSON.parse(new TextDecoder().decode(deviceAuthorizationBytes(proof.certificate))), proof.certificate.signature]]);
}
export function signMessagingRequest(op: string, roomId: string | undefined, payload: Record<string, unknown>, certificate: DeviceAuthorization, secret: Uint8Array, now = Date.now()): Record<string, unknown> & { requestAuth: MessagingRequestProof } {
  const proof = { certificate, issuedAt: now, nonce: bytesToBase64(nacl.randomBytes(16)) };
  return { ...payload, requestAuth: { ...proof, signature: bytesToBase64(nacl.sign.detached(messagingRequestSigningBytes(op, roomId, payload, proof), secret)) } };
}
export function verifyMessagingRequest(op: string, roomId: string | undefined, payload: Record<string, unknown>, trust: DeviceTrust): boolean {
  try {
    const proof = payload.requestAuth as MessagingRequestProof;
    return Boolean(proof && Math.abs(trust.now - proof.issuedAt) <= 60_000 && decodeCanonicalBase64(proof.nonce, 16).length === 16 && verifyDeviceAuthorization(proof.certificate, trust) && nacl.sign.detached.verify(messagingRequestSigningBytes(op, roomId, payload, proof), decodeCanonicalBase64(proof.signature, 64), decodeCanonicalBase64(proof.certificate.signingPublicKey, 32)));
  } catch { return false; }
}

export interface MessagingEventProof { eventId: string; digest: string; header: Omit<SignedMessagingEvent, 'ciphertext'>; acceptedAt: number; controlIndex: number; state: { roomId: string; ownerId: string; version: number; membershipEpoch: number; keyEpoch: number; members: string[]; memberOwners?: Record<string, string> }; revocation?: SignedMessagingRevocation }
