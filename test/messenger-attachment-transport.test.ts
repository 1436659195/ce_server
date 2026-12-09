import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AttachmentTransport } from '../src/cli/messaging/attachment-transport'
import { BlindVault } from '../src/cli/messaging/blind-vault'
import { BlobService, SqliteBlobStore } from '../src/cli/messaging/blob-service'
test('CE uploads one blind replica and imports verified received file under receiving account scope', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ce-blob-transport-')), vault = new BlindVault({ root: join(root, 'vault'), deviceId: 'host' }), store = new SqliteBlobStore(join(root, 'blobs.sqlite')), blobs = new BlobService(root, store)
  const transport = new AttachmentTransport({ vault, blobs, request: async () => { throw new Error('unexpected relay access') } })
  try {
    const manifest = transport.encrypt({ accountId: 'sender', roomId: 'room', ownerId: 'owner' }, Buffer.from('private file'), 'file.txt', 'text/plain', 'draft')
    expect(vault.inventory('owner')).toHaveLength(1)
    const result = await transport.download({ accountId: 'recipient', roomId: 'room', ownerId: 'other-owner' }, manifest)
    const received = blobs.bytes({ accountId: 'recipient', roomId: 'room', ownerId: 'other-owner' }, 'other-owner', result)
    expect(received.bytes.toString()).toBe('private file')
    expect(() => blobs.bytes({ accountId: 'sender', roomId: 'different-room', ownerId: 'owner' }, 'owner', result)).toThrow()
    expect(readFileSync(received.path).toString()).toBe('private file')
  } finally { vault.close(); store.close(); rmSync(root, { recursive: true, force: true }) }
})
