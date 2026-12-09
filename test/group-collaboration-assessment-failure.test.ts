import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { GroupCollaborationModel } from '../src/cli/bot-runtime/group-collaboration-runtime'
import { GroupPlanningError } from '../src/cli/bot-runtime/group-collaboration-errors'
import { GroupCollaborationService } from '../src/cli/bot-runtime/group-collaboration-service'
import { GroupCollaborationStore } from '../src/cli/bot-runtime/group-collaboration-store'
import type { GroupActor, GroupAssessment, GroupCollaborationCard, GroupCollaborationCommand, GroupRoomContext, LiveAgentCard } from '../src/shared/group-collaboration'

test('unavailable feasibility judgments never become evidence that the business goal is infeasible', async () => {
  const db = new Database(':memory:'), store = new GroupCollaborationStore(db)
  const human: GroupActor = { memberId: 'human', ownerId: 'owner', human: true }
  const members: GroupActor[] = ['a', 'b'].map(botId => ({ memberId: `member-${botId}`, ownerId: 'owner', human: false, botId }))
  const context: GroupRoomContext = { roomId: 'room', ownerId: 'owner', membershipEpoch: 1, active: true, members: [human, ...members] }
  const agent = (botId: string): LiveAgentCard => ({ botId, memberId: `member-${botId}`, platform: botId === 'a' ? 'claude' : 'codex', machineLabel: botId, role: 'tester', description: 'public', capabilities: ['read', 'write'], workspaceTags: [], reach: 'online', activeTasks: 0, experienceTags: [], revision: 1, observedAt: 100, expiresAt: 100000, collaborationVersion: 1 })
  const judgments: string[] = [], executions: string[] = []
  // Exercise the actual production model error boundary, not a fabricated can_do/need_probe result.
  const model = new GroupCollaborationModel(async botId => { judgments.push(botId); throw new GroupPlanningError('query_timeout') }, agent)
  const service = new GroupCollaborationService({
    store, localBotIds: () => ['a', 'b'], context: () => context, agentCard: agent, now: () => 100,
    send: async () => {},
    plan: async () => [{ id: 'report', title: '报告', goal: '读取文件并创建报告', requiredCapabilities: ['read', 'write'], workspaceTags: [], dependsOn: [], readOnly: false }],
    evaluate: (botId, card, round) => model.evaluate(botId, card, round),
    execute: async botId => { executions.push(botId); return { taskId: `task-${botId}` } },
    stop: async () => ({ exited: true, unknown: false }), executionStatus: () => ({ state: 'stopped', exited: true, unknown: false }),
  })
  try {
    const command: GroupCollaborationCommand = { type: 'command', action: 'create', opId: 'create', roomId: 'room', cardId: 'card', membershipEpoch: 1, expectedRevision: 0, goalEpoch: 1, goal: '读取文件并创建报告', acceptance: ['实际内容一致'], coordinatorBotId: 'a', coordinatorMemberId: 'member-a' }
    await service.handle(command, { roomId: 'room', messageRef: 'owner-goal', actor: human, membershipEpoch: 1, createdAt: 100 }, 'a')
    for (let tick = 0; tick < 20; tick++) { await service.tick(); await Promise.resolve() }
    const card = store.get('room', 'card')!
    expect(judgments.sort()).toEqual(['a', 'b'])
    expect(executions).toEqual([])
    expect(card.confirmation).toBeUndefined()
    expect(card.goal).toBe(command.goal)
    expect(card.feasibility).not.toBe('infeasible')
    expect(card.state).not.toBe('archived')
    expect(card.conclusion).not.toContain('已核实当前团队条件不足')
  } finally { await service.close(); db.close() }
})

const assessed = (botId: string, round: number): GroupAssessment => ({ botId, memberId: `member-${botId}`, round, outcome: 'assessed', decision: 'can_do', reason: '宿主条件已核实', itemIds: ['report'], factIds: [], at: 100 })
const unavailable = (botId: string, round: number, errorCode = 'query_timeout'): GroupAssessment => ({ botId, memberId: `member-${botId}`, round, outcome: 'unavailable', errorCode, decision: 'need_probe', reason: '会审服务暂不可用', itemIds: [], factIds: [], at: 100 })
function recoveryFixture(judge: (botId: string, call: number, card: GroupCollaborationCard, round: number) => Promise<GroupAssessment>, capabilities: LiveAgentCard['capabilities'] = ['read', 'write']) {
  const db = new Database(':memory:'), store = new GroupCollaborationStore(db)
  const human: GroupActor = { memberId: 'human', ownerId: 'owner', human: true }
  const members: GroupActor[] = ['a', 'b'].map(botId => ({ memberId: `member-${botId}`, ownerId: 'owner', human: false, botId }))
  let context: GroupRoomContext = { roomId: 'room', ownerId: 'owner', membershipEpoch: 1, active: true, members: [human, ...members] }
  const calls: Record<string, number> = { a: 0, b: 0 }, executions: string[] = []
  const service = new GroupCollaborationService({
    store, localBotIds: () => ['a', 'b'], context: () => context, now: () => 100,
    agentCard: botId => ({ botId, memberId: `member-${botId}`, platform: botId === 'a' ? 'claude' : 'codex', machineLabel: botId, role: 'tester', description: 'public', capabilities, workspaceTags: [], reach: 'online', activeTasks: 0, experienceTags: [], revision: 1, observedAt: 100, expiresAt: 100000, collaborationVersion: 1 }),
    send: async () => {},
    plan: async () => [{ id: 'report', title: '报告', goal: '创建报告', requiredCapabilities: ['write'], workspaceTags: [], dependsOn: [], readOnly: false }],
    evaluate: (botId, card, round) => judge(botId, ++calls[botId]!, card, round),
    execute: async botId => { executions.push(botId); return { taskId: `task-${botId}` } },
    stop: async () => ({ exited: true, unknown: false }), executionStatus: () => ({ state: 'stopped', exited: true, unknown: false }),
  })
  const command = (action: string, opId: string): GroupCollaborationCommand => ({ type: 'command', action, opId, roomId: 'room', cardId: 'card', membershipEpoch: 1, expectedRevision: store.get('room', 'card')?.revision ?? 0, goalEpoch: 1 } as GroupCollaborationCommand)
  const delivery = (actor = human, messageRef = 'owner-command') => ({ roomId: 'room', messageRef, actor, membershipEpoch: 1, createdAt: 100 })
  const pump = async () => { for (let i = 0; i < 20; i++) { await service.tick(); await Promise.resolve() } }
  return {
    db, store, service, human, members, calls, executions, command, delivery, pump,
    setContext: (value: GroupRoomContext) => { context = value }, context: () => context,
    create: async () => { await service.handle({ ...command('create', 'create'), goal: '创建报告', acceptance: ['实际内容一致'], coordinatorBotId: 'a', coordinatorMemberId: 'member-a' } as GroupCollaborationCommand, delivery(human, 'owner-goal'), 'a'); await pump() },
    close: async () => { await service.close(); db.close() },
  }
}

test('owner retries only unavailable members in the same business round and duplicate commands do not requery', async () => {
  const f = recoveryFixture(async (botId, call, _card, round) => botId === 'b' && call === 1 ? unavailable(botId, round) : assessed(botId, round))
  try {
    await f.create()
    const before = f.store.get('room', 'card')!
    expect(before.feasibility).toBe('pending')
    const success = structuredClone(before.assessments.find(a => a.botId === 'a'))
    const retry = f.command('retry_assessment', 'retry-one'), contender = { ...retry, opId: 'retry-two' }
    await Promise.all([f.service.handle(retry, f.delivery(), 'a'), f.service.handle(contender, f.delivery(), 'a')])
    await f.pump()
    await f.service.handle(retry, f.delivery(), 'a'); await f.pump()
    const after = f.store.get('room', 'card')!
    expect(f.calls).toEqual({ a: 1, b: 2 })
    expect(after.round).toBe(before.round)
    expect(after.goalEpoch).toBe(before.goalEpoch)
    expect(after.assessments.find(a => a.botId === 'a')).toEqual(success)
    expect(after.feasibility).toBe('feasible')
    expect(after.confirmation).toBeUndefined()
    expect(f.executions).toEqual([])
    expect(f.store.operation('room', 'card', 'human', 'retry-two')?.receipt.accepted).toBe(false)
  } finally { await f.close() }
})

test('repeated judgment failures do not spend business discussion or stall rounds', async () => {
  const f = recoveryFixture(async (botId, _call, _card, round) => unavailable(botId, round))
  try {
    await f.create()
    const initial = f.store.get('room', 'card')!
    for (let attempt = 0; attempt < 3; attempt++) {
      await f.service.handle(f.command('retry_assessment', `retry-${attempt}`), f.delivery(), 'a'); await f.pump()
      const card = f.store.get('room', 'card')!
      expect(card.round).toBe(initial.round)
      expect(card.stallRounds).toBe(initial.stallRounds)
      expect(card.feasibility).toBe('pending')
      expect(card.state).not.toBe('archived')
    }
    expect(f.calls).toEqual({ a: 4, b: 4 })
    expect(f.executions).toEqual([])
  } finally { await f.close() }
})

test('unconfirmed judgment cleanup cannot be retried into another model session', async () => {
  const f = recoveryFixture(async (botId, _call, _card, round) => botId === 'b' ? unavailable(botId, round, 'query_cleanup_failed') : assessed(botId, round))
  try {
    await f.create()
    await f.service.handle(f.command('retry_assessment', 'unsafe-cleanup-retry'), f.delivery(), 'a'); await f.pump()
    expect(f.store.operation('room', 'card', 'human', 'unsafe-cleanup-retry')?.receipt.accepted).toBe(false)
    expect(f.calls).toEqual({ a: 1, b: 1 })
    expect(f.store.get('room', 'card')!.feasibility).toBe('pending')
    expect(f.executions).toEqual([])
  } finally { await f.close() }
})

test('late success and failure from the old judgment attempt cannot replace a fresh retry', async () => {
  let release!: (assessment: GroupAssessment) => void
  const pending = new Promise<GroupAssessment>(resolve => { release = resolve })
  const f = recoveryFixture(async (botId, call, _card, round) => botId === 'b' ? call === 1 ? unavailable(botId, round) : pending : assessed(botId, round))
  try {
    await f.create()
    await f.service.handle(f.command('retry_assessment', 'new-attempt'), f.delivery(), 'a'); await f.pump()
    const current = f.store.get('room', 'card')!
    for (const old of [assessed('b', current.round), unavailable('b', current.round)]) {
      const opId = `old-${old.outcome}`
      await f.service.handle({ ...f.command('assess', opId), assessment: old } as GroupCollaborationCommand, f.delivery(f.members[1]!, opId), 'a')
      expect(f.store.operation('room', 'card', 'member-b', opId)?.receipt.accepted).toBe(false)
      expect(f.store.get('room', 'card')!.assessmentAttempts?.b).toBe('new-attempt')
      expect(f.store.get('room', 'card')!.assessments.some(a => a.botId === 'b')).toBe(false)
    }
    release(assessed('b', current.round)); await f.pump()
    expect(f.calls).toEqual({ a: 1, b: 2 })
    expect(f.store.get('room', 'card')!.feasibility).toBe('feasible')
    expect(f.executions).toEqual([])
  } finally { release(assessed('b', 1)); await f.close() }
})

test('retrying a failed member preserves another member still awaiting its original judgment', async () => {
  let release!: (assessment: GroupAssessment) => void
  const pending = new Promise<GroupAssessment>(resolve => { release = resolve })
  const f = recoveryFixture(async (botId, call, _card, round) => botId === 'b' ? pending : call === 1 ? unavailable(botId, round) : assessed(botId, round))
  try {
    await f.create()
    expect(f.calls).toEqual({ a: 1, b: 1 })
    await f.service.handle(f.command('retry_assessment', 'retry-only-a'), f.delivery(), 'a'); await f.pump()
    expect(f.calls).toEqual({ a: 2, b: 1 })
    const retrying = f.store.get('room', 'card')!
    expect(retrying.assessmentAttempts?.a).toBe('retry-only-a')
    expect(retrying.assessmentAttempts?.b).toBeUndefined()
    release(assessed('b', retrying.round)); await f.pump()
    const finished = f.store.get('room', 'card')!
    expect(f.calls).toEqual({ a: 2, b: 1 })
    expect(finished.assessments.find(a => a.botId === 'b')?.decision).toBe('can_do')
    expect(finished.feasibility).toBe('feasible')
    expect(f.executions).toEqual([])
  } finally { release(assessed('b', 1)); await f.close() }
})

for (const invalid of ['bot', 'membership', 'revoked_source'] as const) test(`assessment recovery rejects ${invalid} authority changes`, async () => {
  const f = recoveryFixture(async (botId, _call, _card, round) => unavailable(botId, round))
  try {
    await f.create()
    if (invalid === 'membership') f.setContext({ ...f.context(), membershipEpoch: 2, members: [f.human, f.members[0]!] })
    if (invalid === 'revoked_source') await f.service.invalidateSource('room', 'owner-goal', 'a')
    const retry = f.command('retry_assessment', `invalid-${invalid}`), actor = invalid === 'bot' ? f.members[0]! : f.human
    let rejected = false
    try { await f.service.handle(retry, f.delivery(actor), 'a'); rejected = f.store.operation('room', 'card', actor.memberId, retry.opId)?.receipt.accepted === false }
    catch { rejected = true }
    await f.pump()
    expect(rejected).toBe(true)
    expect(f.calls).toEqual({ a: 1, b: 1 })
    expect(f.executions).toEqual([])
  } finally { await f.close() }
})

test('completed assessments of genuinely missing host write permission remain business infeasibility', async () => {
  const f = recoveryFixture(async (botId, _call, _card, round) => ({ ...assessed(botId, round), decision: 'out_of_scope', reason: '宿主真实权限不允许写文件', itemIds: [] }), ['read'])
  try {
    await f.create()
    const card = f.store.get('room', 'card')!
    expect(card.feasibility).toBe('infeasible')
    expect(card.state).toBe('archived')
    expect(card.assessments.every(a => a.outcome === 'assessed')).toBe(true)
    expect(f.executions).toEqual([])
  } finally { await f.close() }
})
