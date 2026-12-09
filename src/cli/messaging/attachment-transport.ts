import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { decryptBlob, encryptBlob, BLOB_CHUNK_BYTES, type GroupAttachmentV2 } from '../../shared/blob-protocol'
import type { GroupOp, GroupResult } from '../../shared/group'
import { BlindVault } from './blind-vault'
import { BlobService, type BlobAttachment, type BlobScope } from './blob-service'
import type { MessengerStore } from './store'
export const isBlindAttachment = (value: unknown): value is GroupAttachmentV2 => !!value && typeof value === 'object' && (value as GroupAttachmentV2).v === 2 && (value as GroupAttachmentV2).kind === 'blob'
interface Options { vault: BlindVault; blobs: BlobService; store?: MessengerStore; request(op: GroupOp, roomId: string | undefined, payload: unknown): Promise<GroupResult> }
/** Plaintext is only handled by the sending/receiving client. Host storage contains encrypted objects. */
export class AttachmentTransport {
  constructor(private readonly options: Options) {}
  encrypt(scope: BlobScope, bytes: Uint8Array, name: string, mime: string, requestId: string): GroupAttachmentV2 {
    const key = `blob-draft:${createHash('sha256').update(JSON.stringify([scope.accountId, scope.roomId, requestId])).digest('hex')}`
    const digest = createHash('sha256').update(bytes).update(JSON.stringify([name, mime])).digest('hex')
    const previous = this.options.store?.setting<{ digest: string; manifest: GroupAttachmentV2 }>(key)
    if (previous) { if (previous.digest !== digest) throw new Error('attachment_draft_conflict'); return previous.manifest }
    if (bytes.length > 10 * 1024 * 1024) throw new Error('attachment_too_large')
    const { manifest, cipherBytes } = encryptBlob(bytes, { name, mime })
    const expiresAt = Date.now() + 7 * 24 * 3600_000, vault = this.options.vault
    const token = vault.issueCapability({ ownerId: scope.ownerId, roomId: scope.roomId, cipherHash: manifest.cipherHash, cipherSize: manifest.cipherSize, actions: ['upload', 'claim'], expiresAt })
    vault.put(token, cipherBytes, { requestId: key, draftId: requestId })
    manifest.hosts = [{ deviceId: vault.deviceId, locatorVersion: 1 }]
    manifest.access = [{ deviceId: vault.deviceId, token: vault.issueCapability({ ownerId: scope.ownerId, roomId: scope.roomId, cipherHash: manifest.cipherHash, cipherSize: manifest.cipherSize, actions: ['read', 'lease'], expiresAt }), expiresAt }]
    this.options.store?.saveSetting(key, { digest, manifest })
    return manifest
  }
  prepareFiles(scope: BlobScope, paths: string[], draftId: string): GroupAttachmentV2[] {
    if (paths.length > 4) throw new Error('too_many_attachments')
    return paths.map((path, index) => this.encrypt(scope, readFileSync(path), basename(path), 'application/octet-stream', `${draftId}:${index}`))
  }
  claim(scope: BlobScope, manifest: GroupAttachmentV2, messageRef: string): void {
    if (!manifest.hosts.some(host => host.deviceId === this.options.vault.deviceId)) return
    const token = this.options.vault.issueCapability({ ownerId: scope.ownerId, roomId: scope.roomId, cipherHash: manifest.cipherHash, cipherSize: manifest.cipherSize, actions: ['claim'], expiresAt: Date.now() + 60_000 })
    this.options.vault.claim(token, messageRef)
  }
  async download(scope: BlobScope, manifest: GroupAttachmentV2): Promise<BlobAttachment> {
    if (!Number.isSafeInteger(manifest.cipherSize) || manifest.cipherSize < 40 || manifest.cipherSize > 10 * 1024 * 1024 + 40 || !Array.isArray(manifest.hosts) || !Array.isArray(manifest.access)) throw new Error('invalid_blob_manifest')
    let plain: Uint8Array | undefined
    for (const host of manifest.hosts.slice(0, 8)) {
      const access = manifest.access.find(cap => cap.deviceId === host.deviceId && cap.expiresAt > Date.now())
      if (!access) continue
      try {
        const bytes = new Uint8Array(manifest.cipherSize)
        for (let offset = 0; offset < bytes.length;) {
          const length = Math.min(BLOB_CHUNK_BYTES, bytes.length - offset)
          let chunk: Uint8Array
          if (host.deviceId === this.options.vault.deviceId) chunk = this.options.vault.read(access.token, { offset, length, protectMs: 60_000 })
          else {
            const result = await this.options.request('vault-read', scope.roomId, { deviceId: host.deviceId, token: access.token, offset, length })
            if (!result.ok) throw new Error(result.error?.code ?? 'blob_unavailable')
            const data = result.data as { data: string; offset: number }
            if (data.offset !== offset || typeof data.data !== 'string' || data.data.length > Math.ceil(length / 3) * 4) throw new Error('invalid_blob_range')
            chunk = Buffer.from(data.data, 'base64')
          }
          if (!chunk.length || chunk.length > length) throw new Error('invalid_blob_range')
          bytes.set(chunk, offset); offset += chunk.length
        }
        plain = decryptBlob(manifest, bytes); break
      } catch { /* retry another owner-authorized replica; partial plaintext never escapes */ }
    }
    if (!plain) throw new Error('blob_expired_or_unavailable')
    // Authorization is based on the verified manifest, not a global plainHash cache hit.
    const draft = this.options.blobs.begin(scope, scope.ownerId, { requestId: `received_${manifest.cipherHash}`, name: manifest.name, mime: manifest.mime, size: plain.length, hash: manifest.plainHash })
    if (draft.attachment) return draft.attachment
    for (let offset = draft.offset; offset < plain.length; offset += BLOB_CHUNK_BYTES) this.options.blobs.chunk(scope, scope.ownerId, { uploadId: draft.id, offset, data: Buffer.from(plain.subarray(offset, offset + BLOB_CHUNK_BYTES)).toString('base64') })
    return this.options.blobs.finish(scope, scope.ownerId, { uploadId: draft.id, hash: manifest.plainHash })
  }
}
