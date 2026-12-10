import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

async function until(fn: () => boolean) {
  for (let i = 0; i < 200 && !fn(); i++) await Bun.sleep(5)
  expect(fn()).toBe(true)
}

test('Phase 2.1: mind-open policy — private memories and reusable experiences remain available in group chat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase2-mind-'))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: '小明', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const capturedContexts: any[] = []
  let readExpResult: any
  let writeExpError: string | undefined
  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: () => bot, tickMs: 100000, routerQuietMs: 0, routerMaxWaitMs: 0,
    sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
    createClient: (_role, options) => ({
      initialize: async () => {},
      startThread: async () => 't1',
      resumeThread: async id => id,
      startTurn: async (threadId, text) => {
        const ctx = JSON.parse(text)
        capturedContexts.push(ctx)
        const done = (async () => {
          const expId = ctx.experienceSummaries?.[0]?.id
          if (expId) {
            readExpResult = await options.onToolCall({ threadId, turnId: 'turn-1', callId: 'c-read', tool: 'experience_read', arguments: { experienceId: expId } })
          }
          try {
            await options.onToolCall({ threadId, turnId: 'turn-1', callId: 'c-save', tool: 'experience_save', arguments: { requestId: 'r1', title: 'x', object: 'x', goal: 'x', applicability: 'x', pitfalls: [], steps: ['s'], verification: ['v'], changeSummary: 'c' } })
          } catch (error) {
            writeExpError = error instanceof Error ? error.message : String(error)
          }
          const memIds = [...(ctx.memories?.long ?? []), ...(ctx.memories?.mid ?? [])].map((m: any) => m.id)
          await options.onToolCall({
            threadId, turnId: 'turn-1', callId: 'c-decide', tool: 'router_decide',
            arguments: routerCall({ action: 'reply', replyText: '明白，按习惯先跑测试。', memoryIds: memIds }),
          })
          return { id: 'turn-1', status: 'completed' as const }
        })()
        return { threadId, turnId: 'turn-1', done }
      },
      steer: async () => '',
      interrupt: async () => {},
      close: async () => {},
    }),
  })
  cleanups.push(async () => { await runtime.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1 })
  runtime.view('b', 'owner')
  runtime.registerConversation('b', { id: 'g', botId: 'b', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  runtime.configureGroupChat({ verifyGroupObservation: () => true, publishActivity: async () => {}, readBlackboard: () => ({ activities: [], agents: [] }) })

  // Seed a private-chat memory and a private-chat experience.
  const dmInput = store.receive({ botId: 'b', groupId: 'dm', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '记住：写完代码一定先跑 bun test', createdAt: 1 })
  store.markInput(dmInput.id, 'routed', { action: 'reply' })
  store.conversations.source({ id: dmInput.id, botId: 'b', version: 1, valid: true, audiences: ['owner'], dependencies: [] })
  const memAudience = { botId: 'b', channel: 'dm', senderId: 'owner', project: dir }
  const memReceipt = store.memoryLibrary.write(
    { requestId: 'mem-1', expectedRevision: store.memoryLibrary.revision(memAudience), changes: [{ action: 'save', kind: 'preference', tier: 'long', core: true, topic: 'testing-habit', prompt: '写完代码必须先跑 bun test', quote: '写完代码一定先跑 bun test', sourceInboxId: dmInput.id }] },
    { ...memAudience, batch: [dmInput], actor: 'router' },
  )
  store.conversations.derive('b', memReceipt.items[0]!.id, [{ id: dmInput.id, version: 1 }])

  store.experienceLibrary.save(
    'b',
    { requestId: 'exp-1', content: { title: 'Bun 测试排障指南', object: 'bun test', goal: '快速定位测试失败', applicability: '所有 TS 项目', pitfalls: ['路径问题'], steps: ['先跑 tsc'], verification: ['退出码 0'] }, changeSummary: '初始化' },
    { inboxId: dmInput.id },
  )

  const grpMsg = runtime.receive('b', { groupId: 'g', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '群里帮我看看测试怎么跑', createdAt: 2, conversationEpoch: 1, sourceMessageRef: 'g:1' })
  await until(() => store.inbox(grpMsg.id)?.state === 'routed')

  const ctx = capturedContexts.at(-1)
  expect(ctx.memories.long.some((m: any) => m.prompt.includes('bun test'))).toBe(true)
  expect(ctx.experienceSummaries.some((e: any) => e.title.includes('Bun 测试排障指南'))).toBe(true)
  expect(readExpResult?.title ?? readExpResult?.content?.title).toBe('Bun 测试排障指南')
  expect(writeExpError).toContain('只读查询经验')
  expect(store.replies('b').some(r => r.groupId === 'g' && r.text.includes('先跑测试'))).toBe(true)
})

test('Phase 2.2: group expansion preserves old-member tasks, history, and approved shares while hiding old history from newcomers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase2-epoch-'))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const revocations: number[] = []
  const bot: RuntimeBot = {
    botId: 'old-bot', name: '老成员', groupId: 'dm-old', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const newBot: RuntimeBot = { ...bot, botId: 'new-bot', name: '新成员', groupId: 'dm-new' }
  const bots: Record<string, RuntimeBot> = { 'old-bot': bot, 'new-bot': newBot }
  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: id => bots[id]!, tickMs: 100000, sendReply: async () => {},
    revokeGroupMessage: async (_b, _g, seq) => { revocations.push(seq) },
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
  })
  ;(runtime as any).pump = async () => {}; (runtime as any).flush = async () => {}; (runtime as any).route = async () => {}
  cleanups.push(async () => { await runtime.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })

  store.saveSettings({ ...store.settings('old-bot'), mode: 'router-worker', revision: 1 })
  store.saveSettings({ ...store.settings('new-bot'), mode: 'router-worker', revision: 1 })
  runtime.view('old-bot', 'owner')
  runtime.configureGroupChat({ verifyGroupObservation: () => true, publishActivity: async () => {}, readBlackboard: () => ({ activities: [], agents: [] }) })

  // Epoch 1: old-bot joins from seq 1, receives message seq=10, starts a task, and has an approved share.
  runtime.registerConversation('old-bot', {
    id: 'g', botId: 'old-bot', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 1,
    windows: [{ epoch: 1, fromSeq: 1 }], roles: [], recipientIds: ['m-owner', 'm-old'],
  })
  const msg10 = runtime.receive('old-bot', { groupId: 'g', seq: 10, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '旧届任务需求', createdAt: 10, conversationEpoch: 1, sourceMessageRef: 'g:10' })
  await (runtime as any).decide([msg10], { action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1, allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: 't', object: 'o', goal: 'g' }, goal: '长期任务', delivery: 'chat' })
  const task = store.tasks('old-bot')[0]!

  const dmSource = store.receive({ botId: 'old-bot', groupId: 'dm-old', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '这是一段公开分享资料', createdAt: 1 })
  store.conversations.source({ id: dmSource.id, botId: 'old-bot', version: 1, valid: true, audiences: ['owner'], dependencies: [] })
  const proposal = store.sharing.propose({ botId: 'old-bot', id: 'sh-1', sourceId: dmSource.id, sourceVersion: 1, offset: 0, length: 10, targetId: 'g', targetEpoch: 1, recipientIds: ['m-owner', 'm-old'] })
  runtime.sharingControl('old-bot', 'owner', { id: proposal.id, expectedRevision: 1, action: 'approve' })
  const shareReply = store.replies('old-bot').find(r => r.sharingFragmentId === proposal.fragmentId)!
  store.markReplySent(shareReply.id)
  runtime.observeConversationMessage('old-bot', { id: 'g:15', botId: 'old-bot', conversationId: 'g', epoch: 1, seq: 15, senderId: 'old-bot', author: 'bot', text: shareReply.text, createdAt: 15, activity: 'work', sourceReplyId: shareReply.id })

  // Epoch 2: a newcomer (new-bot) joins at seq 20!
  runtime.registerConversation('old-bot', {
    id: 'g', botId: 'old-bot', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 2, revision: 1, active: true, fromSeq: 1,
    windows: [{ epoch: 1, fromSeq: 1 }, { epoch: 2, fromSeq: 20 }], roles: [], recipientIds: ['m-owner', 'm-old', 'm-new'],
  })
  runtime.registerConversation('new-bot', {
    id: 'g', botId: 'new-bot', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 2, revision: 1, active: true, fromSeq: 20,
    windows: [{ epoch: 2, fromSeq: 20 }], roles: [], recipientIds: ['m-owner', 'm-old', 'm-new'],
  })

  // Old member keeps its running/queued task, remembers seq=10 history, and does NOT auto-revoke its approved share!
  expect(store.task(task.id)?.state).toBe('queued')
  expect((runtime as any).taskExecutionCurrent(store.task(task.id)!)).toBe(true)
  expect(store.conversations.history('old-bot', 'owner', { conversationId: 'g', query: '旧届任务' }).messages).toHaveLength(1)
  await (runtime as any).sweepSharedDeliveries()
  expect(revocations).toEqual([])
  expect(store.conversations.messageRecord('old-bot', 'g:15')?.revoked).not.toBe(true)

  // Newcomer cannot see seq=10 (< fromSeq 20) even if tested against its window.
  expect((runtime as any).messageInWindow(store.conversations.get('new-bot', 'g')!, { ...msg10, botId: 'new-bot' })).toBe(false)

  // Kick old-bot (active: false): like WeChat kick, its active task in this group stops immediately.
  runtime.registerConversation('old-bot', {
    id: 'g', botId: 'old-bot', kind: 'group', name: '项目群', ownerPhoneId: 'owner', epoch: 3, revision: 1, active: false, fromSeq: 1,
    roles: [], recipientIds: ['m-owner', 'm-new'],
  })
  await until(() => store.task(task.id)?.state === 'stopped')
})

test('Phase 2.3: hard guardrails — join approval todo card, scoped directory isolation, and hard token quota with top-up recovery', async () => {
  const dmDir = mkdtempSync(join(tmpdir(), 'phase2-dm-'))
  const groupDir = join(dmDir, 'clean-group-sandbox')
  mkdirSync(groupDir, { recursive: true })
  const store = new BotRuntimeStore(join(dmDir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: '小明', groupId: 'dm', ownerPhoneId: 'owner', directory: dmDir, sourceCwd: dmDir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const workerCwds: string[] = []
  const routedRooms: string[] = []
  const runtime = new BotRuntimeService({
    store, rootDir: dmDir, getBot: () => bot, tickMs: 100000, routerQuietMs: 0, routerMaxWaitMs: 0,
    sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
    createClient: (role, options) => {
      if (role === 'worker') workerCwds.push(options.cwd)
      return {
        initialize: async () => {},
        startThread: async () => `${role}-thread`,
        resumeThread: async id => id,
        startTurn: async (threadId, text) => {
          const parsed = JSON.parse(text)
          if (role === 'router') {
            routedRooms.push(parsed.conversation?.id)
            const done = (async () => {
              const hasWorker = Boolean(parsed.workerMessage)
              const hasUser = Boolean(parsed.currentMessages?.length)
              await options.onToolCall({
                threadId, turnId: 't1', callId: 'c1', tool: 'router_decide',
                arguments: routerCall({
                  action: 'reply',
                  replyText: '收到',
                  ...(hasWorker && hasUser ? { workerReplyIndexes: [0] } : {}),
                }),
              })
              return { id: 't1', status: 'completed' as const, usage: { inputTokens: 300, outputTokens: 250, totalTokens: 550, estCostUsd: 0.01 } }
            })()
            return { threadId, turnId: 't1', done }
          }
          const done = (async () => {
            await options.onToolCall({
              threadId, turnId: 'w1', callId: 'w-fin', tool: 'work_finish',
              arguments: { revision: parsed.task.revision, text: '群专属目录任务已完成', artifactIds: [], checks: ['目录核对通过'], noLessonReason: '常规任务' },
            })
            return { id: 'w1', status: 'completed' as const }
          })()
          return { threadId, turnId: 'w1', done }
        },
        steer: async () => '',
        interrupt: async () => {},
        close: async () => {},
      }
    },
  })
  cleanups.push(async () => { await runtime.close(); store.close(); rmSync(dmDir, { recursive: true, force: true }) })
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1 })
  runtime.view('b', 'owner')
  runtime.registerConversation('b', { id: 'ext-g', botId: 'b', kind: 'group', name: '外部协作群', ownerPhoneId: 'owner', roomOwnerId: 'colleague-b', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  runtime.configureGroupChat({ verifyGroupObservation: () => true, publishActivity: async () => {}, readBlackboard: () => ({ activities: [], agents: [] }) })

  // 1) Invite into external group -> creates pending_join todo card; bot refuses to run tasks before owner approves.
  const pending = runtime.requestGroupJoin('b', 'ext-g', { roomName: '外部协作群', roomOwnerId: 'colleague-b' })
  expect(pending.state).toBe('pending_join')
  expect(pending.pendingTodo?.kind).toBe('join_invite')

  const inviteMsg = store.receive({ botId: 'b', groupId: 'ext-g', seq: 1, senderId: 'colleague-b', memberId: 'm-colleague', author: 'human', text: '开始干活', createdAt: 1, conversationEpoch: 1, sourceMessageRef: 'ext:1' })
  store.conversations.source({ id: inviteMsg.id, botId: 'b', version: 1, valid: true, audiences: ['owner', 'ext-g@1'], dependencies: [] })
  await expect((runtime as any).decide([inviteMsg], { action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1, allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: 't', object: 'o', goal: 'g' }, goal: '读文件', delivery: 'chat' })).rejects.toThrow(/入群待办/)

  // 2) Owner approves join as chat-only (workspaceDirectory: null) -> local directory work is hard-blocked.
  runtime.configureGroupGrant('b', 'owner', 'ext-g', { workspaceDirectory: null, tokenLimit: 500 })
  await expect((runtime as any).decide([inviteMsg], { action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1, allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: 't', object: 'o', goal: 'g' }, goal: '读文件', delivery: 'chat' })).rejects.toThrow(/未开放本地电脑目录/)

  // 3) Owner grants clean group-only directory + 500 token budget -> task mandate & Worker cwd are locked to groupDir (never dmDir).
  runtime.configureGroupGrant('b', 'owner', 'ext-g', { workspaceDirectory: groupDir, tokenLimit: 500 })
  await (runtime as any).decide([inviteMsg], { action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1, allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: 't', object: 'o', goal: 'g' }, goal: '在群专属目录干活', delivery: 'chat' })
  const scopedTask = store.tasks('b').at(-1)!
  expect(scopedTask.mandate.directory).toBe(groupDir)
  expect(scopedTask.mandate.directory).not.toBe(dmDir)
  await until(() => workerCwds.includes(groupDir))

  // 4) Spending 550 tokens in ext-g exceeds 500 limit -> auto-pauses with quota_topup todo, blocks ext-g, while DM stays unblocked!
  const msg2 = runtime.receive('b', { groupId: 'ext-g', seq: 2, senderId: 'colleague-b', memberId: 'm-colleague', author: 'human', text: '聊一句', createdAt: 2, conversationEpoch: 1, sourceMessageRef: 'ext:2' })
  await until(() => store.inbox(msg2.id)?.state === 'routed')
  const exhausted = runtime.groupGrant('b', 'owner', 'ext-g')!
  expect(exhausted.state).toBe('quota_exceeded')
  expect(exhausted.tokensUsed).toBe(550)
  expect(exhausted.pendingTodo?.kind).toBe('quota_topup')

  // Next ext-g message is held (not routed), while DM routes immediately!
  const msg3 = runtime.receive('b', { groupId: 'ext-g', seq: 3, senderId: 'colleague-b', memberId: 'm-colleague', author: 'human', text: '超额后的消息', createdAt: 3, conversationEpoch: 1, sourceMessageRef: 'ext:3' })
  const dmMsg = runtime.receive('b', { groupId: 'dm', seq: 10, senderId: 'owner', memberId: 'm-owner', author: 'human', text: '私聊测试', createdAt: 10 })
  await until(() => store.inbox(dmMsg.id)?.state === 'routed')
  expect(store.inbox(msg3.id)?.state).toBe('pending') // held awaiting owner top-up

  // 5) Owner approves top-up -> grant returns to active, todo clears, and held ext-g message resumes!
  const topped = runtime.approveGroupQuota('b', 'owner', 'ext-g', { addTokens: 1000 })
  expect(topped.state).toBe('active')
  expect(topped.tokenLimit).toBe(1500)
  expect(topped.pendingTodo).toBeUndefined()
  await until(() => store.inbox(msg3.id)?.state === 'routed')
})
