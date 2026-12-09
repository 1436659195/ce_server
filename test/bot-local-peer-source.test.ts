import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot, RuntimeTask } from '../src/cli/bot-runtime/types'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import { silentMemoryClient } from './helpers/model-client'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}
interface Worker {
  task: RuntimeTask
  call(tool: string, args: Record<string, unknown>): Promise<unknown>
  finish(): void
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-local-peer-source-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bots = new Map<string, RuntimeBot>()
  const workers: Worker[] = []
  const verifiedAccounts: string[] = []
  let observationsCurrent = true, sequence = 0
  for (const botId of ['a', 'b']) {
    const directory = join(dir, botId)
    mkdirSync(directory)
    bots.set(botId, { botId, name: botId, groupId: `dm-${botId}`, ownerPhoneId: 'owner', sourceCwd: directory, directory, platform: 'codex', policyRevision: 1, commandSandbox: true,
      permissions: { version: 1, directory: '.', read: 'allow', create: 'deny', edit: 'deny', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] } })
    store.saveSettings({ ...store.settings(botId), mode: 'router-worker', revision: 1 })
  }
  const service = new BotRuntimeService({ store, rootDir: dir, tickMs: 100000, routerQuietMs: 0,
    getBot: id => { const bot = bots.get(id); if (!bot) throw new Error('Unknown Bot'); return bot },
    sendReply: async () => {},
    checkAccess: async bot => ({ directory: bot.directory, permissions: bot.permissions, revision: bot.policyRevision }),
    openTools: () => { throw new Error('Public peer analysis must not open project tools') },
    createClient: (role, options) => {
      if (role !== 'worker') return silentMemoryClient()
      const threadId = `thread-${++sequence}`, turnId = `turn-${sequence}`
      let finish!: () => void
      const done = new Promise<CodexTurn>(resolve => { finish = () => resolve({ id: turnId, status: 'completed' }) })
      return { initialize: async () => {}, startThread: async () => threadId, resumeThread: async id => id,
        startTurn: async (_threadId, payload) => {
          const { task } = JSON.parse(payload) as { task: RuntimeTask }
          workers.push({ task, finish, call: (tool, args) => options.onToolCall({ threadId, turnId, callId: crypto.randomUUID(), tool, arguments: args }) })
          return { threadId, turnId, done }
        }, steer: async () => '', interrupt: async () => finish(), close: async () => finish() }
    } })
  const roles = ['a', 'b'].map(botId => ({ botId, memberId: `member-${botId}`, machineId: 'shared-machine', name: botId, role: '评审', description: '核对公开说明', revision: 1 }))
  for (const botId of bots.keys()) service.registerConversation(botId, { id: 'g', botId, kind: 'group', name: '评审群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 10, roles, rolesReady: true, recipientIds: ['owner-member', 'member-a', 'member-b'] })
  const source = store.receive({ botId: 'a', groupId: 'g', seq: 11, senderId: 'owner', memberId: 'owner-member', author: 'human', sourceMessageRef: 'im-owner-source', text: '请评审这份公开页面说明', createdAt: 1000, conversationEpoch: 1 })
  store.conversations.source({ id: source.id, botId: 'a', version: 1, audiences: ['owner', 'g@1'], dependencies: [], valid: true, conversationId: 'g', epoch: 1 })
  service.configureGroupChat({ verifyGroupObservation: (botId, input) => {
    verifiedAccounts.push(botId)
    return observationsCurrent && botId === 'a' && input.botId === 'a' && input.id === source.id && input.groupId === 'g' && input.seq === 11 && input.conversationEpoch === 1 && input.senderId === 'owner' && input.memberId === 'owner-member' && input.author === 'human' && input.sourceMessageRef === 'im-owner-source' && input.createdAt === 1000
  }, publishActivity: async () => {} })
  const bot = bots.get('a')!
  const task = store.acceptWork({ inputId: source.id, newCase: { title: '页面评审', object: '公开页面说明', goal: '评审公开说明' }, goal: '评审公开说明', acceptance: [], replies: [], mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: bot.directory, allowedOps: ['read'], exclusions: [], mode: 'assess' } })
  cleanups.push(async () => {
    for (const worker of workers) worker.finish()
    await service.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const startHelper = async () => {
    await (service as unknown as { pump(botId: string): Promise<void> }).pump('a')
    expect(store.task(task.id)?.state).toBe('running')
    await until(() => workers.some(worker => worker.task.id === task.id))
    const root = workers.find(worker => worker.task.id === task.id)!
    await root.call('work_peer_request', { requestId: 'local-request', helperBotId: 'b', text: '只核对公开说明中按钮名称是否清楚，不操作目录。' })
    const helperTask = store.tasks('b').find(candidate => candidate.peer?.requestId === 'local-request')!
    expect(helperTask).toBeDefined()
    expect(helperTask.state).toBe('running')
    await until(() => workers.some(worker => worker.task.id === helperTask.id))
    return { root, helper: workers.find(worker => worker.task.id === helperTask.id)!, helperTask }
  }
  return { store, service, source, task, startHelper, verifiedAccounts, invalidateObservation: () => { observationsCurrent = false } }
}

test('local peer Worker verifies the human root under its owning Bot and preserves synthetic Bot authorship', async () => {
  const f = fixture(), { helper, helperTask } = await f.startHelper()
  const origin = f.store.inbox(helperTask.originInputId)!
  expect(helperTask.peer).toMatchObject({ requestId: 'local-request', rootBotId: 'a', rootSourceId: f.source.id })
  expect(helperTask.peer?.external).toBeUndefined()
  expect(origin).toMatchObject({ botId: 'b', author: 'bot', senderId: 'a', peerRequestId: 'local-request', rootSourceId: f.source.id })
  expect(origin.sourceMessageRef).toBeUndefined()
  expect(f.store.inbox(f.source.id)).toMatchObject({ botId: 'a', author: 'human', sourceMessageRef: 'im-owner-source' })
  await expect(helper.call('work_report', { summary: '正在核对已附公开说明。' })).resolves.toBeDefined()
  expect(f.verifiedAccounts.length).toBeGreaterThan(0)
  expect(new Set(f.verifiedAccounts)).toEqual(new Set(['a']))
})

for (const invalidation of ['revoked', 'unverified', 'epoch', 'cancelled', 'unshared'] as const) test(`local peer Worker rejects further tools after its root becomes ${invalidation}`, async () => {
  const f = fixture(), { helper, helperTask } = await f.startHelper()
  await helper.call('work_report', { summary: '原来源仍有效。' })
  if (invalidation === 'revoked') f.store.revokeInbox(f.source.id, Date.now())
  else if (invalidation === 'unverified') f.invalidateObservation()
  else if (invalidation === 'epoch') {
    const conversation = f.store.conversations.get('a', 'g')!
    f.store.conversations.save({ ...conversation, epoch: 2, revision: 2 })
  } else if (invalidation === 'cancelled') f.store.peers.cancelRoot(helperTask.peer!.rootId, 'a')
  else {
    const policy = f.store.conversations.policy('b', helperTask.originInputId)!
    f.store.conversations.source({ ...policy, version: policy.version + 1, valid: false })
    expect(f.store.peers.requireCurrent(helperTask.peer!.requestId).id).toBe('local-request')
  }
  await expect(helper.call('work_report', { summary: '不应被接受的过期进展。' })).rejects.toThrow(/会话来源|成员版本|旧执行|停止/)
  expect(f.store.task(helperTask.id)?.summary).not.toBe('不应被接受的过期进展。')
})
