import nacl from 'tweetnacl';
import { base64ToBytes, bytesToBase64 } from '../relay/base64';
import { createMessageCipher, openMessagingDatabase, type MessageCipher } from './keyStore';
import { issueDeviceAuthorization, messagingEventDigest, signMessagingEvent, signMessagingRequest, type SignedMessagingRevocation, type DeviceAuthorization, type MessagingEventInput, type SignedMessagingEvent } from './events';
import { acceptOfflineInvite, createOfflineInvite, createKeyPackage, type InviteRoomState, type KeyPackageLite, type OfflineInvite, type OfflineInviteBinding } from './keyPackages';
import type { DeviceTrust } from './events';

export interface SigningStorage { get(key: string): Promise<string | undefined>; put(key: string, value: string): Promise<void> }
export class MemorySigningStorage implements SigningStorage {
  readonly records = new Map<string, string>();
  async get(key: string) { return this.records.get(key); }
  async put(key: string, value: string) { this.records.set(key, value); }
}
class IndexedSigningStorage implements SigningStorage {
  async get(key: string): Promise<string | undefined> {
    const db = await openMessagingDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('keys', 'readonly').objectStore('keys').get(key);
      request.onsuccess = () => resolve(request.result as string | undefined);
      request.onerror = () => reject(request.error);
    });
  }
  async put(key: string, value: string): Promise<void> {
    const db = await openMessagingDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('keys', 'readwrite');
      tx.objectStore('keys').put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Signing identity storage aborted'));
    });
  }
}
interface SigningState {
  ownerSeed: string; signingSeed: string; encryptionSecret: string; deviceId: string;
  counter: number; lamport: number; previousDigest: string | null; nextSerial: number;
  certificates: Record<string, DeviceAuthorization>;
}
type EventDraft = Omit<MessagingEventInput, 'authorDeviceId' | 'deviceCounter' | 'previousEventDigest' | 'certificate'>;
const ownerQueues = new Map<string, Promise<unknown>>();
/** Secrets and the replayable operation journal are encrypted by native Keystore or a nonextractable browser key. */
export class MessagingSigningVault {
  private state?: SigningState;
  constructor(readonly ownerId: string, private readonly storage: SigningStorage = new IndexedSigningStorage(), private readonly cipher: MessageCipher = createMessageCipher()) {}
  private key(name: string) { return JSON.stringify(['ce.im.signing', this.ownerId, name]); }
  private async read<T>(name: string): Promise<T | undefined> {
    const key = this.key(name), record = await this.storage.get(key);
    return record ? JSON.parse(await this.cipher.open(key, record)) as T : undefined;
  }
  private async write(name: string, value: unknown): Promise<void> {
    const key = this.key(name);
    await this.storage.put(key, await this.cipher.seal(key, JSON.stringify(value)));
  }
  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = () => { this.state = undefined; return task(); };
    const operation = (ownerQueues.get(this.ownerId) ?? Promise.resolve()).then(async (): Promise<T> => {
      if (typeof navigator !== 'undefined' && navigator.locks) return await navigator.locks.request(`ce.im.signing:${this.ownerId}`, run) as T;
      return await run();
    });
    const tail = operation.catch(() => undefined);
    ownerQueues.set(this.ownerId, tail);
    void tail.then(() => { if (ownerQueues.get(this.ownerId) === tail) ownerQueues.delete(this.ownerId); });
    return operation;
  }
  private async load(): Promise<SigningState> {
    if (!this.state) {
      this.state = await this.read<SigningState>('identity');
      if (!this.state) {
        this.state = {
          ownerSeed: bytesToBase64(nacl.randomBytes(32)), signingSeed: bytesToBase64(nacl.randomBytes(32)),
          encryptionSecret: bytesToBase64(nacl.box.keyPair().secretKey), deviceId: `app_${crypto.randomUUID()}`,
          counter: 0, lamport: 0, previousDigest: null, nextSerial: 1, certificates: {},
        };
        await this.write('identity', this.state);
      }
    }
    return this.state;
  }
  ownerSigningPublicKey(): Promise<string> {
    return this.serialize(async () => bytesToBase64(nacl.sign.keyPair.fromSeed(base64ToBytes((await this.load()).ownerSeed)).publicKey));
  }
  private certificate(state: SigningState, accountId: string): DeviceAuthorization {
    const old = state.certificates[accountId];
    if (old && old.expiresAt > Date.now() + 24 * 3600_000) return old;
    const signing = nacl.sign.keyPair.fromSeed(base64ToBytes(state.signingSeed));
    const encryption = nacl.box.keyPair.fromSecretKey(base64ToBytes(state.encryptionSecret));
    const now = Date.now();
    return state.certificates[accountId] = issueDeviceAuthorization({
      version: 1, ownerId: this.ownerId, accountId, deviceId: state.deviceId,
      signingPublicKey: bytesToBase64(signing.publicKey), encryptionPublicKey: bytesToBase64(encryption.publicKey),
      serial: state.nextSerial++, issuedAt: now, expiresAt: now + 365 * 24 * 3600_000,
    }, nacl.sign.keyPair.fromSeed(base64ToBytes(state.ownerSeed)).secretKey);
  }
  deviceCertificate(accountId: string): Promise<DeviceAuthorization> {
    return this.serialize(async () => { const state = await this.load(); const certificate = this.certificate(state, accountId); await this.write('identity', state); return certificate; });
  }
  keyPackage(accountId: string): Promise<KeyPackageLite> {
    return this.serialize(async () => {
      const state = await this.load(), certificate = this.certificate(state, accountId), now = Date.now();
      const keyPackage = createKeyPackage({ version: 1, packageVersion: now, issuedAt: now, expiresAt: Math.min(certificate.expiresAt, now + 7 * 24 * 3600_000), certificate },
        nacl.sign.keyPair.fromSeed(base64ToBytes(state.signingSeed)).secretKey);
      await this.write('identity', state);
      return keyPackage;
    });
  }
  roomKeys(roomId: string): Promise<Record<number, string>> {
    return this.serialize(async () => await this.read<Record<number, string>>(`room-keys:${roomId}`) ?? {});
  }
  storeRoomKey(roomId: string, epoch: number, key: string): Promise<void> {
    return this.serialize(async () => {
      if (!Number.isSafeInteger(epoch) || epoch < 1 || base64ToBytes(key).length !== 32) throw new Error('Invalid room key');
      const keys = await this.read<Record<number, string>>(`room-keys:${roomId}`) ?? {};
      if (keys[epoch] && keys[epoch] !== key) throw new Error('room_key_conflict');
      keys[epoch] = key;
      await this.write(`room-keys:${roomId}`, keys);
    });
  }
  createInvite(binding: OfflineInviteBinding, keyPackage: KeyPackageLite, groupKey: Uint8Array, issuerAccountId: string): Promise<OfflineInvite> {
    return this.serialize(async () => {
      const key = `invitation:${binding.invitationId}`, old = await this.read<OfflineInvite>(key);
      if (old) return old;
      const state = await this.load(), certificate = this.certificate(state, issuerAccountId);
      const invite = await createOfflineInvite(binding, keyPackage, groupKey, certificate, nacl.sign.keyPair.fromSeed(base64ToBytes(state.signingSeed)).secretKey);
      await this.write('identity', state);
      await this.write(key, invite);
      return invite;
    });
  }
  acceptInvite(invite: OfflineInvite, keyPackage: KeyPackageLite, room: InviteRoomState, trust: DeviceTrust, recipientTrust: DeviceTrust): Promise<Uint8Array> {
    return this.serialize(async () => acceptOfflineInvite(invite, keyPackage, base64ToBytes((await this.load()).encryptionSecret), room, trust, recipientTrust));
  }
  authorizeDevice(input: { accountId: string; deviceId: string; signingPublicKey: string; encryptionPublicKey: string; serial: number }): Promise<DeviceAuthorization> {
    return this.serialize(async () => {
      const state = await this.load();
      if (base64ToBytes(input.signingPublicKey).length !== 32 || base64ToBytes(input.encryptionPublicKey).length !== 32 || !Number.isSafeInteger(input.serial) || input.serial < 1) throw new Error('Invalid device keys');
      const now = Date.now();
      return issueDeviceAuthorization({ ...input, version: 1, ownerId: this.ownerId, issuedAt: now, expiresAt: now + 365 * 24 * 3600_000 }, nacl.sign.keyPair.fromSeed(base64ToBytes(state.ownerSeed)).secretKey);
    });
  }
  signRequest(accountId: string, op: string, roomId: string, payload: Record<string, unknown>) {
    return this.serialize(async () => {
      const state = await this.load(), certificate = this.certificate(state, accountId);
      await this.write('identity', state);
      return signMessagingRequest(op, roomId, payload, certificate, nacl.sign.keyPair.fromSeed(base64ToBytes(state.signingSeed)).secretKey);
    });
  }
  roomRevocations(roomId: string): Promise<SignedMessagingRevocation[]> {
    return this.serialize(async () => await this.read<SignedMessagingRevocation[]>(`revocations:${roomId}`) ?? []);
  }
  storeRevocation(revocation: SignedMessagingRevocation): Promise<void> {
    return this.serialize(async () => {
      const key = `revocations:${revocation.roomId}`, all = await this.read<SignedMessagingRevocation[]>(key) ?? [];
      if (!all.some(item => item.eventId === revocation.eventId)) await this.write(key, [...all, revocation]);
    });
  }
  event(input: EventDraft): Promise<SignedMessagingEvent> {
    return this.serialize(async () => {
      const operationKey = JSON.stringify(['operation', input.roomId, input.opKey]);
      const existing = await this.read<SignedMessagingEvent>(operationKey);
      if (existing) return existing;
      const state = await this.load();
      const certificate = this.certificate(state, input.authorAccountId);
      const event = await signMessagingEvent({ ...input, authorDeviceId: state.deviceId, deviceCounter: ++state.counter,
        lamportTs: state.lamport = Math.max(state.lamport + 1, input.lamportTs), previousEventDigest: state.previousDigest, certificate },
      nacl.sign.keyPair.fromSeed(base64ToBytes(state.signingSeed)).secretKey);
      state.previousDigest = await messagingEventDigest(event);
      // Reserve the counter durably before a signed operation may leave the device.
      await this.write('identity', state);
      await this.write(operationKey, event);
      return event;
    });
  }
}
