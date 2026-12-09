import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { VaultApi } from '../src/cli/messaging/vault-api'
import { encryptBlob } from '../src/shared/blob-protocol'
test('owner uploads blind ciphertext; bearer read is scoped and unknown owners cannot mint grants', () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-api-'))
  const api = new VaultApi({ directory: root, deviceId: 'host' })
  try {
    const { manifest, cipherBytes } = encryptBlob(new TextEncoder().encode('private'), { name: 'a.txt', mime: 'text/plain' })
    const begin = { op: 'begin', roomId: 'private-room', requestId: 'draft', cipherHash: manifest.cipherHash, cipherSize: manifest.cipherSize }
    expect(api.execute('owner', begin).ok).toBe(false)
    api.authorizeOwner('owner')
    const upload = api.execute('owner', begin) as any
    expect(upload.ok).toBe(true)
    const token = upload.data.token
    expect(api.execute('owner', { op: 'chunk', token, uploadId: upload.data.uploadId, offset: 0, data: Buffer.from(cipherBytes).toString('base64') }).ok).toBe(true)
    expect(api.execute('owner', { op: 'finish', token, uploadId: upload.data.uploadId }).ok).toBe(true)
    const capability = api.execute('owner', { op: 'capability', roomId: 'private-room', cipherHash: manifest.cipherHash, cipherSize: manifest.cipherSize }) as any
    expect(api.execute('other', { ...begin, op: 'capability' }).ok).toBe(false)
    const result = api.execute('recipient', { op: 'read', token: capability.data.token, offset: 0, length: cipherBytes.length }) as any
    expect(Buffer.from(result.data.data, 'base64')).toEqual(Buffer.from(cipherBytes))
    expect(api.execute('recipient', { op: 'read', token, offset: 0, length: 10 }).ok).toBe(false)
    expect(api.execute('recipient', { op: 'read', token: capability.data.token, offset: 0, length: 262145 }).ok).toBe(false)
  } finally { api.close(); rmSync(root, { recursive: true, force: true }) }
})
