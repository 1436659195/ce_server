import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { routerInstructions, routerTools } from '../src/cli/bot-runtime/router'
import type { CodexToolSpec, CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot, RuntimeReply } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-detail-integration-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bot: RuntimeBot = {
    botId: 'detail-bot', name: '小白白', groupId: 'dm', ownerPhoneId: 'owner', platform: 'codex',
    sourceCwd: dir, directory: dir, policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] },
  }
  store.saveSettings({ ...store.settings(bot.botId), mode: 'router-worker', revision: 1, model: 'test-router-model', profile: '负责App界面优化，结合上下文自主判断。' })
  const sent: RuntimeReply[] = []
  const threads: Array<{ instructions: string; tools: CodexToolSpec[]; ephemeral?: boolean }> = []
  const turns: Array<{
    threadId: string; turnId: string; text: string; inputId?: string
    call: (tool: string, args: Record<string, unknown>) => Promise<unknown>
    decide: (text: string) => Promise<unknown>
    finish: (text?: string) => void
  }> = []
  const service = new BotRuntimeService({
    store, rootDir: dir, routerQuietMs: 0, bubbleGapMs: 0, routerIdleMs: 60_000, getBot: () => bot,
    sendReply: async reply => { sent.push(reply) },
    checkAccess: async () => { throw new Error('no worker requested') },
    openTools: () => { throw new Error('no worker requested') },
    createClient: (_role, options) => {
      let finish: ((value: CodexTurn) => void) | undefined
      return {
        initialize: async () => {},
        startThread: async options => { threads.push(options); return `thread-${threads.length}` },
        resumeThread: async id => id,
        startTurn: async (threadId, text, inputId) => {
          const turnId = `turn-${turns.length + 1}`
          const done = new Promise<CodexTurn>(resolve => { finish = resolve })
          const resolve = finish!
          const call = (tool: string, args: Record<string, unknown>) => options.onToolCall({ threadId, turnId, callId: `${turnId}-${Math.random()}`, tool, arguments: args })
          turns.push({
            threadId, turnId, text, inputId, call,
            decide: text => call('router_decide', routerCall({ action: 'reply', feasibility: 'can', replies: [text] })),
            finish: (text = '') => resolve({ id: turnId, status: 'completed', items: text ? [{ type: 'agentMessage', text }] : [] }),
          })
          return { threadId, turnId, done }
        },
        steer: async () => '', interrupt: async () => {},
        close: async () => { finish?.({ id: 'closed', status: 'interrupted' }) },
      }
    },
  })
  const path = join(dir, 'bot-runtime', 'router-detail.jsonl')
  const rows = (): Array<any> => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []
  let seq = 0
  const send = (text: string) => service.receive(bot.botId, { groupId: bot.groupId, seq: ++seq, text, senderId: bot.ownerPhoneId, memberId: 'owner-member', createdAt: Date.now() })
  cleanups.push(async () => { await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { service, store, sent, threads, turns, rows, send }
}

test('detailed Router logs match the actual provider request and committed reply, including a reused session', async () => {
  const f = fixture()
  const first = f.send('待办箱的高度调整了吗')
  await until(() => f.turns.length === 1)

  // The input must already be inspectable while inference is still running.
  const request = f.rows().find(row => row.event === 'request')
  expect(request).toBeDefined()
  const expectedInstructions = routerInstructions({ hasMessaging: false, hasGroups: false, proactiveEnabled: false, isProactiveTurn: false })
  const expectedTools = routerTools({ hasMessaging: false, hasGroups: false, proactiveEnabled: false, isProactiveTurn: false })
  expect(request.data.instructions).toBe(f.threads[0].instructions)
  expect(request.data.instructions).toBe(expectedInstructions)
  expect(request.data.instructionsSha256).toBe(createHash('sha256').update(expectedInstructions).digest('hex'))
  expect(request.data.input).toEqual(JSON.parse(f.turns[0].text))
  expect(request.data.inputText).toBe(f.turns[0].text)
  expect(request.data.inputId).toBe(first.id)
  expect(request.data.tools).toEqual(expectedTools)
  expect(request.data).toMatchObject({ platform: 'codex', model: 'test-router-model', effort: 'low', sessionReused: false })
  expect(f.rows().find(row => row.event === 'accepted')?.data).toMatchObject({ threadId: f.turns[0].threadId, turnId: f.turns[0].turnId })

  await f.turns[0].decide('待办箱还没调，要我一起收紧吗？')
  f.turns[0].finish()
  await until(() => f.rows().some(row => row.event === 'finish' && row.data.outcome === 'committed'))
  expect(f.rows().find(row => row.event === 'decision')?.data.decision).toMatchObject({ action: 'reply', replies: ['待办箱还没调，要我一起收紧吗？'] })
  await until(() => f.sent.some(reply => reply.text === '待办箱还没调，要我一起收紧吗？'))

  const second = f.send('我先了解一下')
  await until(() => f.turns.length === 2)
  const requests = f.rows().filter(row => row.event === 'request')
  expect(f.threads).toHaveLength(1)
  expect(requests[1].data).toMatchObject({ sessionReused: true, threadId: f.turns[1].threadId, inputId: second.id })
  expect(requests[1].data.input).toEqual(JSON.parse(f.turns[1].text))
  expect(requests[1].data.inputText).toBe(f.turns[1].text)
  expect(requests[1].data.instructionsSha256).toBe(request.data.instructionsSha256)
  await f.turns[1].decide('好，目前只做了消息页的调整。')
  f.turns[1].finish()
  await until(() => f.rows().filter(row => row.event === 'finish').length === 2)
})

test('the retry nudge is logged as the exact second provider input rather than the original context', async () => {
  const f = fixture()
  f.send('看看刚才的问题')
  await until(() => f.turns.length === 1)
  await expect(f.turns[0].call('router_decide', { invalid: true })).rejects.toThrow()
  f.turns[0].finish()
  await until(() => f.turns.length === 2)
  const requests = f.rows().filter(row => row.event === 'request')
  expect(requests).toHaveLength(2)
  expect(requests[1].phase).toBe('nudge')
  expect(requests[1].data.input).toBe(f.turns[1].text)
  expect(requests[1].data.inputText).toBe(f.turns[1].text)
  expect(requests[1].data.inputId).toBe(f.turns[1].inputId)
  expect(requests[1].data.inputSha256).toBe(createHash('sha256').update(f.turns[1].text).digest('hex'))
  expect(f.rows().some(row => row.event === 'tool' && row.data.ok === false)).toBe(true)
  await f.turns[1].decide('刚才没有继续处理，先确认你要调整哪一处。')
  f.turns[1].finish()
  await until(() => f.rows().some(row => row.event === 'finish' && row.data.outcome === 'committed'))
})
