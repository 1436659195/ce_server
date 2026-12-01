import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { generateKeyPair, seal } from '../src/shared/crypto'

function fixture() {
  const dir = mkdtempSync(join(process.cwd(), '.chat-unified-'))
  const kp = generateKeyPair(), key = new Uint8Array(32).fill(5)
  const hub = new ChatHub({ cid: 'machine', privKey: kp.privateKey, pubKey: kp.publicKey, statePath: join(dir, 'state.json'), sendEnvelope: () => {} }) as any
  const seen: any[] = [], registered: any[] = [], history: any[] = []
  hub.runtime = { enabled: () => true, registerConversation: (_bot: string, c: any) => registered.push(c), receive: (_bot: string, m: any) => seen.push(m), observeConversationMessage: (_bot: string, m: any) => history.push(m) }
  hub.state.agents.A = { cwd: dir, joinedAt: 1, bot: { id: 'bot-a', sourceSessionId: 'source', dmGroupId: 'dm', policy: { ownerPhoneId: 'owner', revision: 1 } }, groups: { group: { memberId: 'a', groupName: 'work', lastReadSeq: 0 } } }
  hub.setKey('group', Buffer.from(key).toString('base64'))
  const members = [{ memberId: 'owner-seat', name: 'owner', human: true, phoneId: 'owner' }, { memberId: 'a', name: 'A', botId: 'bot-a', machineId: 'machine', ownerPhoneId: 'owner', protocol: 2, historyFromSeq: 10, roleRevision: 1, roleCt: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ role: '设计师', description: '设计页面' })))).toString('base64') }]
  const snapshot = { members, meta: { protocol: 2, name: 'work', createdBy: 'owner', membershipEpoch: 3, keyEpoch: 2, roleRevision: 1, keyRotationRequired: false }, historyIncomplete: false }
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { hub, seen, registered, history, snapshot, cleanup }
}
test('relay snapshot registers trusted group roles and history window', () => {
  const f = fixture()
  try {
    f.hub.captureBotMembers(f.hub.state.agents.A, 'group', f.snapshot)
    expect(f.registered[0]).toMatchObject({ id: 'group', kind: 'group', epoch: 3, fromSeq: 10, ownerPhoneId: 'owner', active: true })
    expect(f.registered[0].roles[0]).toMatchObject({ botId: 'bot-a', role: '设计师', description: '设计页面', revision: 1 })
  } finally { f.cleanup() }
})
test('new runtime group message is durably handed off and not silently dropped', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    rec.groups.group.botQueue = [{ seq: 10, text: '检查页面', fromName: 'owner', fromHuman: true, fromMemberId: 'owner-seat', mentioned: true, createdAt: 100 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(f.seen).toHaveLength(1)
    expect(f.seen[0]).toMatchObject({ groupId: 'group', conversationEpoch: 3, mentioned: true, senderId: 'owner', createdAt: 100 })
    expect(rec.groups.group.botQueue).toHaveLength(0)
  } finally { f.cleanup() }
})

test('ordinary Bot history is indexed without entering the human work queue', () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.observeBotMessage(rec, 'group', { seq: 12, ts: 500, membershipEpoch: 3, from: { memberId: 'a' } }, '普通Bot发言')
    expect(f.history[0]).toMatchObject({ id: 'group:12', epoch: 3, activity: 'autonomous', author: 'bot' })
    expect(f.seen).toHaveLength(0)
  } finally { f.cleanup() }
})
test('runtime handoff failure keeps the group message queued for retry', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    f.hub.runtime.receive = () => { throw new Error('database unavailable') }
    rec.groups.group.botQueue = [{ seq: 10, text: '检查页面', fromHuman: true, fromMemberId: 'owner-seat', conversationEpoch: 3 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(rec.groups.group.botQueue).toHaveLength(1)
  } finally { f.cleanup() }
})

test('membership epoch change retains stale input for explicit recovery instead of executing it', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    rec.groups.group.botQueue = [{ seq: 10, text: '旧群指令', fromHuman: true, fromMemberId: 'owner-seat', conversationEpoch: 2 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(f.seen).toHaveLength(0)
    expect(rec.groups.group.botQueue).toHaveLength(1)
  } finally { f.cleanup() }
})

test('入群身份验证异常返回明确失败，不拒绝Promise导致手机RPC超时', async () => {
  const f = fixture()
  try {
    f.hub.addAgentInner = async () => { throw new Error('新版群身份或主人不匹配') }
    expect(await f.hub.addAgent({ code: 'invite', name: 'A' }, 'owner')).toEqual({ ok: false, error: '新版群身份或主人不匹配' })
  } finally { f.cleanup() }
})

test('旧群明确提示需要新版群，不将协议缺失混报为身份错误', () => {
  const f = fixture()
  try {
    expect(() => f.hub.captureBotMembers(f.hub.state.agents.A, 'group', { ...f.snapshot, meta: { name: '旧测试群', createdBy: 'owner' } })).toThrow('旧协议群不支持数字人群聊，请使用新版 APP 新建群；成员显示已加入不代表数字人已启用')
    expect(f.registered).toHaveLength(0)
  } finally { f.cleanup() }
})
