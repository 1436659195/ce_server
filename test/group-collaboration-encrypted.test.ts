import { expect, test } from 'bun:test'
import nacl from 'tweetnacl'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { MessagingHost } from '../src/cli/messaging/host'
import { BotRuntimeService, type RuntimeClientOptions } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { DigitalPersonMessagingBridge } from '../src/cli/bot-runtime/messaging-bridge'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'
import { generateKeyPair, open, seal, sharedSecret } from '../src/shared/crypto'
import { decodeFrame, FrameType } from '../src/shared/frame'
import { issueDeviceAuthorization } from '../src/shared/messaging-event'
import type { GroupEnvelope, GroupMember, GroupResult } from '../src/shared/group'
import type { GroupRoomContext } from '../src/shared/group-collaboration'

const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
class Socket {
  events: GroupEnvelope[] = []
  receive?: (envelope: GroupEnvelope) => void
  send(raw: string) {
    const frame = decodeFrame(new TextEncoder().encode(raw))
    if (frame.type !== FrameType.GroupFrame) return
    const envelope = JSON.parse(new TextDecoder().decode(frame.payload)) as GroupEnvelope
    this.events.push(envelope); this.receive?.(envelope)
  }
}

/** Real Relay, encrypted group messages and independent CE application databases. Only execution/model hooks are deterministic. */
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'group-board-encrypted-'))
  const relay = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json'))
  const phone = new Socket(), groupKey = new Uint8Array(32).fill(11), errors: string[] = [], executed: string[] = []
  const send = (socket: Socket, envelope: GroupEnvelope) => relay.onMessage(socket, JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(envelope))) }))
  let sequence = 0
  const request = async (envelope: Omit<GroupEnvelope, 'reqId'>) => {
    const reqId = `human-${++sequence}`; send(phone, { ...envelope, reqId })
    for (let n = 0; n < 200; n++) {
      const response = phone.events.find(e => e.op === 'group-result' && (e.payload as GroupResult).reqId === reqId)
      if (response) { const result = response.payload as GroupResult; if (!result.ok) throw new Error(result.error?.message); return result }
      await Bun.sleep(1)
    }
    throw new Error(`phone_request_timeout:${envelope.op}`)
  }
  const hosts = ['a', 'b'].map(id => {
    const socket = new Socket(), keys = generateKeyPair(), cid = `machine-${id}`
    const session = relay.register(cid, socket)
    if (id === 'a') expect(relay.joinPhone(session.sid, session.token, phone, 'owner')).toBe(true)
    const messagingHost = new MessagingHost({ cid, privateKey: keys.privateKey, publicKey: keys.publicKey, directory: join(directory, id, 'im'), environment: {}, initialSyncDelayMs: 100000, syncIntervalMs: 100000, requestTimeoutMs: 1000, sendEnvelope: envelope => send(socket, envelope) })
    const engine = messagingHost.engine
    socket.receive = envelope => messagingHost.onEnvelope(envelope)
    engine.createAccount({ id, name: `数字人${id}`, ownerId: 'owner' })
    const token = engine.authority.issue({ accountIds: [id], actions: ['manage', 'read', 'send', 'inbox'] }), ctx = engine.authority.resolve(token, id, 'read')
    return { id, socket, keys, engine, messagingHost, ctx, runtime: undefined as BotRuntimeService | undefined, runtimeStore: undefined as BotRuntimeStore | undefined, bridge: undefined as DigitalPersonMessagingBridge | undefined, workers: [] as Array<{ taskId: string; itemId: string; phase?: 'review'; submit(tool: string, args: Record<string, unknown>): Promise<unknown>; finish(): void }> }
  })
  phone.receive = envelope => {
    if (envelope.op !== 'group-meta') return
    const event = envelope.payload as { event: string; member?: GroupMember }
    if (event.event !== 'member-joined' || !event.member?.pubKey) return
    const ephemeral = generateKeyPair(), slot = Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, Buffer.from(event.member.pubKey, 'base64')), groupKey)])
    send(phone, { op: 'group-keyslot-set', groupId: envelope.groupId, payload: { groupId: envelope.groupId, memberId: event.member.memberId, slot: b64(slot) } })
  }
  const created = await request({ op: 'group-create', payload: { meta: { name: '协作集成测试', protocol: 2 }, ownerName: '主人' } }), roomId = (created.data as { groupId: string }).groupId
  for (const host of hosts) {
    const invite = await request({ op: 'group-invite', groupId: roomId, payload: { groupId: roomId } })
    await host.engine.join(host.ctx, { code: (invite.data as { code: string }).code })
  }
  await hosts[0]!.engine.sync(hosts[0]!.ctx, roomId)
  const metadata = hosts[0]!.engine.identity('a').groups[roomId].meta!
  await request({ op: 'group-key-rotate', groupId: roomId, payload: { membershipEpoch: metadata.membershipEpoch, keyEpoch: metadata.keyEpoch! + 1, slots: hosts.map(host => {
    const ephemeral = generateKeyPair()
    return { memberId: host.engine.identity(host.id).groups[roomId].memberId, slot: b64(Buffer.concat([ephemeral.publicKey, seal(sharedSecret(ephemeral.privateKey, host.keys.publicKey), groupKey)])) }
  }) } })
  for (const host of hosts) await host.engine.sync(host.ctx, roomId)
  {
    const ownerKeys = nacl.sign.keyPair()
    await request({ op: 'group-owner-pin', payload: { signingPublicKey: b64(ownerKeys.publicKey) } })
    for (const host of hosts) {
      const keys = host.engine.custodyDeviceKeys('owner')
      const certificate = issueDeviceAuthorization({ version: 1, ...keys, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, ownerKeys.secretKey)
      expect((await host.messagingHost.operation({ op: 'custodyDeviceAuthorize', certificate, ownerSigningPublicKey: b64(ownerKeys.publicKey) }, 'owner')).ok).toBe(true)
    }
    for (let n = 0; n < 100 && relay.custody!.historySources('owner').length < 2; n++) await Bun.sleep(5)
    expect(relay.custody!.historySources('owner')).toHaveLength(2)
  }
  const context = (host: typeof hosts[number]): GroupRoomContext => {
    const binding = host.engine.identity(host.id).groups[roomId]
    return { roomId, ownerId: 'owner', membershipEpoch: binding.meta!.membershipEpoch!, active: true, members: binding.members!.map(member => ({ memberId: member.memberId, ownerId: member.phoneId ?? member.ownerPhoneId ?? 'owner', human: !!member.human, ...(member.botId ? { botId: member.botId } : {}), ...(member.machineId ? { machineId: member.machineId } : {}) })) }
  }
  for (const host of hosts) {
    const runtimeStore = new BotRuntimeStore(join(directory, host.id, 'application.sqlite'))
    runtimeStore.saveSettings({ ...runtimeStore.settings(host.id), mode: 'router-worker', revision: 1 })
    const bot: RuntimeBot = { botId: host.id, name: `数字人${host.id}`, groupId: `dm-${host.id}`, ownerPhoneId: 'owner', sourceCwd: directory, directory, permissions: botPermissionPreset('readonly'), policyRevision: 1, commandSandbox: true, platform: host.id === 'a' ? 'codex' : 'claude' }
    const bridge = new DigitalPersonMessagingBridge({ host: host.messagingHost, getBot: id => { if (id !== host.id) throw new Error('not_local'); return bot }, publicRole: () => ({ role: '核查员', description: '核实本机公开资料' }) })
    const runtime = new BotRuntimeService({ store: runtimeStore, rootDir: join(directory, host.id), tickMs: 100000, routerQuietMs: 0, bubbleGapMs: 0, getBot: id => { if (id !== host.id) throw new Error('not_local'); return bot }, sendReply: reply => bridge.sendReply(reply), checkAccess: async () => ({ directory, permissions: bot.permissions, revision: 1 }), openTools() { return { call: async tool => { if (tool !== 'read_file') throw new Error('unexpected_project_tool'); return `${host.id} 的公开资料及核查依据` }, close() {} } }, createClient(role, clientOptions: RuntimeClientOptions) {
      let finish = () => {}
      const done = new Promise<any>(resolve => { finish = () => resolve({ id: 'turn', status: 'completed' }) })
      const submit = async (tool: string, args: Record<string, unknown>) => {
        const value = await clientOptions.onToolCall({ threadId: 'thread', turnId: 'turn', callId: `${tool}:${JSON.stringify(args)}`, tool, arguments: args })
        if (tool === 'work_finish') finish()
        return value
      }
      return { initialize: async () => {}, startThread: async () => 'thread', resumeThread: async id => id,
        startTurn: async (threadId, text) => {
          if (role === 'worker') {
            const task = runtimeStore.tasks(host.id).find(task => task.state === 'running')!
            executed.push(`${host.id}:${task.goal}`)
            host.workers.push({ taskId: task.id, itemId: task.id, submit, finish })
            return { threadId, turnId: 'turn', done }
          }
          if (role === 'memory') return { threadId, turnId: 'memory', done: Promise.resolve({ id: 'memory', status: 'completed' as const }) }
          const data = JSON.parse(text)
          const current = data.currentMessages?.at(-1), addressing = current?.groupAddressing
          const assigned = addressing?.all || addressing?.botIds?.includes(host.id) || addressing?.quote?.authorBotId === host.id
          const start = current?.text.includes('交办') && (assigned || current.text.includes('自主处理'))
          return { threadId, turnId: 'turn', done: Promise.resolve().then(async () => {
            const answerTask = current?.text.startsWith('可以，按中文整理') && data.tasks?.find((task: { question?: unknown }) => task.question)
            const decision = answerTask
              ? { action: 'answer', taskId: answerTask.id, replies: ['收到，继续原任务'] }
              : start
              ? { action: 'start', replies: [`${host.id}已接单`], goal: current.text, newCase: { title: '独立交办', object: current.id, goal: current.text }, allowedOps: ['read'], acceptance: ['交付核查'], delivery: 'chat' }
              : { action: 'reply', replies: current?.author === 'bot' ? [] : current ? [`${host.id}可以先说明处理办法`] : [data.workerMessage?.purpose === 'question' ? data.workerMessage.text : '已完成核查。'], ...(data.workerMessage && current ? { workerReplyIndexes: [0] } : {}) }
            await clientOptions.onToolCall({ threadId, turnId: 'turn', callId: 'route', tool: 'router_decide', arguments: routerCall({ ...decision, basis: '本测试确定性意图，仅真实人类明确交办开工' }) })
            return { id: 'turn', status: 'completed' as const }
          }) }
        }, steer: async () => '', interrupt: async () => { finish() }, close: async () => { finish() } }
    } })
    host.runtime = runtime; host.runtimeStore = runtimeStore; host.bridge = bridge
    await bridge.attach(runtime)
  }
  const drain = async () => {
    for (const host of hosts) {
      await host.bridge!.drain(); (host.runtime as any).tick()
    }
  }
  const human = context(hosts[0]!).members.find(m => m.human)!
  const humanMessage = async (text: string, extra: { mentions?: string[]; quote?: { author: string; text: string; messageRef: string }; application?: unknown } = {}) => {
    const posted = await request({ op: 'group-post', groupId: roomId, payload: { protocol: 2, membershipEpoch: context(hosts[0]!).membershipEpoch, keyEpoch: hosts[0]!.engine.identity('a').groups[roomId].meta!.keyEpoch, memberId: human.memberId, eventKind: 'human_message',
      ct: b64(seal(groupKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text, ...extra })))), opKey: `text-${++sequence}`, readMode: 'explicit' } })
    return posted.data as { seq: number }
  }
  const ownerTexts = () => phone.events.filter(event => event.op === 'group-msg').flatMap(event => {
    const payload = event.payload as { ct?: string }; if (!payload.ct) return []
    const plain = open(groupKey, Buffer.from(payload.ct, 'base64')); if (!plain) return []
    const message = JSON.parse(new TextDecoder().decode(plain)) as { text?: string; application?: unknown }
    return message.text && !message.application ? [message.text] : []
  })
  for (let count = 0; count < 4; count++) await drain()
  return { hosts, roomId, errors, executed, drain, humanMessage, ownerTexts, async close() {
    for (const host of hosts) { for (const worker of host.workers) worker.finish(); await host.bridge?.close(); await host.runtime?.close(); host.runtimeStore?.close(); host.messagingHost.close() }
    relay.close(); rmSync(directory, { recursive: true, force: true })
  } }
}

test('natural group messages share context and independent Runtime work over real encrypted transport', async () => {
  const f = await fixture()
  try {
    const [a, b] = f.hosts
    const advance = async (check: () => boolean) => {
      for (let n = 0; n < 300 && !check(); n++) { await f.drain(); await Bun.sleep(5) }
      expect(check()).toBe(true)
    }
    const settle = async () => { for (let n = 0; n < 8; n++) { await f.drain(); await Bun.sleep(5) } }
    const count = (host: typeof a) => host.runtimeStore!.tasks(host.id).length

    await f.humanMessage('', { application: { namespace: 'ce.group.collaboration', version: 1, payload: { type: 'announcement', roomId: f.roomId, membershipEpoch: a!.engine.identity('a').groups[f.roomId].meta!.membershipEpoch, revision: 1, text: '自由交流，交办工作请明确对象' } } })
    await advance(() => a!.runtimeStore!.groupBlackboard.announcement(f.roomId)?.text === '自由交流，交办工作请明确对象' && b!.runtimeStore!.groupBlackboard.announcement(f.roomId)?.text === '自由交流，交办工作请明确对象')
    expect(count(a!)).toBe(0); expect(count(b!)).toBe(0)

    await f.humanMessage('这份资料要怎么核查？')
    await advance(() => f.ownerTexts().length >= 2)
    expect(count(a!)).toBe(0); expect(count(b!)).toBe(0)
    expect(f.executed).toEqual([])
    expect(a!.runtime?.groups).toBeUndefined(); expect(b!.runtime?.groups).toBeUndefined()

    await f.humanMessage('@数字人a 交办：核查A公开资料', { mentions: [a!.engine.identity('a').groups[f.roomId].memberId] })
    await advance(() => a!.workers.length === 1)
    await settle()
    expect(count(a!)).toBe(1); expect(count(b!)).toBe(0)
    const first = a!.runtimeStore!.tasks('a')[0]!
    expect(first.groupWork).toBeUndefined()
    expect(first.goal).toContain('核查A公开资料')
    // B still observes the shared message; receiving it does not assign B the work.
    expect(b!.runtimeStore!.conversations.history('b', 'owner', { conversationId: f.roomId }).messages.some(message => message.text.includes('核查A公开资料'))).toBe(true)

    await a!.workers[0]!.submit('work_report', { summary: 'A已核查公开资料，正在整理', resolutions: [] })
    await advance(() => b!.runtimeStore!.groupBlackboard.activities(f.roomId).some(entry => entry.taskId === first.id && entry.summary === 'A已核查公开资料，正在整理'))
    await a!.workers[0]!.submit('work_ask_user', { text: '老板，这次按中文整理可以吗？', blocks: true })
    a!.workers[0]!.finish()
    await advance(() => f.ownerTexts().some(text => text.includes('老板，这次按中文整理可以吗？')) && b!.runtimeStore!.groupBlackboard.activities(f.roomId).some(entry => entry.taskId === first.id && Boolean(entry.questionMessageRef)))
    await f.humanMessage('可以，按中文整理')
    await advance(() => a!.workers.length === 2)
    expect(count(a!)).toBe(1); expect(count(b!)).toBe(0)
    expect(a!.workers[1]!.taskId).toBe(first.id)

    await f.humanMessage('@数字人b 再解释一下核查办法', { mentions: [b!.engine.identity('b').groups[f.roomId].memberId] })
    await settle()
    expect(count(b!)).toBe(0)

    const aReply = a!.engine.store.search('a', { roomId: f.roomId, query: 'a已接单', limit: 10 }).items.find(hit => hit.authorAccountId === 'a')
    expect(aReply).toBeDefined()
    await f.humanMessage('交办：就按你说的再核查B资料', { quote: { author: '伪造显示名不作授权', text: '显示快照', messageRef: aReply!.ref } })
    await advance(() => count(a!) === 2)
    expect(count(b!)).toBe(0)

    await f.humanMessage('@all 交办：各自核查本机公开资料', { mentions: ['*'] })
    await advance(() => count(a!) === 3 && count(b!) === 1)
    expect(a!.runtimeStore!.groupBoards.cards(f.roomId)).toEqual([])
    expect(b!.runtimeStore!.groupBoards.cards(f.roomId)).toEqual([])
    for (const host of f.hosts) for (const event of host.socket.events.filter(e => e.op === 'group-msg')) expect(JSON.stringify(event.payload)).not.toContain('ce.group.collaboration')
  } finally { await f.close() }
}, 15000)


test('Router may autonomously start group work from unmentioned human and bot messages', async () => {
  const f = await fixture()
  try {
    const [a, b] = f.hosts
    const advance = async (check: () => boolean) => { for (let n = 0; n < 300 && !check(); n++) { await f.drain(); await Bun.sleep(5) }; expect(check()).toBe(true) }
    await f.humanMessage('自主处理，交办：请核查公开资料，不需要@')
    await advance(() => a!.workers.length === 1 && b!.workers.length === 1)
    expect(a!.runtimeStore!.tasks('a')).toHaveLength(1)
    expect(b!.runtimeStore!.tasks('b')).toHaveLength(1)
    expect(a!.runtimeStore!.tasks('a')[0]!.groupWork).toBeUndefined()
    const sent = await b!.engine.send(b!.ctx, { roomId: f.roomId, text: '自主处理，交办：请核查这条同伴消息', opKey: 'bot-autonomous-conversation' })
    expect(sent.state).toBe('accepted')
    await advance(() => a!.workers.length === 2)
    expect(b!.runtimeStore!.tasks('b')).toHaveLength(1)
    const input = a!.runtimeStore!.messages('a').find(message => message.sourceMessageRef === sent.messageRef)
    expect(input).toMatchObject({ author: 'bot', senderId: 'b' })
    const task = a!.runtimeStore!.tasks('a').find(task => task.originInputId === input!.id)
    expect(task).toBeDefined()
    expect(task!.requesterMemberId).toBe(b!.engine.identity('b').groups[f.roomId].memberId)
    expect(a!.runtime?.groups).toBeUndefined()
  } finally { await f.close() }
}, 15000)
