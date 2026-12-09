import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import nacl from 'tweetnacl'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { generateKeyPair, seal } from '../src/shared/crypto'
import { decodeFrame, FrameType } from '../src/shared/frame'
import { issueDeviceAuthorization } from '../src/shared/messaging-event'
import type { GroupEnvelope, GroupOp, GroupResult } from '../src/shared/group'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const wire = (envelope: GroupEnvelope) => JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(envelope))) })

class Socket {
  receive?: (envelope: GroupEnvelope) => void
  send(data: string) {
    const frame = decodeFrame(new TextEncoder().encode(data))
    if (frame.type === FrameType.GroupFrame) this.receive?.(JSON.parse(new TextDecoder().decode(frame.payload)))
  }
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'phone-storage-upgrade-'))
  const relay = new Hub(join(root, 'relay.json'), 100, null, join(root, 'groups.json'))
  const cli = new Socket(), keys = generateKeyPair()
  const registration = relay.register('storage-host', cli)
  const options = { directory: join(root, 'messaging'), cid: 'storage-host', privateKey: keys.privateKey, publicKey: keys.publicKey,
    environment: {}, requestTimeoutMs: 1000, initialSyncDelayMs: 600_000,
    sendEnvelope(envelope: GroupEnvelope) { relay.onMessage(cli, wire(envelope)) } }
  let host = new MessagingHost(options)
  cli.receive = envelope => host.onEnvelope(envelope)
  let sequence = 0
  const owners = new Map<string, { request(op: GroupOp, groupId?: string, payload?: unknown): Promise<GroupResult> }>()
  const owner = async (ownerId: string) => {
    if (owners.has(ownerId)) return owners.get(ownerId)!
    const phone = new Socket(), signing = nacl.sign.keyPair()
    expect(relay.joinPhone(registration.sid, registration.token, phone, ownerId)).toBe(true)
    await relay.messagingEvents!.authority.pinOwner(ownerId, b64(signing.publicKey))
    const request = (op: GroupOp, groupId?: string, payload?: unknown) => new Promise<GroupResult>((resolve, reject) => {
      const reqId = `phone_${++sequence}`
      const timer = setTimeout(() => reject(Error(`phone_timeout:${op}`)), 1000)
      phone.receive = envelope => {
        const result = envelope.payload as GroupResult
        if (envelope.op === 'group-result' && result.reqId === reqId) { clearTimeout(timer); resolve(result) }
      }
      relay.onMessage(phone, wire({ op, groupId, payload, reqId }))
    })
    expect((await request('custody-authorize', undefined, { v: 1 })).ok).toBe(true)
    const device = await host.operation({ op: 'custodyDeviceKeys' }, ownerId)
    expect(device.ok).toBe(true)
    const certificate = issueDeviceAuthorization({ version: 1, ...device.data as any,
      issuedAt: Date.now() - 100, expiresAt: Date.now() + 60_000 }, signing.secretKey)
    expect((await host.operation({ op: 'custodyDeviceAuthorize', certificate, ownerSigningPublicKey: b64(signing.publicKey) }, ownerId)).ok).toBe(true)
    const peer = { request }; owners.set(ownerId, peer); return peer
  }
  const phone = await owner('owner')
  const created = await phone.request('group-create', undefined, { meta: { name: '只有真人的通信群', protocol: 2 }, ownerName: 'Owner' })
  expect(created.ok).toBe(true)
  const roomId = (created.data as { groupId: string }).groupId
  return { get host() { return host }, phone, owner, roomId,
    restart() { host.close(); host = new MessagingHost(options); cli.receive = envelope => host.onEnvelope(envelope) },
    close() { host.close(); relay.close(); rmSync(root, { recursive: true, force: true }) },
  }
}

test('an authorized roomless host upgrades and durably stores a phone-only room without creating a chat account', async () => {
  const f = await fixture()
  try {
    const ct = b64(seal(new Uint8Array(32).fill(7), new TextEncoder().encode(JSON.stringify({ kind: 'text', text: '迁移前的加密历史' }))))
    expect((await f.phone.request('group-post', f.roomId, { ct, opKey: 'before-upgrade', readMode: 'explicit', protocol: 2, membershipEpoch: 1, keyEpoch: 1, storageVersion: 1, messageClass: 'text' })).ok).toBe(true)
    expect(f.host.engine.store.accounts()).toEqual([])
    const prepared = await f.host.operation({ op: 'prepareStorageUpgrade', roomId: f.roomId }, 'owner')
    expect(prepared.error).toBeUndefined()
    expect(prepared.ok).toBe(true)
    const migration = prepared.data as { throughSeq: number; inventoryDigest: string; deviceId: string }
    expect(migration).toMatchObject({ throughSeq: 1, deviceId: 'storage-host' })
    expect(migration.inventoryDigest).toHaveLength(64)
    // The actual phone reports its own capability; the storage host stays outside membership.
    expect((await f.phone.request('group-storage-capabilities', f.roomId, { custody: 1, readCoverage: 1 })).ok).toBe(true)
    expect((await f.phone.request('group-storage-upgrade', f.roomId, { v: 1, migration })).ok).toBe(true)
    const synced = await f.phone.request('group-sync', f.roomId, { afterSeq: 0, storageVersion: 1 })
    expect(synced.ok).toBe(true)
    expect((synced.data as any).members).toHaveLength(1)
    expect((synced.data as any).meta.storageMode).toBe('custody-v1')
    f.restart()
    const inventory = f.host.custody.store('owner').inventory('owner', { roomId: f.roomId })
    expect(inventory.items).toHaveLength(1)
    expect(f.host.custody.store('owner').get('owner', f.roomId, inventory.items[0].eventId)?.ciphertext).toBe(ct)
    expect(f.host.engine.store.accounts()).toEqual([])
  } finally { f.close() }
})

test('a different authorized owner cannot migrate another owner room by spoofing request fields', async () => {
  const f = await fixture()
  try {
    await f.owner('another-owner')
    const prepared = await f.host.operation({ op: 'prepareStorageUpgrade', roomId: f.roomId, ownerId: 'owner', accountId: 'owner' }, 'another-owner')
    expect(prepared.ok).toBe(false)
    expect(prepared.error).toContain('custody_forbidden')
    expect(f.host.custody.store('another-owner').inventory('another-owner', { roomId: f.roomId }).items).toEqual([])
    expect(f.host.engine.store.accounts()).toEqual([])
  } finally { f.close() }
})

test('storage preparation requires an authenticated actor and a nonempty room', async () => {
  const f = await fixture()
  try {
    expect(await f.host.operation({ op: 'prepareStorageUpgrade', roomId: f.roomId }, '')).toEqual({ ok: false, error: 'not_authorized' })
    expect(await f.host.operation({ op: 'prepareStorageUpgrade' }, 'owner')).toEqual({ ok: false, error: 'room_required' })
    const missing = await f.host.operation({ op: 'prepareStorageUpgrade', roomId: 'missing-room' }, 'owner')
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('custody_forbidden')
    expect(f.host.engine.store.accounts()).toEqual([])
  } finally { f.close() }
})
