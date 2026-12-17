import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import nacl from 'tweetnacl'
import { Controllers } from '../src/cli/controllers'

const b64 = (value: Uint8Array) => Buffer.from(value).toString('base64')
const phone = nacl.sign.keyPair(), desktop = nacl.sign.keyPair(), other = nacl.sign.keyPair()
const owner = 'phone-one', pc = 'pc_' + Buffer.from(desktop.publicKey).toString('hex')
const host = b64(nacl.randomBytes(32)), ephemeral = b64(nacl.randomBytes(32))
const folders: string[] = []
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }) })

function create() {
  const folder = mkdtempSync(join(tmpdir(), 'mori-controllers-'))
  folders.push(folder)
  const file = join(folder, 'registry')
  return { file, auth: new Controllers(file, host) }
}
function proof(signer = phone, version = 1, devices: string[] = [], id = owner, root = b64(phone.publicKey)) {
  const key = b64(signer.publicKey)
  const expires = Date.now() + 60000
  const body = JSON.stringify(['mori-control-v1', host, ephemeral, id, root, key, version, devices, expires])
  return { owner: id, key, root, version, devices, expires, signature: b64(nacl.sign.detached(Buffer.from(body), signer.secretKey)) }
}

test('未配对设备、冒用设备号、不同电脑和不同临时密钥均不能接管账号', () => {
  const { auth, file } = create(), first = proof()
  expect(auth.authenticate(owner, ephemeral, undefined, false)).toBeUndefined()
  expect(auth.authenticate(owner, ephemeral, undefined, true)).toBe(owner)
  expect(auth.authenticate(owner, ephemeral, first, false)).toBeUndefined()
  expect(auth.authenticate(owner, ephemeral, first, true)).toBe(owner)
  expect(auth.authenticate(owner, ephemeral, undefined, true)).toBeUndefined()
  expect(auth.authenticate(owner, host, first, true)).toBeUndefined()
  expect(new Controllers(file, ephemeral).authenticate(owner, ephemeral, first, true)).toBeUndefined()
  expect(auth.authenticate(owner, ephemeral, proof(other, 2, [], owner, b64(other.publicKey)), true)).toBeUndefined()
  expect(auth.authenticate(pc, ephemeral, proof(desktop), true)).toBeUndefined()
  expect(auth.authenticate(pc, ephemeral, undefined, true)).toBeUndefined()
})

function ticket(version = 2, until = Date.now() + 60000) {
  const permit = proof(desktop, version, [b64(desktop.publicKey)])
  const data = JSON.stringify(['mori-pc-v1', owner, permit.root, permit.key, version, permit.devices, until])
  return { ...permit, until, permit: b64(nacl.sign.detached(Buffer.from(data), phone.secretKey)) }
}

test('离线期间新增的电脑能凭主手机签名连接，过期或篡改的授权无效', () => {
  const { auth } = create()
  expect(auth.authenticate(pc, ephemeral, ticket(), false)).toBeUndefined()
  auth.authenticate(owner, ephemeral, proof(), true)
  expect(auth.authenticate(pc, ephemeral, ticket(2, Date.now() - 1), false)).toBeUndefined()
  expect(auth.authenticate(pc, ephemeral, { ...ticket(), permit: 'wrong' }, false)).toBeUndefined()
  expect(auth.authenticate(pc, ephemeral, ticket(), false)).toBe(owner)
})

test('登录电脑使用独立签名，撤销后拒绝旧授权，重启也保持生效', () => {
  const { auth, file } = create()
  const first = proof(phone, 2, [b64(desktop.publicKey)])
  expect(auth.authenticate(owner, ephemeral, first, true)).toBe(owner)
  expect(auth.authenticate(pc, ephemeral, ticket(), false)).toBe(owner)
  expect(auth.authenticate(owner, ephemeral, proof(desktop, 20), true)).toBeUndefined()
  expect(auth.authenticate(owner, ephemeral, proof(phone, 2), true)).toBeUndefined()
  expect(auth.authenticate(owner, ephemeral, proof(phone, 3), true)).toBe(owner)
  expect(auth.active(owner, pc)).toBeFalse()
  const reloaded = new Controllers(file, host)
  expect(reloaded.authenticate(owner, ephemeral, first, true)).toBeUndefined()
  expect(reloaded.authenticate(pc, ephemeral, ticket(), true)).toBeUndefined()
})

test('挂失后重新配对不会自动继承数字人，需要本地选择新的接收手机', () => {
  const { auth, file } = create(), next = 'phone-two'
  auth.authenticate(owner, ephemeral, proof(phone, 1, [b64(desktop.publicKey)]), true)
  auth.detach(owner)
  expect(auth.authenticate(owner, ephemeral, proof(phone, 2), true)).toBeUndefined()
  expect(auth.authenticate(pc, ephemeral, proof(desktop), true)).toBeUndefined()
  expect(() => auth.permit(owner, next)).toThrow()
  expect(auth.authenticate(next, ephemeral, proof(other, 1, [], next, b64(other.publicKey)), true)).toBe(next)
  expect(auth.sources(next)).toEqual([])
  auth.permit(owner, next)
  expect(new Controllers(file, host).sources(next)).toEqual([owner])
  auth.detach(next)
  expect(auth.sources(next)).toEqual([])
})
