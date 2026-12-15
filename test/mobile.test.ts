import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import nacl from 'tweetnacl'
import { WebSocket } from 'ws'
import { Hub } from '../src/relay/hub'
import { createRelayServer } from '../src/relay/server'
import type { GroupOp } from '../src/shared/group'

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

async function server(root: string, domain: string) {
  const hub = new Hub(join(root, domain + '.json'), 100, null, join(root, domain + '.rooms'))
  const { server, close } = createRelayServer(hub)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { hub, close, url: 'ws://127.0.0.1:' + (server.address() as AddressInfo).port }
}

const proof = (keys: nacl.SignKeyPair, challenge: string, certificate?: object) => JSON.stringify({
  certificate,
  type: 'proof', publicKey: b64(keys.publicKey),
  signature: b64(nacl.sign.detached(Buffer.from('mori-mobile-v1:' + challenge), keys.secretKey)),
})

function certificate(root: nacl.SignKeyPair, device: nacl.SignKeyPair, expiresAt = root === device ? 0 : Date.now() + 60000) {
  const rootKey = b64(root.publicKey), deviceKey = b64(device.publicKey), boxKey = b64(nacl.box.keyPair().publicKey)
  const name = '设备'
  const bytes = Buffer.from(JSON.stringify(['mori-device-v1', rootKey, deviceKey, boxKey, expiresAt, name]))
  return { rootKey, deviceKey, boxKey, name, expiresAt, signature: b64(nacl.sign.detached(bytes, root.secretKey)) }
}

function socket() {
  const frames: any[] = []
  return {
    frames,
    send(text: string) { frames.push(JSON.parse(text)) },
    close(code: number, reason: string) { frames.push({ code, reason }) },
    of(type: string) { return frames.filter(f => f.type === type) },
  }
}

test('certified mobile connections share identity and enforce durable revocation and acknowledged delivery', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-devices-'))
  const path = join(dir, 'test.json')
  let hub = new Hub(path)
  const root = nacl.sign.keyPair(), device = nacl.sign.keyPair(), outsider = nacl.sign.keyPair()
  const master = certificate(root, root), cert = certificate(root, device)
  function connect(keys: nacl.SignKeyPair, auth: object, expected?: string) {
    const ws = socket()
    expect(hub.joinMobile(ws, proof(keys, hub.mobileChallenge(ws), auth))).toBe(expected)
    hub.mobileReady(ws)
    return ws
  }
  function call(ws: ReturnType<typeof socket>, msg: object) {
    hub.onMessage(ws, JSON.stringify({ ...msg, reqId: crypto.randomUUID() }))
    return ws.of('device-result').at(-1)?.ok
  }
  const phoneId = 'mobile_' + Buffer.from(root.publicKey).toString('hex')
  const to = cert.deviceKey
  const message = { type: 'device-send', id: '1', to, ct: b64(randomBytes(160)) }
  const revoke = { type: 'device-revoke', to, signature: b64(nacl.sign.detached(Buffer.from(JSON.stringify(['mori-revoke-v1', cert.rootKey, to])), root.secretKey)) }
  try {
    connect(device, { ...cert, name: 'bad' })
    connect(outsider, cert)
    connect(device, certificate(root, device, Date.now() - 1000))
    const host = connect(root, master, phoneId)
    const child = connect(device, cert, phoneId)
    const other = connect(outsider, certificate(outsider, outsider), 'mobile_' + Buffer.from(outsider.publicKey).toString('hex'))
    expect(host.of('devices').at(-1).devices).toContainEqual({ online: true, revoked: false, certificate: cert })
    expect(call(child, { ...revoke, to: master.deviceKey })).toBe(false)
    expect(call(host, { ...revoke, signature: cert.signature })).toBe(false)
    expect(call(other, message)).toBe(false)
    expect(call(host, message)).toBe(true)
    expect(child.of('device-sync')).toEqual([{ type: 'device-sync', from: cert.rootKey, id: '1', ct: message.ct }])
    hub.onClose(child)
    expect(call(host, message)).toBe(true)
    expect(call(host, { ...message, ct: b64(randomBytes(100)) })).toBe(false)
    expect(call(host, { ...message, id: '2' })).toBe(true)
    hub.close()
    hub = new Hub(path)
    const back = connect(device, cert, phoneId)
    expect(back.of('device-sync').map(m => m.id)).toEqual(['1', '2'])
    expect(call(back, { type: 'device-ack', from: cert.rootKey, id: '1' })).toBe(true)
    const another = connect(device, cert, phoneId)
    expect(another.of('device-sync').map(m => m.id)).toEqual(['2'])
    const owner = connect(root, master, phoneId)
    expect(call(owner, revoke)).toBe(true)
    for (const ws of [back, another]) {
      expect(ws.frames.at(-1)).toEqual({ code: 1008, reason: 'device revoked' })
      expect(ws.of('device-revoked')).toHaveLength(1)
    }
    expect(call(owner, message)).toBe(false)
    hub.close()
    hub = new Hub(path)
    expect(connect(device, certificate(root, device)).of('device-revoked')).toHaveLength(1)
    expect(connect(root, master, phoneId).of('devices').at(-1).devices).toContainEqual({ online: false, revoked: true, certificate: cert })
  } finally {
    hub.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('certified mobile WebSocket sends joined before devices and disconnects at expiry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mobile-expiry-'))
  const relay = await server(dir, 'A')
  try {
    const ws = new WebSocket(relay.url + '/mobile')
    const root = nacl.sign.keyPair(), device = nacl.sign.keyPair()
    const frames: any[] = []
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString())
      if (frame.type === 'challenge') ws.send(proof(device, frame.challenge, certificate(root, device, Date.now() + 500)))
      else frames.push(frame)
    })
    const [code, reason] = await once(ws, 'close')
    expect(code).toBe(1008)
    expect(reason.toString()).toBe('device expired')
    expect(frames.map(f => f.type)).toEqual(['joined', 'devices'])
  } finally {
    await relay.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

async function login(url: string, keys: nacl.SignKeyPair) {
  const ws = new WebSocket(url + '/mobile')
  const next = async () => JSON.parse((await once(ws, 'message'))[0].toString())
  const welcome = await next()
  expect(welcome.type).toBe('challenge')
  ws.send(proof(keys, welcome.challenge))
  const reply = await next()
  expect(reply.type).toBe('joined')
  expect(reply.phoneId).toBe('mobile_' + Buffer.from(keys.publicKey).toString('hex'))
  const call = async (op: GroupOp, payload: object, groupId?: string) => {
    const reqId = crypto.randomUUID()
    ws.send(JSON.stringify({ type: 9, payload: b64(Buffer.from(JSON.stringify({ op, reqId, groupId, payload }))) }))
    for (;;) {
      const env = JSON.parse(Buffer.from((await next()).payload, 'base64').toString())
      if (env.op === 'group-result' && env.payload.reqId === reqId) return env.payload
    }
  }
  return { ws, call }
}

test('pure mobile peers join across relays without any registered computer and recover after reconnect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mobile-relays-'))
  const a = await server(root, 'A'), b = await server(root, 'B')
  const key = randomBytes(32).toString('base64')
  const bob = nacl.sign.keyPair()
  try {
    a.hub.configureFederation({ domain: 'A', peers: [{ domain: 'B', autoJoin: true, key }] })
    b.hub.configureFederation({ domain: 'B', peers: [{ domain: 'A', autoJoin: true, key, url: a.url }] })
    const host = await login(a.url, nacl.sign.keyPair())
    const peer = await login(b.url, bob)
    const meta = { protocol: 2, name: crypto.randomUUID(), kind: 'person-dm' }
    const room = (await host.call('group-create', { meta, ownerName: '甲' })).data.groupId
    const invite = { direct: true, memberInvite: true }
    const inviteCode = (await host.call('group-invite', invite, room)).data.code
    const member = { protocol: 2, name: '乙', pubKey: b64(nacl.box.keyPair().publicKey) }
    const { snapshot } = (await peer.call('group-join', { ...invite, inviteCode, member })).data
    const epoch = { membershipEpoch: snapshot.meta.membershipEpoch, keyEpoch: snapshot.meta.keyEpoch + 1 }
    const slots = [{ memberId: snapshot.members[1].memberId, slot: 'opaque-keyslot' }]
    peer.ws.close()
    await once(peer.ws, 'close')
    expect((await host.call('group-key-rotate', { ...epoch, slots }, room)).ok).toBe(true)
    expect((await host.call('group-post', { ...epoch, protocol: 2, ct: 'opaque-message' }, room)).ok).toBe(true)
    const back = await login(b.url, bob)
    expect((await back.call('group-sync', { afterSeq: 0 }, room)).data.msgs[0].ct).toBe('opaque-message')
    expect((await back.call('group-direct-close', {}, room)).ok).toBe(true)
    expect((await host.call('group-sync', {}, room)).data.meta.directClosed).toBe(true)
    const group = (await host.call('group-create', { meta: { protocol: 2, name: 'group' }, ownerName: '甲' })).data.groupId
    expect((await host.call('group-agent-code-set', {}, group)).ok).toBe(false)
    expect((await host.call('group-hire-set', {}, group)).ok).toBe(false)
    back.ws.close()
    host.ws.close()
  } finally {
    await b.close()
    await a.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 10000)

test('mobile identity requires a fresh proof and stays outside machine sessions', () => {
  const root = mkdtempSync(join(tmpdir(), 'mobile-id-'))
  const hub = new Hub(join(root, 'relay.json'))
  const phone = { send() {} }, fresh = { send() {} }, cli = { send() { throw Error('unexpected machine traffic') } }
  try {
    const { sid, token } = hub.register('pc', cli)
    const response = proof(nacl.sign.keyPair(), hub.mobileChallenge(phone))
    const id = hub.joinMobile(phone, response)!
    expect(id).toStartWith('mobile_')
    expect(hub.joinPhone(sid, token, fresh, id)).toBe(false)
    expect(hub.joinPhone(sid, token, fresh, 'A:' + id)).toBe(false)
    hub.mobileChallenge(fresh)
    expect(hub.joinMobile(fresh, response)).toBeUndefined()
    hub.onMessage(phone, JSON.stringify({ type: 1, payload: 'AA==' }))
    hub.onClose(phone)
  } finally {
    hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
