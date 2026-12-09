import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService, ROUTER_TURN_TIMEOUT_MS } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { ROUTER_INSTRUCTIONS, routerContext } from '../src/cli/bot-runtime/router'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot, RuntimeReply } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) { for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true) }

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-resilience-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: '维护助手', groupId: 'dm', ownerPhoneId: 'owner', platform: 'claude',
    sourceCwd: dir, directory: dir, policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] },
  }
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1, profile: '负责运维巡检。', error: 'CC runtime 已关闭' })
  const sent: RuntimeReply[] = []
  const turns: Array<{
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>
    decide: (args: Record<string, unknown>) => Promise<unknown>
    finish: (modelText?: string, status?: string, error?: string) => void
    reject: (error: Error) => void
  }> = []
  const service = new BotRuntimeService({
    store, rootDir: dir, routerQuietMs: 0, bubbleGapMs: 0, getBot: () => bot,
    sendReply: async r => { sent.push(r) },
    checkAccess: async () => { throw new Error('no work') },
    openTools: () => { throw new Error('no work') },
    createClient: (_role, options) => {
      let rejectDone: ((e: Error) => void) | undefined
      return {
        initialize: async () => {},
        startThread: async () => 'thread',
        resumeThread: async id => id,
        startTurn: async (threadId) => {
          const turnId = `turn-${turns.length}`
          let resolveDone!: (v: CodexTurn) => void
          const done = new Promise<CodexTurn>((res, rej) => { resolveDone = res; rejectDone = rej })
          const call = (tool: string, args: Record<string, unknown>) => options.onToolCall({ threadId, turnId, callId: `${turnId}-${Math.random()}`, tool, arguments: args })
          turns.push({
            call,
            decide: args => call('router_decide', routerCall({ action: 'reply', feasibility: 'can', ...args })),
            finish: (modelText = '', status = 'completed', error) => resolveDone({ id: turnId, status, ...(error ? { error: { message: error } } : {}), ...(modelText ? { items: [{ type: 'agentMessage', text: modelText }] } : {}) }),
            reject: error => rejectDone?.(error),
          })
          return { threadId, turnId, done }
        },
        steer: async () => '',
        interrupt: async () => {},
        close: async () => { rejectDone?.(new Error('CC runtime 已关闭')) },
      }
    },
  })
  let seq = 0
  const send = (text: string) => service.receive('b', { groupId: 'dm', seq: ++seq, text, senderId: 'owner', memberId: 'om', createdAt: Date.now() })
  cleanups.push(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { dir, store, service, bot, sent, turns, send }
}

test('router_decide 提交成功后即便收尾阶段 runtime 异常关闭，也立即清除旧 settings.error', async () => {
  const f = fixture()
  expect(f.store.settings('b').error).toBe('CC runtime 已关闭')

  const message = f.send('汇报一下巡检结果')
  await until(() => f.turns.length === 1)

  await f.turns[0].decide({ replies: ['巡检完成，一切正常。'] })
  expect(f.store.settings('b').error).toBeUndefined()

  f.turns[0].reject(new Error('CC runtime 已关闭'))
  await until(() => f.store.inbox(message.id)?.state === 'routed')
  await until(() => f.sent.length === 1)

  expect(f.store.settings('b').error).toBeUndefined()
  expect(f.sent[0].text).toBe('巡检完成，一切正常。')
})

test('artifact_read 传入超过 2000 的 length 时自动截断到 2000，不抛错浪费整轮超时', async () => {
  const f = fixture()
  const origin = f.store.receive({ botId: 'b', groupId: 'dm', seq: 100, text: '巡检报告', senderId: 'owner', memberId: 'om', createdAt: Date.now() })
  const task = f.store.acceptWork({
    inputId: origin.id,
    newCase: { title: '巡检', object: '服务器', goal: '生成巡检报告' },
    goal: origin.text,
    acceptance: [],
    replies: [],
    mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: f.dir, allowedOps: ['read'], exclusions: [], mode: 'execute' },
  })
  const reportPath = join(f.dir, 'report.md')
  const content = 'A'.repeat(2500)
  writeFileSync(reportPath, content, 'utf8')
  const hash = createHash('sha256').update(content).digest('hex')
  const artifactId = 'artifact-test-1'
  f.store.saveArtifact({
    id: artifactId, botId: 'b', caseId: task.caseId, taskId: task.id,
    title: 'report.md', name: 'report.md', mime: 'text/markdown',
    path: reportPath, size: Buffer.byteLength(content), hash, revision: 1, createdAt: Date.now(),
  })
  f.store.updateTask(task.id, { state: 'completed', review: { state: 'pending', rounds: 0 } })
  f.store.reply({
    botId: 'b', groupId: 'dm', author: 'worker', purpose: 'result', text: '巡检完毕',
    policyRevision: 1, inputId: origin.id, taskId: task.id, taskRevision: f.store.task(task.id)!.revision,
    key: crypto.randomUUID(), artifactIds: [artifactId],
    artifactSummaries: [{ artifactId, hash, revision: 1, summary: '巡检详情', requirements: ['巡检报告'], checks: ['ok'], limitations: [] }],
  })
  await f.service.flush('b')

  await until(() => f.turns.length === 1)
  const chunk = await f.turns[0].call('artifact_read', { artifactId, offset: 0, length: 2400 }) as {
    text: string; offset: number; nextOffset: number; hasMore: boolean
  }
  expect(chunk.text.length).toBe(2000)
  expect(chunk.offset).toBe(0)
  expect(chunk.nextOffset).toBe(2000)
  expect(chunk.hasMore).toBe(true)

  await f.turns[0].decide({ replies: ['巡检报告已准备好，请查收。'] })
  f.turns[0].finish()
  await until(() => f.sent.length === 1)
  expect(f.store.settings('b').error).toBeUndefined()
})

test('前台超时已放宽且 Router 指令与上下文明确区分 proactive 与 automation', () => {
  expect(ROUTER_TURN_TIMEOUT_MS).toBeGreaterThanOrEqual(180_000)
  expect(ROUTER_INSTRUCTIONS).toContain('proactive.enabled=false NEVER affects automation')
  expect(ROUTER_INSTRUCTIONS).toContain('never claim disabled proactive contact blocks automation delivery')

  const bot: RuntimeBot = {
    botId: 'b', name: '维护助手', groupId: 'dm', ownerPhoneId: 'owner', platform: 'claude',
    sourceCwd: '/tmp', directory: '/tmp', policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] },
  }
  const ctx = JSON.parse(routerContext({
    bot, profile: '', messages: [], cases: [], tasks: [], experienceSummaries: [],
    proactive: { enabled: false, revision: 1, timezone: 'Asia/Shanghai', frequency: 'auto', decision: 'disabled', unanswered: 0 },
  }))
  expect(ctx.proactive.enabled).toBe(false)
  expect(ctx.proactive.scope).toContain('不影响定时任务(automation)')
})
