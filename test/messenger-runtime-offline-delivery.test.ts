import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { messageReference } from '../src/cli/messaging/engine'
import { generateKeyPair, seal } from '../src/shared/crypto'
import type { GroupEnvelope, GroupMember, GroupStoredMsg } from '../src/shared/group'

const roomId = 'legacy-dm', botId = 'offline-bot', memberId = 'bot-seat'
const key = new Uint8Array(32).fill(9)
const owner: GroupMember = { memberId: 'owner-seat', name: 'Owner', human: true, phoneId: 'owner', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }
function message(seq: number, from: GroupMember = owner, mentions?: string[]): GroupStoredMsg {
  return { seq, ts: seq, from: { memberId: from.memberId, name: from.name, human: from.human, guest: from.guest },
    ct: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ kind: 'text', text: `message ${seq}`, sentAt: seq })))).toString('base64'), mentions }
}
async function until(check: () => boolean): Promise<void> {
  for (let count = 0; count < 400; count++) { if (check()) return; await Bun.sleep(5) }
  expect(check()).toBe(true)
}
async function fixture(messages: GroupStoredMsg[], options: { historySeq?: number; members?: GroupMember[]; processedSeq?: number; processedState?: 'routed' | 'failed'; processedRef?: string; preload?: boolean; incomplete?: boolean; queuedSeq?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-offline-delivery-')), statePath = join(directory, 'chat.json'), keys = generateKeyPair()
  const meta = { name: 'Private chat', createdBy: 'owner', createdAt: 1 }
  const members = [owner, { memberId, name: 'Bot', human: false, botId, ownerPhoneId: 'owner', machineId: 'machine', joinedAt: 1, lastSeenAt: 1, readUpTo: 0 }, ...options.members ?? []]
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: { [roomId]: Buffer.from(key).toString('base64') }, agents: { Bot: {
    platform: 'codex', cwd: directory, joinedAt: 1,
    bot: { id: botId, sourceSessionId: 'source', dmGroupId: roomId, policy: { permissions: botPermissionPreset('readonly'), ownerPhoneId: 'owner', revision: 1 } },
    groups: { [roomId]: { memberId, groupName: meta.name, lastReadSeq: 0, botHistorySeq: options.historySeq ?? 0, meta, botMembers: members,
      ...(options.queuedSeq ? { botQueue: [{ seq: options.queuedSeq, text: `message ${options.queuedSeq}`, fromName: owner.name, fromHuman: true, fromMemberId: owner.memberId, createdAt: options.queuedSeq, sourceMessageRef: `${roomId}:${options.queuedSeq}` }] } : {}) } },
  } }, hires: {} }))
  let chat: ChatHub
  const requests: GroupEnvelope[] = [], previousRelays = process.env.CE_MESSAGING_RELAY_URLS
  process.env.CE_MESSAGING_RELAY_URLS = ''
  try {
    chat = new ChatHub({ cid: 'machine', privKey: keys.privateKey, pubKey: keys.publicKey, statePath, rootDir: directory, syncIntervalMs: 60_000, procLister: () => [],
      sendEnvelope: envelope => { requests.push(envelope); queueMicrotask(() => {
        const payload = envelope.payload as { afterSeq?: number; limit?: number }
        const data = envelope.op === 'group-sync'
          ? { messengerApiVersion: 1, meta, members, msgs: messages.filter(msg => msg.seq > (payload.afterSeq ?? 0)).slice(0, payload.limit ?? 200), seq: messages.at(-1)?.seq ?? 0,
            ...(options.incomplete ? { historyIncomplete: true, gaps: [{ from: 10, to: 11 }] } : {}) }
          : {}
        chat.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId!, ok: true, data } })
      }) },
    })
  } finally { if (previousRelays === undefined) delete process.env.CE_MESSAGING_RELAY_URLS; else process.env.CE_MESSAGING_RELAY_URLS = previousRelays }
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  store.saveSettings({ ...store.settings(botId), mode: 'router-worker', revision: 1 })
  if (options.processedSeq) {
    const old = store.receive({ botId, groupId: roomId, seq: options.processedSeq, sourceMessageRef: options.processedRef, senderId: 'owner', memberId: owner.memberId, text: `message ${options.processedSeq}`, createdAt: options.processedSeq })
    store.markInput(old.id, options.processedState ?? 'routed')
  }
  if (options.preload) {
    for (const wire of messages) chat.messenger.store.putMessage({ ref: messageReference(roomId, wire), roomId, seq: wire.seq, timestamp: wire.ts,
      authorAccountId: 'owner', authorMemberId: wire.from.memberId, text: `message ${wire.seq}`, mentions: wire.mentions, transport: wire }, { accountIds: [botId],
      aliases: [{ sourceSystem: 'relay', accountId: botId, roomId, legacyId: `${roomId}:${wire.seq}` }] })
    chat.messenger.store.upsertRoom({ id: roomId, name: meta.name, incomplete: !!options.incomplete, gaps: options.incomplete ? [{ from: 10, to: 11 }] : [] })
  }
  // This suite verifies durable intake and host authorization; no model or network is started.
  const runtime = new BotRuntimeService({ store, rootDir: directory, tickMs: 60_000, routerQuietMs: 60_000, routerMaxWaitMs: 60_000,
    getBot: id => chat.runtimeBot(id), sendReply: reply => chat.sendRuntimeReply(reply),
    checkAccess: async () => { throw new Error('unexpected project access') }, openTools: () => { throw new Error('unexpected tool') },
    createClient: () => { throw new Error('unexpected model') }, purgeSessions: () => {},
  })
  await chat.attachBotRuntime(runtime)
  const settled = async (count: number, inputSeqs: number[]) => {
    await until(() => {
      const events = chat.messenger.store.events(botId, '0', 200).items.filter(event => event.kind === 'message')
      return chat.messenger.store.read(botId, roomId, { limit: 200 }).items.length === count
        && Number(store.messagingCursor(botId)) >= Number(events.at(-1)?.cursor ?? 0) && store.messagingPending(botId).length === 0
        && store.messages(botId, 100).length === inputSeqs.length && inputSeqs.every(seq => !!store.inboxBySeq(botId, roomId, seq))
    })
  }
  const group = () => JSON.parse(readFileSync(statePath, 'utf8')).agents.Bot.groups[roomId]
  return { chat, store, runtime, requests, group, settled, close: async () => { await runtime.close(); await chat.close(); store.close(); rmSync(directory, { recursive: true, force: true }) } }
}

test('public bootSync hands a newly recovered legacy message to Runtime after advancing the canonical IM cursor', async () => {
  const f = await fixture([message(1)])
  try {
    f.chat.bootSync()
    await f.settled(1, [1])
    expect(f.chat.messenger.identity(botId).groups[roomId]?.syncSeq).toBe(1)
    expect(f.chat.messenger.store.visibleMessage(botId, `${roomId}:1`)?.text).toBe('message 1')
    expect(f.store.inboxBySeq(botId, roomId, 1)).toMatchObject({ senderId: 'owner', text: 'message 1', state: 'pending' })
    expect(f.chat.messenger.store.readState(botId, roomId).contextReadRefs).toEqual([])
  } finally { await f.close() }
})

for (const state of ['routed', 'failed'] as const) test(`repeated bootSync and Runtime reattachment do not requeue a ${state} legacy input without a sourceMessageRef`, async () => {
  const f = await fixture([message(1), message(2)], { historySeq: 1, processedSeq: 1, processedState: state, preload: true })
  try {
    const old = f.store.inboxBySeq(botId, roomId, 1)!
    expect(old.sourceMessageRef).toBeUndefined()
    f.chat.bootSync(); f.chat.bootSync()
    await f.settled(2, [1, 2])
    expect(f.store.messages(botId).map(input => input.seq)).toEqual([1, 2])
    expect(f.store.inbox(old.id)).toEqual(old)
    expect(f.store.conversations.policy(botId, old.id)).toBeUndefined()
    const recovered = f.store.inboxBySeq(botId, roomId, 2)!
    f.store.markInput(recovered.id, 'routed')
    await f.chat.attachBotRuntime(f.runtime)
    f.chat.bootSync()
    await f.settled(2, [1, 2])
    expect(f.store.messages(botId).map(input => [input.id, input.state])).toEqual([[old.id, state], [recovered.id, 'routed']])
    await until(() => (f.group().botQueue ?? []).length === 0)
  } finally { await f.close() }
})

test('live messages still enter Runtime once and later offline scans cannot trigger them twice', async () => {
  const wire = message(1), f = await fixture([])
  try {
    f.chat.onEnvelope({ op: 'group-msg', groupId: roomId, payload: wire })
    f.chat.onEnvelope({ op: 'group-msg', groupId: roomId, payload: wire })
    await f.settled(1, [1])
    expect(f.store.messages(botId)).toHaveLength(1)
    expect(f.store.inboxBySeq(botId, roomId, 1)?.text).toBe('message 1')
  } finally { await f.close() }
})

test('offline human messages still require a current non-guest owner identity', async () => {
  const stranger: GroupMember = { ...owner, memberId: 'stranger', phoneId: 'stranger' }
  const guest: GroupMember = { ...owner, memberId: 'guest', guest: true }
  const f = await fixture([message(1, stranger), message(2, guest), message(3)], { members: [stranger, guest] })
  try {
    f.chat.bootSync()
    await f.settled(3, [3])
    expect(f.store.inboxBySeq(botId, roomId, 1)).toBeUndefined()
    expect(f.store.inboxBySeq(botId, roomId, 2)).toBeUndefined()
    expect(f.store.inboxBySeq(botId, roomId, 3)).toMatchObject({ senderId: 'owner', memberId: owner.memberId })
  } finally { await f.close() }
})

test('a durable offline backlog preserves the latest-20 plus early-mention focus and archives only the remainder', async () => {
  const messages = Array.from({ length: 60 }, (_, i) => message(i + 1, owner, [5, 12].includes(i + 1) ? ['Bot'] : undefined))
  const f = await fixture(messages, { historySeq: 60, preload: true })
  try {
    f.chat.bootSync()
    const focus = [5, 12, ...Array.from({ length: 20 }, (_, i) => i + 41)]
    await f.settled(60, focus)
    expect(f.store.messages(botId, 100).map(input => input.seq)).toEqual(focus)
    const read = f.chat.messenger.store.readState(botId, roomId)
    expect(read.archivedRefs).toHaveLength(38)
    expect(read.contextReadRefs).toEqual([])
  } finally { await f.close() }
})

test('an incomplete offline backlog stays pending without model intake or read acknowledgements', async () => {
  const messages = Array.from({ length: 25 }, (_, i) => message(i + 1))
  const f = await fixture(messages, { historySeq: 25, preload: true, incomplete: true })
  try {
    f.chat.bootSync()
    await until(() => Number(f.store.messagingCursor(botId)) >= 25)
    expect(f.store.messagingPending(botId)).toHaveLength(25)
    expect(f.store.messages(botId, 100)).toEqual([])
    expect(f.chat.messenger.store.readState(botId, roomId).readRefs).toEqual([])
  } finally { await f.close() }
})

test('durable adapter replay resumes an already persisted host queue without waiting for another bootSync', async () => {
  const f = await fixture([message(1)], { historySeq: 1, queuedSeq: 1, preload: true })
  try {
    await f.settled(1, [1])
    expect(f.store.inboxBySeq(botId, roomId, 1)).toMatchObject({ sourceMessageRef: `${roomId}:1`, text: 'message 1' })
    expect(f.store.messages(botId)).toHaveLength(1)
  } finally { await f.close() }
})

test('a different Runtime source with the same numeric sequence keeps the actual IM delivery pending', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  const f = await fixture([message(1)], { historySeq: 1, processedSeq: 1, processedRef: 'evt_other_message', preload: true })
  try {
    await until(() => warn.mock.calls.some(call => call.some(value => String(value).includes('runtime_message_reference_conflict'))))
    expect(f.store.messagingPending(botId)).toHaveLength(1)
    expect(f.store.inboxBySeq(botId, roomId, 1)?.sourceMessageRef).toBe('evt_other_message')
    expect(f.store.messages(botId)).toHaveLength(1)
    expect(f.chat.messenger.store.visibleMessage(botId, `${roomId}:1`)).toBeDefined()
  } finally { await f.close(); warn.mockRestore() }
})
