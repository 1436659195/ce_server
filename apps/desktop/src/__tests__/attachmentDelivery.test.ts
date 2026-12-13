import { describe, expect, it, vi } from 'vitest';
import { AttachmentDraftCache, encryptBlob, readManifestBytes } from '../bridge/attachments/vaultTransport';

describe('attachment delivery across retries and devices', () => {
  it('reads the sender vault using the capability in the encrypted message', async () => {
    const bytes = new TextEncoder().encode('from another owner');
    const { manifest, cipherBytes } = await encryptBlob(bytes, { name: 'note.txt', mime: 'text/plain' });
    manifest.hosts.push({ deviceId: 'sender-device', locatorVersion: 1 });
    manifest.access.push({ deviceId: 'sender-device', token: 'sender-read-grant', expiresAt: Date.now() + 60000 });
    const readRange = vi.fn(async (capability, offset, length) => {
      expect(capability.token).toBe('sender-read-grant');
      expect(capability.deviceId).toBe('sender-device');
      return cipherBytes.slice(offset, offset + length);
    });
    expect(await readManifestBytes({ manifest, roomId: 'room', hosts: [], readRange })).toEqual(bytes);
    expect(readRange).toHaveBeenCalledOnce();
  });

  it('rejects corrupt data returned through the relay', async () => {
    const { manifest } = await encryptBlob(new Uint8Array([1, 2]), { name: 'f', mime: 'x' });
    manifest.hosts.push({ deviceId: 'sender', locatorVersion: 1 });
    manifest.access.push({ deviceId: 'sender', token: 'grant', expiresAt: Date.now() + 60000 });
    await expect(readManifestBytes({ manifest, roomId: 'room', hosts: [],
      readRange: async () => new Uint8Array(manifest.cipherSize),
    })).rejects.toThrow('附件已过期或暂不可用');
  });

  it('keeps exactly the same encrypted manifest when a message acknowledgement is lost', async () => {
    const cache = new AttachmentDraftCache();
    const upload = vi.fn(async () => ({ ...(await encryptBlob(new Uint8Array([1]), { name: 'f', mime: 'x' })), drafts: [] }));
    const first = await cache.prepare('op', 'same-message', upload);
    const retry = await cache.prepare('op', 'same-message', upload);
    expect(retry).toBe(first);
    expect(upload).toHaveBeenCalledOnce();
    await expect(cache.prepare('op', 'changed-message', upload)).rejects.toThrow('保持原正文和附件');
  });

  it('allows another upload attempt after upload failure', async () => {
    const cache = new AttachmentDraftCache();
    await expect(cache.prepare('op', 's', async () => { throw new Error('offline'); })).rejects.toThrow('offline');
    const upload = vi.fn(async () => ({ ...(await encryptBlob(new Uint8Array([1]), { name: 'f', mime: 'x' })), drafts: [] }));
    await cache.prepare('op', 's', upload);
    expect(upload).toHaveBeenCalledOnce();
  });
});
