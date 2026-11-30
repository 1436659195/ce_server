import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeMemory } from '../src/cli/bot-runtime/types'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-bot-purge-'))
  const path = join(dir, 'runtime.sqlite')
  const store = new BotRuntimeStore(path)
  const db = new Database(path)
  cleanups.push(() => { store.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })
  return { store, db, path }
}
const runtimeTables = ['settings', 'inbox', 'cases', 'tasks', 'task_inputs', 'runs', 'tool_operations', 'outbox', 'artifacts', 'controls', 'uploads', 'memories', 'memory_log', 'experiences', 'remote_ops', 'automation_jobs', 'automation_occurrences']

test('永久清理删除该数字人的业务表、索引、向量和收据，其他数字人不受影响', () => {
  const f = fixture()
  for (const botId of ['deleted', 'retained']) {
    for (const table of runtimeTables) f.db.query(`INSERT INTO ${table}(id,bot_id,body) VALUES(?,?,?)`).run(`${botId}-${table}`, botId, JSON.stringify({ id: `${botId}-${table}`, botId, mode: 'router-worker' }))
    f.db.query('INSERT INTO memory_receipts VALUES(?,?,?,?)').run(botId, 'request', 'digest', '{}')
    f.db.query('INSERT INTO memory_phase_ends VALUES(?,?,?,?,?,?)').run(botId, 'dm', 'owner', 'task', 'task', 1)
    f.db.query('INSERT INTO memory_events VALUES(?,?)').run(botId, 'event')
    f.db.query('INSERT INTO memory_tombstones VALUES(?,?)').run(botId, 'source')
    f.db.query('INSERT INTO memory_embeddings VALUES(?,?,?,?)').run(`${botId}-memories`, 'provider', 'digest', '[1,2]')
    f.db.query('INSERT INTO memory_fts VALUES(?,?,?)').run(`${botId}-memories`, botId, 'private memory')
    f.db.query('INSERT INTO experience_versions VALUES(?,?,?,?)').run(`${botId}-experiences`, 1, botId, '{}')
    f.db.query('INSERT INTO experience_receipts VALUES(?,?,?,?)').run(botId, 'request', 'digest', '{}')
    f.db.query('INSERT INTO experience_events VALUES(?,?,?)').run(botId, 'event', '{}')
    f.db.query('INSERT INTO experience_usage VALUES(?,?,?,?)').run(botId, 'task', 'experience', '{}')
    f.db.query('INSERT INTO experience_fts VALUES(?,?,?,?,?,?,?)').run(`${botId}-experiences`, botId, 'private title', 'scope', 'pitfalls', 'steps', 'detail')
    f.db.query('INSERT INTO automation_receipts VALUES(?,?,?)').run(`${botId}-receipt`, botId, `${botId}-automation_occurrences`)
  }
  f.store.purgeBot('deleted')
  const auxiliary = ['memory_receipts', 'memory_phase_ends', 'memory_events', 'memory_tombstones', 'memory_fts', 'experience_versions', 'experience_receipts', 'experience_events', 'experience_usage', 'experience_fts', 'automation_receipts']
  for (const table of [...runtimeTables, ...auxiliary]) {
    expect(f.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE bot_id=?`).get('deleted')).toEqual({ n: 0 })
    expect(f.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE bot_id=?`).get('retained')).toEqual({ n: 1 })
  }
  expect(f.db.query('SELECT memory_id FROM memory_embeddings').all()).toEqual([{ memory_id: 'retained-memories' }])
  expect(f.store.isPurged('deleted')).toBe(true)
  f.store.purgeBot('deleted')
  expect(f.store.enabledBots()).toEqual(['retained'])
})

test('永久清理凭据在重启后仍阻止迟到运行配置恢复数据', () => {
  const f = fixture()
  f.store.saveSettings({ botId: 'deleted', mode: 'router-worker', revision: 1, profile: 'private', model: '' })
  f.store.purgeBot('deleted')
  f.store.saveSettings({ botId: 'deleted', mode: 'router-worker', revision: 99, profile: 'late secret', model: '' })
  expect(f.store.enabledBots()).toEqual([])
  const restored = new BotRuntimeStore(f.path)
  try {
    restored.saveSettings({ botId: 'deleted', mode: 'router-worker', revision: 100, profile: 'late secret', model: '' })
    expect(restored.enabledBots()).toEqual([])
    expect(f.db.query('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 })
  } finally { restored.close() }
})

test('删除后的迟到 embedding 不能重建已删除记忆的向量', () => {
  const f = fixture()
  f.store.purgeBot('deleted')
  f.store.memoryLibrary.cache('deleted-memory', 'provider', 'digest', [1, 2])
  expect(f.db.query('SELECT COUNT(*) AS n FROM memory_embeddings').get()).toEqual({ n: 0 })
})

test('迟到的记忆保存和流水不能重新生成已注销数字人的索引及正文', () => {
  const f = fixture()
  const memory: RuntimeMemory = { id: 'late-memory', botId: 'deleted', channel: 'dm', senderId: 'owner', tier: 'long', status: 'active', prompt: 'late private data', source: { inboxId: 'source', quote: 'private', context: '', sentAt: 1 }, triggers: { count: 1 }, createdAt: 1, updatedAt: 1 }
  f.store.purgeBot('deleted')
  f.store.saveMemory(memory)
  f.store.appendMemoryLog({ id: 'late-log', botId: 'deleted', memoryId: memory.id, action: 'create', actor: 'memory', after: memory, at: 1 })
  for (const table of ['memories', 'memory_log', 'memory_fts']) expect(f.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE bot_id=?`).get('deleted')).toEqual({ n: 0 })
})
