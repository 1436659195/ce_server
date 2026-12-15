import nacl from 'tweetnacl'
import type { GroupEnvelope, GroupJoinReq, GroupMeta } from '../shared/group'

const mobileOps = new Set([
  'group-keyslot-set', 'group-admission', 'group-direct-close', 'group-post', 'group-sync', 'group-ack', 'group-revoke',
  'group-storage-capabilities', 'group-leave', 'group-kick', 'group-key-rotate', 'group-dissolve',
])

export function reservedMobileId(value: unknown) {
  return typeof value === 'string' && /(^|:)mobile_/i.test(value)
}

export function mobileOperation(env: GroupEnvelope) {
  const p = env.payload as Partial<GroupJoinReq> & { meta?: GroupMeta }
  if (env.op === 'group-create') return p?.meta?.protocol === 2 && (!p.meta.kind || p.meta.kind === 'person-dm')
  if (env.op === 'group-invite') return p?.memberInvite === true
  if (env.op === 'group-join') return p?.memberInvite === true && p.member?.protocol === 2
  return mobileOps.has(env.op)
}

export interface Certificate {
  rootKey: string
  deviceKey: string
  boxKey: string
  expiresAt: number
  name: string
  signature: string
}

export function mobileKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 44) return false
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 32 && bytes.some(byte => byte !== 0) && bytes.toString('base64') === value
}

export function signed(key: string, text: string, signature: unknown) {
  if (typeof signature !== 'string' || signature.length !== 88) return false
  const bytes = Buffer.from(signature, 'base64')
  return bytes.length === 64 && nacl.sign.detached.verify(Buffer.from(text), bytes, Buffer.from(key, 'base64'))
}

export function verifyMobile(challenge: string, proof: string) {
  if (proof.length > 2048) return
  const data = JSON.parse(proof)
  if (data?.type !== 'proof' || !mobileKey(data.publicKey)) return
  if (!signed(data.publicKey, 'mori-mobile-v1:' + challenge, data.signature)) return
  let certificate: Certificate | undefined
  if (data.certificate !== undefined) {
    const { rootKey, deviceKey, boxKey, expiresAt, name, signature } = data.certificate ?? {}
    if (deviceKey !== data.publicKey || !mobileKey(rootKey) || !mobileKey(boxKey)) return
    if (typeof name !== 'string' || !name.trim() || name.length > 64) return
    if (rootKey === deviceKey ? expiresAt !== 0 : !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return
    if (!signed(rootKey, JSON.stringify(['mori-device-v1', rootKey, deviceKey, boxKey, expiresAt, name]), signature)) return
    certificate = { rootKey, deviceKey, boxKey, expiresAt, name, signature }
  }
  const rootKey = certificate?.rootKey ?? data.publicKey
  return { rootKey, deviceKey: data.publicKey, certificate, phoneId: 'mobile_' + Buffer.from(rootKey, 'base64').toString('hex') }
}
