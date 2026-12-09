import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessagingHost } from '../src/cli/messaging/host'
import { MessagingLocalApi } from '../src/cli/messaging/local-api'
import { generateKeyPair } from '../src/shared/crypto'
import type { GroupEnvelope } from '../src/shared/group'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-close-')), keys = generateKeyPair(), sent: GroupEnvelope[] = [], failedLeaves = new Set<string>()
  let host!: MessagingHost, holdJoin = false, releaseJoin: (() => void) | undefined
  const options = { directory: join(directory, 'messaging'), cid: 'host', ...keys, environment: {}, initialSyncDelayMs: 600_000, requestTimeoutMs: 100,
    sendEnvelope(envelope: GroupEnvelope) {
      sent.push(envelope)
      const respond = () => {
        const refused = envelope.op === 'group-leave' && failedLeaves.has(envelope.groupId!)
        const data = envelope.op === 'group-join' ? { groupId: 'joined', snapshot: { meta: { name: 'Joined' }, members: [{ memberId: 'new-member', name: 'A', machineId: 'host' }], seq: 0, msgs: [] } } : { seq: 0, msgs: [], members: [], meta: { name: envelope.groupId } }
        host.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId, ok: !refused, data, ...(refused ? { error: { code: 'offline', message: 'leave temporarily unavailable' } } : {}) } })
      }
      if (envelope.op === 'group-join' && holdJoin) { holdJoin = false; releaseJoin = respond }
      else queueMicrotask(respond)
    },
  }
  host = new MessagingHost(options)
  host.engine.importIdentity({ account: { id: 'a', name: 'A', ownerId: 'owner', createdAt: 1 }, groups: { first: { memberId: 'a-first', groupName: 'First', active: true }, second: { memberId: 'a-second', groupName: 'Second', active: true } } })
  host.engine.createAccount({ id: 'b', name: 'B', ownerId: 'owner' })
  host.engine.store.putMessage({ ref: 'history', roomId: 'first', timestamp: 1, authorAccountId: 'owner', text: '保留的聊天历史' }, { accountIds: ['a'] })
  let api = new MessagingLocalApi(host.engine, { tokenPath: join(directory, 'api.token') })
  const admin = readFileSync(join(directory, 'api.token'), 'utf8').trim()
  const call = (op: string, body: Record<string, unknown>, token = admin) => api.handle(new Request(`http://localhost/msg/v1/${op}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  cleanup.push(() => { host.close(); rmSync(directory, { recursive: true, force: true }) })
  return { get host() { return host }, sent, failedLeaves, call, holdJoin() { holdJoin = true }, releaseJoin() { releaseJoin?.() }, restart() { host.close(); host = new MessagingHost(options); api = new MessagingLocalApi(host.engine, { tokenPath: join(directory, 'api.token') }) } }
}

test('closing an independent account leaves its rooms, revokes only its credentials and preserves history across restart', async () => {
  const f = fixture()
  const shared = await (await f.call('credential', { accountIds: ['a', 'b'], actions: ['inbox', 'watch'] })).json() as { data: { token: string } }
  const onlyA = await (await f.call('credential', { accountIds: ['a'], actions: ['inbox'] })).json() as { data: { token: string } }
  const ctx = f.host.engine.authority.resolve(shared.data.token, 'a', 'inbox')
  for (const state of ['queued', 'unknown', 'accepted'] as const) f.host.engine.store.enqueueOutbox({ id: state, accountId: 'a', roomId: 'first', opKey: state, state, createdAt: 1, message: { ref: state, roomId: 'first', timestamp: 1, authorAccountId: 'a', text: state } })
  expect((await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'stranger')).ok).toBe(false)
  expect(f.sent.filter(envelope => envelope.op === 'group-leave')).toHaveLength(0)
  expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
  expect(f.sent.filter(envelope => envelope.op === 'group-leave').map(envelope => envelope.groupId).sort()).toEqual(['first', 'second'])
  expect(f.host.engine.store.account('a')?.disabled).toBe(true)
  expect(f.host.engine.store.membership('a', 'first')?.active).toBe(false)
  expect(() => f.host.engine.authority.assert(ctx, 'inbox')).toThrow('not_authorized')
  expect((await f.call('inbox', { accountId: 'a' }, onlyA.data.token)).status).toBe(401)
  expect((await f.call('inbox', { accountId: 'b' }, shared.data.token)).status).toBe(200)
  expect(f.host.engine.store.getOutbox('queued')?.state).toBe('cancelled')
  expect(f.host.engine.store.getOutbox('unknown')?.state).toBe('unknown')
  expect(f.host.engine.store.getOutbox('accepted')?.state).toBe('accepted')
  f.restart()
  expect(f.host.engine.store.message('history')?.text).toBe('保留的聊天历史')
  expect((await f.call('inbox', { accountId: 'a' }, onlyA.data.token)).status).toBe(401)
  expect((await f.call('inbox', { accountId: 'b' }, shared.data.token)).status).toBe(200)
  expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
})

test('a partial close is explicit, blocks new writes and retries only rooms that have not left', async () => {
  const f = fixture()
  f.failedLeaves.add('second')
  const partial = await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')
  expect(partial.ok).toBe(false)
  expect(partial.error).toContain('account_close_pending')
  expect(f.host.engine.store.membership('a', 'first')?.active).toBe(false)
  expect(f.host.engine.store.membership('a', 'second')?.active).toBe(true)
  expect(f.host.engine.store.account('a')?.disabled).not.toBe(true)
  expect((await f.host.operation({ op: 'join', accountId: 'a', code: 'invite' }, 'owner')).error).toContain('account_closing')
  expect((await f.host.operation({ op: 'send', accountId: 'a', roomId: 'second', text: 'should not send', opKey: 'after-close' }, 'owner')).error).toContain('account_closing')
  expect((await f.call('credential', { accountIds: ['a'], actions: ['send'] })).status).toBe(403)
  f.restart(); f.failedLeaves.clear()
  expect(await (await f.call('accountClose', { accountId: 'a' })).json()).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
  expect(f.sent.filter(envelope => envelope.op === 'group-leave' && envelope.groupId === 'first')).toHaveLength(1)
  expect(f.sent.filter(envelope => envelope.op === 'group-leave' && envelope.groupId === 'second')).toHaveLength(2)
})

test('account close waits for an in-flight independent join and leaves the returned membership', async () => {
  const f = fixture()
  f.holdJoin()
  const joining = f.host.operation({ op: 'join', accountId: 'a', code: 'invite' }, 'owner')
  let finished = false
  const closing = f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner').then(result => { finished = true; return result })
  await Promise.resolve()
  expect(finished).toBe(false)
  f.releaseJoin()
  expect((await joining).ok).toBe(false)
  expect(await closing).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
  expect(f.sent.some(envelope => envelope.op === 'group-leave' && envelope.groupId === 'joined')).toBe(true)
  expect(f.host.engine.store.membership('a', 'joined')?.active).toBe(false)
})
