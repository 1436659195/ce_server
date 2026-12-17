import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import nacl from 'tweetnacl'

type Access = { root: string; version: number; devices: string[]; retired?: boolean; recoverTo?: string }
type Claim = Access & { owner: string; key: string; signature: string; expires: number; permit?: string; until?: number }
const signed = (key: string, data: unknown[], signature?: string) => typeof signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(signature) && nacl.sign.detached.verify(Buffer.from(JSON.stringify(data)), Buffer.from(signature, 'base64'), Buffer.from(key, 'base64'))
const key = (value: string) => typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)
const route = (value: string) => 'pc_' + Buffer.from(value, 'base64').toString('hex')
const validId = (value: string) => typeof value === 'string' && /^[\w-]{8,128}$/.test(value) && !value.startsWith('pc_')

export class Controllers {
  private owners = new Map<string, Access>()

  constructor(private file: string, private host: string) {
    if (existsSync(file)) this.owners = new Map(JSON.parse(readFileSync(file, 'utf8')))
  }

  private save(owner: string, access: Access) {
    const next = new Map(this.owners).set(owner, access)
    writeFileSync(this.file + '.tmp', JSON.stringify([...next]), { mode: 0o600 })
    renameSync(this.file + '.tmp', this.file)
    this.owners = next
  }

  authenticate(id: string, ephemeral: string, claim: Claim | undefined, paired: boolean) {
    if (!claim) return paired && !id.startsWith('pc_') && !this.owners.has(id) ? id : undefined
    const { owner, root, key: device, devices, version, expires, signature } = claim
    const pc = device !== root
    if (!validId(owner) || !key(root) || !key(device) || !key(ephemeral) || !Number.isSafeInteger(version) || version < 1 ||
      !Number.isSafeInteger(expires) || expires <= Date.now() || expires > Date.now() + 600000 ||
      !Array.isArray(devices) || devices.length > 64 || !devices.every(key) || id !== (pc ? route(device) : owner)) return
    if (!signed(device, ['mori-control-v1', this.host, ephemeral, owner, root, device, version, devices, expires], signature)) return
    const previous = this.owners.get(owner)
    if (previous?.retired || previous && previous.root !== root) return
    if (pc) {
      const { permit, until } = claim
      if (!previous || !until || !Number.isSafeInteger(until) || until <= Date.now() || !devices.includes(device) ||
          !signed(root, ['mori-pc-v1', owner, root, device, version, devices, until], permit)) return
      if (version <= previous.version) return previous.devices.includes(device) ? owner : undefined
    } else if (!paired || previous && (version < previous.version || version === previous.version && devices.join() !== previous.devices.join())) return
    if (previous?.version !== version) this.save(owner, { root, version, devices })
    return owner
  }

  active(owner: string, id: string) {
    const entry = this.owners.get(owner)
    return !entry?.retired && (id === owner || entry?.devices.some(k => route(k) === id))
  }

  detach(owner: string) {
    const known = this.owners.get(owner)
    this.save(owner, { root: known?.root ?? '', version: known?.version ?? 0, devices: [], retired: true })
  }

  recoveries() {
    return [...this.owners].filter(([, state]) => state.retired).map(([id, state]) => ({ id, target: state.recoverTo }))
  }

  permit(owner: string, next: string) {
    const old = this.owners.get(owner), current = this.owners.get(next)
    if (!old?.retired || !current || current.retired || owner === next || current.root === old.root) throw new Error('请先解绑丢失的手机，再绑定新手机')
    this.save(owner, { ...old, recoverTo: next })
  }

  sources(next: string) {
    return this.owners.get(next)?.retired ? [] : this.recoveries().filter(entry => entry.target === next).map(entry => entry.id)
  }
}
