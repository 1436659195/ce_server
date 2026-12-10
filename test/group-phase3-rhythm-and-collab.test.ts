import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GroupFiles } from '../src/cli/bot-runtime/group-files'
import { extractGroupTextMentions, summarizeForGroupBlackboard } from '../src/cli/bot-runtime/group-rhythm'
import { PeerStore } from '../src/cli/bot-runtime/peer'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'
import { Database } from 'bun:sqlite'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

async function until(fn: () => boolean) {
  for (let i = 0; i < 200 && !fn(); i++) await Bun.sleep(5)
  expect(fn()).toBe(true)
}

test('Phase 3.1: @other-bot skips Router with 0 LLM calls, and bot-to-bot chatter brake stops peer loops until a human speaks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase3-brake-'))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'bot-a', name: 'A', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  let routerTurns = 0
  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: () => bot, tickMs: 100000, routerQuietMs: 0, routerMaxWaitMs: 0, maxBotToBotTurns: 2,
    sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
    createClient: (_role, options) => ({
      initialize: async () => {},
      startThread: async () => 't1',
      resumeThread: async id => id,
      startTurn: async (threadId) => {
        routerTurns++
        const done = (async () => {
          await options.onToolCall({ threadId, turnId: `turn-${routerTurns}`, callId: `c-${routerTurns}`, tool: 'router_decide', arguments: routerCall({ action: 'reply', replyText: '收到！' }) })
          return { id: `turn-${routerTurns}`, status: 'completed' as const }
        })()
        return { threadId, turnId: `turn-${routerTurns}`, done }
      },
      steer: async () => '',
      interrupt: async () => {},
      close: async () => {},
    }),
  })
  cleanups.push(async () => { await runtime.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.saveSettings({ ...store.settings('bot-a'), mode: 'router-worker', revision: 1 })
  runtime.registerConversation('bot-a', { id: 'g', botId: 'bot-a', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  runtime.configureGroupChat({ verifyGroupObservation: () => true, publishActivity: async () => {}, readBlackboard: () => ({ activities: [], agents: [] }) })

  // 1) Message explicitly addressing only bot-b -> 0 LLM turns for bot-a!
  const otherMention = runtime.receive('bot-a', {
    groupId: 'g', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '@B 帮我改样式',
    createdAt: 1, conversationEpoch: 1, sourceMessageRef: 'g:1', mentioned: false, groupAddressing: { botIds: ['bot-b'], all: false },
  })
  await until(() => store.inbox(otherMention.id)?.state === 'routed')
  expect(routerTurns).toBe(0)
  expect(store.inbox(otherMention.id)?.decision).toMatchObject({ action: 'silent', reason: 'addressed_to_other_bots' })

  // 2) Unaddressed peer bot bubble (e.g. greeting after "大家好") -> 0 LLM turns!
  const peerGreeting = runtime.receive('bot-a', {
    groupId: 'g', seq: 2, senderId: 'bot-b', memberId: 'm-b', author: 'bot', text: '大家好，我是 B！',
    createdAt: 2, conversationEpoch: 1, sourceMessageRef: 'g:2', mentioned: false, groupAddressing: { botIds: [], all: false },
  })
  await until(() => store.inbox(peerGreeting.id)?.state === 'routed')
  expect(routerTurns).toBe(0)
  expect(store.inbox(peerGreeting.id)?.decision).toMatchObject({ action: 'silent', reason: 'unaddressed_peer_bot' })

  // 3) Explicitly @mentioned peer bot ping-pong: allowed for maxBotToBotTurns=2, then 3rd consecutive peer ping-pong is hard-braked!
  const b1 = runtime.receive('bot-a', { groupId: 'g', seq: 3, senderId: 'bot-b', memberId: 'm-b', author: 'bot', text: '@A 我改好了', createdAt: 3, conversationEpoch: 1, sourceMessageRef: 'g:3', mentioned: true, groupAddressing: { botIds: ['bot-a'], all: false } })
  await until(() => store.inbox(b1.id)?.state === 'routed')
  const b2 = runtime.receive('bot-a', { groupId: 'g', seq: 4, senderId: 'bot-b', memberId: 'm-b', author: 'bot', text: '@A 你也看看', createdAt: 4, conversationEpoch: 1, sourceMessageRef: 'g:4', mentioned: true, groupAddressing: { botIds: ['bot-a'], all: false } })
  await until(() => store.inbox(b2.id)?.state === 'routed')
  expect(routerTurns).toBe(2)

  const b3 = runtime.receive('bot-a', { groupId: 'g', seq: 5, senderId: 'bot-b', memberId: 'm-b', author: 'bot', text: '@A 再聊一句', createdAt: 5, conversationEpoch: 1, sourceMessageRef: 'g:5', mentioned: true, groupAddressing: { botIds: ['bot-a'], all: false } })
  await until(() => store.inbox(b3.id)?.state === 'routed')
  expect(routerTurns).toBe(2) // Hard braked, 0 LLM call!
  expect(store.inbox(b3.id)?.decision).toMatchObject({ action: 'silent', reason: 'bot_chatter_limit_reached' })

  // 4) A verified collaboration-graph commander bot wakes bot-a even without @mention and bypasses chatter brake.
  runtime.configureGroupChat({
    verifyGroupObservation: () => true,
    publishActivity: async () => {},
    readBlackboard: () => ({
      activities: [],
      agents: [],
      announcement: {
        type: 'announcement', roomId: 'g', membershipEpoch: 1, text: '图谱', revision: 1,
        messageRef: 'ann-1', authorMemberId: 'm-owner', createdAt: 1,
        graph: { version: 1, edges: [{ fromBotId: 'bot-lead', toBotId: 'bot-a', permissions: ['command'] }] },
      },
    }),
  })
  const cmd = runtime.receive('bot-a', { groupId: 'g', seq: 6, senderId: 'bot-lead', memberId: 'm-lead', author: 'bot', text: '同步一下测试进度', createdAt: 6, conversationEpoch: 1, sourceMessageRef: 'g:6', mentioned: false, groupAddressing: { botIds: [], all: false } })
  await until(() => store.inbox(cmd.id)?.state === 'routed')
  expect(routerTurns).toBe(3)

  // 5) A new human message resets the chatter brake.
  const h1 = runtime.receive('bot-a', { groupId: 'g', seq: 7, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '继续讨论', createdAt: 7, conversationEpoch: 1, sourceMessageRef: 'g:7', groupAddressing: { botIds: [], all: false } })
  await until(() => store.inbox(h1.id)?.state === 'routed')
  expect(routerTurns).toBe(4)
})

test('Phase 3.2: sibling bot bubble does not supersede an in-flight turn, while multi-room RouterSession LRU reuses sessions across DM <-> group', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase3-session-'))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: 'B', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  let createdClients = 0
  let closedClients = 0
  let releaseFirstTurn: (() => void) | undefined
  let firstTurnStarted: (() => void) | undefined
  const firstStarted = new Promise<void>(resolve => { firstTurnStarted = resolve })
  const seenContexts: any[] = []

  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: () => bot, tickMs: 100000, routerQuietMs: 0, routerMaxWaitMs: 0,
    sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
    createClient: (_role, options) => {
      createdClients++
      return {
        initialize: async () => {},
        startThread: async () => `th-${createdClients}`,
        resumeThread: async id => id,
        startTurn: async (threadId, text) => {
          const ctx = JSON.parse(text)
          seenContexts.push(ctx)
          const hold = ctx.currentMessage?.text === '慢思考问题'
          const done = (async () => {
            if (hold) {
              firstTurnStarted?.()
              await new Promise<void>(resolve => { releaseFirstTurn = resolve })
            }
            const res = await options.onToolCall({ threadId, turnId: `t-${seenContexts.length}`, callId: `c-${seenContexts.length}`, tool: 'router_decide', arguments: routerCall({ action: 'reply', replyText: '答复' }) })
            expect((res as any).superseded).not.toBe(true)
            return { id: `t-${seenContexts.length}`, status: 'completed' as const }
          })()
          return { threadId, turnId: `t-${seenContexts.length}`, done }
        },
        steer: async () => '',
        interrupt: async () => {},
        close: async () => { closedClients++ },
      }
    },
  })
  cleanups.push(async () => { await runtime.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1 })
  runtime.view('b', 'owner')
  runtime.registerConversation('b', { id: 'g1', botId: 'b', kind: 'group', name: '群1', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [], rolesReady: false })
  runtime.configureGroupChat({
    verifyGroupObservation: () => true,
    publishActivity: async () => {},
    readBlackboard: () => ({
      announcement: { type: 'announcement', roomId: 'g1', membershipEpoch: 1, text: '群规：先给结论', revision: 1, messageRef: 'ann-1', authorMemberId: 'm-owner', createdAt: 1 },
      activities: [{ botId: 'peer', memberId: 'm-peer', taskId: 'task-peer', revision: 1, state: 'running', title: '同伴正在修登录页', summary: '排查 token', sourceMessageRef: 'g1:0', updatedAt: 10 }],
      agents: [],
    }),
  })

  // 1) Even with rolesReady=false, group message is accepted (degraded single-member role never blocks the whole group).
  const m1 = runtime.receive('b', { groupId: 'g1', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '慢思考问题', createdAt: 10, conversationEpoch: 1, sourceMessageRef: 'g1:1' })
  await firstStarted

  // While b is thinking on g1, sibling bot posts an ordinary bubble (not mentioning b) -> MUST NOT supersede b's active turn!
  const peerBubble = runtime.receive('b', { groupId: 'g1', seq: 2, senderId: 'peer', memberId: 'm-peer', author: 'bot', text: '我先说一句', createdAt: 11, conversationEpoch: 1, sourceMessageRef: 'g1:2', mentioned: false, groupAddressing: { botIds: [], all: false } })
  releaseFirstTurn?.()
  await until(() => store.inbox(m1.id)?.state === 'routed' && store.inbox(peerBubble.id)?.state === 'routed')

  // Verify groupBlackboard (announcement + peer activity) and unified timeline were injected directly into routerContext.
  expect(seenContexts[0].groupBlackboard.announcement.text).toBe('群规：先给结论')
  expect(seenContexts[0].groupBlackboard.activities[0].title).toBe('同伴正在修登录页')
  expect(Array.isArray(seenContexts[0].timeline)).toBe(true)

  // 2) Switch g1 -> dm -> g1: LRU keeps both sessions alive with 0 closedClients and only 2 createdClients total!
  const dm1 = runtime.receive('b', { groupId: 'dm', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '私聊一句', createdAt: 20 })
  await until(() => store.inbox(dm1.id)?.state === 'routed')
  const g1Again = runtime.receive('b', { groupId: 'g1', seq: 3, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '回到群里', createdAt: 30, conversationEpoch: 1, sourceMessageRef: 'g1:3' })
  await until(() => store.inbox(g1Again.id)?.state === 'routed')

  expect(createdClients).toBe(2) // 1 for g1, 1 for dm — reused on return to g1!
  expect(closedClients).toBe(0)
})

test('Phase 3.3: PeerStore survives owner append revision bumps, and GroupFiles uses 64KB chunks', async () => {
  const db = new Database(':memory:')
  cleanups.push(() => db.close())
  let taskRevision = 1
  let taskActive = true
  const peers = new PeerStore(db, {
    task: id => id === 't1' ? { id: 't1', botId: 'a', ownerPhoneId: 'owner', groupId: 'g', revision: taskRevision, active: taskActive } : undefined,
    member: (_g, botId) => ({ machineId: `m-${botId}`, epoch: 1, active: true }),
    humanRoot: () => true,
    canShare: () => true,
    runExited: () => true,
  })
  const root = peers.start({ id: 'root-1', taskId: 't1', sourceId: 'src-1', actorBotId: 'a' })
  const req = peers.request({ id: 'req-1', rootId: root.id, actorBotId: 'a', helperBotId: 'b', text: '帮我分析' })

  // Owner appends a note to t1 -> revision bumps 1 -> 2 while task remains active -> peer request stays valid!
  taskRevision = 2
  expect(peers.requireCurrent(req.id).id).toBe('req-1')

  // Stopping t1 (active = false) still immediately invalidates peer work.
  taskActive = false
  expect(() => peers.requireCurrent(req.id)).toThrow()

  // GroupFiles transfers 256KB in just 4 chunks (64KB each) instead of 64 chunks (4KB each).
  const payload = Buffer.alloc(256 * 1024, 0x41)
  const manifest = { id: 'f1', kind: 'artifact' as const, botId: 'a', name: 'big.bin', mime: 'application/octet-stream', size: payload.length, hash: createHash('sha256').update(payload).digest('hex') }
  let chunkCalls = 0
  const hosts: Record<string, GroupFiles> = {}
  const make = () => new GroupFiles({
    manifest: () => ({ attachment: manifest, epoch: 1 }),
    authorize: () => {},
    read: () => { chunkCalls++; return payload },
    send: async (from, group, target, event) => { await hosts[target]!.receive({ botId: from, machineId: `m-${from}`, groupId: group, epoch: 1, targetBotId: target }, event) },
  })
  hosts.a = make(); hosts.b = make()
  const fetched = await hosts.b.fetch({ botId: 'b', sourceBotId: 'a', groupId: 'g', messageId: 'g:1', attachmentId: 'f1' })
  expect(fetched.bytes.equals(payload)).toBe(true)
  expect(chunkCalls).toBe(4)
})

test('Phase 3.4: blackboard summaries condense cleanly <= 120 chars and read-only DM ask_worker does not contaminate group disclosure', () => {
  const verbose = '只读核对完成。本机分支 777f48e83b9e78a347d97bf81593c45ddf1ba7f6 领先生产 43613f2c2022e227ab6cb1ce1cf2aedeb03e9474 共 3 个提交，版本不一致。本机运行 daemon PID 256805 映像 SHA256=21d4aeb3a713327ef604c92b982be77dc2f0256f66ee50d82b2350dfe93fca1d，未做部署或同步。'
  const compact = summarizeForGroupBlackboard(verbose, 'completed', '核对版本', 120)
  expect(compact.length).toBeLessThanOrEqual(120)
  expect(compact).toContain('只读核对完成')
  expect(compact).not.toContain('777f48e83b9e78a347d97bf81593c45ddf1ba7f6')
  expect(compact).not.toContain('21d4aeb3a713327ef604c92b982be77dc2f0256f66ee50d82b2350dfe93fca1d')

  const dmDir = mkdtempSync(join(tmpdir(), 'phase3-dm-ask-'))
  const dmStore = new BotRuntimeStore(join(dmDir, 'rt.sqlite'))
  cleanups.push(async () => { dmStore.close(); rmSync(dmDir, { recursive: true, force: true }) })
  dmStore.conversations.save({ id: 'dm', botId: 'bot-x', kind: 'dm', name: '私聊', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  dmStore.conversations.save({ id: 'grp', botId: 'bot-x', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  const grpMsg = dmStore.receive({ botId: 'bot-x', groupId: 'grp', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '检查版本', createdAt: 1, conversationEpoch: 1, sourceMessageRef: 'grp:1' })
  const dmAsk = dmStore.receive({ botId: 'bot-x', groupId: 'dm', seq: 2, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '群里任务咋样了', createdAt: 2, conversationEpoch: 1, sourceMessageRef: 'dm:2' })
  const created = dmStore.acceptWork({
    inputId: grpMsg.id,
    goal: '检查版本',
    acceptance: [],
    replyText: '好的，我来检查版本。',
    mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: dmDir, allowedOps: ['read'], exclusions: [], mode: 'assess' },
    newCase: { title: '版本核对', object: '版本', goal: '检查版本' },
  })
  dmStore.acceptInput({ inputId: dmAsk.id, taskId: created.id, expectedRevision: 1, kind: 'ask_worker', replyText: '正在检查' })
  expect(dmStore.taskDisclosureGroup(dmStore.task(created.id)!)).toBe('grp')

  // Bot-to-bot @mention text parsing (e.g. "@小花 请同步生产") extracts structured memberIds & botIds
  const members = [
    { memberId: 'm_owner', name: '帅王', human: true },
    { memberId: 'm_hua', name: '小花', botId: 'bot-hua' },
    { memberId: 'm_bai', name: '小白白', botId: 'bot-bai' },
    { memberId: 'm_win', name: '小win', botId: 'bot-win' },
  ]
  expect(extractGroupTextMentions('@小花 帅王已确认同步生产', members)).toEqual({ memberIds: ['m_hua'], botIds: ['bot-hua'], all: false })
  expect(extractGroupTextMentions('@小win，看下 Windows 端；邮箱 test@example.com', members)).toEqual({ memberIds: ['m_win'], botIds: ['bot-win'], all: false })
  expect(extractGroupTextMentions('@所有人 同步一下', members)).toEqual({ memberIds: [], botIds: [], all: true })
  expect(extractGroupTextMentions('@小白白 让小花同步生产', members)).toEqual({ memberIds: ['m_bai'], botIds: ['bot-bai'], all: false })
})
