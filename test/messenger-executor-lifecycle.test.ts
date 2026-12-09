import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { generateKeyPair } from '../src/shared/crypto'
import { MessagingLocalApi } from '../src/cli/messaging/local-api'
import { botPermissionPreset } from '../src/cli/bot-permissions'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'executor-lifecycle-')), keys = generateKeyPair()
  const statePath = join(root, 'chat.json')
  writeFileSync(statePath, JSON.stringify({ v: 1, agents: { Assistant: { joinedAt: 1, cwd: root, groups: { room: { memberId: 'assistant-member', groupName: 'Room', lastReadSeq: 0 } }, bot: { id: 'assistant', policy: { ownerPhoneId: 'owner', revision: 1, permissions: botPermissionPreset('readonly') } } } }, keys: {}, hires: {} }))
  const options = { cid: 'host', privKey: keys.privateKey, pubKey: keys.publicKey, statePath, sendEnvelope() {} }
  let chat = new ChatHub(options), api = new MessagingLocalApi(chat.messenger, { tokenPath: join(root, 'api.token') })
  const admin = readFileSync(join(root, 'api.token'), 'utf8').trim()
  const call = (op: string, body: Record<string, unknown> = {}, token = admin) => api.handle(new Request(`http://localhost/msg/v1/${op}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  cleanup.push(async () => { await chat.close(); rmSync(root, { recursive: true, force: true }) })
  return { get chat() { return chat }, call, async restart() { await chat.close(); chat = new ChatHub(options); api = new MessagingLocalApi(chat.messenger, { tokenPath: join(root, 'api.token') }) } }
}

test('digital-person profile saves and restart cannot reactivate a communication account', async () => {
  const f = fixture(), account = f.chat.messenger.store.account('assistant')!
  f.chat.messenger.store.upsertAccount({ ...account, disabled: true })
  expect(await f.chat.localOp({ op: 'notes', agent: 'Assistant', text: 'profile update' })).toMatchObject({ ok: true })
  expect(f.chat.messenger.store.account('assistant')?.disabled).toBe(true)
  await f.restart()
  expect(f.chat.messenger.store.account('assistant')?.disabled).toBe(true)
})

test('digital-person profile saves and restart cannot rejoin a departed communication membership', async () => {
  const f = fixture(), engine = f.chat.messenger
  const identity = engine.identity('assistant')
  engine.importIdentity({ ...identity, groups: { room: { ...identity.groups.room, active: false } } })
  expect(await f.chat.localOp({ op: 'notes', agent: 'Assistant', text: 'profile update' })).toMatchObject({ ok: true })
  expect(engine.identity('assistant').groups.room.active).toBe(false)
  await f.restart()
  expect(f.chat.messenger.identity('assistant').groups.room.active).toBe(false)
})

test('unbinding revokes executor grants and queued sends while the human account and history survive restart', async () => {
  const f = fixture(), engine = f.chat.messenger
  engine.store.putMessage({ ref: 'room:1', roomId: 'room', seq: 1, timestamp: 1, authorAccountId: 'owner', text: 'saved chat' }, { accountIds: ['assistant'] })
  const delegated = await (await f.call('credential', { accountIds: ['assistant'], actions: ['inbox', 'watch', 'send'], executorId: 'assistant' })).json() as any
  const human = await (await f.call('credential', { accountIds: ['assistant'], actions: ['inbox'] })).json() as any
  const ctx = engine.authority.resolve(delegated.data.token, 'assistant', 'inbox')
  engine.store.enqueueOutbox({ id: 'pending', accountId: 'assistant', roomId: 'room', opKey: 'pending', permitId: 'runtime-permit', state: 'queued', message: { ref: 'pending', roomId: 'room', timestamp: 2, authorAccountId: 'assistant', text: 'must not send' }, createdAt: 2 })
  engine.grantPermit('runtime-permit', { accountId: 'assistant', roomId: 'room', inputDigest: 'digest', expiresAt: Date.now() + 10000 })
  expect(await f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'stranger')).toMatchObject({ ok: false })
  expect(await f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')).toEqual({ ok: true, data: { accountId: 'assistant', unbound: true, assistantDetached: true } })
  expect(() => engine.authority.assert(ctx, 'inbox')).toThrow('not_authorized')
  expect((await f.call('inbox', { accountId: 'assistant' }, delegated.data.token)).status).toBe(401)
  expect((await f.call('inbox', { accountId: 'assistant' }, human.data.token)).status).toBe(200)
  expect(engine.store.getOutbox('pending')?.state).toBe('cancelled')
  expect(engine.store.visibleMessage('assistant', 'room:1')?.text).toBe('saved chat')
  expect(engine.identity('assistant').groups.room.memberId).toBe('assistant-member')
  expect((await f.chat.messageOperation({ op: 'accounts' }, 'owner')).data).toMatchObject([{ id: 'assistant', assistantDetached: true }])
  expect((await f.call('credential', { accountIds: ['assistant'], actions: ['inbox'], executorId: 'assistant' })).status).toBe(403)
  await f.restart()
  expect((await f.call('inbox', { accountId: 'assistant' }, delegated.data.token)).status).toBe(401)
  expect((await f.call('inbox', { accountId: 'assistant' }, human.data.token)).status).toBe(200)
  expect(f.chat.messenger.store.visibleMessage('assistant', 'room:1')?.text).toBe('saved chat')
  expect((await f.chat.messageOperation({ op: 'accounts' }, 'owner')).data).toMatchObject([{ id: 'assistant', assistantDetached: true }])
})

test('unbinding stops a watch even when its next event was already buffered', async () => {
  const f = fixture(), engine = f.chat.messenger
  const token = engine.authority.issue({ accountIds: ['assistant'], actions: ['watch'], executorId: 'assistant' })
  const ctx = engine.authority.resolve(token, 'assistant', 'watch')
  engine.store.appendEvent('assistant', 'connection'); engine.store.appendEvent('assistant', 'connection')
  const watch = engine.watch(ctx)[Symbol.asyncIterator]()
  expect((await watch.next()).done).toBe(false)
  await f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')
  await expect(watch.next()).rejects.toThrow('not_authorized')
})

test('detach acknowledgement waits for runtime shutdown and closes legacy tool access', async () => {
  const f = fixture()
  let finish!: () => void, stopped = false
  const closing = new Promise<void>(resolve => { finish = resolve })
  ;(f.chat as any).runtime = { retireBot: async () => { await closing; stopped = true }, close: async () => {}, store: { settings: () => ({}) } }
  const operation = f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')
  await Bun.sleep(1)
  expect(stopped).toBe(false)
  await expect(f.chat.authorizeBotTool({ name: 'Assistant', groupId: 'room', memberId: 'owner-member', requesterName: 'Owner' }, 'read', 'read')).rejects.toThrow('数字员工已停止或注销')
  finish()
  expect(await operation).toMatchObject({ ok: true, data: { assistantDetached: true } })
  ;(f.chat as any).runtime = undefined
})

test('an older configure continuation cannot undo a successful executor detach', async () => {
  const f = fixture()
  ;(f.chat as any).runtime = { configure: async () => ({ settings: { mode: 'router-worker' } }), retireBot: async () => {}, close: async () => {}, store: { settings: () => ({}) } }
  const update = f.chat.botRuntimeUpdate('assistant', 'owner', 1, { mode: 'router-worker' })
  const detach = f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')
  expect(await detach).toMatchObject({ ok: true, data: { assistantDetached: true } })
  expect(await update).toMatchObject({ ok: false })
  expect(f.chat.messenger.store.setting<boolean>('executor-detached:assistant')).toBe(true)
  ;(f.chat as any).runtime = undefined
})

test('a new enable request cannot race the shutdown of an unbound executor', async () => {
  const f = fixture()
  let finish!: () => void, configured = 0
  const closing = new Promise<void>(resolve => { finish = resolve })
  ;(f.chat as any).runtime = { configure: async () => { configured++; return { settings: {} } }, retireBot: async () => closing, close: async () => {}, store: { settings: () => ({}) } }
  const detach = f.chat.messageOperation({ op: 'executorUnbind', accountId: 'assistant' }, 'owner')
  const update = await f.chat.botRuntimeUpdate('assistant', 'owner', 1, { mode: 'router-worker' })
  finish()
  expect(await detach).toMatchObject({ ok: true })
  expect(update).toMatchObject({ ok: false })
  expect(configured).toBe(0)
  expect(f.chat.messenger.store.setting<boolean>('executor-detached:assistant')).toBe(true)
  ;(f.chat as any).runtime = undefined
})
