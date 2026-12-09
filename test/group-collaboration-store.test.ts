import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { GroupCollaborationStore } from '../src/cli/bot-runtime/group-collaboration-store'
import type { GroupCollaborationCard } from '../src/shared/group-collaboration'

const card = (id = 'a'): GroupCollaborationCard => ({ id, roomId: 'room', ownerId: 'owner', membershipEpoch: 1, coordinatorBotId: 'a', coordinatorMemberId: 'ma', revision: 1, goalEpoch: 1, goal: 'check', acceptance: [], constraints: [], source: { messageRef: 'source', memberId: 'human', ownerId: 'owner', createdAt: 1, text: 'check' }, state: 'evaluating', feasibility: 'pending', conclusion: '', summaryMemberId: 'ma', facts: [], items: [], blockers: [], assessments: [], round: 1, stallRounds: 0, createdAt: 1, updatedAt: 1, evaluationDeadline: 10 })

describe('group collaboration durable store', () => {
  test('atomic card revisions reject stale writers and isolate cards', () => {
    const db = new Database(':memory:'), store = new GroupCollaborationStore(db)
    store.commit(card(), 0); store.commit(card('b'), 0)
    store.commit({ ...card(), revision: 2, goal: 'new' }, 1)
    expect(() => store.commit({ ...card(), revision: 2, goal: 'stale' }, 1)).toThrow('revision_conflict')
    expect(store.get('room', 'a')?.goal).toBe('new')
    expect(store.get('room', 'b')?.goal).toBe('check')
    db.close()
  })
  test('intents cannot be rebound and durable outbox survives store recreation', () => {
    const db = new Database(':memory:'), store = new GroupCollaborationStore(db), c = card()
    store.saveIntent({ roomId: c.roomId, cardId: c.id, ownerId: c.ownerId, membershipEpoch: 1, coordinatorBotId: 'a', coordinatorMemberId: 'ma', source: c.source })
    expect(() => store.saveIntent({ roomId: c.roomId, cardId: c.id, ownerId: c.ownerId, membershipEpoch: 1, coordinatorBotId: 'b', coordinatorMemberId: 'mb', source: c.source })).toThrow('coordinator_conflict')
    store.enqueue({ id: 'out', botId: 'a', roomId: 'room', opKey: 'stable', payload: { type: 'snapshot', card: c }, createdAt: 1, attempts: 0 })
    const restored = new GroupCollaborationStore(db)
    expect(restored.pending().map(v => v.opKey)).toEqual(['stable'])
    restored.sent('out'); expect(store.pending()).toEqual([])
    db.close()
  })
})
