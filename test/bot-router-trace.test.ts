import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { RouterTrace } from '../src/cli/bot-runtime/router-trace'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot, RuntimeReply } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'
import { routerHealth } from '../scripts/bot-router-health'

test('工具成功率保留重试失败，按轮独立统计首次决策，缺样本不报达标', () => {
  const row = (startedAt: number, ok: boolean) => JSON.stringify({ botId: 'b', startedAt, tools: [{ tool: 'router_decide', ok, startedAt }] })
  const retry = JSON.stringify({ botId: 'b', startedAt: 101, tools: [
    { tool: 'router_decide', ok: true, origin: 'host', startedAt: 101 },
    { tool: 'work', ok: true, result: { superseded: true }, startedAt: 102 },
    { tool: 'router_decide', ok: false, startedAt: 103 }, { tool: 'router_decide', ok: true, startedAt: 104 },
  ] })
  const lines = [...Array.from({ length: 101 }, (_, i) => row(i, i >= 12)), retry]
  expect(routerHealth(lines, 'b', 101)).toMatchObject({ tools: { total: 2, percent: 50, meets90: null }, firstDecision: { total: 1, success: 0 }, superseded: 1 })
  expect(routerHealth(lines, 'b')).toMatchObject({ tools: { total: 100, percent: 90, meets90: true }, firstDecision: { total: 100, percent: 89, meets90: false } })
  expect(routerHealth(lines, 'other').tools.total).toBe(0)
  expect(routerHealth([...lines, '{']).tools.meets90).toBeNull()
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) { for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true) }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-trace-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: '小林', groupId: 'dm', ownerPhoneId: 'owner', platform: 'codex',
    sourceCwd: dir, directory: dir, policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] },
  }
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1, profile: '负责运维。' })
  const sent: RuntimeReply[] = []
  const turns: Array<{
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>
    decide: (args: Record<string, unknown>) => Promise<unknown>
    finish: (modelText?: string, status?: string, error?: string) => void
  }> = []
  const service = new BotRuntimeService({
    store, rootDir: dir, routerQuietMs: 0, bubbleGapMs: 0, getBot: () => bot,
    sendReply: async r => { sent.push(r) },
    checkAccess: async () => { throw new Error('no work') },
    openTools: () => { throw new Error('no work') },
    createClient: (_role, options) => {
      let finish: ((v: CodexTurn) => void) | undefined
      return {
        initialize: async () => {},
        startThread: async () => 'thread',
        resumeThread: async id => id,
        startTurn: async (threadId) => {
          const turnId = `turn-${turns.length}`
          const done = new Promise<CodexTurn>(r => { finish = r })
          const resolve = finish!
          const call = (tool: string, args: Record<string, unknown>) => options.onToolCall({ threadId, turnId, callId: `${turnId}-${Math.random()}`, tool, arguments: args })
          turns.push({
            call,
            decide: args => call('router_decide', routerCall({ action: 'reply', feasibility: 'can', ...args })),
            finish: (modelText = '', status = 'completed', error) => resolve({ id: turnId, status, ...(error ? { error: { message: error } } : {}), ...(modelText ? { items: [{ type: 'agentMessage', text: modelText }] } : {}) }),
          })
          return { threadId, turnId, done }
        },
        steer: async () => '',
        interrupt: async () => {},
        close: async () => { finish?.({ id: 'closed', status: 'interrupted' }) },
      }
    },
  })
  let seq = 0
  const send = (text: string) => service.receive('b', { groupId: 'dm', seq: ++seq, text, senderId: 'owner', memberId: 'om', createdAt: Date.now() })
  const origin = store.receive({ botId: 'b', groupId: 'dm', seq: ++seq, text: '检查任务', senderId: 'owner', memberId: 'om', createdAt: Date.now() })
  const task = store.acceptWork({ inputId: origin.id, newCase: { title: '部署', object: '服务', goal: '检查部署' }, goal: origin.text, acceptance: [], replies: [], mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: dir, allowedOps: ['read'], exclusions: [], mode: 'execute' } })
  cleanups.push(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store, service, bot, task, sent, turns, send }
}

const tracePath = (dir: string) => join(dir, 'bot-runtime', 'router-trace.jsonl')
const readTraces = (dir: string) => readFileSync(tracePath(dir), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))

test('正常路由轮次也会记录完整工具调用链、耗时与脱敏参数，不污染异常诊断日志', async () => {
  const f = fixture()
  const message = f.send('看下历史和任务')
  await until(() => f.turns.length === 1)

  await f.turns[0].call('chat_recent', { limit: 3 })
  await f.turns[0].call('task_inspect', { taskId: f.task.id })
  await f.turns[0].decide({ replies: ['私密回复正文不应写入轨迹日志。'] })
  f.turns[0].finish('完成')

  await until(() => f.store.inbox(message.id)?.state === 'routed')
  await until(() => existsSync(tracePath(f.dir)))
  expect(existsSync(join(f.dir, 'bot-runtime', 'router-diagnostics.jsonl'))).toBe(false)
  expect(statSync(tracePath(f.dir)).mode & 0o777).toBe(0o600)

  const [row] = readTraces(f.dir)
  expect(row).toMatchObject({
    botId: 'b',
    groupId: 'dm',
    trigger: 'user',
    inputIds: [message.id],
    outcome: 'committed',
    nudged: false,
    sessionReused: false,
    droppedTools: 0,
  })
  expect(row.tools.map((t: { tool: string; ok: boolean; seq: number }) => [t.seq, t.tool, t.ok])).toEqual([
    [1, 'chat_recent', true],
    [2, 'task_inspect', true],
    [3, 'router_decide', true],
  ])
  expect(row.tools[1].args).toEqual({ taskId: f.task.id })
  expect(row.tools[2].args).toMatchObject({ action: 'reply', feasibility: 'can', replyCount: 1, replyChars: [15] })
  expect(row.tools[2].result).toMatchObject({ accepted: true })
  expect(row.turns).toHaveLength(1)
  expect(JSON.stringify(row)).not.toContain('私密回复正文')
})

test('工具报错与重试都会按顺序写入轨迹，并对凭据脱敏', async () => {
  const f = fixture()
  const message = f.send('查一下')
  await until(() => f.turns.length === 1)

  await expect(f.turns[0].call('chat_search', { query: 'Bearer secret-abc-123 token=xyz999' })).resolves.toBeDefined()
  await expect(f.turns[0].call('task_inspect', { taskId: 'missing-task' })).rejects.toThrow()
  await f.turns[0].decide({ replies: ['查过了，没找到。'] })
  f.turns[0].finish()

  await until(() => f.store.inbox(message.id)?.state === 'routed')
  await until(() => existsSync(tracePath(f.dir)))
  const [row] = readTraces(f.dir)
  expect(row.tools.map((t: { tool: string; ok: boolean }) => [t.tool, t.ok])).toEqual([
    ['chat_search', true],
    ['task_inspect', false],
    ['router_decide', true],
  ])
  expect(row.tools[1].error).toBeTruthy()
  expect(JSON.stringify(row)).not.toContain('secret-abc-123')
  expect(JSON.stringify(row)).not.toContain('xyz999')
})

test('轨迹日志支持超过2MB自动轮转，且purge只清理目标数字人记录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-trace-purge-'))
  cleanups.push(async () => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'bot-runtime'), { recursive: true })
  const p = tracePath(dir)
  writeFileSync(p, JSON.stringify({ botId: 'keep', id: 'old' }) + '\n' + 'x'.repeat(2_000_050), { mode: 0o600 })

  const t1 = new RouterTrace({ id: 'r1', botId: 'drop', trigger: 'user', inputIds: ['m1'] })
  t1.tool('chat_recent', { limit: 5 }, { startedAt: Date.now(), ok: true, output: { items: [] } })
  t1.write(dir, true, false)

  const t2 = new RouterTrace({ id: 'r2', botId: 'keep', trigger: 'user', inputIds: ['m2'] })
  t2.tool('chat_recent', { limit: 5 }, { startedAt: Date.now(), ok: true, output: { items: [] } })
  t2.write(dir, true, false)

  expect(existsSync(`${p}.1`)).toBe(true)
  // Rewrite .1 as valid JSONL to test purge across both active and rotated files.
  writeFileSync(`${p}.1`, `${JSON.stringify({ botId: 'drop', id: 'r0' })}\n${JSON.stringify({ botId: 'keep', id: 'r_old' })}\n`, { mode: 0o600 })

  RouterTrace.purge(dir, 'drop')
  expect(readTraces(dir).map(r => r.botId)).toEqual(['keep'])
  const rotated = readFileSync(`${p}.1`, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(rotated.map(r => r.botId)).toEqual(['keep'])
})
