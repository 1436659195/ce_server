import { afterEach, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { silentMemoryClient } from './helpers/model-client'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { seal, open } from '../src/shared/crypto'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { GroupEnvelope } from '../src/shared/group'
import type { RuntimeMemory } from '../src/cli/bot-runtime/types'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const f of cleanups.splice(0)) await f() })
async function fixture(overrides: Partial<ConstructorParameters<typeof BotRuntimeService>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ce-runtime-rpc-'))
  const key = new Uint8Array(32).fill(7)
  const posted: any[] = []
  let chat: ChatHub
  const members = [{ memberId: 'owner-member', phoneId: 'owner', name: 'Owner', human: true }, { memberId: 'other-member', phoneId: 'other', name: 'Other', human: true }]
  const seats = new Map<string, object>()
  chat = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), statePath: join(dir, 'chat.json'), rootDir: dir, procLister: () => [], botCliAvailable: async () => true, rosterSessions: async () => ({ terminals: [{ name: 'term-source', cwd: dir }], agentSessions: [] }), commandSandbox: () => true,
    sendEnvelope: (env: GroupEnvelope) => queueMicrotask(() => {
      if (env.op === 'group-post') posted.push(JSON.parse(new TextDecoder().decode(open(key, Buffer.from((env.payload as any).ct, 'base64')))))
      const p = env.payload as Record<string, unknown>; const gid = String(env.groupId ?? p.inviteCode)
      if (env.op === 'group-join') seats.set(gid, { memberId: 'bot', ...(p.member as object) })
      const roomMembers = [...members, ...(seats.has(gid) ? [seats.get(gid)!] : [])]
      chat.onEnvelope({ op: 'group-result', payload: { reqId: env.reqId, ok: true, data: env.op === 'group-join' ? { groupId: gid, snapshot: { seq: 0, meta: { name: '私聊·Test', createdBy: 'owner', createdAt: 0 }, members: roomMembers } } : { messengerApiVersion: 1, meta: { name: gid, createdBy: 'owner', createdAt: 0 }, members: roomMembers, msgs: [], seq: 0 } } })
    }),
  })
  chat.setKey('dm', Buffer.from(key).toString('base64')); chat.setKey('team', Buffer.from(key).toString('base64'))
  await chat.addAgent({ code: 'dm', name: 'Test', groupId: 'dm', platform: 'codex', sourceSessionId: 'term-source', botProtocol: 1, botPolicyProtocol: 1, permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'members', allowedPhoneIds: [] } }, 'owner')
  await chat.addAgent({ code: 'team', name: 'Test', groupId: 'team', platform: 'codex', sourceSessionId: 'term-source', botProtocol: 1 }, 'owner')
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const runtime = new BotRuntimeService({ routerQuietMs: 0, store, blobService: chat.blobs, rootDir: dir, getBot: name => chat.runtimeBot(name), sendReply: reply => chat.sendRuntimeReply(reply), checkAccess: (bot, memberId, op) => chat.checkRuntimeAccess(bot.botId, memberId, op), openTools: () => { throw new Error('not used') }, createClient: role => role === 'memory' ? silentMemoryClient() : ({ initialize: async () => {}, startThread: async () => { throw new Error('model disabled in RPC test') }, resumeThread: async () => 'x', startTurn: async () => { throw new Error('not used') }, steer: async () => 'x', interrupt: async () => {}, close: async () => {} }), purgeSessions: () => {}, ...overrides })
  await chat.attachBotRuntime(runtime)
  cleanups.push(async () => { await runtime.close(); await chat.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const message = (seq: number, groupId = 'dm', memberId = 'owner-member', body: object = { text: '你好' }) => chat.onEnvelope({ op: 'group-msg', groupId, payload: { seq, ts: Date.now(), from: { memberId, name: 'Owner', human: true }, ct: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ kind: 'text', ...body })))).toString('base64') } })
  return { chat, runtime, store, message, dir, posted }
}
test('ontology RPC is owner-only and exposes the current digital person', async () => {
  const f = await fixture()
  const id = f.chat.runtimeBot('Test').botId
  expect((await f.chat.botRuntime(id, 'owner')).data?.capabilities.ontologyProtocol).toBe(1)
  expect(f.chat.botOntology(id, 'other', 'graph', {})).toMatchObject({ ok: false })
  expect(f.chat.botOntology(id, '', 'correct', {})).toMatchObject({ ok: false })
  expect(f.chat.botOntology(id, 'owner', 'graph', {})).toMatchObject({ ok: true, data: { nodes: expect.arrayContaining([expect.objectContaining({ type: 'DigitalPerson', label: 'Test' })]) } })
})
test('runtime 管理只允许真实 owner，Bot ID 持久且切换后群入口不能走旧执行链', async () => {
  const f = await fixture()
  expect((await f.chat.botRuntime('Test', 'other')).ok).toBe(false)
  const before = await f.chat.botRuntime('Test', 'owner')
  expect(before).toMatchObject({ ok: true, data: { settings: { mode: 'disabled', revision: 0 } } })
  expect((await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })).ok).toBe(true)
  const botId = f.chat.runtimeBot('Test').botId
  expect(f.chat.runtimeBot(botId).botId).toBe(botId)
  f.message(1, 'dm'); f.message(1, 'team'); f.message(2, 'dm', 'other-member')
  await Bun.sleep(50)
  expect(f.store.messages(botId)).toHaveLength(1)
})

test('停用期间消息留在IM，重新启用不会被遗留接收队列阻塞', async () => {
  const f = await fixture()
  const botId = f.chat.runtimeBot('Test').botId
  f.message(90)
  await Bun.sleep(20)
  expect(f.store.messages(botId)).toHaveLength(0)
  expect(await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })).toMatchObject({ ok: true })
  expect(f.runtime.enabled(botId)).toBe(true)
  expect(f.posted).toEqual([])
})

test('附件 RPC 校验连接 owner；无文字的附件消息也持久进入 Runtime', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const begin = { action: 'begin' as const, requestId: 'file-1', name: 'input.txt', size: 5, mime: 'text/plain' }
  expect(f.chat.botUpload('Test', 'other', begin).ok).toBe(false)
  const upload = f.chat.botUpload('Test', 'owner', begin).data as { id: string }
  f.chat.botUpload('Test', 'owner', { action: 'chunk', uploadId: upload.id, offset: 0, data: Buffer.from('hello').toString('base64') })
  const attachment = f.chat.botUpload('Test', 'owner', { action: 'finish', uploadId: upload.id, hash: createHash('sha256').update('hello').digest('hex') }).data
  f.message(1, 'dm', 'owner-member', { text: '', attachments: [attachment] })
  await Bun.sleep(50)
  expect(f.store.messages(f.chat.runtimeBot('Test').botId)[0].attachments).toMatchObject([{ name: 'input.txt' }])
  expect(f.chat.botAttachment('Test', 'other', { id: upload.id, kind: 'upload' }, 0, 10).ok).toBe(false)
  expect(f.chat.botAttachment('Test', 'owner', { id: upload.id, kind: 'upload' }, 0, 10)).toMatchObject({ ok: true, data: { data: Buffer.from('hello').toString('base64') } })
})

test('Router 整理后的成果引用与正文一起加密发送，不把本地路径或文件字节放进群消息', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const input = f.store.receive({ botId: bot.botId, groupId: 'dm', seq: 100, senderId: 'owner', memberId: 'owner-member', text: '写报告', createdAt: Date.now() })
  const task = f.store.acceptWork({ inputId: input.id, newCase: { title: '报告', object: '报告', goal: '报告' }, goal: '写报告', acceptance: [], mandate: { ownerPhoneId: 'owner', policyRevision: bot.policyRevision, directory: bot.directory, allowedOps: ['read'], exclusions: [], mode: 'execute' }, replyText: '开始整理。' })
  f.store.cancelReplies(bot.botId)
  f.store.updateTask(task.id, { state: 'running' })
  const path = join(f.dir, 'report.html'); const content = '<h1>完整报告</h1>'; writeFileSync(path, content)
  f.store.saveArtifact({ id: 'artifact-report', botId: bot.botId, caseId: task.caseId, taskId: task.id, path, title: '报告', name: 'report.html', mime: 'text/html', size: Buffer.byteLength(content), hash: createHash('sha256').update(content).digest('hex'), revision: 1, createdAt: Date.now() })
  f.store.finishTask(task.id, 1, '报告在附件中。', ['artifact-report'])
  const source = f.store.pendingReplies(bot.botId)[0]
  await expect(f.chat.sendRuntimeReply(source)).rejects.toThrow()
  f.store.presentWorkerReply(bot.botId, source.id, ['报告在附件中。'], '')
  await f.chat.sendRuntimeReply(f.store.pendingReplies(bot.botId)[0])
  expect(f.posted[0]).toMatchObject({ text: '报告在附件中。', attachments: [{ v: 2, kind: 'blob', name: 'report.html', hosts: [{ deviceId: 'machine', locatorVersion: 1 }] }] })
  expect(JSON.stringify(f.posted)).not.toContain(path)
  expect(JSON.stringify(f.posted)).not.toContain(content)
})

test('数字人通过统一IM接口读取v2附件，托管密文与Runtime材料分开', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const manifest = f.chat.attachmentTransport.encrypt({ accountId: bot.botId, roomId: 'dm', ownerId: 'owner' }, Buffer.from('v2 input'), 'v2.txt', 'text/plain', 'input-v2')
  f.message(42, 'dm', 'owner-member', { text: '', attachments: [manifest] })
  for (let i = 0; !f.store.inboxBySeq(bot.botId, 'dm', 42) && i < 100; i++) await Bun.sleep(5)
  const received = f.store.inboxBySeq(bot.botId, 'dm', 42)!
  expect(received.attachments?.[0]).toMatchObject({ kind: 'upload', name: 'v2.txt', size: 8 })
  expect(f.chat.vaultApi.vault.inventory('owner')[0].cipherSize).toBe(48)
  expect(f.runtime.readAttachment(bot.botId, 'owner', received.attachments![0], 0, 8, 'dm').data).toBe(Buffer.from('v2 input').toString('base64'))
})

test('失效附件不能阻断后续正文和其他会话的Runtime投递', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const manifest = f.chat.attachmentTransport.encrypt({ accountId: bot.botId, roomId: 'dm', ownerId: 'owner' }, Buffer.from('old'), 'old.txt', 'text/plain', 'expired')
  manifest.access = []
  f.message(51, 'dm', 'owner-member', { text: '先看这条正文', attachments: [manifest] })
  f.message(52, 'dm', 'owner-member', { text: '后续消息' })
  for (let i = 0; !f.store.inboxBySeq(bot.botId, 'dm', 52) && i < 100; i++) await Bun.sleep(5)
  expect(f.store.inboxBySeq(bot.botId, 'dm', 51)?.text).toContain('先看这条正文')
  expect(f.store.inboxBySeq(bot.botId, 'dm', 52)?.text).toBe('后续消息')
})

test('解绑执行器保留通信账号、加密历史和收消息能力', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  expect(await f.chat.messageOperation({ op: 'executorUnbind', accountId: bot.botId }, 'owner')).toMatchObject({ ok: true, data: { unbound: true } })
  f.message(71, 'dm', 'owner-member', { text: '执行器解绑后仍然收到' })
  await Bun.sleep(30)
  expect(f.store.inboxBySeq(bot.botId, 'dm', 71)).toBeUndefined()
  expect(f.chat.messenger.store.account(bot.botId)?.disabled).not.toBe(true)
  expect(f.chat.messenger.store.search(bot.botId, { roomId: 'dm', query: '仍然收到' }).items).toHaveLength(1)
})

test('Router 的显式 Markdown 格式随正文一起进入群消息密文', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const source = f.store.reply({ botId: bot.botId, groupId: bot.groupId, author: 'worker', purpose: 'answer', text: '结果正常。', key: 'format-source', policyRevision: bot.policyRevision })
  f.store.presentWorkerReply(bot.botId, source.id, ['结果正常。'], '')
  const reply = f.store.pendingReplies(bot.botId)[0]
  await f.chat.sendRuntimeReply({ ...reply, format: 'markdown' })
  expect(f.posted[0]).toMatchObject({ kind: 'text', text: '结果正常。', format: 'markdown' })
})

const memory = (p: { id: string; botId: string; prompt: string; source: { inboxId: string; quote: string } }): RuntimeMemory =>
  ({ channel: 'dm', senderId: 'owner', tier: 'long', status: 'active', triggers: { count: 1 }, createdAt: 1, updatedAt: 1, id: p.id, botId: p.botId, prompt: p.prompt, source: { ...p.source, context: '', sentAt: 1 } })

test('记忆管理只允许 owner；压下后不再进上下文，流水可见', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  f.store.saveMemory(memory({ id: 'rule', botId: bot.botId, prompt: '回复保持简短', source: { inboxId: 'msg-rule', quote: '以后都简短点' } }))
  expect((await f.chat.botMemoryControl('Test', 'other', { requestId: 'r1', action: 'suppress', id: 'rule' })).ok).toBe(false)
  expect(f.store.memory('rule')?.status).toBe('active')
  expect((await f.chat.botMemoryControl('Test', 'owner', { requestId: 'r1', action: 'suppress', id: 'rule' })).data?.memory.log.map(l => l.action)).toEqual(['suppress'])
  expect(f.store.memory('rule')?.status).toBe('suppressed')
  expect((await f.chat.botRuntime('Test', 'owner')).data?.memory.active).toEqual([])
})

test('注销禁用后台巡检并停止任务、事件和待发回复，保留消息与记忆', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const input = f.store.receive({ botId: bot.botId, groupId: 'dm', seq: 100, senderId: 'owner', memberId: 'owner-member', text: '稍后检查', createdAt: Date.now() })
  f.store.saveMemory(memory({ id: 'retained', botId: bot.botId, prompt: '回复简短', source: { inboxId: input.id, quote: '稍后检查' } }))
  const task = f.store.acceptWork({ inputId: input.id, newCase: { title: '检查', object: '项目', goal: '检查' }, goal: '检查', acceptance: [], mandate: { ownerPhoneId: 'owner', policyRevision: bot.policyRevision, directory: bot.directory, allowedOps: ['read'], exclusions: [], mode: 'execute' }, replyText: '准备检查。' })
  const job = f.store.automations.create({ botId: bot.botId, groupId: 'dm', ownerId: 'owner', memberId: 'owner-member', inputIds: [input.id], text: input.text, createdAt: Date.now(), depth: 0, mandate: task.mandate },
    { name: '检查', payload: '检查项目', schedule: { kind: 'at', at: new Date(Date.now() + 60_000).toISOString() } }, 'retire-job', Date.now())
  expect(await f.chat.botRetire('Test', 'owner')).toMatchObject({ ok: true })
  expect(f.runtime.enabled(bot.botId)).toBe(false)
  expect(f.store.enabledBots()).not.toContain(bot.botId)
  expect(f.store.task(task.id)?.state).toBe('stopped')
  expect(f.store.pendingReplies(bot.botId)).toEqual([])
  expect(f.store.automations.get(bot.botId, job.id).status).toBe('paused')
  expect(f.store.messages(bot.botId)).toHaveLength(1)
  expect(f.store.memory('retained')?.status).toBe('active')
  await expect(f.chat.botRuntimeUpdate('Test', 'owner', f.store.settings(bot.botId).revision, { mode: 'router-worker' })).resolves.toMatchObject({ ok: false })
})

test('注销等待后台停机完成，再确认退群和注销成功', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const botId = f.chat.runtimeBot('Test').botId
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const stop = f.runtime.stopBot.bind(f.runtime)
  const stopped = spyOn(f.runtime, 'stopBot').mockImplementation(async id => { await gate; await stop(id) })
  try {
    let settled = false
    const retiring = f.chat.botRetire('Test', 'owner').then(result => { settled = true; return result })
    await Bun.sleep(10)
    expect(f.runtime.enabled(botId)).toBe(false)
    expect(settled).toBe(false)
    const state = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
    expect(state.agents.Test.bot.retirement.completedAt).toBeUndefined()
    expect(Object.keys(state.agents.Test.groups)).toHaveLength(2)
    release()
    expect(await retiring).toMatchObject({ ok: true })
  } finally { release(); stopped.mockRestore() }
})

test('后台停机失败仍禁用运行，注销保留待清理状态并可安全重试', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const botId = f.chat.runtimeBot('Test').botId
  const stop = f.runtime.stopBot.bind(f.runtime)
  const stopped = spyOn(f.runtime, 'stopBot').mockImplementationOnce(async () => { throw new Error('停机测试失败') }).mockImplementation(stop)
  try {
    expect(await f.chat.botRetire('Test', 'owner')).toMatchObject({ ok: false, error: expect.stringContaining('停机测试失败') })
    expect(f.runtime.enabled(botId)).toBe(false)
    const state = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
    expect(state.agents.Test.bot.retirement.completedAt).toBeUndefined()
    expect(Object.keys(state.agents.Test.groups)).toHaveLength(2)
    expect(await f.chat.botRetire('Test', 'owner')).toMatchObject({ ok: true })
    expect(f.store.enabledBots()).not.toContain(botId)
  } finally { stopped.mockRestore() }
})

test('挂载 Runtime 时清理旧版本已注销却仍启用的后台配置，重复清理不改版本', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const botId = f.chat.runtimeBot('Test').botId
  await f.chat.botRetire('Test', 'owner')
  f.store.saveSettings({ ...f.store.settings(botId), mode: 'router-worker', revision: 10 })
  const restored = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: join(f.dir, 'chat.json'), sendEnvelope: () => {} })
  await restored.attachBotRuntime(f.runtime)
  expect(f.store.enabledBots()).not.toContain(botId)
  expect(f.store.settings(botId)).toMatchObject({ mode: 'disabled', revision: 11 })
  await restored.attachBotRuntime(f.runtime)
  expect(f.store.settings(botId).revision).toBe(11)
})

test('启动时单个已注销数字人清理失败，不阻断其他清理或 CE 启动', async () => {
  const f = await fixture()
  const botId = f.chat.runtimeBot('Test').botId
  await f.chat.botRetire('Test', 'owner')
  const state = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
  state.agents.Second = structuredClone(state.agents.Test)
  state.agents.Second.bot.id = 'second-retired'
  writeFileSync(join(f.dir, 'chat.json'), JSON.stringify(state))
  for (const id of [botId, 'second-retired']) f.store.saveSettings({ ...f.store.settings(id), mode: 'router-worker', revision: 10 })
  const stop = f.runtime.stopBot.bind(f.runtime)
  const stopped = spyOn(f.runtime, 'stopBot').mockImplementationOnce(async () => { throw new Error('单项清理失败') }).mockImplementation(stop)
  const logged = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const restored = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: join(f.dir, 'chat.json'), sendEnvelope: () => {} })
    await restored.attachBotRuntime(f.runtime)
    expect(f.store.enabledBots()).toEqual([])
    expect(logged).toHaveBeenCalledTimes(1)
  } finally { stopped.mockRestore(); logged.mockRestore() }
})

test('显式永久注销清除身份配置、记忆、任务、附件与目录，保留来源项目并可幂等重试', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  const input = f.store.receive({ botId: bot.botId, groupId: 'dm', seq: 800, senderId: 'owner', memberId: 'owner-member', text: 'PURGE_PRIVATE_TEXT', createdAt: Date.now() })
  const legacyDirectory = join(f.dir, 'bots', createHash('sha256').update('Test').digest('hex').slice(0, 24))
  mkdirSync(legacyDirectory, { recursive: true }); writeFileSync(join(legacyDirectory, 'legacy-private'), 'old conversation')
  f.store.saveMemory(memory({ id: 'purge-memory', botId: bot.botId, prompt: 'PURGE_PRIVATE_RULE', source: { inboxId: input.id, quote: input.text } }))
  for (const namespace of ['bot-runtime', 'bot-uploads', 'bot-artifacts']) {
    const directory = join(f.dir, namespace, bot.botId); mkdirSync(directory, { recursive: true }); writeFileSync(join(directory, 'secret'), 'private')
    const other = join(f.dir, namespace, 'other'); mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'keep'), 'other bot')
  }
  writeFileSync(join(f.dir, 'project-source'), 'project must survive')
  for (const suffix of ['', '.1']) writeFileSync(join(f.dir, 'bot-runtime', `router-diagnostics.jsonl${suffix}`), JSON.stringify({ botId: bot.botId, inputIds: ['private-input'] }) + '\n' + JSON.stringify({ botId: 'other', inputIds: ['retained-input'] }) + '\n')
  expect(await f.chat.botRetire('Test', 'other', true)).toMatchObject({ ok: false })
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { retired: true, purged: true, dmGroupId: 'dm', dmMemberId: 'bot' } })
  expect(f.store.messages(bot.botId)).toEqual([])
  expect(f.store.memories(bot.botId)).toEqual([])
  expect(f.store.isPurged(bot.botId)).toBe(true)
  expect(existsSync(legacyDirectory)).toBe(false)
  for (const namespace of ['bot-runtime', 'bot-uploads', 'bot-artifacts']) {
    expect(existsSync(join(f.dir, namespace, bot.botId))).toBe(false)
    expect(readFileSync(join(f.dir, namespace, 'other', 'keep'), 'utf8')).toBe('other bot')
  }
  expect(readFileSync(join(f.dir, 'project-source'), 'utf8')).toBe('project must survive')
  for (const suffix of ['', '.1']) expect(readFileSync(join(f.dir, 'bot-runtime', `router-diagnostics.jsonl${suffix}`), 'utf8')).toBe(JSON.stringify({ botId: 'other', inputIds: ['retained-input'] }) + '\n')
  f.chat.setKey('dm', 'LATE_PRIVATE_GROUP_KEY')
  const state = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
  expect(state.agents.Test.cwd).toBeUndefined()
  expect(state.agents.Test.bot.policy).toBeUndefined()
  expect(state.agents.Test.bot.computers).toBeUndefined()
  expect(state.keys).toEqual({})
  expect(JSON.stringify(state)).not.toContain('PURGE_PRIVATE')
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { purged: true } })
  expect(await f.chat.botPolicy('Test', 'owner')).toMatchObject({ ok: true, data: { canManage: true } })
})

test('专属目录父级软链接指向项目时拒绝删除，修复后重试永久注销', async () => {
  const f = await fixture()
  const bot = f.chat.runtimeBot('Test')
  const outside = join(f.dir, 'source-project'); mkdirSync(join(outside, bot.botId), { recursive: true }); writeFileSync(join(outside, bot.botId, 'keep'), 'source')
  symlinkSync(outside, join(f.dir, 'bot-uploads'))
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: false })
  expect(readFileSync(join(outside, bot.botId, 'keep'), 'utf8')).toBe('source')
  expect(f.store.isPurged(bot.botId)).toBe(false)
  rmSync(join(f.dir, 'bot-uploads'))
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { purged: true } })
})

test('重启后拒收已清理私聊的迟到密钥，仍有本机成员的共享房间可继续收钥', async () => {
  const f = await fixture()
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: true })
  const options = { cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: join(f.dir, 'chat.json'), sendEnvelope: () => {} }
  const restored = new ChatHub(options)
  restored.setKey('dm', 'late-secret')
  const state = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
  expect(state.keys.dm).toBeUndefined()
  state.agents.shared = { joinedAt: 1, groups: { dm: { memberId: 'shared-member', groupName: 'shared', lastReadSeq: 0 } } }
  writeFileSync(join(f.dir, 'chat.json'), JSON.stringify(state))
  const shared = new ChatHub(options)
  const sharedKey = Buffer.from(new Uint8Array(32).fill(11)).toString('base64')
  shared.setKey('dm', sharedKey)
  expect(JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8')).keys.dm).toBe(sharedKey)
})

test('永久清理失败后重启，只继续明确发起过的清理，并保留可重复领取的回执', async () => {
  const f = await fixture()
  const bot = f.chat.runtimeBot('Test')
  f.store.saveMemory(memory({ id: 'restart-purge', botId: bot.botId, prompt: '待清理', source: { inboxId: 'source', quote: 'private' } }))
  const purge = f.runtime.purgeBot.bind(f.runtime)
  const paused = spyOn(f.runtime, 'purgeBot').mockImplementationOnce(async () => { throw new Error('临时清理失败') }).mockImplementation(purge)
  try {
    expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: false })
    expect(f.store.memory('restart-purge')).toBeDefined()
    const restored = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: join(f.dir, 'chat.json'), sendEnvelope: () => {} })
    await restored.attachBotRuntime(f.runtime)
    expect(f.store.memory('restart-purge')).toBeUndefined()
    expect(await restored.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { purged: true, dmGroupId: 'dm', dmMemberId: 'bot' } })
    expect(await restored.botRetire('Test', 'other', true)).toMatchObject({ ok: false })
  } finally { paused.mockRestore() }
})

test('升级不会把旧的保留型注销静默变成永久删除', async () => {
  const f = await fixture()
  const bot = f.chat.runtimeBot('Test')
  f.store.saveMemory(memory({ id: 'legacy-retained', botId: bot.botId, prompt: '旧版承诺保留的资料', source: { inboxId: 'old', quote: 'old' } }))
  await f.chat.botRetire('Test', 'owner')
  const restored = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: join(f.dir, 'chat.json'), sendEnvelope: () => {} })
  await restored.attachBotRuntime(f.runtime)
  expect(f.store.memory('legacy-retained')?.prompt).toBe('旧版承诺保留的资料')
  expect(f.store.isPurged(bot.botId)).toBe(false)
})

test('永久注销清理升级前留存的专属会话，但不重新执行旧输入或发送旧回复', async () => {
  const id = '11111111-1111-4111-8111-111111111111'
  let cleaned = false
  const f = await fixture({ purgeSessions: (sessions, options) => {
    cleaned = true
    expect(sessions).toContainEqual({ platform: 'codex', id })
    expect(options?.protectedIds).toContain('term-source')
  } })
  const path = join(f.dir, 'chat.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  state.agents.Test.bot.executionSessions = [{ platform: 'codex', id }]
  writeFileSync(path, JSON.stringify(state))
  const restored = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), rootDir: f.dir, statePath: path,
    sendEnvelope: env => queueMicrotask(() => restored.onEnvelope({ op: 'group-result', payload: { reqId: env.reqId, ok: true, data: {} } })) })
  try {
    await restored.attachBotRuntime(f.runtime)
    expect(await restored.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { purged: true } })
    expect(cleaned).toBe(true)
    expect(f.posted).toEqual([])
    expect(readFileSync(path, 'utf8')).not.toContain(id)
  } finally { await restored.close() }
})

test('专属执行记录清理失败不返回成功，保留线程归属供重试且保护其他数字人', async () => {
  const id = '22222222-2222-4222-8222-222222222222'
  const otherId = '33333333-3333-4333-8333-333333333333'
  const childId = '44444444-4444-4444-8444-444444444444'
  let attempts = 0
  const f = await fixture({ purgeSessions: (sessions, options) => {
    expect(sessions).toContainEqual({ platform: 'codex', id })
    expect(options?.protectedIds).toContain(otherId)
    expect(options?.protectedIds).toContain('term-source')
    if (++attempts === 1) {
      options?.onSessionsExpanded?.([...sessions, { platform: 'codex', id: childId }])
      throw new Error('共享日志正在变更')
    }
    expect(sessions).toContainEqual({ platform: 'codex', id: childId })
  } })
  const bot = f.chat.runtimeBot('Test')
  f.store.saveRun({ id: 'purge-run', botId: bot.botId, taskId: 'task', threadId: id, state: 'exited', createdAt: 1, updatedAt: 1 })
  f.store.saveRun({ id: 'other-run', botId: 'other-bot', taskId: 'other-task', threadId: otherId, state: 'exited', createdAt: 1, updatedAt: 1 })
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: false })
  expect(f.store.isPurged(bot.botId)).toBe(false)
  expect(f.store.run('purge-run')?.threadId).toBe(id)
  expect(f.store.sessionCleanupLedger(bot.botId)).toContainEqual({ platform: 'codex', id: childId })
  expect(await f.chat.botRetire('Test', 'owner', true)).toMatchObject({ ok: true, data: { purged: true } })
  expect(attempts).toBe(2)
  expect(f.store.sessionCleanupLedger(bot.botId)).toEqual([])
  expect(f.store.run('other-run')?.threadId).toBe(otherId)
})

test('撤回消息重播到本机：以它为原话的规矩作废，本地原文清空', async () => {
  const f = await fixture()
  await f.chat.botRuntimeUpdate('Test', 'owner', 0, { mode: 'router-worker' })
  const bot = f.chat.runtimeBot('Test')
  f.message(1, 'dm', 'owner-member', { text: '以后都简短点' })
  await Bun.sleep(50)
  const stored = f.store.messages(bot.botId)[0]
  f.store.saveMemory(memory({ id: 'rule', botId: bot.botId, prompt: '回复保持简短', source: { inboxId: stored.id, quote: '以后都简短点' } }))
  f.chat.onEnvelope({ op: 'group-msg', groupId: 'dm', payload: { seq: 1, ts: Date.now(), revokedAt: Date.now(), from: { memberId: 'owner-member', name: 'Owner', human: true }, ct: '' } })
  for (let i = 0; f.store.memory('rule')?.status !== 'revoked' && i < 100; i++) await Bun.sleep(5)
  expect(f.store.memory('rule')?.status).toBe('revoked')
  expect(f.store.inbox(stored.id)).toMatchObject({ text: '', revokedAt: expect.any(Number) })
  expect(f.store.inbox(stored.id)?.attachments).toBeUndefined()
})

test('chat.botComputers 三个接口:只有创建者能管理,票据严格校验,密钥不回显', async () => {
  const f = await fixture()
  const name = 'Test' // fixture 里 addAgent({name:'Test', botProtocol:1}, 'owner') 注册的数字员工
  const actor = 'owner'
  const good = { grantId: 'grant_abc123def456', peerId: 'grant-abc123def456', key: Buffer.alloc(32, 3).toString('base64'), label: '运维@机器B', directory: '/proj', directoryAbs: '/srv/b', relayUrl: 'ws://relay.test', sid: 's1', cliPub: 'pub', token: 'tok' }
  expect((await f.chat.botComputerAdd(name!, 'stranger', good)).error).toMatch(/创建者/)
  expect((await f.chat.botComputerAdd(name!, actor, { ...good, key: 'short' })).error).toMatch(/密钥/)
  expect((await f.chat.botComputerAdd(name!, actor, { ...good, grantId: 'nope' })).error).toMatch(/凭证编号/)
  expect(await f.chat.botComputerAdd(name!, actor, good)).toMatchObject({ ok: true })
  const listed = f.chat.botComputers(name!, actor)
  expect(listed.ok).toBe(true)
  expect(listed.data).toHaveLength(1)
  expect(JSON.stringify(listed)).not.toContain('secret')
  expect(JSON.stringify(listed)).not.toContain(good.key.slice(0, 8))
  const ticket = f.chat.remoteTicket(name!, 'grant_abc123def456')
  expect(ticket?.key).toBe(good.key) // 密钥留在宿主,给运行时用
  expect(await f.chat.botComputerRemove(name!, actor, 'grant_abc123def456')).toMatchObject({ ok: true })
  expect(f.chat.botComputers(name!, actor).data).toHaveLength(0)
  expect((await f.chat.botComputerRemove(name!, actor, 'grant_abc123def456')).error).toMatch(/不在登记/)
})
