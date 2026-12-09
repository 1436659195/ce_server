import { expect, test } from 'bun:test'
import WebSocket from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { generateKeyPair } from '../src/shared/crypto'
import { decodeFrame, FrameType } from '../src/shared/frame'
import type { GroupEnvelope, GroupOp, GroupResult } from '../src/shared/group'

class Peer {
  readonly socket: WebSocket
  readonly registered: Promise<{ sid: string; token: string }>
  receive?: (envelope: GroupEnvelope) => void
  private sequence = 0
  private pending = new Map<string, (result: GroupResult) => void>()
  constructor(url: string) {
    this.socket = new WebSocket(url); this.socket.on('error', () => {})
    this.registered = new Promise(resolve => this.socket.on('message', raw => {
      const bytes = new Uint8Array(raw as Buffer), frame = JSON.parse(new TextDecoder().decode(bytes))
      if (frame.type === 'registered' || frame.type === 'joined') resolve(frame)
      if (frame.type !== FrameType.GroupFrame) return
      const envelope = JSON.parse(new TextDecoder().decode(decodeFrame(bytes).payload)) as GroupEnvelope
      if (envelope.op === 'group-result') { const result = envelope.payload as GroupResult; this.pending.get(result.reqId)?.(result) }
      this.receive?.(envelope)
    }))
  }
  send(envelope: GroupEnvelope) { this.socket.send(JSON.stringify({ type: FrameType.GroupFrame, payload: Buffer.from(JSON.stringify(envelope)).toString('base64') })) }
  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    const reqId = `join_${++this.sequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`timeout:${op}`)) }, 2000)
      this.pending.set(reqId, result => { clearTimeout(timer); this.pending.delete(reqId); resolve(result) })
      this.send({ op, groupId, reqId, payload })
    })
  }
  close() { this.socket.terminate() }
}

async function fixture(protocol = 2, roomOwner = 'owner') {
  const directory = mkdtempSync(join(tmpdir(), 'join-reconcile-'))
  const hub = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json')), relay = createRelayServer(hub)
  await new Promise<void>(resolve => relay.server.listen(0, '127.0.0.1', resolve))
  const url = `ws://127.0.0.1:${(relay.server.address() as { port: number }).port}`, cli = new Peer(`${url}/?cid=host`), registration = await cli.registered
  const ownerPhone = new Peer(`${url}/${registration.sid}?token=${registration.token}&phoneId=owner`); await ownerPhone.registered
  const phone = roomOwner === 'owner' ? ownerPhone : new Peer(`${url}/${registration.sid}?token=${registration.token}&phoneId=${roomOwner}`); await phone.registered
  const keys = generateKeyPair(), joinRequests = new Set<string>(), resolveRequests = new Set<string>()
  let loseJoin = true, loseResolve = false, skipJoin = false, host!: MessagingHost
  const options = { directory: join(directory, 'im'), cid: 'host', ...keys, environment: {}, initialSyncDelayMs: 600_000, requestTimeoutMs: 100,
    sendEnvelope(envelope: GroupEnvelope) {
      if (envelope.op === 'group-join') { joinRequests.add(envelope.reqId!); if (skipJoin) return }
      if (envelope.op === ('group-membership-resolve' as GroupOp)) resolveRequests.add(envelope.reqId!)
      cli.send(envelope)
    },
  }
  const receive = (envelope: GroupEnvelope) => {
    const result = envelope.payload as GroupResult
    if (envelope.op === 'group-result' && (loseJoin && joinRequests.has(result.reqId) || loseResolve && resolveRequests.has(result.reqId))) return
    host.onEnvelope(envelope)
  }
  host = new MessagingHost(options); cli.receive = receive
  expect((await host.operation({ op: 'accountCreate', accountId: 'a', name: 'A' }, 'owner')).ok).toBe(true)
  const created = await phone.request('group-create', undefined, { meta: { name: 'Join recovery', ...(protocol === 2 ? { protocol: 2 } : {}) }, ownerName: 'Owner' })
  const roomId = (created.data as { groupId: string }).groupId
  const invite = async (ttlMs = 60_000) => (await phone.request('group-invite', roomId, { ttlMs })).data as { code: string }
  return { get host() { return host }, cli, phone, roomId, invite,
    setLoss(joinLoss: boolean, resolveLoss = false) { loseJoin = joinLoss; loseResolve = resolveLoss }, skipJoin() { skipJoin = true },
    restart() { host.close(); host = new MessagingHost(options) },
    async close() { host.close(); cli.close(); phone.close(); if (phone !== ownerPhone) ownerPhone.close(); await relay.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('a lost accepted join remains pending through close and restart, then resolves after the invite expires', async () => {
  const f = await fixture()
  try {
    const fresh = await f.invite(80)
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: fresh.code }, 'owner')).error).toContain('relay_timeout')
    f.setLoss(true, true)
    const first = await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')
    expect(first.ok).toBe(false)
    expect(first.error).toContain('account_close_pending')
    expect(f.host.engine.store.account('a')?.disabled).not.toBe(true)
    f.restart(); f.setLoss(false)
    expect((await f.cli.request('group-join', undefined, { inviteCode: fresh.code, member: { name: 'Probe' } })).error?.code).toBe('code_expired')
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    const snapshot = await f.phone.request('group-sync', f.roomId, { markRead: false })
    expect((snapshot.data as { members: Array<{ botId?: string }> }).members.some(member => member.botId === 'a')).toBe(false)
  } finally { await f.close() }
}, 10_000)

test('membership recovery also closes an accepted legacy-room join without relying on a display name', async () => {
  const f = await fixture(1)
  try {
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: (await f.invite()).code }, 'owner')).error).toContain('relay_timeout')
    f.restart(); f.setLoss(false)
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
  } finally { await f.close() }
}, 10_000)

test('an accepted join into another owner\'s legacy room resolves the joining account\'s actual owner', async () => {
  const f = await fixture(1, 'foreign-owner')
  try {
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: (await f.invite()).code }, 'owner')).error).toContain('relay_timeout')
    f.restart(); f.setLoss(false)
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    const state = await f.phone.request('group-sync', f.roomId, { markRead: false })
    expect((state.data as { members: Array<{ machineId?: string }> }).members.some(member => member.machineId === 'host')).toBe(false)
  } finally { await f.close() }
}, 10_000)

test('reclaiming an unlabelled old legacy seat establishes stable account ownership before a lost response', async () => {
  const f = await fixture(1), currentTime = Date.now
  try {
    const initial = await f.cli.request('group-join', undefined, { inviteCode: (await f.invite()).code, member: { name: 'A', machineId: 'host' } })
    expect(initial.ok).toBe(true)
    Date.now = () => currentTime() + 16 * 60_000
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: (await f.invite()).code, reclaim: true }, 'owner')).error).toContain('relay_timeout')
    f.restart(); f.setLoss(false)
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    const state = await f.phone.request('group-sync', f.roomId, { markRead: false })
    expect((state.data as { members: Array<{ machineId?: string }> }).members.some(member => member.machineId === 'host')).toBe(false)
  } finally { Date.now = currentTime; await f.close() }
}, 10_000)

test('an undispatched join resolves authoritative absence, while an explicit rejection leaves no closing work', async () => {
  const f = await fixture()
  try {
    f.setLoss(false)
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: 'invalid' }, 'owner')).error).toContain('code_invalid')
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    expect((await f.host.operation({ op: 'accountCreate', accountId: 'b', name: 'B' }, 'owner')).ok).toBe(true)
    f.skipJoin()
    expect((await f.host.operation({ op: 'join', accountId: 'b', code: (await f.invite()).code }, 'owner')).error).toContain('relay_timeout')
    f.restart()
    expect(await f.host.operation({ op: 'accountClose', accountId: 'b' }, 'owner')).toEqual({ ok: true, data: { accountId: 'b', closed: true } })
  } finally { await f.close() }
}, 10_000)

test('membership resolution cannot query another host or assert an unbound owner and never exposes message history', async () => {
  const f = await fixture()
  try {
    expect((await f.host.operation({ op: 'join', accountId: 'a', code: (await f.invite()).code }, 'owner')).ok).toBe(false)
    const own = await f.cli.request('group-membership-resolve' as GroupOp, undefined, { accountId: 'a', ownerId: 'owner' })
    expect(own.ok).toBe(true)
    expect((own.data as { rooms: unknown[] }).rooms).toHaveLength(1)
    expect(JSON.stringify(own.data)).not.toContain('msgs')
    const foreign = await f.cli.request('group-membership-resolve' as GroupOp, undefined, { accountId: 'a', ownerId: 'someone-else' })
    expect(foreign.ok).toBe(false)
    const outsider = new Peer(f.cli.socket.url.replace('cid=host', 'cid=outsider')); await outsider.registered
    try { expect((await outsider.request('group-membership-resolve' as GroupOp, undefined, { accountId: 'a', ownerId: 'owner' })).ok).toBe(false) }
    finally { outsider.close() }
  } finally { await f.close() }
}, 10_000)
