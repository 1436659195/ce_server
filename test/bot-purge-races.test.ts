import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { silentMemoryClient } from './helpers/model-client'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

test('永久注销关闭模型后，等待 embedding 的宿主工具回调晚到不能重建任何记忆数据', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ce-purge-late-tool-'))
  const path = join(directory, 'runtime.sqlite')
  const store = new BotRuntimeStore(path)
  const db = new Database(path)
  const bot: RuntimeBot = {
    botId: 'retired-bot', name: '测试助理', groupId: 'dm', ownerPhoneId: 'owner',
    sourceCwd: directory, directory, platform: 'codex', commandSandbox: true, policyRevision: 1,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'ask', execute: 'ask', commanders: 'owner', allowedPhoneIds: [] },
  }
  store.saveSettings({ botId: bot.botId, mode: 'router-worker', revision: 1, profile: '', model: '' })
  store.saveMemory({
    id: 'private-memory', botId: bot.botId, channel: 'dm', senderId: 'owner', tier: 'long', status: 'active',
    prompt: 'PRIVATE_RECALL_RULE', source: { inboxId: 'source', quote: 'private', context: '', sentAt: 1 },
    triggers: { count: 1 }, createdAt: 1, updatedAt: 1,
  })
  const embedding = deferred<number[][]>()
  const turn = deferred<CodexTurn>()
  let searchStarted = false
  let routerClosed = false
  let readSettled = false
  let pendingRead: Promise<unknown> | undefined
  let toolTimer: ReturnType<typeof setTimeout> | undefined
  const sent: string[] = []
  const runtime = new BotRuntimeService({
    store, rootDir: directory, routerQuietMs: 0, tickMs: 60_000,
    getBot: () => bot,
    sendReply: async reply => { sent.push(reply.text) },
    checkAccess: async () => ({ directory, permissions: bot.permissions, revision: bot.policyRevision }),
    openTools: () => { throw new Error('此测试不运行项目工具') },
    // 会话清理由其他用例验证；本回归绝不访问真实 CLI 的全局目录。
    purgeSessions: () => {},
    memoryEmbedding: {
      key: 'race-embedding',
      embed: async texts => {
        if (texts[0] === 'delayed-recall') { searchStarted = true; return embedding.promise }
        return texts.map(() => [1, 2])
      },
    },
    createClient: (role, options) => role === 'memory' ? silentMemoryClient() : {
      initialize: async () => {}, startThread: async () => 'router-thread', resumeThread: async id => id,
      startTurn: async () => {
        // 与真实适配器一致：关闭模型会结束 turn.done，但不会取消已在宿主中等待的工具 Promise。
        toolTimer = setTimeout(() => {
          pendingRead = options.onToolCall({ threadId: 'router-thread', turnId: 'router-turn', callId: 'late-recall', tool: 'memory_search', arguments: { query: 'delayed-recall' } })
          void pendingRead.then(() => { readSettled = true }, () => { readSettled = true })
        }, 0)
        return { threadId: 'router-thread', turnId: 'router-turn', done: turn.promise }
      },
      steer: async () => 'router-turn', interrupt: async () => {},
      close: async () => { routerClosed = true; turn.resolve({ id: 'router-turn', status: 'interrupted' }) },
    },
  })
  cleanups.push(async () => {
    clearTimeout(toolTimer)
    embedding.resolve([[1, 2]])
    turn.resolve({ id: 'router-turn', status: 'interrupted' })
    await pendingRead?.catch(() => undefined)
    await runtime.close()
    db.close(); store.close(); rmSync(directory, { recursive: true, force: true })
  })
  runtime.receive(bot.botId, { groupId: 'dm', seq: 1, senderId: 'owner', memberId: 'owner-member', text: '请查看以前的要求', createdAt: Date.now() })
  await until(() => searchStarted)

  await runtime.purgeBot(bot.botId)
  expect(routerClosed).toBe(true)
  expect(readSettled).toBe(false)
  expect(store.isPurged(bot.botId)).toBe(true)

  embedding.resolve([[1, 2]])
  await pendingRead?.catch(() => undefined)
  expect(readSettled).toBe(true)
  for (const table of ['settings', 'inbox', 'memories', 'memory_log', 'memory_events', 'memory_fts', 'memory_receipts']) {
    expect(db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE bot_id=?`).get(bot.botId)).toEqual({ n: 0 })
  }
  expect(db.query('SELECT COUNT(*) AS n FROM memory_embeddings').get()).toEqual({ n: 0 })
  expect(sent).toEqual([])
})
