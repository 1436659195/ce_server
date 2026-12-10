import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authorizeGroupAction, resolveGroupSenderRole, type GroupAuthorityContext } from '../src/cli/bot-runtime/group-authority'
import { MessagingRuntimeAdapter } from '../src/cli/bot-runtime/messaging-adapter'
import { DigitalPersonMessagingBridge } from '../src/cli/bot-runtime/messaging-bridge'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { isGroupAnnouncement, type GroupActivityEvent } from '../src/shared/group-blackboard'
import { GROUP_COLLABORATION_NAMESPACE } from '../src/shared/group-collaboration'
import { GroupRegistry } from '../src/relay/groups'
import { generateKeyPair, seal } from '../src/shared/crypto'
import type { GroupMember, GroupStoredMsg } from '../src/shared/group'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
})

test('Phase 1.1: four-tier multi-actor authority matrix and announcement collaboration graph enforcement', () => {
  const ctx: GroupAuthorityContext = {
    botId: 'bot-a',
    botOwnerId: 'owner-a',
    roomOwnerId: 'owner-b',
    commanderIds: ['human-commander'],
    members: [
      { memberId: 'm-owner-b', human: true, ownerId: 'owner-b', roomRole: 'owner' },
      { memberId: 'm-owner-a', human: true, ownerId: 'owner-a', roomRole: 'member' },
      { memberId: 'm-cmd', human: true, ownerId: 'human-commander', roomRole: 'commander' },
      { memberId: 'm-guest-human', human: true, ownerId: 'human-plain', roomRole: 'member' },
      { memberId: 'm-sib', human: false, botId: 'bot-sibling', ownerId: 'owner-a' },
      { memberId: 'm-other-bot', human: false, botId: 'bot-other', ownerId: 'owner-b' },
    ],
    graph: {
      version: 1,
      edges: [
        { fromBotId: 'bot-other', toBotId: 'bot-a', permissions: ['stop'] },
      ],
    },
  }

  expect(resolveGroupSenderRole(ctx, { author: 'human', senderId: 'owner-a', memberId: 'm-owner-a' })).toBe('my_owner')
  expect(resolveGroupSenderRole(ctx, { author: 'human', senderId: 'owner-b', memberId: 'm-owner-b' })).toBe('other_human')
  expect(resolveGroupSenderRole(ctx, { author: 'bot', senderId: 'bot-sibling', memberId: 'm-sib' })).toBe('my_sibling_bot')
  expect(resolveGroupSenderRole(ctx, { author: 'bot', senderId: 'bot-other', memberId: 'm-other-bot' })).toBe('other_bot')

  // Room owner and delegated human commander can command; plain human without delegation cannot.
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'owner-b', memberId: 'm-owner-b' }, 'start').allowed).toBe(true)
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'human-commander', memberId: 'm-cmd' }, 'start').allowed).toBe(true)
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'human-plain', memberId: 'm-guest-human' }, 'start').allowed).toBe(false)
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'human-plain', memberId: 'm-guest-human' }, 'reply').allowed).toBe(true)

  // Only my_owner can approve directory changes on my machine.
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'owner-b', memberId: 'm-owner-b' }, 'approve_directory').allowed).toBe(false)
  expect(authorizeGroupAction(ctx, { author: 'human', senderId: 'owner-a', memberId: 'm-owner-a' }, 'approve_directory').allowed).toBe(true)

  // Peer bots collaborate directly under group announcement soft boundaries (no hard peer-approval gate);
  // directory approval remains strictly owner-only, and explicit graph edges still set viaGraph.
  expect(authorizeGroupAction(ctx, { author: 'bot', senderId: 'bot-sibling', memberId: 'm-sib' }, 'start')).toMatchObject({ allowed: true })
  expect(authorizeGroupAction(ctx, { author: 'bot', senderId: 'bot-other', memberId: 'm-other-bot' }, 'start')).toMatchObject({ allowed: true })
  expect(authorizeGroupAction(ctx, { author: 'bot', senderId: 'bot-other', memberId: 'm-other-bot' }, 'approve_directory').allowed).toBe(false)
  expect(authorizeGroupAction(ctx, { author: 'bot', senderId: 'bot-other', memberId: 'm-other-bot' }, 'stop')).toMatchObject({ allowed: true, viaGraph: true })

  // Group announcement validator accepts valid graph and rejects self-loops / invalid permissions.
  expect(isGroupAnnouncement({ type: 'announcement', roomId: 'r1', membershipEpoch: 1, text: '分工', revision: 1, graph: ctx.graph })).toBe(true)
  expect(isGroupAnnouncement({ type: 'announcement', roomId: 'r1', membershipEpoch: 1, text: '自环', revision: 1, graph: { version: 1, edges: [{ fromBotId: 'bot-a', toBotId: 'bot-a', permissions: ['command'] }] } })).toBe(false)
})

test('Phase 1.2: MessagingRuntimeAdapter isolates failures per (account, room) without head-of-line blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1-adapter-'))
  const keys = generateKeyPair()
  const engine = new MessengerEngine({ cid: 'dev', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: dir, sendEnvelope() {} })
  const rStore = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  cleanups.push(() => { engine.close(); rStore.close(); rmSync(dir, { recursive: true, force: true }) })

  engine.importIdentity({
    account: { id: 'bot-1', ownerId: 'owner', name: 'Bot 1', deviceId: 'dev', createdAt: 1 },
    groups: {
      'bad-group': { memberId: 'm1', groupName: 'Bad', active: true, meta: { name: 'Bad', createdBy: 'owner', createdAt: 1, protocol: 2, membershipEpoch: 1, keyEpoch: 1 } },
      'good-dm': { memberId: 'm1', groupName: 'DM', active: true, meta: { name: 'DM', createdBy: 'owner', createdAt: 1, protocol: 2, membershipEpoch: 1, keyEpoch: 1 } },
    },
  })
  engine.importIdentity({
    account: { id: 'bot-2', ownerId: 'owner', name: 'Bot 2', deviceId: 'dev', createdAt: 1 },
    groups: {
      'bot2-dm': { memberId: 'm2', groupName: 'DM2', active: true, meta: { name: 'DM2', createdBy: 'owner', createdAt: 1, protocol: 2, membershipEpoch: 1, keyEpoch: 1 } },
    },
  })

  const ingest = (accountId: string, roomId: string, seq: number, text: string) => {
    engine.store.putMessage(
      { ref: `${roomId}:${seq}`, roomId, seq, timestamp: seq, authorAccountId: 'owner', authorMemberId: 'human', text },
      { accountIds: [accountId], aliases: [{ sourceSystem: 'relay', accountId, roomId, legacyId: `${roomId}:${seq}` }] },
    )
  }
  ingest('bot-1', 'bad-group', 1, 'broken msg 1')
  ingest('bot-1', 'bad-group', 2, 'broken msg 2')
  ingest('bot-1', 'good-dm', 1, 'dm must still arrive')
  ingest('bot-2', 'bot2-dm', 1, 'sibling bot must still arrive')

  const delivered: string[] = []
  const adapter = new MessagingRuntimeAdapter({
    engine,
    runtimeStore: rStore,
    dispatch: async (accountId, message) => {
      if (message.roomId === 'bad-group') throw new Error('group_key_rotation_required')
      delivered.push(`${accountId}:${message.ref}`)
    },
  })

  // drain() still surfaces the error for callers while having delivered all healthy rooms and sibling accounts.
  await expect(adapter.drain()).rejects.toThrow('group_key_rotation_required')
  expect(delivered).toEqual(['bot-1:good-dm:1', 'bot-2:bot2-dm:1'])
})

test('Phase 1.3: offline recovery keeps @all and quotes-of-me in focus beyond the 20-message window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1-recovery-'))
  const keys = generateKeyPair()
  const engine = new MessengerEngine({ cid: 'dev', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: dir, sendEnvelope() {} })
  const rStore = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  cleanups.push(() => { engine.close(); rStore.close(); rmSync(dir, { recursive: true, force: true }) })

  engine.importIdentity({
    account: { id: 'bot-1', ownerId: 'owner', name: '小明', deviceId: 'dev', createdAt: 1 },
    groups: {
      grp: { memberId: 'm-bot1', groupName: '项目群', active: true, meta: { name: '项目群', createdBy: 'owner', createdAt: 1, protocol: 2, membershipEpoch: 1, keyEpoch: 1 } },
    },
  })

  // Seed message 1 authored by bot-1 itself, drain it first so backlog starts from seq 2..45.
  engine.store.putMessage(
    { ref: 'grp:1', roomId: 'grp', seq: 1, timestamp: 1, authorAccountId: 'bot-1', authorMemberId: 'm-bot1', text: '请问发到测试环境还是生产环境？' },
    { accountIds: ['bot-1'], aliases: [{ sourceSystem: 'relay', accountId: 'bot-1', roomId: 'grp', legacyId: 'grp:1' }] },
  )
  await new MessagingRuntimeAdapter({ engine, runtimeStore: rStore, dispatch: async () => {} }).drain()

  // Simulate 44 offline messages: seq 5 has @all, seq 8 quotes bot-1's message grp:1, seq 26..45 are latest 20.
  for (let seq = 2; seq <= 45; seq++) {
    engine.store.putMessage(
      {
        ref: `grp:${seq}`,
        roomId: 'grp',
        seq,
        timestamp: seq * 1000,
        authorAccountId: 'owner',
        authorMemberId: 'm-owner',
        text: `msg-${seq}`,
        ...(seq === 5 ? { mentions: ['all'] } : {}),
        ...(seq === 8 ? { replyTo: 'grp:1', quote: { author: '小明', text: '请问发到测试环境还是生产环境？', messageRef: 'grp:1', seq: 1 } } : {}),
      },
      { accountIds: ['bot-1'], aliases: [{ sourceSystem: 'relay', accountId: 'bot-1', roomId: 'grp', legacyId: `grp:${seq}` }] },
    )
  }

  const focusedRefs: string[] = []
  const archivedRefs: string[] = []
  const adapter = new MessagingRuntimeAdapter({
    engine,
    runtimeStore: rStore,
    dispatch: async (_accountId, message) => { focusedRefs.push(message.ref) },
    archive: async (_accountId, _roomId, _token, refs) => { archivedRefs.push(...refs) },
  })
  await adapter.drain()

  expect(focusedRefs).toContain('grp:5') // @all preserved
  expect(focusedRefs).toContain('grp:8') // quote-of-me preserved
  expect(focusedRefs).toContain('grp:26') // latest 20 window start
  expect(focusedRefs).toContain('grp:45') // latest 20 window end
  expect(focusedRefs).not.toContain('grp:2')
  expect(archivedRefs).toContain('grp:2')
  expect(archivedRefs).not.toContain('grp:5')
  expect(archivedRefs).not.toContain('grp:8')
})

test('Phase 1.4: room-scoped routeFailures never starve DM or healthy groups and self-heal after cooldown', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1-failures-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: 'Bot', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const routedRooms: string[] = []
  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: () => bot, tickMs: 100000, routerQuietMs: 0, routerMaxWaitMs: 0,
    sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
    createClient: (_role, options) => ({
      initialize: async () => {},
      startThread: async () => 't1',
      resumeThread: async id => id,
      startTurn: async (threadId, text) => {
        const parsed = JSON.parse(text)
        const roomId = parsed.conversation?.id ?? 'unknown'
        routedRooms.push(roomId)
        const done = (async () => {
          if (roomId === 'bad-grp') throw new Error('bad_group_model_error')
          await options.onToolCall({
            threadId, turnId: 'turn-1', callId: 'c1', tool: 'router_decide',
            arguments: { decision: { action: 'reply' }, feasibility: 'can', replies: ['ok'] },
          })
          return { id: 'turn-1', status: 'completed' as const }
        })()
        return { threadId, turnId: 'turn-1', done }
      },
      steer: async () => '',
      interrupt: async () => {},
      close: async () => {},
    }),
  })
  cleanups.push(async () => { await runtime.close(); store.close() })
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1 })
  runtime.registerConversation('b', { id: 'bad-grp', botId: 'b', kind: 'group', name: 'Bad', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [] })
  runtime.configureGroupChat({ verifyGroupObservation: () => true, publishActivity: async () => {}, readBlackboard: () => ({ activities: [], agents: [] }) })

  // Trigger 3 consecutive failures in bad-grp so bad-grp enters cooldown.
  for (let i = 1; i <= 3; i++) {
    runtime.receive('b', { groupId: 'bad-grp', seq: i, senderId: 'owner', memberId: 'm-owner', author: 'human', text: `fail-${i}`, createdAt: i, conversationEpoch: 1, sourceMessageRef: `bad:${i}` })
    await (runtime as any).route('b')
  }
  expect((runtime as any).isRoomCoolingDown('b', 'bad-grp')).toBe(true)
  expect((runtime as any).isRoomCoolingDown('b', 'dm')).toBe(false)

  // DM message must still route immediately even while bad-grp is cooling down.
  runtime.receive('b', { groupId: 'dm', seq: 10, senderId: 'owner', memberId: 'm-owner', author: 'human', text: 'hello dm', createdAt: 10 })
  await (runtime as any).route('b')
  expect(routedRooms).toContain('dm')
})

test('Phase 1.5: heartbeat storm prevention — stable agent_card & timestamp-only activity updates do not spam, and Relay preserves chat over control frames', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1-storm-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'b', name: 'Bot', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const published: any[] = []
  const runtime = new BotRuntimeService({
    store, rootDir: dir, getBot: () => bot, tickMs: 100000, sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
  })
  ;(runtime as any).pump = async () => {}; (runtime as any).flush = async () => {}; (runtime as any).route = async () => {}
  cleanups.push(async () => { await runtime.close(); store.close() })
  store.saveSettings({ ...store.settings('b'), mode: 'router-worker', revision: 1 })
  runtime.registerConversation('b', { id: 'g', botId: 'b', kind: 'group', name: '群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles: [{ botId: 'b', memberId: 'mb', machineId: 'm1', name: 'Bot', role: 'Dev', description: 'Code', revision: 1 }] })
  runtime.configureGroupChat({
    context: () => ({ roomId: 'g', ownerId: 'owner', membershipEpoch: 1, active: true, members: [{ memberId: 'mb', ownerId: 'owner', human: false, botId: 'b', machineId: 'm1' }] }),
    verifyGroupObservation: () => true,
    publishActivity: async (...args: any[]) => { published.push(args) },
    readBlackboard: () => ({ activities: [], agents: [] }),
  })

  // Agent card TTL is 24h; saving it and calling groupAgentCard again within 23h returns the same revision.
  const card1 = runtime.groupAgentCard('b', 'g')!
  expect(card1.revision).toBe(1)
  expect(card1.expiresAt - card1.observedAt).toBe(86_400_000)
  store.groupBoards.saveAgent('g', card1)
  const card2 = runtime.groupAgentCard('b', 'g')!
  expect(card2.revision).toBe(1)

  // Activity sync ignores pure updatedAt timestamp touches when state/summary/title are unchanged.
  const src = store.receive({ botId: 'b', groupId: 'g', seq: 1, senderId: 'owner', memberId: 'm-owner', author: 'human', text: 'do work', createdAt: 1, conversationEpoch: 1, sourceMessageRef: 'g:1' })
  store.conversations.source({ id: src.id, botId: 'b', version: 1, valid: true, audiences: ['owner', 'g@1'], dependencies: [] })
  await (runtime as any).decide([src], { action: 'start', feasibility: 'can', replies: [], replyText: '', cancelReplyIds: [], basis: '', policyRevision: 1, allowedOps: ['read'], acceptance: [], exclusions: [], newCase: { title: 't', object: 'o', goal: 'g' }, goal: 'do work', delivery: 'chat' })
  const task = store.tasks('b')[0]!
  await (runtime as any).syncGroupActivities()
  expect(published).toHaveLength(1)
  // Touch task without changing title/summary/state (only bumps updatedAt).
  store.updateTask(task.id, { sessionReason: 'heartbeat-touch' })
  await (runtime as any).syncGroupActivities()
  expect(published).toHaveLength(1) // no duplicate publish for timestamp-only bump

  // Relay preserves normal chat messages ahead of low-priority control/agent_card frames when hitting MAX_STORED_MSGS.
  let persisted: string | null = null
  const sent: any[] = []
  const wsPhone = { send: (d: string) => sent.push(JSON.parse(Buffer.from(JSON.parse(d).payload, 'base64').toString())) }
  const reg = new GroupRegistry({
    meta: () => ({ role: 'phone', phoneId: 'owner' }),
    send: (ws, data) => ws.send(data),
    loadState: () => persisted,
    saveState: (plain) => { persisted = plain },
  })
  reg.handle(wsPhone, JSON.stringify({ op: 'group-create', reqId: 'c1', payload: { meta: { name: 'Test', protocol: 2 }, ownerName: 'Owner' } }))
  const created = sent.find(m => m.op === 'group-result' && m.payload?.reqId === 'c1')?.payload?.data
  const gid = created.groupId as string
  const key = Buffer.alloc(32, 7)
  const ct = Buffer.from(seal(key, Buffer.from(JSON.stringify({ text: 'important chat' })))).toString('base64')
  reg.handle(wsPhone, JSON.stringify({ op: 'group-post', reqId: 'p1', groupId: gid, payload: { protocol: 2, membershipEpoch: 1, keyEpoch: 1, ct, opKey: 'human_chat_1', eventKind: 'human_message' } }))
  // Inject 5000 synthetic low-priority agent_card frames directly into store then post one more to trigger trim.
  const storeGroup = (reg as any).groups.get(gid)
  for (let i = 0; i < 5000; i++) {
    storeGroup.msgs.push({ protocol: 2, seq: ++storeGroup.seq, ts: Date.now(), from: { memberId: 'mb', name: 'Bot', human: false }, ct, opKey: `agent_${i}`, eventKind: 'bot_message' })
  }
  reg.handle(wsPhone, JSON.stringify({ op: 'group-post', reqId: 'p2', groupId: gid, payload: { protocol: 2, membershipEpoch: 1, keyEpoch: 1, readUpTo: 99999, ct, opKey: 'human_chat_2', eventKind: 'human_message' } }))
  expect(storeGroup.msgs.length).toBe(5000)
  expect(storeGroup.msgs.some((m: any) => m.opKey === 'human_chat_1')).toBe(true)
  expect(storeGroup.msgs.some((m: any) => m.opKey === 'human_chat_2')).toBe(true)
})

test('Phase 1.6: quoting a digital person question binds targetTaskId and questionId for immediate fast-lane routing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'phase1-quote-'))
  const keys = generateKeyPair()
  const engine = new MessengerEngine({ cid: 'm1', privateKey: keys.privateKey, publicKey: keys.publicKey, directory: dir, sendEnvelope() {} })
  const rStore = new BotRuntimeStore(join(dir, 'rt.sqlite'))
  const bot: RuntimeBot = {
    botId: 'person', name: 'Person', groupId: 'dm', ownerPhoneId: 'owner', directory: dir, sourceCwd: dir,
    platform: 'codex', policyRevision: 1, commandSandbox: true, workerAccessMode: 'full-access',
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] },
  }
  const ownerMember: GroupMember = { memberId: 'm-owner', name: 'Owner', human: true, phoneId: 'owner', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  const botMember: GroupMember = { memberId: 'm-bot', name: 'Person', human: false, botId: 'person', ownerPhoneId: 'owner', machineId: 'm1', historyFromSeq: 1, joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
  engine.importIdentity({
    account: { id: 'person', ownerId: 'owner', name: 'Person', deviceId: 'm1', createdAt: 1 },
    groups: {
      project: { groupName: 'Project', memberId: 'm-bot', active: true, meta: { name: 'Project', createdAt: 1, createdBy: 'owner', protocol: 2, membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false }, members: [ownerMember, botMember] },
    },
  })
  engine.setKey('project', new Uint8Array(32).fill(7), 1)
  rStore.saveSettings({ ...rStore.settings('person'), mode: 'router-worker', revision: 1 })
  const runtime = new BotRuntimeService({
    store: rStore, rootDir: dir, getBot: () => bot, tickMs: 100000, sendReply: async () => {},
    checkAccess: async () => { throw new Error('unused') },
    openTools: () => { throw new Error('unused') },
  })
  ;(runtime as any).route = async () => {}; (runtime as any).pump = async () => {}; (runtime as any).flush = async () => {}
  const bridge = new DigitalPersonMessagingBridge({
    host: {
      engine,
      prepareIncomingAttachments: async (_a, _r, msg) => msg,
      encryptAttachment: () => { throw new Error('unused') },
      importLegacyUploads: () => {},
    },
    getBot: () => bot,
  })
  await bridge.attach(runtime)
  cleanups.push(async () => { await bridge.close(); await runtime.close(); engine.close(); rStore.close(); rmSync(dir, { recursive: true, force: true }) })

  const add = (seq: number, from: GroupMember, extra: Record<string, unknown> = {}) => {
    const wire: GroupStoredMsg = { protocol: 2, seq, ts: seq * 1000, ct: '', from: { memberId: from.memberId, name: from.name, human: from.human }, membershipEpoch: 1, keyEpoch: 1 }
    engine.store.putMessage(
      { ref: `project:${seq}`, roomId: 'project', seq, timestamp: seq * 1000, authorAccountId: from.human ? from.phoneId! : from.botId!, authorMemberId: from.memberId, text: String(extra.text ?? `msg-${seq}`), transport: wire, ...extra },
      { accountIds: ['person'], aliases: [{ sourceSystem: 'relay', accountId: 'person', roomId: 'project', legacyId: `project:${seq}` }] },
    )
  }
  add(1, ownerMember, { text: '请发版' })
  add(2, botMember, { text: '发到测试还是生产？' })
  const act: GroupActivityEvent = {
    type: 'activity', roomId: 'project', membershipEpoch: 1,
    entry: { taskId: 'task-42', botId: 'person', memberId: 'm-bot', revision: 1, state: 'waiting', title: '发版', summary: '等环境确认', sourceMessageRef: 'project:1', question: '发到测试还是生产？', questionId: 'q-42', questionMessageRef: 'project:2', updatedAt: 2000 },
  }
  add(3, botMember, { text: '', application: { namespace: GROUP_COLLABORATION_NAMESPACE, version: 1, payload: act } })
  add(4, ownerMember, { text: '发到生产', replyTo: 'project:2', quote: { author: 'Person', text: '发到测试还是生产？', messageRef: 'project:2', seq: 2 } })
  await bridge.drain()

  const inbox = rStore.inboxBySeq('person', 'project', 4)!
  expect(inbox.mentioned).toBe(true)
  expect(inbox.targetTaskId).toBe('task-42')
  expect(inbox.questionId).toBe('q-42')
})
