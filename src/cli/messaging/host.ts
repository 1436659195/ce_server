import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { GroupEnvelope } from '../../shared/group'
import type { MessagingAccount, MessagingMessage } from '../../shared/messaging'
import type { DeviceAuthorization, SignedMessagingEvent } from '../../shared/messaging-event'
import { AttachmentTransport, isBlindAttachment } from './attachment-transport'
import { BlobService, SqliteBlobStore, type BlobAttachment, type BlobScope, type BlobUploadRequest, type LegacyBlobUpload } from './blob-service'
import { CustodyClient } from './custody-client'
import { MessengerEngine, type MessagingIdentity } from './engine'
import { actionForOperation, executeMessagingOperation, messagingActions } from './local-api'
import { configuredMessagingRelayPool, type MessagingRelayChannel } from './relay-connections'
import { VaultApi } from './vault-api'

export interface MessagingHostOptions {
  directory: string
  cid: string
  privateKey: Uint8Array
  publicKey: Uint8Array
  sendEnvelope(envelope: GroupEnvelope): void
  primaryRelayUrl?: string
  environment?: Record<string, string | undefined>
  syncIntervalMs?: number
  initialSyncDelayMs?: number
  requestTimeoutMs?: number
}
export interface MessagingLegacySnapshot {
  sourceId: string
  identities: MessagingIdentity[]
  keys: Array<{ roomId: string; key: Uint8Array | string; epoch?: number }>
  closedRooms?: string[]
}
export type MessagingOperationResult = { ok: boolean; data?: unknown; error?: string }
type ControlListener = (roomId: string, payload: unknown, event: SignedMessagingEvent) => void | Promise<void>

/** Owns communication independently of application executors, models and their registries. */
export class MessagingHost {
  readonly engine: MessengerEngine
  readonly vaultApi: VaultApi
  readonly blobStore: SqliteBlobStore
  readonly blobs: BlobService
  readonly attachmentTransport: AttachmentTransport
  readonly custody: CustodyClient
  private readonly controlListeners = new Set<ControlListener>()
  private readonly syncTimer: ReturnType<typeof setInterval>
  private readonly initialSyncTimer: ReturnType<typeof setTimeout>
  private custodyAuthorization: Promise<void> = Promise.resolve()
  private syncing?: Promise<void>
  private closed = false

  constructor(readonly options: MessagingHostOptions) {
    const { directory, cid } = options
    this.vaultApi = new VaultApi({ directory, deviceId: cid })
    this.blobStore = new SqliteBlobStore(join(directory, 'attachments.sqlite'))
    this.blobs = new BlobService(dirname(directory), this.blobStore)
    this.engine = new MessengerEngine({
      cid, directory, privateKey: options.privateKey, publicKey: options.publicKey,
      sendEnvelope: options.sendEnvelope, requestTimeoutMs: options.requestTimeoutMs,
      relayPool: configuredMessagingRelayPool(cid, options.environment ?? process.env, options.primaryRelayUrl, {
        onConnected: channel => this.authorizeCustodySource(channel),
        onEnvelope: (envelope, send) => this.onEnvelope(envelope, send),
      }),
      onControlMessage: async (roomId, payload, event) => { for (const listener of this.controlListeners) await listener(roomId, payload, event) },
      signedHistory: roomId => this.custody.published(roomId).flatMap(envelope => envelope.metadata?.signedEvent ? [{ ...envelope.metadata.signedEvent as SignedMessagingEvent, ciphertext: envelope.ciphertext }] : []),
      prepareFiles: async (accountId, roomId, paths, draftId) => this.attachmentTransport.prepareFiles(this.scope(accountId, roomId), paths, draftId),
      prepareAttachments: (accountId, roomId, message) => this.prepareIncomingAttachments(accountId, roomId, message),
      onMessageAccepted: (accountId, roomId, attachments, messageRef) => {
        for (const attachment of attachments) if (isBlindAttachment(attachment)) this.attachmentTransport.claim(this.scope(accountId, roomId), attachment, messageRef)
      },
    })
    this.attachmentTransport = new AttachmentTransport({ vault: this.vaultApi.vault, blobs: this.blobs, store: this.engine.store, request: (op, room, payload) => this.engine.request(op, room, payload) })
    this.custody = new CustodyClient({
      directory, deviceId: cid, send: options.sendEnvelope,
      request: (op, room, payload) => this.engine.requestPrimary(op, room, payload),
      authorize: ownerId => this.authorizePrimaryCustody(ownerId),
      renewSources: () => this.engine.options.relayPool?.refreshAuthorization(),
      onPublished: envelope => { if (envelope.metadata?.signedEvent) void this.engine.ingestSigned({ ...envelope.metadata.signedEvent as SignedMessagingEvent, ciphertext: envelope.ciphertext }).catch(() => {}) },
    })
    for (const ownerId of this.engine.store.setting<string[]>('custody-authorized-owners') ?? []) {
      this.vaultApi.authorizeOwner(ownerId); this.custody.authorizeOwner(ownerId)
    }
    this.syncTimer = setInterval(() => { void this.bootSync() }, options.syncIntervalMs ?? 60_000)
    this.syncTimer.unref?.()
    this.initialSyncTimer = setTimeout(() => { void this.bootSync() }, options.initialSyncDelayMs ?? 5_000)
    this.initialSyncTimer.unref?.()
  }

  subscribeControl(listener: ControlListener): () => void {
    this.controlListeners.add(listener)
    return () => this.controlListeners.delete(listener)
  }

  /** Import only missing communication facts, once per legacy source. Subsequent writes belong here. */
  importLegacy(snapshot: MessagingLegacySnapshot): { imported: boolean } {
    if (!snapshot.sourceId) throw new Error('legacy_source_required')
    const marker = `legacy-import:${createHash('sha256').update(snapshot.sourceId).digest('hex')}`
    if (this.engine.store.setting(marker)) return { imported: false }
    this.engine.store.transaction(() => {
      for (const roomId of snapshot.closedRooms ?? []) this.engine.store.saveSetting(`legacy-closed-room:${roomId}`, true)
      for (const identity of snapshot.identities) {
        const existing = this.engine.store.account(identity.account.id)
        if (existing?.ownerId && identity.account.ownerId && existing.ownerId !== identity.account.ownerId) throw new Error('legacy_account_conflict')
        if (existing?.disabled) continue
        if (!existing && identity.account.disabled) { this.engine.createAccount(identity.account); continue }
        const groups = existing ? this.engine.identity(existing.id).groups : {}
        const missing = Object.fromEntries(Object.entries(identity.groups).filter(([roomId]) => !groups[roomId] && !this.engine.store.setting(`signed-room:${roomId}`)))
        this.engine.importIdentity({ account: existing ?? identity.account, groups: missing })
      }
      for (const { roomId, key, epoch } of snapshot.keys) {
        if (this.engine.store.setting(`signed-room:${roomId}`)) continue
        try { this.engine.key(roomId, epoch) } catch { this.engine.setKey(roomId, key, epoch) }
      }
      this.engine.store.saveSetting(marker, { completedAt: Date.now(), version: 1 })
    })
    return { imported: true }
  }

  importLegacyUploads(records: Iterable<LegacyBlobUpload>): number { return this.blobStore.importLegacyUploads(records) }

  /** The authenticated owner may address an account by ID, unique name or room member alias. */
  account(nameOrId: string, actor: string, includeDisabled = false): MessagingAccount {
    if (!actor) throw new Error('not_authorized')
    const owned = this.engine.store.accounts().filter(account => account.ownerId === actor && (includeDisabled || !account.disabled))
    const exact = owned.find(account => account.id === nameOrId)
    if (exact) return exact
    const matches = owned.filter(account => account.name === nameOrId || account.legacyBotId === nameOrId || !account.disabled && Object.values(this.engine.identity(account.id).groups).some(binding => binding.memberId === nameOrId))
    if (matches.length !== 1) throw new Error('account_not_found_or_ambiguous')
    return matches[0]
  }

  scope(accountId: string, roomId: string): BlobScope {
    this.engine.assertAccountOpen(accountId)
    const account = this.engine.identity(accountId).account
    if (!account.ownerId || !this.engine.store.membership(accountId, roomId)?.active) throw new Error('not_authorized')
    return { accountId, roomId, ownerId: account.ownerId }
  }

  communicationScope(nameOrId: string, actor: string, roomId?: string): BlobScope {
    const account = this.account(nameOrId, actor), groups = this.engine.identity(account.id).groups
    const selected = roomId ?? (Object.keys(groups).length === 1 ? Object.keys(groups)[0] : undefined)
    if (!selected || !groups[selected]) throw new Error('room_required')
    return { accountId: account.id, roomId: selected, ownerId: actor }
  }

  upload(nameOrId: string, actor: string, request: BlobUploadRequest & { groupId?: string }, roomId?: string): unknown {
    const upload = 'uploadId' in request ? this.blobStore.upload(request.uploadId) : undefined
    const scope = this.communicationScope(nameOrId, actor, roomId ?? request.groupId ?? upload?.roomId)
    this.engine.assertAccountOpen(scope.accountId)
    if (!this.engine.store.membership(scope.accountId, scope.roomId)?.active) throw new Error('not_member')
    switch (request.action) {
      case 'begin': return this.blobs.begin(scope, actor, request)
      case 'inline': return this.blobs.inline(scope, actor, request)
      case 'chunk': return this.blobs.chunk(scope, actor, request)
      case 'finish': return this.blobs.finish(scope, actor, request)
      case 'cancel': this.blobs.cancel(scope, actor, request.uploadId); return { cancelled: true }
      default: throw new Error('unsupported_upload_operation')
    }
  }

  readAttachment(nameOrId: string, actor: string, attachment: Pick<BlobAttachment, 'id' | 'kind'>, offset: number, length: number, roomId?: string) {
    const upload = this.blobStore.upload(attachment.id)
    const scope = this.communicationScope(nameOrId, actor, roomId ?? upload?.roomId)
    return this.blobs.read(scope, actor, attachment, offset, length)
  }

  encryptAttachment(accountId: string, roomId: string, bytes: Uint8Array, name: string, mime: string, requestId: string) {
    return this.attachmentTransport.encrypt(this.scope(accountId, roomId), bytes, name, mime, requestId)
  }

  async prepareIncomingAttachments(accountId: string, roomId: string, message: MessagingMessage): Promise<MessagingMessage> {
    if (!message.attachments?.some(isBlindAttachment)) return message
    if (!this.engine.store.visibleMessage(accountId, message.ref) || message.roomId !== roomId) throw new Error('not_visible')
    const ownerId = this.engine.identity(accountId).account.ownerId
    if (!ownerId) throw new Error('not_authorized')
    const scope = this.communicationScope(accountId, ownerId, roomId), attachments: NonNullable<MessagingMessage['attachments']> = []
    const received: BlobAttachment[] = []
    const unavailableAttachments: Array<{ name: string; reason: string }> = []
    for (const attachment of message.attachments) {
      if (!isBlindAttachment(attachment)) { attachments.push(attachment); continue }
      try {
        const copy = await this.attachmentTransport.download(scope, attachment)
        received.push(copy)
        attachments.push(copy)
      } catch { unavailableAttachments.push({ name: attachment.name, reason: 'unavailable_or_expired' }) }
    }
    if (!this.engine.store.visibleMessage(accountId, message.ref) || this.engine.store.message(message.ref)?.revokedAt) throw new Error('not_visible')
    if (received.length) this.blobs.claim(scope, ownerId, received)
    return { ...message, attachments, ...(unavailableAttachments.length ? { unavailableAttachments } : {}) }
  }

  /** Tunnel authentication supplies actor. Request bodies never establish identity. */
  async operation(body: Record<string, unknown>, actor: string): Promise<MessagingOperationResult> {
    let token: string | undefined
    try {
      if (this.closed) throw new Error('messenger_closed')
      if (!actor) throw new Error('not_authorized')
      const op = String(body.op ?? '')
      if (op === 'accounts') return { ok: true, data: this.engine.store.accounts().filter(account => account.ownerId === actor) }
      if (op === 'accountCreate') return { ok: true, data: this.engine.createAccount({ name: String(body.name ?? ''), id: typeof body.accountId === 'string' ? body.accountId : undefined, ownerId: actor, deviceId: this.options.cid }) }
      if (op === 'custodyDeviceKeys') return { ok: true, data: this.engine.custodyDeviceKeys(actor) }
      if (op === 'custodyDeviceAuthorize') {
        const data = this.engine.custodyDeviceAuthorize({ certificate: body.certificate as DeviceAuthorization, ownerSigningPublicKey: String(body.ownerSigningPublicKey ?? '') }, actor)
        this.vaultApi.authorizeOwner(actor); this.custody.authorizeOwner(actor)
        return { ok: true, data }
      }
      if (op === 'prepareStorageUpgrade') {
        const roomId = typeof body.roomId === 'string' ? body.roomId.trim() : ''
        if (!roomId) throw new Error('room_required')
        // Custody authenticates the host for this owner and Relay checks room ownership.
        // A storage device does not need a chat account, room key or membership.
        return { ok: true, data: await this.custody.prepareStorageUpgrade(actor, roomId) }
      }
      const account = this.account(String(body.accountId ?? body.botId ?? body.name ?? ''), actor, op === 'accountClose')
      if (op === 'deviceKeys') return { ok: true, data: this.engine.deviceKeys(account.id, typeof body.roomId === 'string' ? body.roomId : undefined) }
      if (op === 'deviceAuthorize') return { ok: true, data: this.engine.deviceAuthorize({ accountId: account.id, roomId: String(body.roomId ?? ''), certificate: body.certificate as DeviceAuthorization, ownerSigningPublicKey: String(body.ownerSigningPublicKey ?? '') }, actor) }
      if (op === 'acceptInvites') return { ok: true, data: await this.engine.acceptInvites(account.id) }
      if (op === 'upload') return { ok: true, data: this.upload(account.id, actor, body.request as BlobUploadRequest, typeof body.roomId === 'string' ? body.roomId : undefined) }
      if (op === 'attachment') return { ok: true, data: this.readAttachment(account.id, actor, (body.attachment ?? { id: body.attachmentId, kind: 'upload' }) as Pick<BlobAttachment, 'id' | 'kind'>, Number(body.offset ?? 0), Number(body.length ?? 262144), typeof body.roomId === 'string' ? body.roomId : undefined) }
      token = this.engine.authority.issue({ accountIds: [account.id], actions: messagingActions })
      const ctx = this.engine.authority.resolve(token, account.id, actionForOperation(op), typeof body.roomId === 'string' ? body.roomId : undefined)
      return { ok: true, data: await executeMessagingOperation(this.engine, ctx, body) }
    } catch (error) { return { ok: false, error: (error as Error).message } }
    finally { if (token) this.engine.authority.revoke(token) }
  }

  /** Reconnect and sync every active communication account regardless of executor state. */
  bootSync(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.syncing) return this.syncing
    this.custody.reconnect()
    const operation = Promise.allSettled(this.engine.store.accounts().filter(account => !account.disabled).map(async account => {
      const token = this.engine.authority.issue({ accountIds: [account.id], actions: messagingActions })
      try {
        const ctx = this.engine.authority.resolve(token, account.id, 'read')
        if (this.engine.store.setting(`account-closing:${account.id}`)) { await this.engine.closeAccount(ctx); return }
        await this.engine.reconcileJoins(account.id)
        await this.engine.acceptInvites(account.id).catch(() => undefined)
        if (this.closed) return
        await Promise.allSettled(Object.keys(this.engine.identity(account.id).groups).map(roomId => this.engine.sync(ctx, roomId)))
      } finally { this.engine.authority.revoke(token) }
    })).then(() => {}).finally(() => { if (this.syncing === operation) this.syncing = undefined })
    this.syncing = operation
    return operation
  }

  onEnvelope(envelope: GroupEnvelope, sendSameSocket = this.options.sendEnvelope): void {
    if (this.closed) return
    this.custody.onEnvelope(envelope, sendSameSocket)
    if (envelope.op === 'vault-read') {
      sendSameSocket({ op: 'vault-response', reqId: envelope.reqId, payload: this.vaultApi.execute('capability-reader', { ...envelope.payload as Record<string, unknown>, op: 'read' }) })
      return
    }
    this.engine.onEnvelope(envelope)
  }

  private authorizePrimaryCustody(ownerId: string): Promise<void> {
    const operation = this.custodyAuthorization.catch(() => {}).then(async () => {
      const challenge = await this.engine.requestPrimary('custody-device-challenge', undefined, {})
      if (!challenge.ok) throw new Error(challenge.error?.code ?? 'custody_challenge_failed')
      const hello = this.engine.custodyDeviceHellos(challenge.data as { challenge: string; deviceId: string; expiresAt: number }, { custodyReady: true, blobReady: true }).find(value => value.ownerId === ownerId)
      const result = await this.engine.requestPrimary('custody-device-hello', undefined, hello ?? { ownerId, custodyReady: true, blobReady: true })
      if (!result.ok) throw new Error(result.error?.code ?? 'custody_authorization_failed')
    })
    this.custodyAuthorization = operation.catch(() => {})
    return operation
  }

  private async authorizeCustodySource(channel: MessagingRelayChannel): Promise<void> {
    const challenge = await channel.request('custody-device-challenge', undefined, {})
    if (!challenge.ok) throw new Error(challenge.error?.code ?? 'custody_challenge_failed')
    const hellos = this.engine.custodyDeviceHellos(challenge.data as { challenge: string; deviceId: string; expiresAt: number }, { custodyReady: true, blobReady: true })
    for (const hello of hellos) {
      const result = await channel.request('custody-device-hello', undefined, hello)
      if (!result.ok) throw new Error(result.error?.code ?? 'custody_authorization_failed')
      const ownerId = String(hello.ownerId)
      this.vaultApi.authorizeOwner(ownerId); this.custody.authorizeOwner(ownerId, false)
      await this.custody.restore(ownerId, channel)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    clearInterval(this.syncTimer); clearTimeout(this.initialSyncTimer)
    this.custody.close(); this.engine.close(); this.blobStore.close(); this.vaultApi.close(); this.controlListeners.clear()
  }
}
