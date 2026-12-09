import { join } from 'node:path'
import { BlindVault } from './blind-vault'
import { BLOB_CHUNK_BYTES } from '../../shared/blob-protocol'

/** Only a completed owner E2EE handshake may call authorizeOwner. Read grants are transferable bearer capabilities. */
export class VaultApi {
  readonly vault: BlindVault
  private readonly owners = new Set<string>()
  private readonly maintenance: ReturnType<typeof setInterval>
  constructor(options: { directory: string; deviceId: string }) {
    this.vault = new BlindVault({ root: join(options.directory, 'vault'), deviceId: options.deviceId })
    this.maintenance = setInterval(() => { try { this.vault.gc() } catch { /* retry next maintenance cycle */ } }, 60_000)
    this.maintenance.unref?.()
  }
  authorizeOwner(ownerId: string): void { if (!ownerId) throw new Error('not_authorized'); this.owners.add(ownerId) }
  execute(actor: string, input: Record<string, unknown>): { ok: boolean; data?: unknown; error?: string } {
    try {
      if (!actor) throw new Error('not_authorized')
      const op = String(input.op ?? ''), token = String(input.token ?? ''), uploadId = String(input.uploadId ?? '')
      let data: unknown
      if (op === 'begin' || op === 'capability') {
        if (!this.owners.has(actor)) throw new Error('not_authorized')
        const roomId = String(input.roomId ?? '')
        if (!roomId || roomId.length > 512) throw new Error('invalid_room')
        const cipherHash = String(input.cipherHash ?? ''), cipherSize = Number(input.cipherSize)
        if (op === 'capability' && !this.vault.inventory(actor).some(item => item.cipherHash === cipherHash && item.cipherSize === cipherSize)) throw new Error('blob_expired')
        const expiresAt = Date.now() + (op === 'begin' ? 24 * 3600_000 : 7 * 24 * 3600_000)
        const grant = this.vault.issueCapability({ ownerId: actor, roomId, cipherHash, cipherSize, expiresAt, actions: op === 'begin' ? ['upload', 'claim', 'cancel'] : ['read', 'lease'] })
        data = op === 'begin' ? { ...this.vault.begin(grant, { requestId: String(input.requestId ?? ''), cipherHash, cipherSize, draftId: String(input.draftId ?? input.requestId ?? '') }), token: grant, deviceId: this.vault.deviceId, expiresAt } : { deviceId: this.vault.deviceId, token: grant, expiresAt }
      } else if (op === 'chunk') {
        if (typeof input.data !== 'string' || input.data.length > Math.ceil(BLOB_CHUNK_BYTES / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.data)) throw new Error('invalid_chunk')
        data = this.vault.chunk(token, uploadId, Number(input.offset), Buffer.from(input.data, 'base64'))
      } else if (op === 'finish') data = this.vault.finish(token, uploadId)
      else if (op === 'read') {
        const offset = Number(input.offset ?? 0), length = Number(input.length ?? BLOB_CHUNK_BYTES)
        if (!Number.isSafeInteger(length) || length < 1 || length > BLOB_CHUNK_BYTES) throw new Error('invalid_range')
        data = { data: Buffer.from(this.vault.read(token, { offset, length, protectMs: 60_000 })).toString('base64'), offset }
      } else if (op === 'claim') { this.vault.claim(token, String(input.messageRef ?? '')); data = {} }
      else if (op === 'cancel') { this.vault.cancel(token, uploadId); data = {} }
      else if (op === 'lease') data = this.vault.lease(token, input.ttlMs === undefined ? undefined : Number(input.ttlMs))
      else if (op === 'releaseLease') { this.vault.releaseLease(token, String(input.leaseId ?? '')); data = {} }
      else throw new Error('unsupported_vault_operation')
      return { ok: true, data }
    } catch (error) { return { ok: false, error: (error as Error).message } }
  }
  close(): void { clearInterval(this.maintenance); this.vault.close(); this.owners.clear() }
}
