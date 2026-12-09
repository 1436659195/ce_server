import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OfflineBufferLedger } from '../src/relay/messaging/offline-buffer'
import { CustodyStore } from '../src/cli/messaging/custody'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
function event(id = 'event-1', value = 'small encrypted text') {
  const bytes = Buffer.from(value)
  return { ownerId: 'owner', roomId: 'room', eventId: id, ciphertext: bytes.toString('base64'), digest: createHash('sha256').update(bytes).digest('hex'), messageClass: 'text' as const }
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'messenger-offline-'))
  let now = 1000
  let ledger = new OfflineBufferLedger(join(root, 'relay.sqlite'), { now: () => now, heartbeatTtlMs: 100 })
  const custody = new CustodyStore(join(root, 'L20.sqlite'), { ownerId: 'owner', deviceId: 'L20', now: () => now })
  cleanup.push(() => { ledger.close(); custody.close(); rmSync(root, { recursive: true, force: true }) })
  const auth = { ownerId: 'owner', deviceId: 'L20', sessionId: 'session-1' }
  return { root, auth, custody, get ledger() { return ledger }, setNow(value: number) { now = value }, online() { ledger.registerDevice('owner', 'L20'); ledger.connectDevice(auth); ledger.heartbeat(auth, { custodyReady: true, blobReady: true }) }, restart() { ledger.close(); ledger = new OfflineBufferLedger(join(root, 'relay.sqlite'), { now: () => now, heartbeatTtlMs: 100 }) } }
}

test('single relay persists at most 20 unique text events, retries do not spend another slot', () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) expect(f.ledger.accept('owner', event(`event-${i}`)).offlineBuffer.used).toBe(i + 1)
  expect(f.ledger.accept('owner', event('event-1')).duplicate).toBe(true)
  expect(() => f.ledger.accept('owner', event('event-21'))).toThrow(/offline_buffer_full/)
  f.restart()
  expect(f.ledger.pending('owner', 'room')).toHaveLength(20)
  expect(f.ledger.status('owner', 'room').used).toBe(20)
})

test('online, heartbeat and model read do not release slots; exact durable custody receipt does', () => {
  const f = fixture(); const sent = event()
  f.ledger.accept('owner', sent)
  f.online()
  expect(f.ledger.status('owner', 'room').used).toBe(1)
  const ack = f.custody.put('owner', sent)
  expect(() => f.ledger.ackCustody(f.auth, { ...ack, digest: '0'.repeat(64) })).toThrow()
  expect(f.ledger.status('owner', 'room').used).toBe(1)
  expect(f.ledger.ackCustody(f.auth, ack).used).toBe(0)
  expect(f.ledger.ackCustody(f.auth, ack).used).toBe(0)
  expect(f.ledger.pending('owner', 'room')).toEqual([])
  expect(f.ledger.accept('owner', sent).duplicate).toBe(true)
  expect(f.ledger.status('owner', 'room').used).toBe(0)
})

test('owner directory excludes phone-only connections, expires heartbeat and fences stale device sessions', () => {
  const f = fixture()
  expect(() => f.ledger.heartbeat(f.auth, { custodyReady: true, blobReady: true })).toThrow()
  f.online()
  expect(f.ledger.presence('owner').allOffline).toBe(false)
  expect(f.ledger.presence('other-owner').allOffline).toBe(true)
  const current = { ...f.auth, sessionId: 'session-2' }
  f.ledger.connectDevice(current)
  expect(() => f.ledger.heartbeat(f.auth, { custodyReady: true, blobReady: true })).toThrow()
  f.ledger.heartbeat(current, { custodyReady: true, blobReady: true })
  expect(f.ledger.disconnect(f.auth)).toBe(false)
  f.setNow(1101)
  expect(f.ledger.presence('owner').allOffline).toBe(true)
  f.ledger.revokeDevice('owner', 'L20')
  expect(() => f.ledger.connectDevice(current)).toThrow()
})

test('only the authenticated current owner storage device can release buffered ciphertext', () => {
  const f = fixture(); const sent = event(); f.ledger.accept('owner', sent)
  const ack = f.custody.put('owner', sent)
  expect(() => f.ledger.ackCustody(f.auth, ack)).toThrow()
  f.online()
  expect(() => f.ledger.ackCustody({ ...f.auth, ownerId: 'other' }, ack)).toThrow()
  expect(() => f.ledger.ackCustody({ ...f.auth, sessionId: 'stale' }, ack)).toThrow()
  expect(f.ledger.status('owner', 'room').used).toBe(1)
  f.ledger.heartbeat(f.auth, { custodyReady: false, blobReady: true })
  expect(() => f.ledger.ackCustody(f.auth, ack)).toThrow()
})

test('attachments, oversized ciphertext, digest mismatch and altered retry bodies are rejected atomically', () => {
  const f = fixture(); const sent = event(); f.ledger.accept('owner', sent)
  expect(() => f.ledger.accept('owner', { ...event('attachment'), messageClass: 'attachment' })).toThrow(/offline_files_unavailable/)
  expect(() => f.ledger.accept('owner', event('big', 'x'.repeat(8193)))).toThrow()
  expect(() => f.ledger.accept('owner', { ...event('bad-hash'), digest: '0'.repeat(64) })).toThrow()
  expect(() => f.ledger.accept('owner', event(sent.eventId, 'different bytes'))).toThrow(/event_conflict/)
  expect(f.ledger.status('owner', 'room').used).toBe(1)
  f.online()
  expect(() => f.ledger.accept('owner', event('online'))).toThrow(/custody_required/)
  expect(f.ledger.status('owner', 'room').used).toBe(1)
})

test('two ledger connections to one sqlite file share the final slot rather than each accepting 20', () => {
  const f = fixture(); const second = new OfflineBufferLedger(join(f.root, 'relay.sqlite'))
  try {
    for (let i = 0; i < 20; i++) (i % 2 ? second : f.ledger).accept('owner', event(`event-${i}`))
    expect(() => second.accept('owner', event('event-21'))).toThrow(/offline_buffer_full/)
    expect(second.status('owner', 'room').used).toBe(20)
  } finally { second.close() }
})
