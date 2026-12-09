import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { GroupEnvelope, GroupOp, GroupResult } from '../../shared/group'
import { custodyInventoryDigest, type CustodyEnvelope, type CustodyAck } from '../../shared/custody'
import { CustodyStore } from './custody'
interface Options {
  directory: string; deviceId: string
  onPublished?(envelope: CustodyEnvelope): void
  send(envelope: GroupEnvelope): void
  request(op: GroupOp, roomId: string | undefined, payload: unknown): Promise<GroupResult>
  authorize?(ownerId:string):Promise<void>
  renewSources?():void|Promise<void>
}
export interface CustodyChannel {send(envelope:GroupEnvelope):void;request(op:GroupOp,roomId:string|undefined,payload:unknown):Promise<GroupResult>}
/** Owner-authorized ciphertext custodian. It never receives room keys or calls a model. */
export class CustodyClient {
  private readonly stores = new Map<string, CustodyStore>()
  private readonly trustedOwners = new Set<string>()
  private readonly timer: ReturnType<typeof setInterval>
  private closed = false
  private readonly renewing=new Map<string,Promise<void>>()
  constructor(private readonly options: Options) {
    this.timer = setInterval(() => this.reconnect(), 30_000); this.timer.unref?.()
  }
  authorizeOwner(ownerId: string, connect=true): void {
    if (!ownerId || this.closed) return
    this.trustedOwners.add(ownerId); this.store(ownerId)
    if(connect)void this.hello(ownerId).catch(() => {})
  }
  store(ownerId: string): CustodyStore {
    if (!this.trustedOwners.has(ownerId)) throw new Error('custody_forbidden')
    let store = this.stores.get(ownerId)
    if (!store) { store = new CustodyStore(join(this.options.directory, 'custody', `${createHash('sha256').update(ownerId).digest('hex')}.sqlite`), { ownerId, deviceId: this.options.deviceId }); this.stores.set(ownerId, store) }
    return store
  }
  private async call(op: GroupOp, ownerId: string, payload: Record<string, unknown> = {}, roomId?: string,channel?:CustodyChannel): Promise<any> {
    if (!this.trustedOwners.has(ownerId) || this.closed) throw new Error('custody_forbidden')
    const result = await (channel?.request??this.options.request)(op, roomId, { ...payload, ownerId })
    if (!result.ok) throw new Error(`${result.error?.code}: ${result.error?.message}`)
    return result.data
  }
  private async hello(ownerId: string): Promise<void> {
    const active=this.renewing.get(ownerId);if(active)return active
    const operation=(async()=>{if(this.options.authorize)await this.options.authorize(ownerId);else await this.call('custody-device-hello', ownerId, { custodyReady: true, blobReady: true });await this.restore(ownerId)})()
    this.renewing.set(ownerId,operation);try{await operation}finally{this.renewing.delete(ownerId)}
  }
  /** A source already authenticated this socket; recover quarantined commits and pending quota there. */
  async restore(ownerId:string,channel?:CustodyChannel):Promise<void>{
    if (this.closed) return
    const store = this.store(ownerId), pending = store.pendingPublications(ownerId)
    for (let i = 0; i < pending.length; i += 500) {
      const data = await this.call('custody-publication-status', ownerId, { items: pending.slice(i, i + 500) },undefined,channel)
      if (this.closed) return
      for (const item of data.items ?? []) if (item.published) { store.publish(ownerId, item.roomId, item.eventId, item.digest); const envelope = store.get(ownerId, item.roomId, item.eventId); if (envelope) this.publishToConsumer(envelope) }
    }
    const data = await this.call('custody-pending', ownerId,{},undefined,channel)
    if (this.closed) return
    for (const envelope of data.envelopes ?? []) this.receive(envelope,channel?.send)
  }
  private publishToConsumer(envelope: CustodyEnvelope): void { try { this.options.onPublished?.(envelope) } catch { /* storage receipt is independent of a local chat consumer */ } }
  published(roomId?: string): CustodyEnvelope[] {
    const envelopes: CustodyEnvelope[] = []
    for (const [owner, store] of this.stores) {
      let after = 0
      for (;;) { const page = store.inventory(owner, { roomId, after, limit: 1000 }); for (const item of page.items) { const envelope = store.get(owner, item.roomId, item.eventId); if (envelope) envelopes.push(envelope) }; if (!page.hasMore) break; after = page.cursor }
    }
    return envelopes
  }
  reconnect(): void { if (!this.closed){for (const owner of this.trustedOwners) void this.hello(owner).catch(() => {});void Promise.resolve(this.options.renewSources?.()).catch(()=>{})} }
  private receive(envelope: CustodyEnvelope,sendSameSocket=this.options.send): void {
    if (!this.trustedOwners.has(envelope?.ownerId)) return
    const ack = this.store(envelope.ownerId).put(envelope.ownerId, envelope)
    if (envelope.metadata?.pendingPublication !== true) this.publishToConsumer(envelope)
    sendSameSocket({ op: 'custody-ack', groupId: envelope.roomId, payload: ack })
  }
  onEnvelope(envelope: GroupEnvelope,sendSameSocket=this.options.send): void {
    if (this.closed) return
    const payload = envelope.payload as any
    if (!payload || !this.trustedOwners.has(payload.ownerId)) return
    try {
      if (envelope.op === 'custody-authorize' && payload.authorized) { void (async()=>{await this.renewing.get(payload.ownerId)?.catch(()=>{});if(!this.closed)await this.hello(payload.ownerId)})().catch(() => {}); return }
      if (envelope.op === 'custody-put') { this.receive(payload,sendSameSocket); return }
      const store = this.store(payload.ownerId)
      if (envelope.op === 'custody-commit') { store.publish(payload.ownerId, payload.roomId, payload.eventId, payload.digest); const published = store.get(payload.ownerId, payload.roomId, payload.eventId); if (published) this.publishToConsumer(published); return }
      let data: unknown
      if (envelope.op === 'custody-get') data = store.get(payload.ownerId, payload.roomId, payload.eventId)
      else if (envelope.op === 'custody-inventory') data = store.inventory(payload.ownerId, { roomId: payload.roomId, after: payload.after, limit: payload.limit })
      else return
      sendSameSocket({ op: 'custody-response', reqId: envelope.reqId, payload: { ok: true, data } })
    } catch (error) {
      // Never acknowledge a failed disk write or digest conflict.
      if (envelope.op === 'custody-get' || envelope.op === 'custody-inventory') sendSameSocket({ op: 'custody-response', reqId: envelope.reqId, payload: { ok: false, error: (error as Error).message } })
    }
  }
  async prepareStorageUpgrade(ownerId: string, roomId: string): Promise<{ throughSeq: number; inventoryDigest: string; deviceId: string }> {
    await this.hello(ownerId)
    const store = this.store(ownerId), imported: CustodyEnvelope[] = []
    let throughSeq: number | undefined, inventoryDigest: string | undefined, afterSeq = 0, result: any
    do {
      const page = await this.call('custody-migrate', ownerId, { roomId, throughSeq, afterSeq, limit: 100 }, roomId)
      throughSeq ??= page.throughSeq; inventoryDigest ??= page.inventoryDigest
      if (page.throughSeq !== throughSeq || page.inventoryDigest !== inventoryDigest || !Array.isArray(page.envelopes)) throw new Error('migration_snapshot_changed')
      const receipts: CustodyAck[] = []
      for (const envelope of page.envelopes) {
        if (envelope.ownerId !== ownerId || envelope.roomId !== roomId) throw new Error('migration_scope_conflict')
        receipts.push(store.put(ownerId, envelope)); imported.push(envelope)
      }
      result = await this.call('custody-migration-ack', ownerId, { roomId, throughSeq, inventoryDigest, receipts }, roomId)
      if (!page.hasMore) break
      if (!Number.isSafeInteger(page.nextAfterSeq) || page.nextAfterSeq <= afterSeq) throw new Error('invalid_migration_cursor')
      afterSeq = page.nextAfterSeq
    } while (true)
    if (custodyInventoryDigest(imported) !== inventoryDigest || !result.complete) throw new Error('storage_migration_incomplete')
    return { throughSeq: throughSeq!, inventoryDigest: inventoryDigest!, deviceId: this.options.deviceId }
  }
  close(): void { this.closed = true; clearInterval(this.timer); for (const store of this.stores.values()) store.close(); this.stores.clear() }
}
