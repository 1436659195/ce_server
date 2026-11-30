import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { memoryVersion } from '../src/cli/bot-runtime/memory'

const DAY = 86_400_000, now = 1_800_000_000_000
const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
function fixture(count = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-review-')), store = new BotRuntimeStore(join(dir, 'state.sqlite'))
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const audience = { botId: 'b', channel: 'dm', senderId: 'owner', project: '/project' }
  const originals = Array.from({ length: count }, (_, index) => {
    const source = store.receive({ botId: 'b', groupId: 'dm', senderId: 'owner', memberId: 'owner', text: `以后保持习惯${index}`, seq: index + 1, createdAt: now - 40 * DAY })
    store.memoryLibrary.write({ requestId: source.id, expectedRevision: store.memoryLibrary.revision(audience), changes: [{ action: 'save', tier: 'long', kind: 'preference', topic: `习惯${index}`, prompt: `保持习惯${index}`, sourceInboxId: source.id, quote: source.text }] }, { ...audience, batch: [source], actor: 'memory' }, now - 40 * DAY)
    return source
  })
  store.memoryLibrary.sweep('b', now)
  const review = (index = 0, verdict = 'keep', at = now) => {
    const memory = store.memories('b')[index], source = originals[index]
    return store.memoryLibrary.write({ requestId: `review:${memory.id}:${memoryVersion(memory)}:${verdict}`, expectedRevision: store.memoryLibrary.revision(audience), changes: [{ action: 'review', id: memory.id, expectedVersion: memoryVersion(memory), sourceInboxId: source.id, quote: source.text, verdict, reason: verdict === 'keep' ? '原话仍明确表达长期要求，无新证据推翻' : '适用条件尚未核实' }] }, { ...audience, batch: [source], actor: 'memory' }, at)
  }
  return { dir, store, audience, originals, review }
}

test('semantic review confirms only the original rule and the next sweep does not immediately flag it again', () => {
  const f = fixture(), old = f.store.memories('b')[0]
  f.review()
  const kept = f.store.memory(old.id)!
  expect(kept).toMatchObject({ prompt: old.prompt, source: old.source, needsReview: false, lastReviewedAt: now })
  expect(kept.expiresAt).toBe(old.expiresAt)
  f.store.memoryLibrary.sweep('b', now + 2000)
  expect(f.store.memory(old.id)?.needsReview).toBe(false)
  f.store.memoryLibrary.sweep('b', now + 31 * DAY)
  expect(f.store.memory(old.id)?.needsReview).toBe(true)
})

test('uncertain reviews remain flagged and are deferred across a database reopen', () => {
  const f = fixture(); f.review(0, 'defer')
  expect(f.store.memories('b')[0]).toMatchObject({ needsReview: true, nextReviewAt: now + DAY })
  expect(f.store.memoryLibrary.claimReview(f.audience, now + 1000)).toEqual([])
  const reopened = new BotRuntimeStore(join(f.dir, 'state.sqlite'))
  try {
    expect(reopened.memoryLibrary.claimReview(f.audience, now + DAY)).toHaveLength(1)
  } finally { reopened.close() }
})

test('review rejects a stale version, a different user message, expired data and a Router write', () => {
  for (const invalid of ['version', 'source', 'expired', 'actor'] as const) {
    const f = fixture(), memory = f.store.memories('b')[0], source = f.originals[0]
    const unrelated = f.store.receive({ botId: 'b', groupId: 'dm', senderId: 'owner', memberId: 'owner', text: source.text, seq: 9, createdAt: now })
    if (invalid === 'expired') f.store.saveMemory({ ...memory, expiresAt: now - 1 })
    expect(() => f.store.memoryLibrary.write({ requestId: invalid, expectedRevision: f.store.memoryLibrary.revision(f.audience), changes: [{ action: 'review', id: memory.id, expectedVersion: memoryVersion(memory) + (invalid === 'version' ? 1 : 0), sourceInboxId: invalid === 'source' ? unrelated.id : source.id, quote: source.text, verdict: 'keep', reason: '复核' }] }, { ...f.audience, batch: [source, unrelated], actor: invalid === 'actor' ? 'router' : 'memory' }, now)).toThrow()
    expect(f.store.memory(memory.id)?.needsReview).toBe(true)
  }
})

test('a revoked or missing original never reaches the review model and has a durable retry time', () => {
  const f = fixture(2)
  f.store.transaction(() => {
    const db = (f.store as any).db
    db.query('UPDATE inbox SET body=json_set(body,\'$.revokedAt\',?) WHERE id=?').run(now, f.originals[0].id)
    db.query('DELETE FROM inbox WHERE id=?').run(f.originals[1].id)
  })
  expect(f.store.memoryLibrary.claimReview(f.audience, now)).toEqual([])
  expect(f.store.memories('b').every(m => m.nextReviewAt === now + DAY && m.needsReview)).toBe(true)
  expect(f.store.memoryLibrary.claimReview(f.audience, now + DAY - 1)).toEqual([])
  expect(f.store.memoryLibrary.claimReview(f.audience, now + DAY)).toEqual([])
  expect(f.store.memories('b').every(m => m.nextReviewAt === now + 2 * DAY && m.needsReview)).toBe(true)
})

test('review claims are bounded, do not overlap and stop after four model batches per UTC day', () => {
  const f = fixture(13)
  const claims = Array.from({ length: 4 }, () => f.store.memoryLibrary.claimReview(f.audience, now))
  expect(claims.every(batch => batch.length === 3)).toBe(true)
  expect(new Set(claims.flatMap(batch => batch.map(item => item.memory.id))).size).toBe(12)
  expect(claims.flat().every(item => item.source.id === item.memory.source.inboxId)).toBe(true)
  expect(f.store.memoryLibrary.claimReview(f.audience, now)).toEqual([])
  const tomorrow = Math.floor(now / DAY) * DAY + DAY
  expect(f.store.memoryLibrary.claimReview(f.audience, tomorrow - 1)).toEqual([])
  expect(f.store.memoryLibrary.claimReview(f.audience, tomorrow)).toHaveLength(1)
  expect(f.store.memoryLibrary.claimReview(f.audience, now + DAY)).toHaveLength(3)
})

test.each(['claimed', 'text-collision'] as const)('purging a memory cannot reset the daily review budget: %s', kind => {
  const f = fixture(13)
  if (kind === 'text-collision') f.store.saveMemory({ ...f.store.memories('b')[0], id: 'automatic-review' })
  const claims = Array.from({ length: 4 }, () => f.store.memoryLibrary.claimReview(f.audience, now))
  expect(claims.every(batch => batch.length === 3)).toBe(true)
  expect(f.store.memoryLibrary.claimReview(f.audience, now)).toEqual([])
  f.store.memoryLibrary.control(f.audience, kind === 'claimed' ? claims[0][0].memory.id : 'automatic-review', 'purge', now)
  expect(f.store.memoryLibrary.claimReview(f.audience, now)).toEqual([])
})

test('review is isolated by audience and cannot recreate a permanently purged bot', () => {
  const f = fixture(), memory = f.store.memories('b')[0], source = f.originals[0]
  expect(f.store.memoryLibrary.claimReview({ ...f.audience, senderId: 'other' }, now)).toEqual([])
  f.store.purgeBot('b')
  expect(f.store.memoryLibrary.claimReview(f.audience, now)).toEqual([])
  expect(() => f.store.memoryLibrary.write({ requestId: 'late-review', expectedRevision: f.store.memoryLibrary.revision(f.audience), changes: [{ action: 'review', id: memory.id, expectedVersion: memoryVersion(memory), sourceInboxId: source.id, quote: source.text, verdict: 'keep', reason: '原话支持' }] }, { ...f.audience, batch: [source], actor: 'memory' }, now)).toThrow(/永久注销/)
  expect(f.store.memories('b')).toEqual([])
})
