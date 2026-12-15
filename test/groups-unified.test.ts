import { describe, expect, test } from 'bun:test'
import { GroupRegistry } from '../src/relay/groups'

class Socket {
  sent: Array<{ op: string; payload?: any; groupId?: string }> = []
  send(wire: string) { this.sent.push(JSON.parse(Buffer.from(JSON.parse(wire).payload, 'base64').toString())) }
}
function fixture() {
  const owner = new Socket(), a = new Socket(), b = new Socket()
  const identities = new Map<any, any>([[owner, { role: 'phone', phoneId: 'owner' }], [a, { role: 'cli', cid: 'machine-a' }], [b, { role: 'cli', cid: 'machine-b' }]])
  let disk = '', writeFails = false
  const reg = new GroupRegistry({ meta: s => identities.get(s), send: (s, w) => s.send(w), loadState: () => null, saveState: s => { if (writeFails) throw new Error('disk unavailable'); disk = s } })
  let request = 0
  const call = (socket: Socket, op: string, payload: any, groupId?: string) => {
    const reqId = String(++request)
    reg.handle(socket, JSON.stringify({ op, payload, groupId, reqId }))
    return socket.sent.findLast(x => x.op === 'group-result' && x.payload.reqId === reqId)!.payload
  }
  const created = call(owner, 'group-create', { meta: { name: 'new-group', protocol: 2 }, ownerName: 'owner' })
  const groupId = created.data.groupId
  const invite = () => call(owner, 'group-invite', {}, groupId).data.code
  const join = (socket: Socket, name: string, botId: string, extra = {}) => call(socket, 'group-join', { inviteCode: invite(), member: { name, botId, ownerPhoneId: 'owner', protocol: 2, ...extra } })
  const sync = (socket = owner, memberId?: string) => call(socket, 'group-sync', { afterSeq: 0, memberId, markRead: false }, groupId)
  const rotate = () => {
    const snapshot = sync().data
    return call(owner, 'group-key-rotate', { membershipEpoch: snapshot.meta.membershipEpoch, keyEpoch: snapshot.meta.keyEpoch + 1, slots: snapshot.members.filter((m: any) => !m.human).map((m: any) => ({ memberId: m.memberId, slot: 'opaque-slot-' + m.memberId })) }, groupId)
  }
  const post = (socket: Socket, memberId?: string, extra = {}) => {
    const meta = sync().data.meta
    return call(socket, 'group-post', { ct: 'opaque-ciphertext', protocol: 2, membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch, readUpTo: 9999, memberId, ...extra }, groupId)
  }
  return { reg, owner, a, b, call, groupId, join, sync, rotate, post, disk: () => disk, failWrites: (value: boolean) => { writeFails = value } }
}

describe('unified encrypted group protocol', () => {
  test('explicit v2 creation initializes authoritative versions and rejects legacy/foreign-owner joins', () => {
    const f = fixture()
    expect(f.sync().data.meta).toMatchObject({ protocol: 2, membershipEpoch: 1, keyEpoch: 1, roleRevision: 0, keyRotationRequired: false })
    expect(f.join(f.a, 'legacy', 'a', { protocol: undefined }).ok).toBe(false)
    expect(f.join(f.a, 'foreign', 'a', { ownerPhoneId: 'other' }).ok).toBe(false)
    expect(f.join(f.a, 'A', 'a').ok).toBe(true)
    expect(f.join(f.b, 'imposter', 'a').ok).toBe(false)
  })
  test('membership change fences posts until owner rotates opaque slots, then stale epochs reject', () => {
    const f = fixture()
    const joined = f.join(f.a, 'A', 'a')
    const id = joined.data.snapshot.members.find((m: any) => m.botId === 'a').memberId
    expect(f.sync().data.meta.keyRotationRequired).toBe(true)
    expect(f.post(f.owner).ok).toBe(false)
    expect(f.rotate().ok).toBe(true)
    expect(f.post(f.owner, undefined, { membershipEpoch: 1, keyEpoch: 1 }).ok).toBe(false)
    expect(f.post(f.a, id).ok).toBe(true)
    expect(f.disk()).not.toContain('role secret cleartext')
  })
  test('human posts fan out to every active member regardless target mentions', () => {
    const f = fixture()
    f.join(f.a, 'A', 'a'); f.join(f.b, 'B', 'b'); f.rotate()
    const members = f.sync().data.members
    const aid = members.find((m: any) => m.botId === 'a').memberId
    f.a.sent.length = 0; f.b.sent.length = 0
    expect(f.post(f.owner, undefined, { targetMemberIds: [aid], eventKind: 'human_message' }).ok).toBe(true)
    expect(f.a.sent.some(x => x.op === 'group-msg')).toBe(true)
    expect(f.b.sent.some(x => x.op === 'group-msg')).toBe(true)
  })
  test('encrypted role updates are owner-only and compare expected role revision', () => {
    const f = fixture(); f.join(f.a, 'A', 'a'); f.rotate()
    const id = f.sync().data.members.find((m: any) => m.botId === 'a').memberId
    expect(f.call(f.a, 'group-role-set', { memberId: id, roleCt: 'opaque-role', expectedRevision: 0 }, f.groupId).ok).toBe(false)
    expect(f.call(f.owner, 'group-role-set', { memberId: id, roleCt: 'opaque-role', expectedRevision: 0 }, f.groupId).ok).toBe(true)
    expect(f.call(f.owner, 'group-role-set', { memberId: id, roleCt: 'new-role', expectedRevision: 0 }, f.groupId).ok).toBe(false)
    expect(f.sync().data.members.find((m: any) => m.memberId === id)).toMatchObject({ roleCt: 'opaque-role', roleRevision: 1 })
  })
  test('注销后离线成员同步离职标记，普通退出不标记', () => {
    const f = fixture()
    f.join(f.a, 'A', 'a'); f.rotate()
    const id = f.sync().data.members.find((m: any) => m.botId === 'a').memberId
    expect(f.call(f.a, 'group-leave', { memberId: id, retired: true }, f.groupId).ok).toBe(true)
    expect(f.sync().data.meta.retiredMembers).toEqual([id])
  })
  test('new members and rejoin cannot read prejoin or departure gaps', () => {
    const f = fixture()
    f.post(f.owner)
    f.join(f.a, 'A', 'a'); f.rotate()
    const id = f.sync().data.members.find((m: any) => m.botId === 'a').memberId
    f.post(f.owner)
    expect(f.sync(f.a, id).data.msgs.map((m: any) => m.seq)).toEqual([2])
    expect(f.call(f.a, 'group-leave', { memberId: id }, f.groupId).ok).toBe(true)
    expect(f.sync().data.meta.retiredMembers).toBeUndefined()
    f.rotate(); f.post(f.owner)
    f.join(f.a, 'A', 'a'); f.rotate(); f.post(f.owner)
    const member = f.sync().data.members.find((m: any) => m.botId === 'a')
    expect(member.memberId).toBe(id)
    expect(member.membershipWindows).toHaveLength(2)
    expect(f.sync(f.a, id).data.msgs.map((m: any) => m.seq)).toEqual([4])
  })
  test('peer metadata cannot impersonate a human or target an absent member', () => {
    const f = fixture(); f.join(f.a, 'A', 'a'); f.rotate()
    const id = f.sync().data.members.find((m: any) => m.botId === 'a').memberId
    expect(f.post(f.a, id, { eventKind: 'human_message' }).ok).toBe(false)
    expect(f.post(f.a, id, { eventKind: 'peer_request', targetMemberIds: ['missing'], cooperation: { rootId: 'r', requestId: 'q' } }).ok).toBe(false)
    expect(f.post(f.owner, undefined, { eventKind: 'peer_request', targetMemberIds: [id], cooperation: { rootId: 'r', requestId: 'q' } }).ok).toBe(false)
  })
})

test('v2 relay rejects malformed ciphertext and cooperation envelope without mutating history', () => {
  const f = fixture(); f.join(f.a, 'A', 'a'); f.join(f.b, 'B', 'b'); f.rotate()
  const members = f.sync().data.members
  const aid = members.find((m: any) => m.botId === 'a').memberId
  const bid = members.find((m: any) => m.botId === 'b').memberId
  expect(f.post(f.a, aid, { ct: { fake: true } }).ok).toBe(false)
  expect(f.post(f.a, aid, { eventKind: 'peer_request', targetMemberIds: [bid], cooperation: { rootId: 'root', requestId: 'request' } }).ok).toBe(true)
  const received = f.sync().data.msgs.at(-1)
  expect(received.from).toMatchObject({ botId: 'a', machineId: 'machine-a' })
  expect(received).toMatchObject({ eventKind: 'peer_request', targetMemberIds: [bid], cooperation: { rootId: 'root', requestId: 'request' } })
})

test('versioned key rotation is retryable and offline member sync receives only current slots', () => {
  const f = fixture(); f.join(f.a, 'A', 'a')
  const member = f.sync().data.members.find((m: any) => m.botId === 'a')
  const meta = f.sync().data.meta
  const payload = { membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch + 1, slots: [{ memberId: member.memberId, slot: 'current-opaque-slot' }] }
  f.reg.onClose(f.a)
  expect(f.call(f.owner, 'group-key-rotate', payload, f.groupId).ok).toBe(true)
  expect(f.call(f.owner, 'group-key-rotate', payload, f.groupId).ok).toBe(true)
  f.a.sent.length = 0
  f.sync(f.a, member.memberId)
  expect(f.a.sent.find(x => x.op === 'group-keyslot')?.payload).toMatchObject({ slot: 'current-opaque-slot', keyEpoch: payload.keyEpoch, membershipEpoch: meta.membershipEpoch })
})


test('v2 state mutation failure does not acknowledge or broadcast uncommitted changes', () => {
  const f = fixture(); f.join(f.a, 'A', 'a'); f.rotate()
  const member = f.sync().data.members.find((m: any) => m.botId === 'a')
  const before = f.disk()
  f.failWrites(true)
  f.a.sent.length = 0
  expect(f.call(f.owner, 'group-role-set', { memberId: member.memberId, roleCt: 'new-role', expectedRevision: 0 }, f.groupId).ok).toBe(false)
  expect(f.post(f.owner).ok).toBe(false)
  expect(f.call(f.a, 'group-leave', { memberId: member.memberId }, f.groupId).ok).toBe(false)
  expect(f.call(f.owner, 'group-dissolve', {}, f.groupId).ok).toBe(false)
  expect(f.a.sent.some(x => x.op === 'group-msg' || x.op === 'group-meta')).toBe(false)
  expect(f.disk()).toBe(before)
  f.failWrites(false)
  expect(f.sync().data.members.find((m: any) => m.botId === 'a').roleRevision).toBe(0)
  expect(f.sync().data.msgs).toHaveLength(0)
})

test('rotation rejects incomplete or duplicate slot sets without opening post fence', () => {
  const f = fixture(); f.join(f.a, 'A', 'a'); f.join(f.b, 'B', 'b')
  const state = f.sync().data
  const ids = state.members.filter((m: any) => !m.human).map((m: any) => m.memberId)
  const payload = { membershipEpoch: state.meta.membershipEpoch, keyEpoch: state.meta.keyEpoch + 1 }
  expect(f.call(f.owner, 'group-key-rotate', { ...payload, slots: [{ memberId: ids[0], slot: 'slot' }] }, f.groupId).ok).toBe(false)
  expect(f.call(f.owner, 'group-key-rotate', { ...payload, slots: [{ memberId: ids[0], slot: 'slot' }, { memberId: ids[0], slot: 'slot' }] }, f.groupId).ok).toBe(false)
  expect(f.sync().data.meta.keyRotationRequired).toBe(true)
  expect(f.post(f.owner).ok).toBe(false)
  expect(f.rotate().ok).toBe(true)
})

test('rotation atomically re-encrypts existing roles with revision checks', () => {
  const f = fixture(); f.join(f.a, 'A', 'a'); f.rotate()
  const member = f.sync().data.members.find((m: any) => !m.human)
  expect(f.call(f.owner, 'group-role-set', { memberId: member.memberId, roleCt: 'old-key-role', expectedRevision: 0 }, f.groupId).ok).toBe(true)
  const meta = f.sync().data.meta
  const rotation = { membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch + 1, slots: [{ memberId: member.memberId, slot: 'new-slot' }] }
  expect(f.call(f.owner, 'group-key-rotate', rotation, f.groupId).ok).toBe(false)
  expect(f.sync().data.meta.keyEpoch).toBe(meta.keyEpoch)
  expect(f.call(f.owner, 'group-key-rotate', { ...rotation, roleSlots: [{ memberId: member.memberId, roleCt: 'new-key-role', expectedRevision: 0 }] }, f.groupId).ok).toBe(false)
  expect(f.call(f.owner, 'group-key-rotate', { ...rotation, roleSlots: [{ memberId: member.memberId, roleCt: 'new-key-role', expectedRevision: 1 }] }, f.groupId).ok).toBe(true)
  expect(f.sync().data.members.find((m: any) => m.memberId === member.memberId)).toMatchObject({ roleCt: 'new-key-role', roleRevision: 2 })
})

test('rejoin resets old-key role ciphertext while preserving role revision', () => {
  const f = fixture(); f.join(f.a, 'A', 'a'); f.rotate()
  const id = f.sync().data.members.find((m: any) => m.botId === 'a').memberId
  f.call(f.owner, 'group-role-set', { memberId: id, roleCt: 'old-key-role', expectedRevision: 0 }, f.groupId)
  f.call(f.a, 'group-leave', { memberId: id }, f.groupId)
  f.join(f.a, 'A', 'a')
  const member = f.sync().data.members.find((m: any) => m.botId === 'a')
  expect(member.roleCt).toBeUndefined()
  expect(member.roleRevision).toBe(1)
  expect(f.rotate().ok).toBe(true)
})

test('v2 rejects a sixteenth Bot before changing membership or rotating keys', () => {
  const f = fixture()
  for (let i = 0; i < 15; i++) expect(f.join(f.a, `Bot${i}`, `bot-${i}`).ok).toBe(true)
  const before = f.sync().data.meta.membershipEpoch
  const sixteenth = f.join(f.a, 'Bot15', 'bot-15')
  expect(sixteenth.ok).toBe(false)
  expect(sixteenth.error.message).toContain('15')
  expect(f.sync().data.meta.membershipEpoch).toBe(before)
  expect(f.sync().data.members.filter((m: any) => !m.human)).toHaveLength(15)
})
