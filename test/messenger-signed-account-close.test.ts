import { expect, test } from 'bun:test'
import nacl from 'tweetnacl'
import WebSocket from 'ws'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessagingHost } from '../src/cli/messaging/host'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { generateKeyPair } from '../src/shared/crypto'
import { decodeFrame, FrameType } from '../src/shared/frame'
import { issueDeviceAuthorization, signMessagingRequest, type DeviceAuthorization } from '../src/shared/messaging-event'
import type { GroupEnvelope, GroupOp, GroupResult } from '../src/shared/group'
import type { ControlCommit } from '../src/relay/messaging/control'

const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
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
  send(envelope: GroupEnvelope) { this.socket.send(JSON.stringify({ type: FrameType.GroupFrame, payload: b64(new TextEncoder().encode(JSON.stringify(envelope))) })) }
  request(op: GroupOp, groupId: string | undefined, payload: unknown): Promise<GroupResult> {
    const reqId = `close_${++this.sequence}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(reqId); reject(new Error(`timeout:${op}`)) }, 2000)
      this.pending.set(reqId, result => { clearTimeout(timer); this.pending.delete(reqId); resolve(result) })
      this.send({ op, groupId, reqId, payload })
    })
  }
  close() { this.socket.terminate() }
}
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'signed-account-close-'))
  const hub = new Hub(join(directory, 'relay.json'), 100, null, join(directory, 'groups.json')), relay = createRelayServer(hub)
  await new Promise<void>(resolve => relay.server.listen(0, '127.0.0.1', resolve))
  const url = `ws://127.0.0.1:${(relay.server.address() as { port: number }).port}`
  const cli = new Peer(`${url}/?cid=host`), registration = await cli.registered
  const phone = new Peer(`${url}/${registration.sid}?token=${registration.token}&phoneId=owner`)
  await phone.registered
  const keys = generateKeyPair(), owner = nacl.sign.keyPair()
  const leaveAttempts: Array<{ opId: string; expectedVersion: number }> = []
  const hostOptions = { directory: join(directory, 'messaging'), cid: 'host', ...keys, environment: {}, initialSyncDelayMs: 600_000, requestTimeoutMs: 1000, sendEnvelope: (envelope: GroupEnvelope) => {
    if (envelope.op === 'group-control-leave') { const payload = envelope.payload as { opId: string; expectedVersion: number }; leaveAttempts.push({ opId: payload.opId, expectedVersion: payload.expectedVersion }) }
    cli.send(envelope)
  } }
  let host = new MessagingHost(hostOptions)
  cli.receive = envelope => host.onEnvelope(envelope)
  const created = await phone.request('group-create', undefined, { meta: { name: 'Signed close' }, ownerName: 'Owner' })
  const roomId = (created.data as { groupId: string }).groupId
  const certificates = new Map<string, DeviceAuthorization>()
  expect((await phone.request('group-owner-pin', undefined, { signingPublicKey: b64(owner.publicKey) })).ok).toBe(true)
  for (const accountId of ['a', 'b']) {
    expect((await host.operation({ op: 'accountCreate', accountId, name: accountId.toUpperCase() }, 'owner')).ok).toBe(true)
    const invite = await phone.request('group-invite', roomId, { groupId: roomId })
    expect((await host.operation({ op: 'join', accountId, code: (invite.data as { code: string }).code }, 'owner')).ok).toBe(true)
    const device = host.engine.deviceKeys(accountId, roomId)
    const certificate = issueDeviceAuthorization({ version: 1, ownerId: 'owner', accountId: device.memberId!, deviceId: device.deviceId, signingPublicKey: device.signingPublicKey, encryptionPublicKey: device.encryptionPublicKey, serial: device.serial, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 }, owner.secretKey)
    const authorized = host.engine.deviceAuthorize({ accountId, roomId, certificate, ownerSigningPublicKey: b64(owner.publicKey) }, 'owner')
    certificates.set(accountId, certificate)
    expect((await phone.request('group-key-package-put', undefined, { keyPackage: authorized.keyPackage })).ok).toBe(true)
  }
  host.engine.setKey(roomId, new Uint8Array(32).fill(7), 1)
  const initial = hub.groups!.controlRoomState(roomId)!
  expect((await phone.request('group-control-bootstrap', roomId, { state: initial, opId: 'bootstrap-close' })).ok).toBe(true)
  for (const accountId of ['a', 'b']) {
    const token = host.engine.authority.issue({ accountIds: [accountId], actions: ['read'] })
    try { await host.engine.sync(host.engine.authority.resolve(token, accountId, 'read'), roomId) }
    finally { host.engine.authority.revoke(token) }
  }
  return { get host() { return host }, phone, cli, roomId, initial, leaveAttempts,
    restart() { host.close(); host = new MessagingHost(hostOptions); cli.receive = envelope => host.onEnvelope(envelope) },
    sign(accountId: string, payload: Record<string, unknown>) { return signMessagingRequest('group-control-leave', roomId, payload, certificates.get(accountId)!, Buffer.from(host.engine.store.setting<{ signingSecretKey: string }>(`device-keys:${accountId}`)!.signingSecretKey, 'base64')) },
    signUnjoined(payload: Record<string, unknown>) {
      const original = certificates.get('a')!, { signature: _signature, ...unsigned } = original
      const certificate = issueDeviceAuthorization({ ...unsigned, accountId: 'never-a-member' }, owner.secretKey)
      return signMessagingRequest('group-control-leave', roomId, payload, certificate, Buffer.from(host.engine.store.setting<{ signingSecretKey: string }>('device-keys:a')!.signingSecretKey, 'base64'))
    },
    certificate(accountId: string) { return certificates.get(accountId)! },
    async close() { host.close(); cli.close(); phone.close(); await relay.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}

test('a signed self-leave is device-authorized, versioned, idempotent and cannot change other members or room metadata', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId, other = f.host.engine.identity('b').groups[f.roomId].memberId
    const input = { accountId: member, expectedVersion: 1, opId: 'self-leave' }
    expect((await f.cli.request('group-control-leave' as GroupOp, f.roomId, input)).ok).toBe(false)
    expect((await f.cli.request('group-control-leave' as GroupOp, f.roomId, f.sign('a', { ...input, accountId: other }))).ok).toBe(false)
    expect((await f.cli.request('group-control-leave' as GroupOp, f.roomId, f.sign('a', { ...input, next: { ownerId: 'attacker', members: [] } }))).ok).toBe(false)
    const forged = f.sign('a', input); forged.requestAuth.signature = 'forged'
    expect((await f.cli.request('group-control-leave' as GroupOp, f.roomId, forged)).ok).toBe(false)
    expect((await f.cli.request('group-control-leave', f.roomId, f.signUnjoined({ ...input, accountId: 'never-a-member' }))).ok).toBe(false)
    const update = { ...f.initial, version: 2, topic: 'owner metadata' }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 1, opId: 'owner-update', next: update })).ok).toBe(true)
    const stale = await f.cli.request('group-control-leave' as GroupOp, f.roomId, f.sign('a', input))
    expect(stale).toMatchObject({ ok: false, error: { code: 'control_version_conflict' } })
    const signed = f.sign('a', { ...input, expectedVersion: 2 })
    const first = await f.cli.request('group-control-leave' as GroupOp, f.roomId, signed)
    expect(first.ok).toBe(true)
    const state = (first.data as ControlCommit).state
    expect(state).toMatchObject({ ownerId: 'owner', version: 3, membershipEpoch: 2, keyEpoch: 1, keyRotationRequired: true, topic: 'owner metadata' })
    expect(state.members).toEqual(update.members.filter(id => id !== member))
    expect(state.members).toContain(other)
    const replay = await f.cli.request('group-control-leave' as GroupOp, f.roomId, signed)
    expect(replay.ok).toBe(true)
    expect((replay.data as ControlCommit).state).toEqual(state)
    const rotated = { ...state, version: 4, keyEpoch: 2, keyRotationRequired: false }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 3, opId: 'owner-rotation', next: rotated })).ok).toBe(true)
  } finally { await f.close() }
}, 10_000)

test('signed account closure retries a lost commit response without restoring membership or incrementing epochs twice', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    let dropped = false
    f.cli.receive = envelope => {
      const result = envelope.payload as GroupResult
      const state = (result?.data as ControlCommit | undefined)?.state
      if (!dropped && envelope.op === 'group-result' && result.ok && state && !state.members.includes(member)) { dropped = true; return }
      f.host.onEnvelope(envelope)
    }
    const first = await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')
    expect(first.ok).toBe(false)
    expect(first.error).toContain('account_close_pending')
    expect(dropped).toBe(true)
    expect(f.host.engine.store.setting<boolean>(`account-closing:a`)).toBe(true)
    const token = f.host.engine.authority.issue({ accountIds: ['b'], actions: ['read'] })
    try { await f.host.engine.sync(f.host.engine.authority.resolve(token, 'b', 'read'), f.roomId) }
    finally { f.host.engine.authority.revoke(token) }
    expect(f.host.engine.store.setting<ControlCommit>(`signed-room:${f.roomId}`)?.state.members).not.toContain(member)
    f.restart()
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    const state = ((await f.phone.request('group-control-get', f.roomId, {})).data as ControlCommit).state
    expect(state).toMatchObject({ version: 2, membershipEpoch: 2, keyEpoch: 1, keyRotationRequired: true })
  } finally { await f.close() }
}, 10_000)

test('signed account closure refreshes a stale control version and rejects a revoked device', async () => {
  const f = await fixture()
  try {
    const updated = { ...f.initial, version: 2, topic: 'changed after client sync' }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 1, opId: 'update-before-close', next: updated })).ok).toBe(true)
    expect((await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).ok).toBe(true)
    const member = f.host.engine.identity('b').groups[f.roomId].memberId
    expect((await f.phone.request('group-device-revoke', undefined, { serial: f.certificate('b').serial })).ok).toBe(true)
    const denied = await f.cli.request('group-control-leave', f.roomId, f.sign('b', { accountId: member, expectedVersion: 3, opId: 'revoked-leave' }))
    expect(denied).toMatchObject({ ok: false, error: { code: 'invalid_self_leave_signature' } })
    const state = ((await f.phone.request('group-control-get', f.roomId, {})).data as ControlCommit).state
    expect(state.members).toContain(member)
    expect(state).toMatchObject({ version: 3, topic: 'changed after client sync' })
  } finally { await f.close() }
}, 10_000)

test('closing a signed account uses self-leave and preserves remaining accounts and owner rotation authority', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    const control = await f.phone.request('group-control-get', f.roomId, {})
    expect(control.ok).toBe(true)
    const state = (control.data as ControlCommit).state
    expect(state.members).not.toContain(member)
    expect(state.keyRotationRequired).toBe(true)
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    expect(f.host.engine.store.account('a')?.disabled).toBe(true)
    expect(f.host.engine.identity('b').account.disabled).not.toBe(true)
    const recovered = await f.cli.request('group-membership-resolve', undefined, { accountId: 'a', ownerId: 'owner' })
    expect(recovered).toMatchObject({ ok: true, data: { rooms: [] } })
    const remaining = await f.cli.request('group-membership-resolve', undefined, { accountId: 'b', ownerId: 'owner' })
    expect(remaining.ok).toBe(true)
    expect((remaining.data as { rooms: Array<{ signedOnly?: boolean }> }).rooms).toMatchObject([{ signedOnly: true }])
    expect(JSON.stringify(remaining.data)).not.toContain('msgs')
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: state.version, opId: 'rotate-after-close', next: { ...state, version: state.version + 1, keyEpoch: state.keyEpoch + 1, keyRotationRequired: false } })).ok).toBe(true)
  } finally { await f.close() }
}, 10_000)

test('closing a member already removed by the owner confirms remote absence after another account updates shared control', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    const removed = { ...f.initial, version: 2, membershipEpoch: 2, members: f.initial.members.filter(id => id !== member), keyRotationRequired: true }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 1, opId: 'owner-removes-a', next: removed })).ok).toBe(true)
    const token = f.host.engine.authority.issue({ accountIds: ['b'], actions: ['read'] })
    try { await f.host.engine.sync(f.host.engine.authority.resolve(token, 'b', 'read'), f.roomId) }
    finally { f.host.engine.authority.revoke(token) }
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(true)
    expect(f.host.engine.store.setting<ControlCommit>(`signed-room:${f.roomId}`)?.state.members).not.toContain(member)
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    expect(f.host.engine.store.membership('a', f.roomId)?.active).toBe(false)
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
    const state = ((await f.phone.request('group-control-get', f.roomId, {})).data as ControlCommit).state
    expect(state.version).toBe(2)
    expect(state.members).toContain(f.host.engine.identity('b').groups[f.roomId].memberId)
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 2, opId: 'rotate-after-owner-removal', next: { ...state, version: 3, keyEpoch: 2, keyRotationRequired: false } })).ok).toBe(true)
  } finally { await f.close() }
}, 10_000)

test('a stale shared absence cannot close an account that the owner has remotely added back', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    const removed = { ...f.initial, version: 2, membershipEpoch: 2, members: f.initial.members.filter(id => id !== member), keyRotationRequired: true }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 1, opId: 'remove-before-readd', next: removed })).ok).toBe(true)
    const token = f.host.engine.authority.issue({ accountIds: ['b'], actions: ['read'] })
    try { await f.host.engine.sync(f.host.engine.authority.resolve(token, 'b', 'read'), f.roomId) }
    finally { f.host.engine.authority.revoke(token) }
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 2, opId: 'readd-before-close', next: { ...f.initial, version: 3, membershipEpoch: 3, keyRotationRequired: true } })).ok).toBe(true)
    expect(f.host.engine.store.setting<ControlCommit>(`signed-room:${f.roomId}`)?.state.members).not.toContain(member)
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    const state = ((await f.phone.request('group-control-get', f.roomId, {})).data as ControlCommit).state
    expect(state.members).not.toContain(member)
    expect(state).toMatchObject({ version: 4, membershipEpoch: 4, keyRotationRequired: true })
    expect(f.host.engine.store.account('b')?.disabled).not.toBe(true)
  } finally { await f.close() }
}, 10_000)

test('a lost successful leave followed by an owner re-add creates a new durable operation only after a confirmed version conflict', async () => {
  const f = await fixture()
  try {
    const member = f.host.engine.identity('a').groups[f.roomId].memberId
    let dropped = false
    f.cli.receive = envelope => {
      const result = envelope.payload as GroupResult, state = (result?.data as ControlCommit | undefined)?.state
      if (!dropped && envelope.op === 'group-result' && result.ok && state && !state.members.includes(member)) { dropped = true; return }
      f.host.onEnvelope(envelope)
    }
    expect((await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).error).toContain('account_close_pending')
    expect((await f.phone.request('group-control-commit', f.roomId, { expectedVersion: 2, opId: 'owner-readds-after-lost-leave', next: { ...f.initial, version: 3, membershipEpoch: 3, keyRotationRequired: true } })).ok).toBe(true)
    f.restart()
    expect(await f.host.operation({ op: 'accountClose', accountId: 'a' }, 'owner')).toEqual({ ok: true, data: { accountId: 'a', closed: true } })
    expect(f.leaveAttempts.map(attempt => attempt.expectedVersion)).toEqual([1, 1, 3])
    expect(f.leaveAttempts[1].opId).toBe(f.leaveAttempts[0].opId)
    expect(f.leaveAttempts[2].opId).not.toBe(f.leaveAttempts[0].opId)
    const state = ((await f.phone.request('group-control-get', f.roomId, {})).data as ControlCommit).state
    expect(state).toMatchObject({ version: 4, membershipEpoch: 4, keyRotationRequired: true })
    expect(state.members).not.toContain(member)
  } finally { await f.close() }
}, 10_000)
