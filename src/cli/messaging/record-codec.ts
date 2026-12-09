import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { open, seal } from '../../shared/crypto'
/** Bodies are encrypted before entering SQLite/WAL; no persisted plaintext search index. */
export class RecordCodec {
  private key: Uint8Array
  private locked = false
  constructor(key: Uint8Array) { if (key.length !== 32) throw new Error('invalid_storage_key'); this.key = Uint8Array.from(key) }
  encode(value: unknown): string { this.assertUnlocked(); return Buffer.from(seal(this.key, new TextEncoder().encode(JSON.stringify(value)))).toString('base64') }
  decode<T>(value: string): T { this.assertUnlocked(); return JSON.parse(new TextDecoder().decode(open(this.key, Buffer.from(value, 'base64')))) as T }
  lock(): void { this.key.fill(0); this.locked = true }
  private assertUnlocked(): void { if (this.locked) throw new Error('account_locked') }
}
export function storageKey(path: string): Uint8Array {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  if (!existsSync(path)) {
    try { writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  chmodSync(path, 0o600)
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error('invalid_storage_key')
  return key
}
