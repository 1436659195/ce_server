import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { silentMemoryClient } from './helpers/model-client'
import { routerCall } from './helpers/router-decision'

function identity(dir: string, botId: string): RuntimeBot {
  return {
    botId, name: '小松', groupId: 'dm-' + botId, ownerPhoneId: 'owner-' + botId, platform: 'codex',
    sourceCwd: dir, directory: dir, policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'deny',
      delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] },
  }
}

function open(dir: string, bots: RuntimeBot[]) {
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  for (const { botId } of bots) {
    const settings = store.settings(botId)
    if (!settings.revision) store.saveSettings({ ...settings, mode: 'router-worker', revision: 1 })
  }
  type Call = (tool: string, args: Record<string, unknown>) => Promise<any>
  const turns: { call: Call, finish: () => void }[] = []
  let replies = 0
  const service = new BotRuntimeService({
    store, rootDir: dir, routerQuietMs: 0, bubbleGapMs: 0,
    getBot: id => bots.find(bot => bot.botId === id)!,
    sendReply: async () => { replies++ },
    checkAccess: async () => { throw Error('unexpected worker') },
    openTools: () => { throw Error('unexpected worker') },
    createClient: (role, options) => {
      if (role !== 'router') return silentMemoryClient()
      let closeTurn: (() => void) | undefined
      return {
        initialize: async () => {},
        startThread: async () => crypto.randomUUID(),
        resumeThread: async id => id,
        startTurn: async threadId => {
          const turnId = crypto.randomUUID()
          const done = new Promise<CodexTurn>(resolve => {
            closeTurn = () => resolve({ id: turnId, status: 'interrupted' })
            turns.push({
              call: (tool, args) => options.onToolCall({ threadId, turnId, callId: crypto.randomUUID(), tool, arguments: args }),
              finish: () => resolve({ id: turnId, status: 'completed', items: [] }),
            })
          })
          return { threadId, turnId, done }
        },
        steer: async () => '', interrupt: async () => {}, close: async () => closeTurn?.(),
      }
    },
  })
  async function wait(ready: () => boolean) {
    for (let i = 0; i < 300 && !ready(); i++) await Bun.sleep(5)
    expect(ready()).toBe(true)
  }
  async function send(bot: RuntimeBot, seq: number, text: string) {
    const before = replies
    const input = service.receive(bot.botId, {
      groupId: bot.groupId, seq, senderId: bot.ownerPhoneId, memberId: 'owner', text, createdAt: Date.now(),
    })
    await wait(() => turns.length > 0)
    const { call, finish } = turns.shift()!
    return {
      id: input.id, call,
      async reply(text: string) {
        await call('router_decide', routerCall({ action: 'reply', feasibility: 'can', replies: [text] }))
        finish()
        await wait(() => replies > before)
      },
    }
  }
  return { send, async close() { await service.close(); store.close() } }
}

test('Q617 Router finds an Event by summary, verifies it, forgets it and retains the source Message', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-q617-'))
  const bot = { ...identity(dir, 'q617'), name: '小白白' }
  let runtime = open(dir, [bot])
  const original = '我复核了第一批，最终确认剩 8 个。这次你负责核算，我负责复核。青屿展台 Q617 第一批就按这个结果结案。'
  const lookup = { query: '青屿展台 Q617 第一批', type: 'Event', limit: 50 }
  const sourceLookup = { query: '最终确认剩 8 个', type: 'Message' }
  try {
    const close = await runtime.send(bot, 4, original)
    await close.reply('第一批已结案，剩余 8 个展架。')

    const remember = await runtime.send(bot, 10, '请查一下个人认知里有没有青屿展台 Q617 第一批的共同经历，没有就根据我确认结案的原话记下分工。')
    expect((await remember.call('ontology_search', lookup)).items).toEqual([])
    const [self] = (await remember.call('ontology_search', { query: bot.name, type: 'DigitalPerson' })).items
    const [message] = (await remember.call('ontology_search', sourceLookup)).items
    expect(message.label).toContain('你负责核算，我负责复核')
    const summary = '青屿展台 Q617 第一批盘点，小白白核算，主人复核，确认剩 8 个展架。'
    const created = await remember.call('ontology_upsert', {
      kind: 'Event', predicate: 'participated_in', requestId: 'q617-batch-one', expectedVersion: 0,
      subject: self.ref, object: message.ref, scopeRef: message.scopeRef, summary,
      evidence: [{ ref: message.ref, version: message.version, role: 'support' }],
    })
    expect(created).toMatchObject({ state: 'active', version: 1, duplicate: false })
    await remember.reply('已记录第一批的分工和核算结果。')

    const check = await runtime.send(bot, 11, '青屿展台 Q617 第一批那次，再帮我核对一下。同一件事只留一条。')
    const found = await check.call('ontology_search', lookup)
    expect(found.items).toHaveLength(1)
    const [event] = found.items
    expect(event).toMatchObject({ ref: created.recordId, recordId: created.recordId, version: 1 })
    expect(await check.call('ontology_explain', { recordId: event.ref })).toMatchObject({
      record: { summary, version: event.version }, evidence: [expect.objectContaining({ ref: message.ref })],
    })
    const relation = { ref: message.ref, relations: ['participated_in'], limit: 50 }
    expect((await check.call('ontology_query', relation)).items).toMatchObject([{ recordId: event.recordId, version: event.version }])
    await check.reply('我负责核算，你负责复核，只保留一条共同经历。')

    const forget = await runtime.send(bot, 14, '请只撤销你个人认知里关于「青屿展台 Q617 第一批盘点」的那条共同经历。保留聊天原文、盘点格式约定和其他项目的记录。')
    const [target] = (await forget.call('ontology_search', lookup)).items
    expect(target.recordId).toBe(event.recordId)
    expect(await forget.call('ontology_remove', {
      recordId: target.recordId, expectedVersion: target.version, requestId: 'q617-forget',
      instructionId: forget.id, reason: 'owner_forget',
    })).toMatchObject({ state: 'revoked', version: 2 })
    expect((await forget.call('ontology_search', lookup)).items).toEqual([])
    expect((await forget.call('ontology_query', relation)).items).toEqual([])
    await forget.reply('这条共同经历已撤销，聊天原文保留。')

    await runtime.close()
    runtime = open(dir, [bot])
    const verify = await runtime.send(bot, 15, '现在分别查一下个人认知和聊天原文，青屿展台 Q617 第一批还能查到什么？只查询，不重新保存。')
    expect((await verify.call('ontology_search', lookup)).items).toEqual([])
    expect((await verify.call('ontology_search', sourceLookup)).items).toMatchObject([{ ref: message.ref, label: original }])
    expect((await verify.call('ontology_query', relation)).items).toEqual([])
    await expect(verify.call('ontology_explain', { recordId: target.ref })).rejects.toThrow('not_found')
    await verify.reply('个人认知已无该经历，原文仍提到我核算、你复核。')
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Router clamps a 50-item ontology search to 20 without discarding the remaining results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-ontology-limit-'))
  const bot = identity(dir, 'search')
  const seed = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  try {
    for (let seq = 1; seq <= 21; seq++) {
      const row = seed.receive({ botId: bot.botId, groupId: bot.groupId, senderId: bot.ownerPhoneId, memberId: 'owner',
        seq, createdAt: seq, text: '展台盘点流水 Q617-' + seq })
      seed.markInput(row.id, 'routed')
    }
  } finally { seed.close() }
  const runtime = open(dir, [bot])
  try {
    const turn = await runtime.send(bot, 22, '帮我查一下盘点记录。')
    const result = await turn.call('ontology_search', { query: '展台盘点流水', type: 'Message', limit: 50 })
    expect(result.total).toBe(21)
    expect(result.items).toHaveLength(20)
    expect(result.nextCursor).toBeTruthy()
    const last = await turn.call('ontology_search', {
      query: '展台盘点流水', type: 'Message', limit: 50, cursor: result.nextCursor,
    })
    expect(last.items).toHaveLength(1)
    expect(new Set([...result.items, ...last.items].map(item => item.ref)).size).toBe(21)
    await turn.reply('共 21 条，首批查到 20 条。')
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Router updates its own event across turns and forgets it durably without affecting a namesake', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-ontology-'))
  const a = identity(dir, 'a'), b = identity(dir, 'b')
  let runtime = open(dir, [a, b])
  const source = '林一参与了断连修复'
  const lookup = { query: source, type: 'Message' }
  const relation = (ref: string) => ({ ref, relations: ['participated_in'] })
  async function create(bot: RuntimeBot) {
    const { call, reply } = await runtime.send(bot, 1, source)
    const [self] = (await call('ontology_search', { query: bot.name, type: 'DigitalPerson' })).items
    const [message] = (await call('ontology_search', lookup)).items
    const write = {
      requestId: 'same-id', expectedVersion: 0, kind: 'Event', predicate: 'participated_in',
      subject: self.ref, object: message.ref, scopeRef: message.scopeRef, summary: '林一参与修复，具体职责待核实',
      evidence: [{ ref: message.ref, version: message.version, role: 'support' }],
    }
    const created = await call('ontology_upsert', write)
    expect(created).toMatchObject({ state: 'active', version: 1, duplicate: false })
    await reply('已记录，职责待核实。')
    return { write, id: created.recordId }
  }
  try {
    const first = await create(a), other = await create(b)
    expect(first.id).not.toBe(other.id)
    expect(first.write.object).not.toBe(other.write.object)

    const update = await runtime.send(a, 2, '刚确认林一只负责验收。')
    const prior = await update.call('ontology_query', relation(first.write.object))
    expect(prior.items).toMatchObject([{ recordId: first.id, version: 1 }])
    const revised = { ...first.write, requestId: 'update', recordId: first.id, expectedVersion: 1, summary: '林一负责验收' }
    expect(await update.call('ontology_upsert', revised)).toMatchObject({ recordId: first.id, version: 2 })
    await update.reply('已更新为负责验收。')

    const forget = await runtime.send(a, 3, '忘掉林一在断连修复中的分工。')
    expect(await forget.call('ontology_explain', { recordId: first.id })).toMatchObject({
      record: { version: 2, summary: revised.summary }, evidence: [expect.objectContaining({ ref: first.write.object })],
    })
    expect(await forget.call('ontology_remove', { recordId: first.id, requestId: 'forget', expectedVersion: 2,
      reason: 'owner_forget', instructionId: forget.id })).toMatchObject({ state: 'revoked', version: 3 })
    await forget.reply('已忘记这条判断。')

    await runtime.close()
    runtime = open(dir, [a, b])
    const replay = await runtime.send(a, 4, '核对历史记录。')
    const self = await replay.call('ontology_search', { query: a.name, type: 'DigitalPerson' })
    const history = await replay.call('ontology_search', lookup)
    expect(self.items[0].ref).toBe(first.write.subject)
    expect(history.items[0].ref).toBe(first.write.object)
    await expect(replay.call('ontology_upsert', { ...first.write, requestId: 'relearn' })).rejects.toThrow('suppressed')
    expect((await replay.call('ontology_query', relation(first.write.object))).items).toEqual([])
    await expect(replay.call('ontology_explain', { recordId: first.id })).rejects.toThrow('not_found')
    await expect(replay.call('ontology_explain', { recordId: other.id })).rejects.toThrow('not_found')
    await replay.reply('只保留原消息。')

    const retained = await runtime.send(b, 2, '刚才的分工判断还在吗？')
    await expect(retained.call('ontology_query', relation(first.write.object))).rejects.toThrow('not_found')
    expect((await retained.call('ontology_query', relation(other.write.object))).items)
      .toMatchObject([{ recordId: other.id, version: 1, summary: other.write.summary }])
    await retained.reply('还在，职责待核实。')
  } finally {
    await runtime.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
