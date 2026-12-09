import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CustodyStore } from '../src/cli/messaging/custody'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'messenger-custody-'))
  let now = 1000
  let store = new CustodyStore(join(root, 'custody.sqlite'), { ownerId: 'owner', deviceId: 'L20', now: () => now })
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  return { get store() { return store }, setNow(value: number) { now = value }, restart() { store.close(); store = new CustodyStore(join(root, 'custody.sqlite'), { ownerId: 'owner', deviceId: 'L20', now: () => now }) } }
}
function envelope(eventId = 'event-1', value = 'opaque encrypted bytes') {
  const bytes = Buffer.from(value)
  return { ownerId: 'owner', roomId: 'B-private-room', eventId, digest: digest(bytes), ciphertext: bytes.toString('base64'), messageClass: 'text' as const }
}

test('nonmember owner device persists opaque envelopes and acknowledges only after durable storage', () => {
  const f = fixture(); const event = envelope()
  const ack = f.store.put('owner', event)
  expect(ack).toMatchObject({ ownerId: 'owner', deviceId: 'L20', eventId: event.eventId, digest: event.digest, storedAt: 1000 })
  f.restart()
  expect(f.store.get('owner', event.roomId, event.eventId)).toEqual(event)
  expect(f.store.ack('owner', event.roomId, event.eventId)).toMatchObject(ack)
  expect(f.store.inventory('owner', { roomId: event.roomId }).items).toHaveLength(1)
  // There is no group key, membership, runtime or plaintext API in this storage port.
  expect(f.store).not.toHaveProperty('decrypt')
})

test('same event is idempotent, changed ciphertext conflicts and wrong owner has no access', () => {
  const f = fixture(); const event = envelope()
  expect(f.store.put('owner', event).duplicate).toBe(false)
  expect(f.store.put('owner', event).duplicate).toBe(true)
  expect(() => f.store.put('owner', envelope(event.eventId, 'changed bytes'))).toThrow(/conflict/)
  expect(() => f.store.put('stranger', event)).toThrow()
  expect(() => f.store.get('stranger', event.roomId, event.eventId)).toThrow()
  expect(() => f.store.put('owner', { ...event, digest: '0'.repeat(64) })).toThrow()
})

test('message history survives attachment retention periods and inventory resumes without skipping rows', () => {
  const f = fixture()
  for (let i = 0; i < 5; i++) f.store.put('owner', envelope(`event-${i}`))
  f.setNow(1000 + 100 * 24 * 3600_000)
  f.restart()
  const first = f.store.inventory('owner', { limit: 2 })
  const second = f.store.inventory('owner', { limit: 2, after: first.cursor })
  const third = f.store.inventory('owner', { limit: 2, after: second.cursor })
  expect([...first.items, ...second.items, ...third.items].map(item => item.eventId)).toEqual(['event-0', 'event-1', 'event-2', 'event-3', 'event-4'])
  expect(first.hasMore).toBe(true)
  expect(third.hasMore).toBe(false)
})
