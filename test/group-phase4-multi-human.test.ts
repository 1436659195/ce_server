import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DigitalPersonMessagingBridge } from '../src/cli/bot-runtime/messaging-bridge'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { SqliteGroupRegistryStore } from '../src/relay/group-sqlite-store'
import { GroupRegistry } from '../src/relay/groups'
import { generateKeyPair } from '../src/shared/crypto'
import type { GroupAnnouncementEvent } from '../src/shared/group-blackboard'
import { GROUP_COLLABORATION_NAMESPACE } from '../src/shared/group-collaboration'
import type { GroupMember, GroupStoredMsg } from '../src/shared/group'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

class MockSocket {
  sent: Array<{ op: string; payload?: any; groupId?: string }> = []
  send(wire: string) {
    this.sent.push(JSON.parse(Buffer.from(JSON.parse(wire).payload, 'base64').toString()))
  }
}

test('Phase 4.1: multi-human × multi-agent Relay group join, commander delegation, atomic kick+rotate, and incremental SQLite persistence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase4-relay-'))
  const sqlPath = join(dir, 'relay-groups.sqlite')
  const sqlStore = new SqliteGroupRegistryStore(sqlPath)
  cleanups.push(() => { sqlStore.close(); rmSync(dir, { recursive: true, force: true }) })

  const ownerA = new MockSocket()
  const humanB = new MockSocket()
  const cliA = new MockSocket()
  const cliB = new MockSocket()
  const cliStranger = new MockSocket()
  const identities = new Map<any, any>([
    [ownerA, { role: 'phone', phoneId: 'owner-a' }],
    [humanB, { role: 'phone', phoneId: 'human-b' }],
    [cliA, { role: 'cli', cid: 'mac-a' }],
    [cliB, { role: 'cli', cid: 'mac-b' }],
    [cliStranger, { role: 'cli', cid: 'mac-c' }],
  ])

  let saveGroupCalls = 0
  const reg = new GroupRegistry({
    meta: ws => identities.get(ws),
    send: (ws, data) => ws.send(data),
    loadState: () => sqlStore.loadAll(),
    saveState: plain => sqlStore.saveAll(plain),
    saveGroup: (gid, body) => { saveGroupCalls++; sqlStore.saveGroup(gid, body) },
    deleteGroup: (gid, info) => sqlStore.deleteGroup(gid, info),
  })

  let req = 0
  const call = (ws: MockSocket, op: string, payload: any, groupId?: string) => {
    const reqId = `r${++req}`
    reg.handle(ws, JSON.stringify({ op, payload, groupId, reqId }))
    return ws.sent.findLast(x => x.op === 'group-result' && x.payload?.reqId === reqId)!.payload
  }

  // 1) Owner A creates a protocol-2 group.
  const created = call(ownerA, 'group-create', { meta: { name: '跨团队协作群', protocol: 2 }, ownerName: '甲' })
  expect(created.ok).toBe(true)
  const groupId = created.data.groupId as string

  const invite = () => call(ownerA, 'group-invite', {}, groupId).data.code as string

  // 2) Uninvited stranger owner's bot cannot join before its human owner is in the room.
  const strangerBot = call(cliStranger, 'group-join', { inviteCode: invite(), member: { name: '陌生Bot', botId: 'bot-stranger', ownerPhoneId: 'human-stranger', protocol: 2 } })
  expect(strangerBot.ok).toBe(false)

  // 3) Human B joins the group via phone invite, marking the group multiHuman=true!
  expect(call(humanB, 'group-join', { inviteCode: invite(), member: { name: '乙', pubKey: 'pub-b' } }).ok).toBe(false)
  call(ownerA, 'group-admission', { action: 'invite', target: 'human-b', name: '乙' }, groupId)
  const reviewId = call(ownerA, 'group-admission', { action: 'list' }).data.items[0].id
  call(ownerA, 'group-admission', { action: 'approve', reviewId }, groupId)
  const pending = call(humanB, 'group-admission', { action: 'list' }).data.items[0]
  const joinedB = call(humanB, 'group-join', { inviteCode: pending.code, admissionId: pending.id, memberInvite: true, member: { name: '乙', protocol: 2, pubKey: Buffer.alloc(32, 1).toString('base64') } })
  expect(joinedB.ok).toBe(true)
  expect(joinedB.data.snapshot.meta.multiHuman).toBe(true)
  const memberHumanB = joinedB.data.snapshot.members.find((m: GroupMember) => m.phoneId === 'human-b')!
  expect(memberHumanB.human).toBe(true)

  // 4) Both Owner A's bot A1 and Human B's bot B1 join cleanly with their respective ownerPhoneId!
  const joinA1 = call(cliA, 'group-join', { inviteCode: invite(), member: { name: '甲助手', botId: 'bot-a1', ownerPhoneId: 'owner-a', protocol: 2 } })
  const joinB1 = call(cliB, 'group-join', { inviteCode: invite(), member: { name: '乙助手', botId: 'bot-b1', ownerPhoneId: 'human-b', protocol: 2 } })
  expect(joinA1.ok).toBe(true)
  expect(joinB1.ok).toBe(true)
  const mA1 = joinA1.data.snapshot.members.find((m: GroupMember) => m.botId === 'bot-a1')!
  const mB1 = joinB1.data.snapshot.members.find((m: GroupMember) => m.botId === 'bot-b1')!
  expect(mA1.ownerPhoneId).toBe('owner-a')
  expect(mB1.ownerPhoneId).toBe('human-b')

  // 5) Owner A delegates human command authority to Human B; non-owner cannot change commanders.
  expect(call(humanB, 'group-commanders-set', { commanderIds: ['human-b'] }, groupId).ok).toBe(false)
  const cmdRes = call(ownerA, 'group-commanders-set', { commanderIds: ['human-b'] }, groupId)
  expect(cmdRes.ok).toBe(true)
  expect(cmdRes.data.meta.commanderIds).toEqual(['human-b'])

  // 6) Rotate keys and post a message (uses incremental saveGroup).
  const snap1 = call(ownerA, 'group-sync', { afterSeq: 0, markRead: false }, groupId).data
  const rot1 = call(ownerA, 'group-key-rotate', {
    membershipEpoch: snap1.meta.membershipEpoch,
    keyEpoch: snap1.meta.keyEpoch + 1,
    slots: [
      { memberId: memberHumanB.memberId, slot: 'slot-human-b' },
      { memberId: mA1.memberId, slot: 'slot-a1' },
      { memberId: mB1.memberId, slot: 'slot-b1' },
    ],
  }, groupId)
  expect(rot1.ok).toBe(true)

  const prevSaveGroupCalls = saveGroupCalls
  const post1 = call(ownerA, 'group-post', {
    protocol: 2, membershipEpoch: rot1.data.meta.membershipEpoch, keyEpoch: rot1.data.meta.keyEpoch,
    ct: 'ciphertext-1', opKey: 'post-1', readUpTo: 999,
  }, groupId)
  expect(post1.ok).toBe(true)
  expect(saveGroupCalls).toBeGreaterThan(prevSaveGroupCalls)

  // 7) Atomic WeChat-style kick: Owner A kicks Bot B1 AND rotates keys in one single atomic op (zero frozen window!).
  const kickRes = call(ownerA, 'group-kick', {
    memberId: mB1.memberId,
    keyEpoch: rot1.data.meta.keyEpoch + 1,
    slots: [
      { memberId: memberHumanB.memberId, slot: 'slot-human-b-after-kick' },
      { memberId: mA1.memberId, slot: 'slot-a1-after-kick' },
    ],
  }, groupId)
  expect(kickRes.ok).toBe(true)
  expect(kickRes.data.meta.keyRotationRequired).toBe(false)
  expect(kickRes.data.meta.keyEpoch).toBe(rot1.data.meta.keyEpoch + 1)

  // Staying member A can immediately post without any blocked rotation window; kicked B1 is rejected!
  const postAfterKick = call(ownerA, 'group-post', {
    protocol: 2, membershipEpoch: kickRes.data.meta.membershipEpoch, keyEpoch: kickRes.data.meta.keyEpoch,
    ct: 'ciphertext-after-kick', opKey: 'post-2', readUpTo: 999,
  }, groupId)
  expect(postAfterKick.ok).toBe(true)
  const kickedPost = call(cliB, 'group-post', {
    protocol: 2, memberId: mB1.memberId, membershipEpoch: kickRes.data.meta.membershipEpoch, keyEpoch: kickRes.data.meta.keyEpoch,
    ct: 'forged', opKey: 'post-kicked', readUpTo: 999,
  }, groupId)
  expect(kickedPost.ok).toBe(false)

  // 8) Reload from SQLite verifies full durability across Relay restart.
  const reloaded = new GroupRegistry({
    meta: ws => identities.get(ws),
    send: (ws, data) => ws.send(data),
    loadState: () => sqlStore.loadAll(),
    saveState: plain => sqlStore.saveAll(plain),
  })
  expect(reloaded.groupIds()).toContain(groupId)
  const reloadedSnap = (() => {
    const reqId = 'reload-sync'
    reloaded.handle(ownerA, JSON.stringify({ op: 'group-sync', groupId, reqId, payload: { afterSeq: 0, markRead: false } }))
    return ownerA.sent.findLast(x => x.op === 'group-result' && x.payload?.reqId === reqId)!.payload.data
  })()
  expect(reloadedSnap.msgs).toHaveLength(2)
  expect(reloadedSnap.meta.commanderIds).toEqual(['human-b'])
  const joinAgent = (ws: MockSocket, botId: string, ownerPhoneId: string) => {
    const r = call(ws, 'group-join', { inviteCode: invite(), member: { name: botId, botId, ownerPhoneId, protocol: 2 } })
    expect(r.ok).toBe(true)
    return r.data.snapshot.members.find((m: GroupMember) => m.botId === botId).memberId
  }
  const a2 = joinAgent(cliA, 'bot-a2', 'owner-a')
  const b2 = joinAgent(cliB, 'bot-b2', 'human-b')
  const b3 = joinAgent(cliB, 'bot-b3', 'human-b')
  const sync = () => call(ownerA, 'group-sync', { markRead: false }, groupId).data
  const kick = (memberId: string, ids: string[]) => call(ownerA, 'group-kick', {
    memberId, keyEpoch: sync().meta.keyEpoch + 1, slots: ids.map(memberId => ({ memberId, slot: 'new-slot' })),
  }, groupId)
  const human = memberHumanB.memberId
  expect(kick(mA1.memberId, [human, a2, b2, b3]).ok).toBe(true)
  expect(call(cliA, 'group-sync', { memberId: a2, markRead: false }, groupId).ok).toBe(true)
  expect(call(cliB, 'group-sync', { memberId: b2, markRead: false }, groupId).ok).toBe(true)
  const before = sync().meta
  expect(kick(human, [a2, b2, b3]).ok).toBe(false)
  expect(sync().meta.membershipEpoch).toBe(before.membershipEpoch)
  expect(kick(human, [a2]).ok).toBe(true)
  const final = sync()
  expect(final.members.map((m: GroupMember) => m.name)).toEqual(['甲', 'bot-a2'])
  expect(final.meta.commanderIds).toEqual([])
  expect(final.meta.keyEpoch).toBe(before.keyEpoch + 1)
  expect(final.meta.membershipEpoch).toBe(before.membershipEpoch + 1)
  expect(humanB.sent.some(x => x.payload?.event === 'member-left' && x.payload.member.memberId === human)).toBe(true)
  for (const memberId of [b2,b3]) expect(call(cliB,'group-sync',{memberId},groupId).ok).toBe(false)
  expect(call(humanB,'group-sync',{},groupId).ok).toBe(false)
  expect(call(cliA,'group-sync',{memberId:a2},groupId).ok).toBe(true)
  expect(cliB.sent.some(x => x.op === 'group-keyslot' && x.payload.keyEpoch === final.meta.keyEpoch)).toBe(false)
})

test('Phase 4.2: external group auto-creates owner join todo card, syncs commanderIds, and emits owner notice when announcement collaboration graph changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase4-bridge-'))
  const keys = generateKeyPair()
  const engine = new MessengerEngine({ cid: 'mac-a', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: dir, sendEnvelope() {} })
  const rStore = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'bot-a1', name: '甲助手', groupId: 'dm-a1', ownerPhoneId: 'owner-a', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const roomOwner: GroupMember = { memberId: 'm-owner-b', name: '群主乙', human: true, phoneId: 'owner-b', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  const delegatedHuman: GroupMember = { memberId: 'm-cmd-c', name: '指挥丙', human: true, phoneId: 'human-c', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  const botA1: GroupMember = { memberId: 'm-a1', name: '甲助手', human: false, botId: 'bot-a1', ownerPhoneId: 'owner-a', machineId: 'mac-a', historyFromSeq: 1, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  const botB1: GroupMember = { memberId: 'm-b1', name: '乙助手', human: false, botId: 'bot-b1', ownerPhoneId: 'owner-b', machineId: 'mac-b', historyFromSeq: 1, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }

  engine.importIdentity({
    account: { id: 'bot-a1', ownerId: 'owner-a', name: '甲助手', deviceId: 'mac-a', createdAt: 1 },
    groups: {
      'ext-room': {
        groupName: '乙的跨团队群', memberId: 'm-a1', active: true,
        meta: { name: '乙的跨团队群', createdAt: 1, createdBy: 'owner-b', protocol: 2, multiHuman: true, commanderIds: ['human-c'], membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false },
        members: [roomOwner, delegatedHuman, botA1, botB1],
      },
    },
  })
  engine.setKey('ext-room', new Uint8Array(32).fill(9), 1)
  rStore.saveSettings({ ...rStore.settings('bot-a1'), mode: 'router-worker', revision: 1 })
  const runtime = new BotRuntimeService({
    store: rStore, rootDir: dir, getBot: () => bot, tickMs: 100000, sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
  })
  ;(runtime as any).route = async () => {}; (runtime as any).pump = async () => {}; (runtime as any).flush = async () => {}
  const bridge = new DigitalPersonMessagingBridge({
    host: { engine, prepareIncomingAttachments: async (_a, _r, m) => m, encryptAttachment: () => { throw new Error('unused') }, importLegacyUploads: () => {} },
    getBot: () => bot,
  })
  await bridge.attach(runtime)
  cleanups.push(async () => { await bridge.close(); await runtime.close(); engine.close(); rStore.close(); rmSync(dir, { recursive: true, force: true }) })

  // 1) Because owner-a is not in ext-room and has not yet approved a grant, bridge auto-creates pending_join todo card!
  const grant = rStore.groupGovernance.get('bot-a1', 'ext-room')
  expect(grant?.state).toBe('pending_join')
  expect(grant?.pendingTodo?.kind).toBe('join_invite')

  // Conversation synced roomOwnerId='owner-b', commanderIds=['human-c'], and memberRoles.
  const conv = rStore.conversations.get('bot-a1', 'ext-room')!
  expect(conv.roomOwnerId).toBe('owner-b')
  expect(conv.commanderIds).toEqual(['human-c'])
  expect(conv.memberRoles?.['m-owner-b']).toBe('owner')
  expect(conv.memberRoles?.['m-cmd-c']).toBe('commander')

  // 2) Owner A approves join with a clean directory and 5000 token budget.
  runtime.configureGroupGrant('bot-a1', 'owner-a', 'ext-room', { workspaceDirectory: dir, tokenLimit: 5000 })

  // 3) Room owner B publishes an announcement with a collaboration graph naming bot-b1 as commander over bot-a1.
  const ann: GroupAnnouncementEvent = {
    type: 'announcement', roomId: 'ext-room', membershipEpoch: 1, text: '乙助手负责调度甲助手', revision: 1,
    graph: { version: 1, edges: [{ fromBotId: 'bot-b1', toBotId: 'bot-a1', permissions: ['command', 'stop'], note: '项目排期协调' }] },
  }
  const wire: GroupStoredMsg = { protocol: 2, seq: 1, ts: 1000, ct: '', from: { memberId: roomOwner.memberId, name: roomOwner.name, human: true }, membershipEpoch: 1, keyEpoch: 1 }
  engine.store.putMessage(
    { ref: 'ext-room:1', roomId: 'ext-room', seq: 1, timestamp: 1000, authorAccountId: 'owner-b', authorMemberId: roomOwner.memberId, text: '', application: { namespace: GROUP_COLLABORATION_NAMESPACE, version: 1, payload: ann }, transport: wire },
    { accountIds: ['bot-a1'], aliases: [{ sourceSystem: 'relay', accountId: 'bot-a1', roomId: 'ext-room', legacyId: 'ext-room:1' }] },
  )
  await bridge.drain()

  // Owner A automatically received a non-blocking graph_updated notice!
  const notices = rStore.groupGovernance.notices('bot-a1', 'ext-room')
  expect(notices).toHaveLength(1)
  expect(notices[0]!.kind).toBe('graph_updated')
  expect(notices[0]!.ownerPhoneId).toBe('owner-a')
  expect(notices[0]!.summary).toContain('bot-b1->bot-a1')

  // 4) RuntimeView exposes groupGrants + groupNotices to the bot's owner App, and RPC groupGovernanceControl enforces owner guardrails
  rStore.groupGovernance.requestJoin({ botId: 'bot-a1', roomId: 'ext-room-rpc', ownerPhoneId: 'owner-a', roomName: 'RPC审批群', roomOwnerId: 'owner-b' })
  const initialView = runtime.view('bot-a1', 'owner-a')
  expect(initialView.groupGrants?.some(g => g.roomId === 'ext-room-rpc' && g.state === 'pending_join')).toBe(true)
  expect(initialView.groupNotices?.some(n => n.kind === 'graph_updated')).toBe(true)

  // Non-owner cannot approve or modify Owner A's bot guardrails
  expect(() => runtime.groupGovernanceControl('bot-a1', 'owner-b', {
    action: 'approve_join',
    roomId: 'ext-room-rpc',
    tokenLimit: 50_000,
    directoryMode: 'isolated',
  })).toThrow()

  // Owner A approves join with isolated group folder + 50,000 token budget
  const approvedView = runtime.groupGovernanceControl('bot-a1', 'owner-a', {
    action: 'approve_join',
    roomId: 'ext-room-rpc',
    tokenLimit: 50_000,
    directoryMode: 'isolated',
  })
  const activeGrant = approvedView.groupGrants?.find(g => g.roomId === 'ext-room-rpc')
  expect(activeGrant?.state).toBe('active')
  expect(activeGrant?.tokenLimit).toBe(50_000)
  expect(typeof activeGrant?.workspaceDirectory).toBe('string')
  expect(existsSync(activeGrant!.workspaceDirectory!)).toBe(true)

  // Exhaust tokens -> triggers quota_exceeded -> owner approves +80,000 top-up
  rStore.groupGovernance.recordTokens('bot-a1', 'ext-room-rpc', 55_000)
  expect(rStore.groupGovernance.get('bot-a1', 'ext-room-rpc')?.state).toBe('quota_exceeded')
  const toppedView = runtime.groupGovernanceControl('bot-a1', 'owner-a', {
    action: 'approve_quota',
    roomId: 'ext-room-rpc',
    addTokens: 80_000,
  })
  const resumedGrant = toppedView.groupGrants?.find(g => g.roomId === 'ext-room-rpc')
  expect(resumedGrant?.state).toBe('active')
  expect(resumedGrant?.tokenLimit).toBe(130_000)

  // Owner rejects another group invitation -> state becomes rejected and assertCanRun blocks it
  rStore.groupGovernance.requestJoin({ botId: 'bot-a1', roomId: 'ext-room-2', ownerPhoneId: 'owner-a', roomName: '陌生群' })
  runtime.groupGovernanceControl('bot-a1', 'owner-a', { action: 'reject', roomId: 'ext-room-2' })
  expect(rStore.groupGovernance.get('bot-a1', 'ext-room-2')?.state).toBe('rejected')
  expect(() => rStore.groupGovernance.assertCanRun('bot-a1', 'ext-room-2')).toThrow('拒绝')

  // 5) Peer bot handoff under natural-language group announcement works directly without a peer-approval card gate
  rStore.conversations.save({
    id: 'peer-room', botId: 'bot-a1', kind: 'group', name: '公告协作群', ownerPhoneId: 'owner-a',
    roomOwnerId: 'owner-a', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [],
    members: [
      { memberId: 'm-owner-a', name: '群主', human: true },
      { memberId: 'm-bot-a1', name: '后端小周', human: false, botId: 'bot-a1' },
      { memberId: 'm-bot-lead', name: '统筹小黑', human: false, botId: 'bot-lead' },
    ],
  })
  runtime.configureGroupChat({
    verifyGroupObservation: () => true,
    publishActivity: async () => {},
    readBlackboard: () => ({
      activities: [], agents: [],
      announcement: { type: 'announcement', roomId: 'peer-room', membershipEpoch: 1, text: '本群小黑统筹，小周写代码', revision: 1, messageRef: 'p:1', authorMemberId: 'm-owner-a', createdAt: 1 },
    }),
  })
  const firstPeerInput = runtime.receive('bot-a1', {
    groupId: 'peer-room', seq: 1, senderId: 'bot-lead', memberId: 'm-bot-lead', author: 'bot',
    text: '@后端小周 请帮我补一下登录接口单测', createdAt: 100, conversationEpoch: 1, sourceMessageRef: 'peer-room:1',
    mentioned: true, groupAddressing: { botIds: ['bot-a1'], all: false },
  })
  await (runtime as any).decide([firstPeerInput], {
    action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1,
    allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: '补单测', object: '登录接口', goal: '补单测' }, goal: '补登录接口单测', delivery: 'chat',
  })
  expect(rStore.tasks('bot-a1').some(t => t.groupId === 'peer-room')).toBe(true)
  expect(runtime.view('bot-a1', 'owner-a').peerApprovals).toEqual([])
})
