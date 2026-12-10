import { base64ToBytes, bytesToBase64 } from '../relay/base64';

export interface MessageCipher {
  seal(context: string, plaintext: string): Promise<string>;
  open(context: string, ciphertext: string): Promise<string>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let database: Promise<IDBDatabase> | undefined;

export function openMessagingDatabase(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const request = indexedDB.open('ce_messaging_v1', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        database = undefined;
        reject(request.error);
      };
    });
  }
  return database;
}

/** Desktop WebView keys are nonextractable WebCrypto AES-GCM keys persisted in IndexedDB. */
export class WebMessageCipher implements MessageCipher {
  constructor(private readonly key: () => Promise<CryptoKey>) {}

  async seal(context: string, plaintext: string): Promise<string> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
      await this.key(),
      encoder.encode(plaintext),
    );
    return JSON.stringify({ v: 1, iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(bytes)) });
  }

  async open(context: string, ciphertext: string): Promise<string> {
    const envelope = JSON.parse(ciphertext) as { v: number; iv: string; ct: string };
    if (envelope.v !== 1) throw new Error('Unsupported encrypted message record');
    const plaintext = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: base64ToBytes(envelope.iv) as Uint8Array<ArrayBuffer>,
        additionalData: encoder.encode(context),
      },
      await this.key(),
      base64ToBytes(envelope.ct) as Uint8Array<ArrayBuffer>,
    );
    return decoder.decode(plaintext);
  }
}

async function browserKey(): Promise<CryptoKey> {
  const db = await openMessagingDatabase();
  return new Promise((resolve, reject) => {
    const read = db.transaction('keys', 'readonly').objectStore('keys').get('message-record-key');
    read.onerror = () => reject(read.error);
    read.onsuccess = async () => {
      if (read.result) {
        resolve(read.result as CryptoKey);
        return;
      }
      try {
        const generated = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
          'encrypt',
          'decrypt',
        ]);
        const tx = db.transaction('keys', 'readwrite');
        const store = tx.objectStore('keys');
        const latest = store.get('message-record-key');
        let chosen = generated;
        latest.onsuccess = () => {
          if (latest.result) chosen = latest.result as CryptoKey;
          else store.put(generated, 'message-record-key');
        };
        tx.oncomplete = () => resolve(chosen);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('Message key transaction aborted'));
      } catch (error) {
        reject(error);
      }
    };
  });
}

export function createMessageCipher(): MessageCipher {
  let key: Promise<CryptoKey> | undefined;
  return new WebMessageCipher(() => {
    if (!key) {
      key =
        typeof indexedDB === 'undefined'
          ? crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
          : browserKey();
    }
    return key;
  });
}
