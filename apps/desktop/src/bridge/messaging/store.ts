import { createMessageCipher, openMessagingDatabase, type MessageCipher } from './keyStore';
import type { MessagingMessage } from './types';
import { messagingEventDigest } from './events';

export interface EncryptedMessageRecord { key: string; accountId: string; roomId: string; seq: number; eventId?: string; ciphertext: string }
export interface MessageStorage {
  put(record: EncryptedMessageRecord): Promise<void>;
  get?(key: string): Promise<EncryptedMessageRecord | undefined>;
  list(accountId: string, roomId: string): Promise<EncryptedMessageRecord[]>;
}
export class MemoryMessageStorage implements MessageStorage {
  readonly records = new Map<string, EncryptedMessageRecord>();
  async put(record: EncryptedMessageRecord): Promise<void> { this.records.set(record.key, { ...record }); }
  async get(key: string): Promise<EncryptedMessageRecord | undefined> { const record = this.records.get(key); return record ? { ...record } : undefined; }
  async list(accountId: string, roomId: string): Promise<EncryptedMessageRecord[]> {
    return [...this.records.values()].filter(r => r.accountId === accountId && r.roomId === roomId).map(r => ({ ...r }));
  }
}
export class IndexedMessageStorage implements MessageStorage {
  async get(key: string): Promise<EncryptedMessageRecord | undefined> {
    const db = await openMessagingDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('records', 'readonly').objectStore('records').get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result as EncryptedMessageRecord | undefined);
    });
  }
  async put(record: EncryptedMessageRecord): Promise<void> {
    const db = await openMessagingDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('records', 'readwrite');
      tx.objectStore('records').put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Message cache write aborted'));
    });
  }
  async list(accountId: string, roomId: string): Promise<EncryptedMessageRecord[]> {
    const db = await openMessagingDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('records', 'readonly').objectStore('records').getAll();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve((request.result as EncryptedMessageRecord[]).filter(r => r.accountId === accountId && r.roomId === roomId));
    });
  }
}

/** Content is encrypted before storage; account locks also invalidate in-flight decrypted reads. */
export class EncryptedMessageStore {
  private locked = false;
  private generation = 0;
  private writes: Promise<unknown> = Promise.resolve();
  constructor(readonly accountId: string, private readonly storage: MessageStorage = typeof indexedDB === 'undefined' ? new MemoryMessageStorage() : new IndexedMessageStorage(), private readonly cipher: MessageCipher = createMessageCipher()) {}
  lock(): void { this.locked = true; this.generation++; }
  unlock(): void { this.locked = false; this.generation++; }
  private assertUnlocked(generation?: number): void {
    if (this.locked || (generation !== undefined && generation !== this.generation)) throw new Error('Messaging account locked');
  }
  async put(roomId: string, message: MessagingMessage): Promise<void> {
    this.assertUnlocked();
    const generation = this.generation;
    const write = this.writes.then(() => { this.assertUnlocked(generation); return this.putRecord(roomId, message); });
    this.writes = write.catch(() => undefined);
    return write;
  }
  private async putRecord(roomId: string, message: MessagingMessage): Promise<void> {
    this.assertUnlocked();
    const generation = this.generation;
    const key = JSON.stringify([this.accountId, roomId, message.eventId ?? message.seq]);
    const existing = this.storage.get ? await this.storage.get(key)
      : (await this.storage.list(this.accountId, roomId)).find(record => record.key === key);
    const previous = existing ? JSON.parse(await this.cipher.open(key, existing.ciphertext)) as MessagingMessage : undefined;
    this.assertUnlocked(generation);
    // Tombstones also cover legacy messages and survive reopening the cache.
    if (previous?.revoked && !message.revoked) return;
    if (message.eventId || message.revoked) {
      if (message.signedRevocation) {
        if (message.signedRevocation.eventId !== message.eventId || !message.revoked) throw new Error('event_identity_mismatch');
        message = { ...message, text: '消息已撤回', attachments: undefined, signedEvent: undefined };
      } else if (message.signedEvent) {
        if (message.eventId !== message.signedEvent.eventId) throw new Error('event_identity_mismatch');
        if (previous && (!previous.signedEvent || await messagingEventDigest(previous.signedEvent) !== await messagingEventDigest(message.signedEvent))) throw new Error('event_conflict');
      }
    }
    if (message.revoked) message = { ...message, text: '消息已撤回', attachments: undefined, quote: undefined, applicationMessage: Boolean(message.applicationMessage || message.application || previous?.application || previous?.applicationMessage), application: undefined };
    const ciphertext = await this.cipher.seal(key, JSON.stringify(message));
    this.assertUnlocked(generation);
    await this.storage.put({ key, accountId: this.accountId, roomId, seq: message.seq, ...(message.eventId ? { eventId: message.eventId } : {}), ciphertext });
  }
  async read(roomId: string): Promise<MessagingMessage[]> {
    this.assertUnlocked();
    const generation = this.generation;
    const records = await this.storage.list(this.accountId, roomId);
    const messages = await Promise.all(records.map(async r => JSON.parse(await this.cipher.open(JSON.stringify([this.accountId, roomId, r.eventId ?? r.seq]), r.ciphertext)) as MessagingMessage));
    this.assertUnlocked(generation);
    return messages.sort((a,b) => a.signedEvent && b.signedEvent
      ? a.signedEvent.membershipEpoch - b.signedEvent.membershipEpoch || a.signedEvent.lamportTs - b.signedEvent.lamportTs || a.eventId!.localeCompare(b.eventId!)
      : a.signedEvent ? 1 : b.signedEvent ? -1 : a.seq - b.seq);
  }
}
