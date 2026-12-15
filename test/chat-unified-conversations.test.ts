import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ChatHub } from '../src/cli/chat'
import { DigitalPersonMessagingBridge } from '../src/cli/bot-runtime/messaging-bridge'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { digitalPersonPublicRole, type DigitalPersonState } from '../src/cli/bot-onboarding'
import { generateKeyPair, seal } from '../src/shared/crypto'
import type { GroupMember, GroupMeta, GroupStoredMsg } from '../src/shared/group'

interface Person { bot: RuntimeBot; onboarding?: DigitalPersonState; retired?: boolean }
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'unified-im-')), path = join(dir, 'runtime.sqlite')
  const kp = generateKeyPair(), key = new Uint8Array(32).fill(5)
  const engine = new MessengerEngine({ cid: 'machine', privateKey: kp.privateKey, publicKey: kp.publicKey, directory: dir, sendEnvelope() { throw new Error('unexpected network') } })
  const bot: RuntimeBot = { botId: 'bot-a', name: 'A', groupId: 'dm', ownerPhoneId: 'owner', sourceCwd: dir, directory: dir, permissions: botPermissionPreset('readonly'), policyRevision: 1, platform: 'codex', commandSandbox: true }
  const main: Person = { bot }, people = new Map<string, Person>([['bot-a', main]])
  const members: GroupMember[] = [
    { memberId: 'owner-seat', name: 'owner', human: true, phoneId: 'owner', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 },
    { memberId: 'a', name: 'A', botId: 'bot-a', machineId: 'machine', ownerPhoneId: 'owner', protocol: 2, historyFromSeq: 10, roleRevision: 1, roleCt: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ role: '设计师', description: '设计页面' })))).toString('base64'), joinedAt: 1, lastSeenAt: 1, readUpTo: 0 },
  ]
  const snapshot: { members: GroupMember[]; meta: GroupMeta; historyIncomplete: boolean } = { members, meta: { protocol: 2, name: 'work', createdBy: 'owner', createdAt: 1, membershipEpoch: 3, keyEpoch: 2, roleRevision: 1, keyRotationRequired: false }, historyIncomplete: false }
  engine.importIdentity({ account: { id: bot.botId, ownerId: 'owner', name: bot.name, deviceId: 'machine', createdAt: 1 }, groups: { group: { memberId: 'a', groupName: 'work', members, meta: snapshot.meta, active: true } } })
  engine.setKey('group', key, 2)
  const store = new BotRuntimeStore(path)
  store.saveSettings({ ...store.settings(bot.botId), mode: 'router-worker', revision: 1 })
  const getBot = (id: string) => { const person = people.get(id); if (!person) throw new Error('person unavailable'); return person.bot }
  const bridge = new DigitalPersonMessagingBridge({ host: { engine, importLegacyUploads() {}, prepareIncomingAttachments: async (_accountId, _roomId, message) => message, encryptAttachment() { throw new Error('unexpected attachment') } }, getBot,
    active: id => { const person = people.get(id); return !!person && !person.retired && (!person.onboarding || person.onboarding.status === 'ready') },
    publicRole: id => digitalPersonPublicRole(people.get(id)?.onboarding),
  })
  const runtime = new BotRuntimeService({ store, rootDir: dir, tickMs: 60_000, routerQuietMs: 60_000, routerMaxWaitMs: 60_000, getBot, sendReply: reply => bridge.sendReply(reply), checkAccess: async () => { throw new Error('unexpected project access') }, openTools() { throw new Error('unexpected project tools') }, createClient() { throw new Error('unexpected model') }, purgeSessions() {} })
  await bridge.attach(runtime)
  const refresh = () => {
    engine.importIdentity({ account: engine.identity('bot-a').account, groups: { group: { memberId: 'a', groupName: snapshot.meta.name, members: snapshot.members, meta: snapshot.meta, active: true } } })
    engine.store.upsertRoom({ id: 'group', name: snapshot.meta.name, incomplete: snapshot.historyIncomplete })
    bridge.refreshMembership('bot-a', 'group')
  }
  const addMessage = (seq: number, text: string, options: { from?: GroupMember; epoch?: number; mentioned?: boolean; timestamp?: number } = {}) => {
    const from = options.from ?? members[0]!, timestamp = options.timestamp ?? seq
    const wire: GroupStoredMsg = { seq, ts: timestamp, ct: '', protocol: 2, membershipEpoch: options.epoch ?? 3, from: { memberId: from.memberId, name: from.name, human: from.human, guest: from.guest }, mentions: options.mentioned ? ['A'] : undefined }
    engine.store.putMessage({ ref: `group:${seq}`, roomId: 'group', seq, timestamp, text, mentions: options.mentioned ? ['bot-a'] : undefined, authorAccountId: from.phoneId ?? from.botId ?? from.memberId, authorMemberId: from.memberId, transport: wire }, { accountIds: ['bot-a'], aliases: [{ sourceSystem: 'relay', accountId: 'bot-a', roomId: 'group', legacyId: `group:${seq}` }] })
  }
  const addPeer = (onboarding = publishableSetup('运维', '维护服务')) => {
    const peer: Person = { bot: { ...bot, botId: 'peer', name: 'A' }, onboarding }
    people.set('peer', peer)
    const member = { ...members[1]!, memberId: 'peer-seat', botId: 'peer', name: 'A', roleCt: undefined, roleRevision: 0 }
    members.push(member)
    engine.importIdentity({ account: { id: 'peer', name: 'A', ownerId: 'owner', deviceId: 'machine', createdAt: 1 }, groups: { group: { memberId: 'peer-seat', groupName: 'work', members, meta: snapshot.meta, active: true } } })
    return peer
  }
  return { dir, path, engine, store, runtime, bridge, main, people, snapshot, refresh, addMessage, addPeer,
    conversation: () => store.conversations.get('bot-a', 'group')!,
    cleanup: async () => { await bridge.close(); await runtime.close(); engine.close(); store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

test('canonical IM snapshot registers trusted group roles and history window', async () => {
  const f = await fixture()
  try {
    f.refresh()
    expect(f.conversation()).toMatchObject({ id: 'group', kind: 'group', epoch: 3, fromSeq: 10, ownerPhoneId: 'owner', active: true })
    expect(f.conversation().roles[0]).toMatchObject({ botId: 'bot-a', role: '设计师', description: '设计页面', revision: 1 })
    expect(f.conversation().members).toEqual([{ memberId: 'owner-seat', name: 'owner', human: true }, { memberId: 'a', name: 'A', human: false, botId: 'bot-a', machineId: 'machine' }])
    expect(JSON.stringify(f.conversation().members)).not.toContain('phoneId')
  } finally { await f.cleanup() }
})

test('new Runtime group message is durably handed off and not silently dropped', async () => {
  const f = await fixture()
  try {
    f.addMessage(10, '检查页面', { mentioned: true, timestamp: 100 })
    await f.bridge.drain()
    expect(f.store.messages('bot-a')).toHaveLength(1)
    expect(f.store.messages('bot-a')[0]).toMatchObject({ groupId: 'group', conversationEpoch: 3, mentioned: true, senderId: 'owner', createdAt: 100 })
    expect(f.store.messagingPending('bot-a')).toHaveLength(0)
  } finally { await f.cleanup() }
})

test('ordinary Bot history is indexed without entering the human work queue', async () => {
  const f = await fixture()
  try {
    f.addMessage(12, '普通Bot发言', { from: f.snapshot.members[1], timestamp: 500 })
    await f.bridge.drain()
    expect(f.store.conversations.history('bot-a', 'owner', { conversationId: 'group' }).messages[0]).toMatchObject({ id: 'group:12', epoch: 3, activity: 'autonomous', author: 'bot' })
    expect(f.store.messages('bot-a')).toHaveLength(0)
  } finally { await f.cleanup() }
})

test('Runtime handoff failure keeps the IM delivery pending for retry', async () => {
  const f = await fixture(), receive = f.runtime.receive.bind(f.runtime)
  try {
    f.runtime.receive = () => { throw new Error('database unavailable') }
    f.addMessage(10, '检查页面')
    await expect(f.bridge.drain()).rejects.toThrow('database unavailable')
    expect(f.store.messagingPending('bot-a')).toHaveLength(1)
    f.runtime.receive = receive
    await f.bridge.drain()
    expect(f.store.messages('bot-a')).toHaveLength(1)
  } finally { f.runtime.receive = receive; await f.cleanup() }
})

test('membership epoch change retains stale input for explicit recovery instead of executing it', async () => {
  const f = await fixture()
  try {
    f.addMessage(10, '旧群指令', { epoch: 2 })
    await expect(f.bridge.drain()).rejects.toThrow('群成员或群钥版本变化')
    expect(f.store.messages('bot-a')).toHaveLength(0)
    expect(f.store.messagingPending('bot-a')).toHaveLength(1)
  } finally { await f.cleanup() }
})

test('入群身份验证异常返回明确失败，不拒绝 Promise 导致手机 RPC 超时', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'group-error-')), kp = generateKeyPair()
  const hub = new ChatHub({ cid: 'machine', privKey: kp.privateKey, pubKey: kp.publicKey, statePath: join(dir, 'state.json'), sendEnvelope() {} })
  try {
    ;(hub as unknown as { addAgentInner(): Promise<never> }).addAgentInner = async () => { throw new Error('新版群身份或主人不匹配') }
    expect(await hub.addAgent({ code: 'invite', name: 'A' }, 'owner')).toEqual({ ok: false, error: '新版群身份或主人不匹配' })
  } finally { await hub.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('旧群明确提示需要新版群，不将协议缺失混报为身份错误', async () => {
  const f = await fixture()
  try {
    f.snapshot.meta = { name: '旧测试群', createdBy: 'owner', createdAt: 1 }
    expect(() => f.refresh()).toThrow('旧协议群不支持数字人群聊，请使用新版 APP 新建群')
    expect(f.conversation().active).toBe(false)
  } finally { await f.cleanup() }
})

test('mixed role decryption records per-member readiness without private guidance fallback', async () => {
  const f = await fixture()
  try {
    f.main.onboarding = { guidance: { role: 'PRIVATE ROLE', responsibilities: 'PRIVATE DUTIES' } } as DigitalPersonState
    f.snapshot.members.push({ ...f.snapshot.members[1]!, memberId: 'bad', botId: 'bad-bot', name: 'Bad', roleCt: 'corrupt' })
    f.refresh()
    expect(f.conversation().rolesReady).toBe(false)
    expect(f.conversation().roles[0]).toMatchObject({ role: '设计师', description: '设计页面', publicReady: true })
    expect(f.conversation().roles[1]).toMatchObject({ role: '', description: '', publicReady: false })
    expect(JSON.stringify(f.conversation())).not.toContain('PRIVATE')
  } finally { await f.cleanup() }
})

test('no public slot stays unset despite configured private onboarding', async () => {
  const f = await fixture()
  try {
    f.main.onboarding = { guidance: { role: 'PRIVATE ROLE', responsibilities: 'PRIVATE DUTIES' } } as DigitalPersonState
    Object.assign(f.snapshot.members[1]!, { roleCt: undefined, roleRevision: 0 })
    f.refresh()
    expect(f.conversation().roles[0]).toMatchObject({ role: '', description: '', publicReady: true })
    expect(JSON.stringify(f.conversation())).not.toContain('PRIVATE')
  } finally { await f.cleanup() }
})

test('public encrypted role survives registration, SQLite reload and member query with mixed slots', async () => {
  const f = await fixture()
  let reloaded: BotRuntimeStore | undefined
  try {
    f.snapshot.members.push({ ...f.snapshot.members[1]!, memberId: 'pending', botId: 'pending', roleCt: undefined, roleRevision: 1 })
    f.refresh()
    reloaded = new BotRuntimeStore(f.path)
    expect(reloaded.conversations.publicMembers('bot-a', 'owner', 'group')).toMatchObject({ completeness: 'partial', members: [
      { human: true }, { role: '设计师', description: '设计页面', roleStatus: 'set', descriptionStatus: 'set' },
      { roleStatus: 'unavailable', descriptionStatus: 'unavailable' },
    ] })
    expect(() => reloaded!.conversations.publicMembers('bot-a', 'other-owner', 'group')).toThrow('无权访问')
    Object.assign(f.snapshot.members[1]!, { roleCt: undefined, roleRevision: 0 })
    f.refresh()
    expect(reloaded.conversations.publicMembers('bot-a', 'owner', 'group', { memberId: 'a' }).members[0]).toMatchObject({ role: '', description: '', roleStatus: 'unset', descriptionStatus: 'unset' })
  } finally { reloaded?.close(); await f.cleanup() }
})

function publishableSetup(role = '平台负责人', responsibilities = '开发与维护平台'): DigitalPersonState {
  return { status: 'ready', guidance: { role, responsibilities, scope: 'PRIVATE SCOPE', exclusions: 'PRIVATE EXCLUSIONS' }, identity: { gender: 'PRIVATE IDENTITY' }, directory: 'PRIVATE DIRECTORY', permissions: { execute: 'PRIVATE PERMISSION' } } as unknown as DigitalPersonState
}
function withoutGroupRole(f: Awaited<ReturnType<typeof fixture>>) {
  Object.assign(f.snapshot.members[1]!, { roleCt: undefined, roleRevision: 0 })
  f.main.onboarding = publishableSetup()
}

test('public onboarding whitelist registers duties and survives SQLite reload', async () => {
  const f = await fixture()
  let reloaded: BotRuntimeStore | undefined
  try {
    withoutGroupRole(f); f.refresh()
    reloaded = new BotRuntimeStore(f.path)
    const result = reloaded.conversations.publicMembers('bot-a', 'owner', 'group')
    expect(result.members[1]).toMatchObject({ role: '平台负责人', description: '开发与维护平台', roleStatus: 'set', descriptionStatus: 'set', roleSource: 'onboarding_public' })
    expect(JSON.stringify(result)).not.toContain('PRIVATE')
    expect(JSON.stringify(reloaded.conversations.get('bot-a', 'group'))).not.toContain('PRIVATE')
  } finally { reloaded?.close(); await f.cleanup() }
})

test('public onboarding resolves peers by bot id and group seat, never display name', async () => {
  const f = await fixture()
  try {
    withoutGroupRole(f); f.addPeer(); f.refresh()
    expect(f.conversation().roles.map(role => [role.role, role.description])).toEqual([['平台负责人', '开发与维护平台'], ['运维', '维护服务']])
  } finally { await f.cleanup() }
})

test('public onboarding does not cross owner, machine, seat, readiness or retired boundaries', async () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  for (const change of [
    (f: Fixture) => { f.people.get('peer')!.onboarding!.status = 'failed' },
    (f: Fixture) => { f.people.get('peer')!.retired = true },
    (f: Fixture) => { f.people.get('peer')!.bot.ownerPhoneId = 'other' },
    (f: Fixture) => { f.snapshot.members[2]!.machineId = 'other-machine' },
    (f: Fixture) => { f.snapshot.members[2]!.ownerPhoneId = 'other-owner' },
    (f: Fixture) => { const identity = f.engine.identity('peer'); f.engine.importIdentity({ account: identity.account, groups: { group: { ...identity.groups.group!, memberId: 'other-seat' } } }) },
    (f: Fixture) => { f.people.get('peer')!.bot.botId = 'other-bot' },
  ]) {
    const f = await fixture()
    try {
      withoutGroupRole(f); f.addPeer(publishableSetup()); change(f); f.refresh()
      expect(f.conversation().roles[1]).toMatchObject({ role: '', description: '' })
    } finally { await f.cleanup() }
  }
})

test('explicit group role overrides onboarding; clear and damaged slots never fall back', async () => {
  const f = await fixture()
  try {
    f.main.onboarding = publishableSetup(); f.refresh()
    expect(f.conversation().roles[0]).toMatchObject({ role: '设计师', description: '设计页面' })
    const key = new Uint8Array(32).fill(5)
    Object.assign(f.snapshot.members[1]!, { roleRevision: 2, roleCt: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ role: '', description: '' })))).toString('base64') })
    f.refresh()
    expect(f.conversation().roles[0]).toMatchObject({ role: '', description: '', publicReady: true })
    Object.assign(f.snapshot.members[1]!, { roleRevision: 3, roleCt: 'broken' })
    f.refresh()
    expect(f.conversation().roles[0]).toMatchObject({ role: '', description: '', publicReady: false })
  } finally { await f.cleanup() }
})

test('public onboarding preserves full configured lengths and independent missing fields', async () => {
  const f = await fixture()
  try {
    withoutGroupRole(f)
    f.main.onboarding = publishableSetup('岗'.repeat(200), '责'.repeat(700)); f.refresh()
    expect(f.store.conversations.publicMembers('bot-a', 'owner', 'group').members[1]).toMatchObject({ role: '岗'.repeat(200), description: '责'.repeat(700) })
    f.main.onboarding.guidance = { role: '平台负责人', responsibilities: '', scope: 'PRIVATE', exclusions: '' }; f.refresh()
    expect(f.store.conversations.publicMembers('bot-a', 'owner', 'group').members[1]).toMatchObject({ roleStatus: 'set', descriptionStatus: 'unset' })
  } finally { await f.cleanup() }
})

test('malformed or excessive public job fields are not truncated, inferred or replaced with private profile', async () => {
  for (const guidance of [null, { role: 23, responsibilities: 'x' }, { role: 'x', responsibilities: [] }, { role: 'x'.repeat(201), responsibilities: 'y' }, { role: 'x', responsibilities: 'y'.repeat(701) }, { role: 'x\0y', responsibilities: 'y' }]) {
    const f = await fixture()
    try {
      withoutGroupRole(f)
      f.main.onboarding!.guidance = guidance as unknown as DigitalPersonState['guidance']; f.refresh()
      expect(f.conversation().roles[0]).toMatchObject({ role: '', description: '', roleSource: 'group_role' })
      expect(JSON.stringify(f.conversation())).not.toContain('PRIVATE')
    } finally { await f.cleanup() }
  }
})
