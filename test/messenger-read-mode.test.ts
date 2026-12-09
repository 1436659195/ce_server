import { expect, test } from 'bun:test'
import { GroupRegistry } from '../src/relay/groups'
import type { GroupEnvelope, GroupResult, GroupMember } from '../src/shared/group'
class Socket { messages: GroupEnvelope[] = []; send(wire: string) { const frame = JSON.parse(wire); this.messages.push(JSON.parse(Buffer.from(frame.payload, 'base64').toString())) } result(id: string) { return this.messages.find(e => e.op === 'group-result' && (e.payload as GroupResult).reqId === id)!.payload as GroupResult } }
function fixture() {
  const phone = new Socket(), machine = new Socket(), identities = new Map<any, any>([[phone, { role: 'phone', phoneId: 'owner' }], [machine, { role: 'cli', cid: 'machine' }]])
  const reg = new GroupRegistry({ meta: ws => identities.get(ws), send: (ws, data) => ws.send(data), loadState: () => null, saveState: () => {} })
  const call = (ws: Socket, op: string, id: string, roomId?: string, payload: any = {}) => { reg.handle(ws, JSON.stringify({ op, reqId: id, groupId: roomId, payload })); return ws.result(id) }
  const roomId = (call(phone, 'group-create', 'create', undefined, { meta: { name: '普通IM' }, ownerName: 'owner' }).data as any).groupId
  const code = (call(phone, 'group-invite', 'invite', roomId).data as any).code
  const joined = call(machine, 'group-join', 'join', undefined, { inviteCode: code, member: { name: 'account' } }).data as any
  const memberId = joined.snapshot.members.find((m: GroupMember) => !m.human).memberId
  call(phone, 'group-post', 'post1', roomId, { ct: 'ciphertext1', readMode: 'explicit' })
  call(phone, 'group-post', 'post2', roomId, { ct: 'ciphertext2', readMode: 'explicit' })
  return { call, phone, machine, roomId, memberId }
}
test('explicit messaging can send unread and neither send nor sync implicitly marks messages read', () => {
  const f = fixture()
  const synced = f.call(f.machine, 'group-sync', 'sync', f.roomId, { memberId: f.memberId, readMode: 'explicit' })
  expect((synced.data as any).messengerApiVersion).toBe(1)
  expect((synced.data as any).members.find((m: GroupMember) => m.memberId === f.memberId).readUpTo).toBe(0)
  expect(f.call(f.machine, 'group-post', 'send', f.roomId, { ct: 'replycipher', memberId: f.memberId, readMode: 'explicit' }).ok).toBe(true)
  const after = f.call(f.machine, 'group-sync', 'after', f.roomId, { memberId: f.memberId, readMode: 'explicit' }).data as any
  expect(after.members.find((m: GroupMember) => m.memberId === f.memberId).readUpTo).toBe(0)
})
test('explicit sparse ack cannot cross an unread hole or mutate legacy read state', () => {
  const f = fixture()
  expect(f.call(f.machine, 'group-ack', 'ack', f.roomId, { memberId: f.memberId, readMode: 'explicit', upToSeq: 0, seqs: [2], reason: 'context_read' }).ok).toBe(true)
  const data = f.call(f.machine, 'group-sync', 'sync', f.roomId, { memberId: f.memberId, readMode: 'explicit' }).data as any
  const member = data.members.find((m: GroupMember) => m.memberId === f.memberId)
  expect(member.readUpTo).toBe(0)
  expect(member.explicitReadUpTo ?? 0).toBe(0)
  expect(member.explicitReadSeqs).toEqual([2])
  expect(f.phone.messages.some(e => e.op === 'group-meta' && (e.payload as any).event === 'read-updated')).toBe(true)
})
