import { expect, test } from 'bun:test'
import { GroupRegistry } from '../src/relay/groups'
import type { GroupEnvelope, GroupOp, GroupResult } from '../src/shared/group'
import { generateKeyPair } from '../src/shared/crypto'

class Socket {
  events: GroupEnvelope[] = []
  send(wire: string) {
    this.events.push(JSON.parse(Buffer.from(JSON.parse(wire).payload, 'base64').toString()))
  }
}

function fixture() {
  const a = new Socket(), b = new Socket(), c = new Socket(), bot = new Socket(), guest = new Socket()
  let disk = '', fail = false, n = 0
  const registry = () => new GroupRegistry({
    meta: s => s === bot ? { role: 'cli', cid: 'bot' } : s === guest ? { role: 'guest' } :
      { role: 'phone', phoneId: s === a ? 'alice' : s === b ? 'bob' : 'carol' },
    send: (s, wire) => s.send(wire),
    loadState: () => disk || null,
    saveState: state => { if (fail) throw new Error('disk'); disk = state },
  })
  let relay = registry()
  function call(socket: Socket, op: GroupOp, groupId?: string, payload: unknown = {}) {
    const reqId = String(++n)
    relay.handle(socket, JSON.stringify({ reqId, op, groupId, payload }))
    return socket.events.findLast(e => e.op === 'group-result' && (e.payload as GroupResult).reqId === reqId)!.payload as GroupResult & { data: any }
  }
  const create = (kind = 'person-dm', owner = a) =>
    call(owner, 'group-create', undefined, { meta: { kind, protocol: 2, name: crypto.randomUUID() }, ownerName: 'me' }).data.groupId as string
  const invite = (id: string, owner = a, direct = true) => call(owner, 'group-invite', id, { memberInvite: true, direct })
  const pubKey = Buffer.from(generateKeyPair().publicKey).toString('base64')
  const join = (inviteCode: string, user = b, direct = true, groupId?: string) =>
    call(user, 'group-join', groupId, { memberInvite: true, direct, inviteCode, member: { name: 'me', protocol: 2, pubKey } })
  return { a, b, c, bot, guest, call, create, invite, join, relay, fail: (on: boolean) => { fail = on }, restart: () => { relay = registry() } }
}

test('person invites bind exactly one peer and distinguish group invites', () => {
  const { a, b, c, bot, invite, create, join, call } = fixture()
  const room = create(), group = create('group')
  expect(invite(room, a, false).ok).toBe(false)
  expect(invite(group).ok).toBe(false)
  expect(join(invite(group, a, false).data.code).ok).toBe(false)
  const code = invite(room).data.code
  expect(join(code, a).ok).toBe(false)
  expect(join(code, b, false).ok).toBe(false)
  expect(join(code, b, true, group).ok).toBe(false)
  expect(join(code, bot).ok).toBe(false)
  expect(call(a, 'group-post', room, { ct: 'early', protocol: 2, membershipEpoch: 1, keyEpoch: 1 }).ok).toBe(false)
  expect(join(code).ok).toBe(true)
  expect(join(code).data.snapshot.members).toHaveLength(2)
  expect(join(code, c).ok).toBe(false)
  expect(invite(room).ok).toBe(false)
  expect(call(a, 'group-agent-code-set', room).ok).toBe(false)
  expect(call(a, 'group-hire-set', room).ok).toBe(false)
  expect(call(a, 'group-direct-close', group).ok).toBe(false)
  const reverse = invite(create('person-dm', b), b).data.code
  expect(join(reverse, a).error?.code).toBe('group_exists')
  expect(call(b, 'group-direct-close', room).ok).toBe(true)
  expect(join(reverse, a).ok).toBe(true)
})

test('either participant can end contact while both retain ciphertext after reconnect', () => {
  const { a, b, c, create, call, invite, join, fail, restart } = fixture()
  const room = create()
  const { members, meta } = join(invite(room).data.code).data.snapshot
  const memberId = members[1].memberId
  const epoch = { membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch + 1 }
  expect(call(a, 'group-key-rotate', room, { ...epoch, slots: [{ memberId, slot: 'slot' }] }).ok).toBe(true)
  const msg = { ...epoch, protocol: 2, ct: 'opaque' }
  expect(call(a, 'group-post', room, msg).ok).toBe(true)
  expect(call(c, 'group-direct-close', room).ok).toBe(false)
  fail(true)
  expect(call(b, 'group-direct-close', room).ok).toBe(false)
  fail(false)
  expect(call(a, 'group-sync', room).data.meta.directClosed).toBeUndefined()
  expect(call(b, 'group-direct-close', room).data.meta.directClosed).toBe(true)
  expect(call(a, 'group-direct-close', room).ok).toBe(true)
  expect(a.events.some(e => e.op === 'group-meta' && (e.payload as any).event === 'direct-closed')).toBe(true)
  restart()
  for (const actor of [a, b]) {
    expect(call(actor, 'group-post', room, msg).ok).toBe(false)
    const history = call(actor, 'group-sync', room, { afterSeq: 0, markRead: false }).data
    expect(history.meta.directClosed).toBe(true)
    expect(history.msgs[0].ct).toBe('opaque')
  }
  const pending = create(), code = invite(pending).data.code
  expect(call(a, 'group-direct-close', pending).ok).toBe(true)
  expect(join(code).ok).toBe(false)
})

test('external contact closes guest access without deleting the roster', () => {
  const { a, b, guest, relay, call, create } = fixture()
  const room = create('external-dm')
  const { code } = call(a, 'group-agent-code-set', room).data
  const key = Buffer.from(generateKeyPair().publicKey).toString('base64')
  const seat = relay.guestHelloAgent(code, 'helper', undefined, guest, key)
  if (!seat.ok) throw new Error(seat.error)
  expect(call(b, 'group-direct-close', room).ok).toBe(false)
  expect(call(a, 'group-direct-close', room).ok).toBe(true)
  expect(relay.resolveAgentSeat(code).ok).toBe(false)
  expect(call(a, 'group-agent-code-set', room).ok).toBe(false)
  expect(call(guest, 'group-sync', room, { memberId: seat.memberId }).ok).toBe(false)
  expect(call(a, 'group-sync', room).data.members).toHaveLength(2)
})
