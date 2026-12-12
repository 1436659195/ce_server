import {expect, test} from 'bun:test'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeService, type RuntimeClient, type RuntimeClientOptions} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import type {RuntimeBot, RuntimeReply} from '../src/cli/bot-runtime/types'
import type {CodexTurn, CodexToolSpec} from '../src/cli/bot-runtime/codex'
import {silentMemoryClient} from './helpers/model-client'
import {routerCall} from './helpers/router-decision'
import {createMessengerToolsFixture, messengerToolsWaitUntil as until} from './support/messenger-tools-fixture'

interface ModelTurn {
  role: 'router' | 'worker'
  payload: any
  tools: CodexToolSpec[]
  call(tool: string, args?: Record<string, unknown>): Promise<any>
  finish(): void
}

/** Real runtime, SQLite, source policies and outbox; only the model and delivery transport are replaced. */
function fixture(mode?: 'open' | 'scoped') {
  const directory = mkdtempSync(join(tmpdir(), 'bot-open-communication-'))
  const database = join(directory, 'runtime.sqlite')
  let store = new BotRuntimeStore(database)
  const bot: RuntimeBot = {
    botId: 'bot', name: 'Assistant', groupId: 'dm', ownerPhoneId: 'owner',
    sourceCwd: directory, directory, platform: 'codex', policyRevision: 1, commandSandbox: false,
    permissions: {version: 1, directory: '.', read: 'allow', create: 'deny', edit: 'deny', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: []},
  }
  store.saveSettings({...store.settings(bot.botId), mode: 'router-worker', revision: 1, ...(mode ? {communicationMode: mode} : {})} as any)
  let now = Date.now(), sequence = 0, clientNumber = 0, turnNumber = 0, offline = false
  const turns: ModelTurn[] = [], sent: RuntimeReply[] = []
  let readResult: unknown = {items: []}
  const createClient = (role: 'router' | 'worker' | 'memory', options: RuntimeClientOptions): RuntimeClient => {
    if (role === 'memory') return silentMemoryClient()
    const clientId = ++clientNumber
    let tools: CodexToolSpec[] = [], activeFinish: ((turn: CodexTurn) => void) | undefined
    return {
      initialize: async () => {},
      startThread: async input => {tools = input.tools; return `thread-${role}-${clientId}`},
      resumeThread: async (id, input) => {if (input.tools) tools = input.tools; return id},
      startTurn: async (threadId, text) => {
        const turnId = `turn-${++turnNumber}`
        // Group relevance checks have no tools and do not represent a conversational model turn.
        if (!tools.length) return {threadId, turnId, done: Promise.resolve({id: turnId, status: 'completed', items: [{type: 'agentMessage', text: '{"decision":"relevant"}'}]})}
        const done = new Promise<CodexTurn>(resolve => {activeFinish = resolve})
        const finish = activeFinish!
        const turn: ModelTurn = {
          role, tools, payload: text.startsWith('{') ? JSON.parse(text) : {nudge: text},
          call: (tool, args = {}) => options.onToolCall({threadId, turnId, callId: `call-${++sequence}`, tool, arguments: args}),
          finish: () => finish({id: turnId, status: 'completed'}),
        }
        turns.push(turn)
        return {threadId, turnId, done}
      },
      steer: async () => '',
      interrupt: async () => {activeFinish?.({id: 'interrupted', status: 'interrupted'})},
      close: async () => {activeFinish?.({id: 'closed', status: 'interrupted'})},
    }
  }
  const makeRuntime = () => {
    const runtime = new BotRuntimeService({
      store, rootDir: directory, tickMs: 60_000, routerQuietMs: 0, routerMaxWaitMs: 0, bubbleGapMs: 0,
      automationNow: () => now, getBot: () => bot, createClient, purgeSessions: () => {},
      sendReply: async reply => {
        if (offline) throw new Error('offline')
        sent.push(reply)
        store.saveMessagingSourceRef(bot.botId, reply.id, `event_${reply.id}`)
      },
      communicationTool: async (_bot, _room, tool) => tool === 'msg_read' ? readResult : {items: []},
      checkAccess: async () => ({directory, permissions: bot.permissions, revision: bot.policyRevision}),
      openTools: () => {throw new Error('This test never invokes project tools')},
    })
    runtime.configureGroupChat({verifyGroupObservation: () => true, publishActivity: async () => {}})
    return runtime
  }
  let runtime = makeRuntime()
  for (const id of ['group-a', 'group-b']) runtime.registerConversation(bot.botId, {
    id, botId: bot.botId, kind: 'group', name: id, ownerPhoneId: 'owner', roomOwnerId: 'owner',
    epoch: 1, revision: 1, active: true, fromSeq: 0, recipientIds: ['human', 'bot-member'],
    roles: [{botId: bot.botId, memberId: 'bot-member', machineId: 'host', name: 'Assistant', role: '', description: '', revision: 0}],
    members: [{memberId: 'human', name: 'Owner', human: true}, {memberId: 'bot-member', name: 'Assistant', human: false, botId: bot.botId}],
    memberOwners: {human: 'owner', 'bot-member': 'owner'}, memberRoles: {human: 'owner'},
  })
  const send = (text: string, groupId = 'dm') => {
    const seq = ++sequence
    return runtime.receive(bot.botId, {groupId, seq, text, senderId: 'owner', memberId: 'human', author: 'human', createdAt: now, ...(groupId !== 'dm' ? {sourceMessageRef: `source-${groupId}-${seq}`} : {})})
  }
  const next = async (role: ModelTurn['role'], after = 0) => {
    await until(() => turns.slice(after).some(turn => turn.role === role), `${role} model turn`)
    return turns.slice(after).find(turn => turn.role === role)!
  }
  const settle = async (turn: ModelTurn) => {
    await turn.call('router_decide', routerCall({action: 'reply', replies: []}))
    turn.finish()
    await until(() => !store.pendingInbox(bot.botId).length, 'input committed')
  }
  return {
    bot, sent, turns, send, next, settle, now: () => now,
    get runtime() {return runtime}, get store() {return store},
    advance: (ms: number) => {now += ms}, setOffline: (value: boolean) => {offline = value},
    setReadResult: (value: unknown) => {readResult = value},
    restart: async () => {await runtime.close(); store.close(); store = new BotRuntimeStore(database); runtime = makeRuntime()},
    close: async () => {await runtime.close(); store.close(); rmSync(directory, {recursive: true, force: true})},
  }
}

test('default open communication sends the Router text from owner DM to a joined encrypted group', async () => {
  const f = await createMessengerToolsFixture()
  try {
    expect((f.store.settings(f.botId) as any).communicationMode).toBeUndefined()
    await f.humanSend(f.dmRoomId, '你可以去项目群主动和大家交流。')
    await f.waitUntil(() => f.turns.some(turn => turn.role === 'router' && turn.payload.conversation?.id === f.dmRoomId), 'owner Router turn')
    const turn = f.turns.find(turn => turn.role === 'router' && turn.payload.conversation?.id === f.dmRoomId)!
    const text = '大家好，我可以帮忙核查项目进展，有需要可以直接交流。'
    const receipt = await turn.call('msg_send', {conversationId: f.groupRoomId, text, opKey: 'open-owner-to-team'})
    expect(receipt.state).toBe('accepted')
    const delivered = (await f.humanRead(f.groupRoomId, {actor: 'colleague'})).messages.filter(message => message.authorAccountId === 'assistant-member')
    expect(delivered.map(message => message.text)).toEqual([text])
    expect(delivered[0]!.eventId).toBe(receipt.messageRef)
    expect(f.turns.filter(item => item.role === 'router')).toHaveLength(1)
  } finally {await f.close()}
}, 20_000)

test('default open communication lets a group A Router ask joined group B for help', async () => {
  const f = fixture()
  try {
    f.send('请和其他群的同事核对接口进度。', 'group-a')
    const turn = await f.next('router')
    const receipt = await turn.call('msg_send', {conversationId: 'group-b', text: '接口联调现在到哪一步了？', opKey: 'group-a-to-b'})
    expect(receipt.state).toBe('accepted')
    expect(f.sent).toMatchObject([{groupId: 'group-b', text: '接口联调现在到哪一步了？'}])
  } finally {await f.close()}
})

test('open membership changes preserve a queued send when the digital person remains in the target group', async () => {
  const f = fixture()
  try {
    f.setOffline(true)
    f.send('请持续在项目群核对进展。')
    const first = await f.next('router')
    const queued = await first.call('msg_send', {conversationId: 'group-b', text: '进展方便同步一下吗？', opKey: 'membership-change-pending'})
    expect(queued.state).toBe('queued')
    await f.settle(first)
    const group = f.store.conversations.get(f.bot.botId, 'group-b')!
    f.runtime.registerConversation(f.bot.botId, {
      ...group, epoch: group.epoch + 1, revision: group.revision + 1,
      recipientIds: [...group.recipientIds!, 'colleague'],
      members: [...group.members!, {memberId: 'colleague', name: 'Colleague', human: true}],
      memberOwners: {...group.memberOwners, colleague: 'colleague'},
    })
    f.setOffline(false)
    await f.runtime.flush(f.bot.botId)
    expect(f.sent.map(reply => reply.id)).toEqual([queued.replyId])
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('sent')
  } finally {await f.close()}
})

test('open membership permits a joined digital person to talk to a colleague without its owner in the group', async () => {
  const f = fixture()
  try {
    const group = f.store.conversations.get(f.bot.botId, 'group-b')!
    f.runtime.registerConversation(f.bot.botId, {
      ...group, epoch: group.epoch + 1, revision: group.revision + 1, roomOwnerId: 'colleague',
      recipientIds: ['bot-member', 'colleague'],
      members: [group.members!.find(member => member.botId === f.bot.botId)!, {memberId: 'colleague', name: 'Colleague', human: true}],
      memberOwners: {'bot-member': 'owner', colleague: 'colleague'}, memberRoles: {colleague: 'owner'},
    })
    f.send('你可以自己向同事询问进展，不用等我进群。')
    const turn = await f.next('router')
    const receipt = await turn.call('msg_send', {conversationId: 'group-b', text: '我来了解一下最新进展。', opKey: 'owner-not-in-group'})
    expect(receipt.state).toBe('accepted')
    expect(f.sent).toMatchObject([{groupId: 'group-b', text: '我来了解一下最新进展。'}])
  } finally {await f.close()}
})

test('open membership rejects queued and fresh sends after the digital person really leaves the group', async () => {
  const f = fixture()
  try {
    f.setOffline(true)
    f.send('去项目群询问进展。')
    const first = await f.next('router')
    const queued = await first.call('msg_send', {conversationId: 'group-b', text: '这条在退群后不能送达。', opKey: 'leaving-group-pending'})
    expect(queued.state).toBe('queued')
    await f.settle(first)
    const group = f.store.conversations.get(f.bot.botId, 'group-b')!
    f.runtime.registerConversation(f.bot.botId, {
      ...group, epoch: group.epoch + 1, revision: group.revision + 1, active: false,
      recipientIds: ['human'], members: group.members!.filter(member => member.botId !== f.bot.botId), roles: [],
    })
    f.setOffline(false)
    await f.runtime.flush(f.bot.botId)
    expect(f.sent).toHaveLength(0)
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('cancelled')
    const before = f.turns.length
    f.send('再试一次刚才那个群。')
    const fresh = await f.next('router', before)
    await expect(fresh.call('msg_send', {conversationId: 'group-b', text: '不应发往已退出群。', opKey: 'leaving-group-fresh'})).rejects.toThrow(/会话|退群|群/)
    expect(f.sent).toHaveLength(0)
  } finally {await f.close()}
})

test('an automation with no current inputs sends model text with its old instructionId without an isolated rewrite', async () => {
  const f = fixture()
  try {
    const input = f.send('明早八点去产品群问好。')
    const first = await f.next('router')
    const receipt = await first.call('automation', {action: 'create', slot: 1, definition: {name: '早八群内问好', payload: '去 group-b 问好', schedule: {kind: 'at', at: new Date(f.now() + 60_000).toISOString()}}})
    await f.settle(first)
    const before = f.turns.length
    f.advance(60_000)
    await f.runtime.pollAutomations()
    const scheduled = await f.next('router', before)
    expect(scheduled.payload.currentMessages).toEqual([])
    expect(scheduled.payload.automationEvent.jobId).toBe(receipt.job.id)
    const text = '早上好！今天的产品开发有需要我协助的地方吗？'
    const result = await scheduled.call('msg_send', {conversationId: 'group-b', instructionId: input.id, text, opKey: 'scheduled-group-greeting'})
    expect(result.state).toBe('accepted')
    expect(f.sent).toMatchObject([{groupId: 'group-b', text}])
    expect(f.turns).toHaveLength(before + 1)
    expect(f.store.replyRecord(result.replyId)?.directedMessage).toBeUndefined()
    await f.settle(scheduled)
  } finally {await f.close()}
})

test('delivering an automation failure report records failure without incrementing successes', async () => {
  const f = fixture()
  try {
    f.send('稍后去项目群问好。')
    const first = await f.next('router')
    const saved = await first.call('automation', {action: 'create', slot: 1, definition: {name: '群内问好', payload: '向项目群问好', schedule: {kind: 'at', at: new Date(f.now() + 60_000).toISOString()}}})
    await f.settle(first)
    const before = f.turns.length
    f.advance(60_000)
    await f.runtime.pollAutomations()
    const scheduled = await f.next('router', before)
    await scheduled.call('router_decide', routerCall({action: 'reply', feasibility: 'cannot', basis: '目标群当前不可用，问好未发送。', replies: ['定时问好未完成：目标群当前不可用。']}))
    scheduled.finish()
    await until(() => f.sent.length === 1, 'failure explanation delivered')
    expect(f.sent[0]).toMatchObject({groupId: 'dm', text: '定时问好未完成：目标群当前不可用。'})
    await f.runtime.pollAutomations()
    expect(f.store.automations.get(f.bot.botId, saved.job.id)).toMatchObject({failures: 1, successes: 0})
    expect(f.store.automations.occurrences(f.bot.botId, saved.job.id)[0]?.state).toBe('failed')
  } finally {await f.close()}
})

for (const feasibility of ['cannot', 'needs_access'] as const) test(`an automation rejects silent failure (${feasibility}) and records the explained failure`, async () => {
  const f = fixture()
  try {
    f.send('稍后执行群内问好。')
    const first = await f.next('router')
    const saved = await first.call('automation', {action: 'create', slot: 1, definition: {name: '无法执行的问好', payload: '去群里问好', schedule: {kind: 'at', at: new Date(f.now() + 60_000).toISOString()}}})
    await f.settle(first)
    const before = f.turns.length
    f.advance(60_000)
    await f.runtime.pollAutomations()
    const scheduled = await f.next('router', before)
    await expect(scheduled.call('router_decide', routerCall({action: 'reply', feasibility, basis: '目标群当前不可发送，本次委托未执行。', replies: []}))).rejects.toThrow(/回复不能为空/)
    expect(f.store.automations.get(f.bot.botId, saved.job.id)).toMatchObject({failures: 0, successes: 0})
    expect(f.sent).toHaveLength(0)
    await scheduled.call('router_decide', routerCall({action: 'reply', feasibility, basis: '目标群当前不可发送，本次委托未执行。', replies: ['本次群内问好未完成：目标群当前不可发送。']}))
    scheduled.finish()
    await until(() => f.sent.length === 1, 'explained failure delivered')
    await f.runtime.pollAutomations()
    expect(f.store.automations.get(f.bot.botId, saved.job.id)).toMatchObject({failures: 1, successes: 0})
    expect(f.store.automations.occurrences(f.bot.botId, saved.job.id)[0]?.state).toBe('failed')
    expect(f.sent[0]).toMatchObject({groupId: 'dm', text: '本次群内问好未完成：目标群当前不可发送。'})
  } finally {await f.close()}
})

test('an open Worker cross-group request stays queued for Router presentation before external delivery', async () => {
  const f = fixture()
  try {
    f.send('请后台核查接口，遇到问题可以向项目群求助。')
    const first = await f.next('router')
    await first.call('router_decide', routerCall({action: 'start', replies: [], goal: '核查接口并与同事交流', delivery: 'chat', newCase: {title: '核查', object: '接口', goal: '确认接口进度'}, allowedOps: ['read']}))
    first.finish()
    const worker = await f.next('worker')
    const before = f.turns.length
    const text = '谁能帮我确认一下接口返回格式？'
    const request = await worker.call('msg_send', {conversationId: 'group-b', text, opKey: 'worker-group-help'})
    expect(request.state).toBe('queued_for_router')
    expect(f.sent).toHaveLength(0)
    expect(f.store.replyRecord(request.replyId)).toMatchObject({author: 'worker', groupId: 'group-b', text})
    const presentation = await f.next('router', before)
    expect(presentation.payload.workerMessage.id).toBe(request.replyId)
    expect(presentation.payload.conversation.id).toBe('group-b')
    const delivered = await presentation.call('msg_send', {conversationId: 'group-b', text, opKey: 'router-present-worker-help'})
    expect(delivered.state).toBe('accepted')
    expect(f.sent).toMatchObject([{groupId: 'group-b', text, sourceReplyId: request.replyId}])
    expect(f.store.replyRecord(request.replyId)?.state).toBe('routed')
  } finally {await f.close()}
})

test('reading an owner-only source from another room does not invalidate an open group Router', async () => {
  const f = fixture()
  try {
    f.store.conversations.source({id: 'owner-only-history', botId: f.bot.botId, version: 1, valid: true, audiences: ['owner'], dependencies: []})
    f.setReadResult({items: [{id: 'owner-only-history', conversationId: 'dm', text: '主人先前说明的工作背景。'}]})
    f.send('请结合已有背景继续沟通。', 'group-a')
    const turn = await f.next('router')
    expect(await turn.call('msg_read', {conversationId: 'dm', messageRef: 'owner-only-history'})).toMatchObject({items: [{id: 'owner-only-history'}]})
    expect(await turn.call('msg_rooms')).toEqual({items: []})
    const result = await turn.call('msg_send', {conversationId: 'group-b', text: '我来协助核对工作安排。', opKey: 'after-private-read'})
    expect(result.state).toBe('accepted')
    expect(f.sent.map(reply => reply.text)).toEqual(['我来协助核对工作安排。'])
  } finally {await f.close()}
})

test('an offline open send survives restart and retries one durable delivery without a new owner authorization', async () => {
  const f = fixture()
  try {
    f.setOffline(true)
    f.send('请在项目群问一下进展。')
    const first = await f.next('router')
    const args = {conversationId: 'group-b', text: '现在进展怎么样？', opKey: 'durable-open-request'}
    const queued = await first.call('msg_send', args)
    expect(queued.state).toBe('queued')
    await f.settle(first)
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('pending')
    await f.restart()
    f.setOffline(false)
    await f.runtime.flush(f.bot.botId)
    expect(f.sent.map(reply => reply.id)).toEqual([queued.replyId])
    const before = f.turns.length
    f.send('核对刚才的发送回执。')
    const confirmation = await f.next('router', before)
    expect(await confirmation.call('msg_send', args)).toMatchObject({state: 'accepted', replyId: queued.replyId})
    await f.runtime.flush(f.bot.botId)
    expect(f.sent.map(reply => reply.id)).toEqual([queued.replyId])
  } finally {await f.close()}
})

for (const settled of [true, false]) test(`a new owner stop request pauses an offline open send until Router cancels its disclosed pending reply (settled=${settled})`, async () => {
  const f = fixture()
  try {
    f.setOffline(true)
    f.send('请去项目群问一下进展。')
    const first = await f.next('router')
    const queued = await first.call('msg_send', {conversationId: 'group-b', text: '方便同步进展吗？', opKey: 'pending-owner-stop'})
    expect(queued.state).toBe('queued')
    if (settled) await f.settle(first)
    const before = f.turns.length
    f.send('刚才那条先不要发。')
    if (!settled) {
      f.setOffline(false)
      await f.runtime.flush(f.bot.botId)
      expect(f.store.pendingInbox(f.bot.botId)).toHaveLength(2)
      expect(f.sent).toHaveLength(0)
      first.finish()
    }
    const review = await f.next('router', before)
    f.setOffline(false)
    await f.runtime.flush(f.bot.botId)
    expect(f.sent).toHaveLength(0)
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('pending')
    expect(review.payload.pendingReplies).toEqual(expect.arrayContaining([expect.objectContaining({id: queued.replyId, text: '方便同步进展吗？'})]))
    await review.call('router_decide', routerCall({action: 'reply', replies: [], cancelReplyIds: [queued.replyId]}))
    review.finish()
    await f.runtime.flush(f.bot.botId)
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('cancelled')
    expect(f.sent).toHaveLength(0)
  } finally {await f.close()}
})

for (const stop of ['revoke', 'disable', 'scoped'] as const) test(`open communication cannot deliver a queued message after ${stop}`, async () => {
  const f = fixture()
  try {
    f.setOffline(true)
    const input = f.send('请稍后向群里发送这条消息。')
    const turn = await f.next('router')
    const queued = await turn.call('msg_send', {conversationId: 'group-b', text: '这条不应送达。', opKey: `cancel-${stop}`})
    expect(queued.state).toBe('queued')
    if (stop === 'revoke') f.runtime.revokeMessage(f.bot.botId, 'dm', input.seq, f.now() + 1)
    else await f.runtime.configure(f.bot.botId, 'owner', 1, stop === 'disable' ? {mode: 'disabled'} : {communicationMode: 'scoped'})
    f.setOffline(false)
    await f.runtime.flush(f.bot.botId)
    expect(f.sent).toHaveLength(0)
    await expect(turn.call('msg_send', {conversationId: 'group-b', text: '旧轮次不能继续发。', opKey: `stale-${stop}`})).rejects.toThrow()
  } finally {await f.close()}
})

for (const source of ['dm', 'group-a']) test(`explicit scoped mode preserves the cross-room restriction from ${source}`, async () => {
  const f = fixture('scoped')
  try {
    f.send('向其他群发送一条消息。', source)
    const turn = await f.next('router')
    await expect(turn.call('msg_send', {conversationId: 'group-b', text: '仍需按旧规则授权。', opKey: `scoped-${source}`})).rejects.toThrow(/来源|披露|当前群/)
    expect(f.sent).toHaveLength(0)
  } finally {await f.close()}
})
