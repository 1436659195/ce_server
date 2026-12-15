import { expect, test } from 'bun:test'
import nacl from 'tweetnacl'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import { extractGroupTextMentions } from '../src/cli/bot-runtime/group-rhythm'

export const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
export const seal = (key: Uint8Array, value: unknown) => {
  const n = nacl.randomBytes(24)
  return b64(new Uint8Array([...n, ...nacl.secretbox(new TextEncoder().encode(JSON.stringify(value)), n, key)]))
}
export async function externalFixture(direct = false) {
  const dir = mkdtempSync(join(import.meta.dir, '../.tmp-external-'))
  const hub = new Hub(join(dir, 'state.json'), 100, null, join(dir, 'groups.json'))
  const relay = createRelayServer(hub, { guestClientPath: join(import.meta.dir, '../scripts/ce-guest-client.mjs'), hireNaclPath: join(import.meta.dir, '../node_modules/tweetnacl/nacl-fast.min.js'), guestSkillPath: join(import.meta.dir, '../scripts/guest-skill.md') })
  await new Promise<void>(r => relay.server.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${(relay.server.address() as { port: number }).port}`
  const replies: any[] = []
  const phone = { send: (wire: string) => { const f = JSON.parse(wire); if (f.type === 9) replies.push(JSON.parse(Buffer.from(f.payload, 'base64').toString())) } }
  const { sid, token } = hub.register('machine', { send() {} })
  hub.joinPhone(sid, token, phone, 'owner')
  let seq = 0
  const request = async (op: string, payload: any, groupId?: string) => {
    const reqId = `req${++seq}`
    hub.groups!.handle(phone, JSON.stringify({ op, payload, groupId, reqId }))
    for (let i = 0; i < 100; i++) {
      const r = replies.find(e => e.op === 'group-result' && e.payload.reqId === reqId)
      if (r) return r.payload
      await Bun.sleep(2)
    }
    throw new Error('request timed out: ' + op)
  }
  const { data: { groupId } } = await request('group-create', { meta: { name: '集成群', protocol: 2, ...(direct ? { kind: 'external-dm' } : {}) }, ownerName: '主人' })
  const issue = async () => (await request('group-agent-code-set', {}, groupId)).data.code
  const api = async (kind: string, body: any) => (await fetch(`${origin}/guest/api/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Promise<any>
  const snapshot = async () => (await request('group-sync', { afterSeq: 0, markRead: false }, groupId)).data
  let key = nacl.randomBytes(32)
  const rotate = async (exclude?: string) => {
    const data = await snapshot(), nextKey = nacl.randomBytes(32)
    const slots = data.members.filter((m: any) => !m.human && m.memberId !== exclude).map((m: any) => {
      const eph = nacl.box.keyPair(), nonce = nacl.randomBytes(24)
      const encrypted = nacl.secretbox(nextKey, nonce, nacl.box.before(new Uint8Array(Buffer.from(m.pubKey, 'base64')), eph.secretKey))
      return { memberId: m.memberId, slot: b64(new Uint8Array([...eph.publicKey, ...nonce, ...encrypted])) }
    })
    const result = await request(exclude ? 'group-kick' : 'group-key-rotate', { membershipEpoch: data.meta.membershipEpoch, memberId: exclude, keyEpoch: data.meta.keyEpoch + 1, slots }, groupId)
    expect(result.ok).toBe(true); key = nextKey
    return result
  }
  const post = async (value: any, mentions?: string[]) => {
    const { meta } = await snapshot()
    const r = await request('group-post', { protocol: 2, membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch, ct: seal(key, value), readUpTo: 9999, mentions }, groupId)
    expect(r.ok).toBe(true); return r
  }
  return { dir, hub, relay, origin, replies, request, groupId, issue, api, snapshot, rotate, post, key: () => key, close: async () => { await relay.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('外部私聊只接受同一助手重连', async () => {
  const f = await externalFixture(true)
  try {
    const pair = { code: await f.issue(), name: '外部', pubKey: b64(nacl.box.keyPair().publicKey) }
    const joined = await f.api('pair', pair)
    expect(joined).toMatchObject({ok:true, meta:{kind:'external-dm'}})
    expect((await f.api('pair', pair)).memberId).toBe(joined.memberId)
    expect((await f.api('pair', {...pair, pubKey:b64(nacl.box.keyPair().publicKey)})).ok).toBe(false)
    for (const op of ['group-invite','group-agent-code-set']) expect((await f.request(op, {}, f.groupId)).ok).toBe(false)
    await f.rotate()
    await f.post({kind:'text',text:'私聊'})
    expect((await f.api('sync',{code:pair.code, memberId:joined.memberId})).data.msgs).toHaveLength(1)
  } finally { await f.close() }
})

test('v2 HTTP pair fences history, keyslot rotation wakes inbox, atomic kick revokes immediately', async () => {
  const f = await externalFixture()
  try {
    await f.post({ kind: 'text', text: '入群前秘密' })
    const code = await f.issue(), kp = nacl.box.keyPair()
    expect(await f.api('pair', { code, name: '外部' })).toMatchObject({ ok: false })
    const pair = await f.api('pair', { code, name: '外部', pubKey: b64(kp.publicKey) })
    expect(pair).toMatchObject({ ok: true, meta: { protocol: 2, membershipEpoch: 2, keyRotationRequired: true } })
    const credential = { code, memberId: pair.memberId }
    expect((await f.api('sync', credential)).data.msgs).toEqual([])
    expect((await f.snapshot()).members.find((m: any) => m.memberId === pair.memberId)).toMatchObject({ human: false, guest: true, historyFromSeq: 2 })
    expect(f.replies.some(e => e.payload?.event === 'member-joined' && e.payload.meta?.membershipEpoch === 2)).toBe(true)
    const pending = f.api('inbox', { ...credential, afterSeq: 1, waitSec: 25, keyEpoch: 1 })
    await Bun.sleep(30); await f.rotate()
    const inbox = await Promise.race([pending, Bun.sleep(1500).then(() => { throw Error('轮钥未唤醒') })])
    expect(inbox.data.idle).toBe(false)
    const raw = Buffer.from(inbox.data.keySlot, 'base64')
    const key = nacl.secretbox.open(raw.subarray(56), raw.subarray(32, 56), nacl.box.before(raw.subarray(0, 32), kp.secretKey))!
    expect(b64(key)).toBe(b64(f.key()))
    expect(await f.api('post', { ...credential, protocol: 2, membershipEpoch: 2, keyEpoch: 2, ct: seal(key, { kind: 'text', text: '你好' }), readUpTo: 999 })).toMatchObject({ ok: true })
    expect(await f.api('post', { ...credential, protocol: 2, membershipEpoch: 1, keyEpoch: 1, ct: 'old' })).toMatchObject({ ok: false, error: { code: 'version_conflict' } })
    const waiting = f.api('inbox', { ...credential, afterSeq: 2, waitSec: 25, keyEpoch: 2 })
    await Bun.sleep(30); await f.rotate(pair.memberId)
    expect(await waiting).toMatchObject({ ok: false, error: { code: 'not_member' } })
    for (const kind of ['sync', 'post', 'pair']) expect((await f.api(kind, { ...credential, name: '外部', pubKey: b64(kp.publicKey) })).ok).toBe(false)
    await f.post({ kind: 'text', text: '踢出后的秘密' })
    const last = Buffer.from((await f.snapshot()).msgs.at(-1).ct, 'base64')
    expect(nacl.secretbox.open(last.subarray(24), last.subarray(0, 24), key)).toBeNull()
  } finally { await f.close() }
})

test('reconnect preserves identity, changed public key fences posts; revoke archives; signed rooms reject', async () => {
  const f = await externalFixture()
  try {
    const code = await f.issue(), kp = nacl.box.keyPair()
    const pair = await f.api('pair', { code, name: '外部', pubKey: b64(kp.publicKey) })
    await f.rotate()
    const again = await f.api('pair', { code, name: '外部', pubKey: b64(kp.publicKey) })
    expect(again.memberId).toBe(pair.memberId); expect(again.meta.keyRotationRequired).toBe(false)
    const changed = await f.api('pair', { code, name: '外部', pubKey: b64(nacl.box.keyPair().publicKey) })
    expect(changed.meta).toMatchObject({ membershipEpoch: 3, keyRotationRequired: true })
    await f.request('group-agent-code-revoke', { code }, f.groupId)
    expect((await f.snapshot()).meta).toMatchObject({ membershipEpoch: 4, keyRotationRequired: true })
    const stored = (f.hub.groups as any).groups.get(f.groupId)
    expect(stored.archivedMembers.get(pair.memberId).membershipWindows.at(-1).toSeq).toBe(0)
    stored.signedMode = true
    expect(await f.request('group-agent-code-set', {}, f.groupId)).toMatchObject({ ok: false, error: { code: 'upgrade_required' } })
  } finally { await f.close() }
})

test('external mentions resolve memberId while human guests remain isolated', () => {
  const members = [{ memberId: 'external', name: '外部', guest: true, human: false }, { memberId: 'hire', name: '雇主', guest: true, human: true }]
  expect(extractGroupTextMentions('@外部 @雇主', members).memberIds).toEqual(['external'])
})

test('code limits, strict public keys, guest management denial and failed persistence preserve boundaries', async () => {
  const f = await externalFixture()
  try {
    const code = await f.issue()
    const registry: any = f.hub.groups!, disk = registry.ctx.saveState
    registry.ctx.saveState = () => { throw Error('disk unavailable') }
    expect((await f.api('pair', { code, name: 'external', pubKey: b64(nacl.box.keyPair().publicKey) })).ok).toBe(false)
    expect((await f.snapshot()).members).toHaveLength(1)
    registry.ctx.saveState = disk
    const paired = await f.api('pair', { code, name: 'external', pubKey: b64(nacl.box.keyPair().publicKey) })
    expect(paired.ok).toBe(true)
    expect(await registry.callAsGuest({ op: 'group-agent-code-set', groupId: f.groupId, reqId: 'forbidden', payload: { memberId: paired.memberId } })).toMatchObject({ ok: false })
    for (let i = 1; i < 20; i++) await f.issue()
    expect(await f.request('group-agent-code-set', {}, f.groupId)).toMatchObject({ ok: false, error: { code: 'too_large' } })
    for (const pubKey of ['', b64(new Uint8Array(31)), 'x'.repeat(44)]) expect((await f.api('pair', { code, name: 'invalid', pubKey })).ok).toBe(false)
    expect(await f.api('pair', { code, name: 'external', pubKey: b64(nacl.box.keyPair().publicKey) })).toMatchObject({ ok: false, error: { code: 'locked' } })
  } finally { await f.close() }
})
