import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub, type ChatHubOpts } from '../src/cli/chat'
import { seal, open } from '../src/shared/crypto'
import type { GroupEnvelope, GroupStoredMsg } from '../src/shared/group'

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
function fixture(overrides: Partial<ChatHubOpts> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ce-bot-'))
  const key = new Uint8Array(32).fill(7)
  const sent: GroupEnvelope[] = []
  const delivered: GroupEnvelope[] = []
  const history: Record<string, GroupStoredMsg[]> = {}
  let chat: ChatHub
  const opts: ChatHubOpts = { cid: 'machine', pubKey: new Uint8Array(32), privKey: new Uint8Array(32), statePath: join(dir, 'chat.json'), rootDir: dir,
    rosterSessions: async () => ({ terminals: [{ name: 'term-codex' }], agentSessions: [{ sid: 'cc-source', cwd: dir }] }),
    botCliAvailable: async () => true,
    sendEnvelope: env => { sent.push(env); queueMicrotask(() => {
      const p = env.payload as Record<string, unknown>
      let data: unknown = {}
      if (env.op === 'group-join') data = { groupId: p.inviteCode, snapshot: { meta: { name: 'Chat room' }, seq: 0, members: [{ memberId: 'bot-member', ...(p.member as object) }] } }
      if (env.op === 'group-sync') data = { msgs: (history[env.groupId ?? ''] ?? []).filter(m => m.seq > Number(p.afterSeq ?? 0)), seq: 0 }
      if (env.op === 'group-post') {
        delivered.push(env); data = { seq: 10 }
      }
      chat.onEnvelope({ op: 'group-result', payload: { reqId: env.reqId, ok: true, data } })
    }) }, ...overrides }
  chat = new ChatHub(opts)
  chat.setKey('roomA', Buffer.from(key).toString('base64'))
  chat.setKey('roomB', Buffer.from(key).toString('base64'))
  const stored = (seq: number, text: string): GroupStoredMsg => ({ seq, ts: Date.now(), from: { memberId: 'human', name: 'Owner', human: true }, ct: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ kind: 'text', text })))).toString('base64') })
  const retransmissions = new Map<string, GroupStoredMsg>()
  const message = (seq: number, text: string, room = 'roomA') => {
    const id = `${room}:${seq}`, previous = retransmissions.get(id)
    const payload = previous ?? stored(seq, text)
    if (previous) expect(JSON.parse(new TextDecoder().decode(open(key, Buffer.from(previous.ct, 'base64')))).text).toBe(text)
    retransmissions.set(id, payload)
    chat.onEnvelope({ op: 'group-msg', groupId: room, payload })
  }
  const postTexts = () => delivered.map(e => JSON.parse(new TextDecoder().decode(open(key, new Uint8Array(Buffer.from((e.payload as {ct: string}).ct, 'base64'))))).text as string)
  return { get chat() { return chat }, sent, dir, message, postTexts,
    restart: () => { chat = new ChatHub(opts) },
    offlineMessage: (seq: number, text: string, room = 'roomA') => { const payload = retransmissions.get(`${room}:${seq}`) ?? stored(seq, text); retransmissions.set(`${room}:${seq}`, payload); (history[room] ??= []).push(payload) },
  }
}

const claude = { code: 'roomA', groupId: 'roomA', name: 'Claude BOT', platform: 'claude', sourceSessionId: 'cc-source', botProtocol: 1 as const }

test('租赁账本持久保存品牌，旧账本从员工身份补全，不依赖仍打开的来源会话', async () => {
  const f = fixture()
  expect((await f.chat.hireSetup({ ...claude, name: '设计师' })).ok).toBe(true)
  expect(f.chat.hireStatus().data).toMatchObject([{ agent: '设计师', platform: 'claude' }])
  const path = join(f.dir, 'chat.json')
  const state = JSON.parse(readFileSync(path, 'utf8'))
  expect(state.hires.roomA.platform).toBe('claude')
  delete state.hires.roomA.platform
  writeFileSync(path, JSON.stringify(state))
  f.restart()
  expect(f.chat.hireStatus().data).toMatchObject([{ agent: '设计师', platform: 'claude' }])
})

test('独立 Claude BOT: 精确验证来源、确认真实目录和协议，不投同目录的任何 Agent', async () => {
  const injected: string[] = []
  const f = fixture({ agentRunner: { sessions: () => [{ sid: 'cc-source', cwd: '/same', started: true }, { sid: 'cc-other', cwd: '/same', started: true }], writeStdin: sid => injected.push(sid) } })
  const result = await f.chat.addAgent({ ...claude, sourceCwd: '/untrusted/path' })
  expect(result).toMatchObject({ ok: true, data: { botProtocol: 1, cwd: f.dir } })
  f.message(1, 'hello')
  await tick()
  expect(injected).toEqual([])
  const saved = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
  expect(saved.agents['Claude BOT']).toMatchObject({ cwd: f.dir, platform: 'claude', bot: { sourceSessionId: 'cc-source' } })
  expect(f.postTexts()).toEqual([])
})

test('Codex BOT: 验证终端存在并按 Jupyter 根解析来源路径，Gemini 拒绝', async () => {
  const f = fixture()
  const result = await f.chat.addAgent({ ...claude, name: 'Codex BOT', platform: 'codex', sourceSessionId: 'term-codex', sourceCwd: '/' })
  expect(result).toMatchObject({ ok: true, data: { botProtocol: 1, cwd: f.dir } })
  const saved = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
  expect(saved.agents['Codex BOT']).toMatchObject({ platform: 'codex', cwd: f.dir, bot: { sourceSessionId: 'term-codex' } })
  expect((await f.chat.addAgent({ ...claude, name: 'Unknown', sourceSessionId: 'missing' })).ok).toBe(false)
  expect((await f.chat.addAgent({ ...claude, name: 'Gemini', platform: 'gemini' })).ok).toBe(false)
})

test('addAgent 幂等重试，不重复 join；来源退出后仍可邀请同一 BOT 到新群', async () => {
  let sources = true
  const project = mkdtempSync(join(tmpdir(), 'bot-source-'))
  const f = fixture({ rosterSessions: async () => ({ terminals: [], agentSessions: sources ? [{ sid: 'cc-source', cwd: project }] : [] }) })
  expect((await f.chat.addAgent(claude)).ok).toBe(true)
  sources = false
  expect((await f.chat.addAgent(claude)).ok).toBe(true)
  expect(f.sent.filter(e => e.op === 'group-join')).toHaveLength(1)
  expect((await f.chat.addAgent({ ...claude, groupId: 'roomB', code: 'roomB' })).ok).toBe(true)
  expect(f.sent.filter(e => e.op === 'group-join')).toHaveLength(2)
  expect((await f.chat.addAgent({ ...claude, sourceSessionId: 'other-source' })).ok).toBe(false)
})

test('CLI 缺失在入群前失败，不留下群成员或 Bot 注册', async () => {
  const f = fixture({ botCliAvailable: async () => false })
  expect((await f.chat.addAgent(claude)).ok).toBe(false)
  expect(f.sent.filter(e => e.op === 'group-join')).toHaveLength(0)
  expect((await f.chat.roster()).agents).toEqual([])
})


test('越根或不存在的来源目录拒绝，不留下注册', async () => {
  const f = fixture()
  expect((await f.chat.addAgent({ ...claude, sourceSessionId: 'term-codex', sourceCwd: '../' })).ok).toBe(false)
  expect((await f.chat.addAgent({ ...claude, sourceSessionId: 'term-codex', sourceCwd: '/missing-directory' })).ok).toBe(false)
  expect((await f.chat.roster()).agents).toEqual([])
})


test('邀请码错房间会撤回成员且不登记 BOT', async () => {
  const f = fixture()
  const result = await f.chat.addAgent({ ...claude, code: 'roomB', groupId: 'roomA' })
  expect(result.ok).toBe(false)
  expect(result.error).toContain('已撤回')
  expect(f.sent.some(e => e.op === 'group-leave' && e.groupId === 'roomB')).toBe(true)
  expect((await f.chat.roster()).agents).toEqual([])
})


test('恢复 BOT 离线历史不会再次向同群 legacy Agent 注入旧消息', async () => {
  const injected: string[] = []
  const legacyCwd = mkdtempSync(join(tmpdir(), 'legacy-source-'))
  const f = fixture({ agentRunner: { sessions: () => [{ sid: 'legacy-source', cwd: legacyCwd, started: true }], writeStdin: (_sid, text) => injected.push(text) } })
  await f.chat.addAgent(claude)
  await f.chat.localOp({ op: 'join', code: 'roomA', name: 'Legacy', cwd: legacyCwd, platform: 'claude' })
  f.offlineMessage(1, 'offline task')
  f.chat.bootSync(); await tick()
  expect(injected).toHaveLength(0)
})


test('租赁按明确来源创建独立 Claude/Codex 数字员工，不按名字猜目录', async () => {
  for (const platform of ['claude', 'codex'] as const) {
    const f = fixture()
    const result = await f.chat.hireSetup({ ...claude, name: `Leased ${platform}`, platform, sourceSessionId: platform === 'codex' ? 'term-codex' : 'cc-source', sourceCwd: '/', quota: { maxRuns: 1 } })
    expect(result.ok).toBe(true)
    const saved = JSON.parse(readFileSync(join(f.dir, 'chat.json'), 'utf8'))
    expect(saved.agents[`Leased ${platform}`].bot?.sourceSessionId).toBe(platform === 'codex' ? 'term-codex' : 'cc-source')
    expect(saved.agents[`Leased ${platform}`]).toMatchObject({ platform, cwd: f.dir })
    expect(f.chat.hireStatus().data).toMatchObject([{ agent: `Leased ${platform}`, platform }])
  }
})

test('租赁来源失效拒绝创建，不默默用 daemon 目录，也不留下租赁记录', async () => {
  const f = fixture()
  const result = await f.chat.hireSetup({ ...claude, sourceSessionId: 'missing', quota: {} })
  expect(result.ok).toBe(false)
  expect(f.sent.filter(e => e.op === 'group-join')).toHaveLength(0)
  expect(f.chat.hireStatus().data).toEqual([])
})
