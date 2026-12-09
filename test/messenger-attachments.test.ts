import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BlobService, SqliteBlobStore, type BlobScope } from '../src/cli/messaging/blob-service'
import { BotAttachmentFiles } from '../src/cli/bot-runtime/attachments'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0)) close() })
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'messenger-attachment-'))
  let store = new SqliteBlobStore(join(root, 'messaging', 'blobs.sqlite'))
  let files = new BlobService(root, store)
  const scope: BlobScope = { accountId: 'account-a', roomId: 'room-a', ownerId: 'owner' }
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, scope, get store() { return store }, get files() { return files }, restart() { store.close(); store = new SqliteBlobStore(join(root, 'messaging', 'blobs.sqlite')); files = new BlobService(root, store) } }
}
function inline(f: ReturnType<typeof fixture>, requestId = 'first', bytes = Buffer.from('独立通信账号的文件'), scope = f.scope) {
  return f.files.inline(scope, scope.ownerId, { requestId, name: '材料.txt', mime: 'text/plain', size: bytes.length, hash: digest(bytes), data: bytes.toString('base64') })
}

test('ordinary account uploads and reads without a runtime, model or working directory', () => {
  const f = fixture(); const ref = inline(f)
  expect(ref.accountId).toBe(f.scope.accountId)
  expect(Buffer.from(f.files.read(f.scope, 'owner', ref, 0, 1024).data, 'base64').toString()).toBe('独立通信账号的文件')
  expect(existsSync(join(f.root, 'runtime.sqlite'))).toBe(false)
  expect(() => f.files.read(f.scope, 'stranger', ref, 0, 1024)).toThrow()
  expect(() => f.files.read({ ...f.scope, roomId: 'other-room' }, 'owner', ref, 0, 1024)).toThrow()
  expect(() => f.files.read({ ...f.scope, accountId: 'other-account' }, 'owner', ref, 0, 1024)).toThrow()
})

test('chunk upload resumes after restart, retries compare existing bytes and validates its hash', () => {
  const f = fixture(); const bytes = Buffer.from('abcdefghijk')
  const upload = f.files.begin(f.scope, 'owner', { requestId: 'resumable', name: 'file.txt', mime: 'text/plain', size: bytes.length, hash: digest(bytes) })
  f.files.chunk(f.scope, 'owner', { uploadId: upload.id, offset: 0, data: bytes.subarray(0, 4).toString('base64') })
  f.restart()
  expect(f.files.chunk(f.scope, 'owner', { uploadId: upload.id, offset: 0, data: bytes.subarray(0, 4).toString('base64') }).offset).toBe(4)
  expect(() => f.files.chunk(f.scope, 'owner', { uploadId: upload.id, offset: 0, data: Buffer.from('xxxx').toString('base64') })).toThrow()
  f.files.chunk(f.scope, 'owner', { uploadId: upload.id, offset: 4, data: bytes.subarray(4).toString('base64') })
  expect(() => f.files.finish(f.scope, 'owner', { uploadId: upload.id, hash: '0'.repeat(64) })).toThrow()
  const ref = f.files.finish(f.scope, 'owner', { uploadId: upload.id, hash: digest(bytes) })
  expect(f.files.bytes(f.scope, 'owner', ref).bytes).toEqual(bytes)
})

test('same owner CAS is physically shared but each account and room requires its own reference', () => {
  const f = fixture(); const bytes = Buffer.from('same content'); const first = inline(f, 'first', bytes)
  const secondScope = { ...f.scope, accountId: 'account-b', roomId: 'room-b' }
  const second = f.files.begin(secondScope, 'owner', { requestId: 'second', name: 'copy.txt', mime: 'text/plain', size: bytes.length, hash: digest(bytes) })
  expect(second.deduped).toBe(true)
  expect(f.store.upload(first.id)?.path).toBe(f.store.upload(second.id)?.path)
  expect(() => f.files.read(secondScope, 'owner', first, 0, 1024)).toThrow()
  const other = { accountId: 'other', roomId: 'other', ownerId: 'other-owner' }
  expect(f.files.begin(other, 'other-owner', { requestId: 'third', name: 'copy.txt', mime: 'text/plain', size: bytes.length, hash: digest(bytes) }).deduped).toBeUndefined()
  f.files.cancel(f.scope, 'owner', first.id)
  expect(f.files.bytes(secondScope, 'owner', second.attachment!).bytes).toEqual(bytes)
  f.files.cancel(secondScope, 'owner', second.id)
  expect(existsSync(f.store.upload(first.id)!.path)).toBe(false)
})

test('claiming a published attachment protects it while cancellation only removes unclaimed drafts', () => {
  const f = fixture(); const ref = inline(f)
  f.files.claim(f.scope, 'owner', [ref])
  expect(() => f.files.cancel(f.scope, 'owner', ref.id)).toThrow()
  const draft = inline(f, 'draft')
  f.files.cancel(f.scope, 'owner', draft.id)
  expect(() => f.files.bytes(f.scope, 'owner', draft)).toThrow()
})

test('legacy records can be imported without copying bytes and without losing upload identity', () => {
  const f = fixture(); const ref = inline(f)
  const original = f.store.upload(ref.id)!
  const legacy = { ...original, id: 'legacy-upload', botId: 'legacy-account', groupId: 'legacy-room', ownerPhoneId: 'owner', accountId: undefined, roomId: undefined, ownerId: undefined, claimed: true }
  expect(f.store.importLegacyUploads([legacy])).toBe(1)
  expect(f.store.importLegacyUploads([legacy])).toBe(0)
  const scope = { accountId: 'legacy-account', roomId: 'legacy-room', ownerId: 'owner' }
  expect(f.files.bytes(scope, 'owner', { id: 'legacy-upload', kind: 'upload' }).bytes).toEqual(readFileSync(original.path))
  expect(f.store.upload('legacy-upload')?.path).toBe(original.path)
})

test('upload request ids are scoped by room and conflicting idempotency payloads are rejected', () => {
  const f = fixture(); const first = inline(f)
  const scope = { ...f.scope, roomId: 'room-b' }
  const other = inline(f, 'first', Buffer.from('second room'), scope)
  expect(other.id).not.toBe(first.id)
  expect(() => inline(f, 'first', Buffer.from('changed content!'))).toThrow()
})

test('runtime compatibility uses the same upload ledger and only mirrors records for derived-source handling', () => {
  const f = fixture(); const ref = inline(f)
  const runtime = new BotRuntimeStore(join(f.root, 'runtime.sqlite')); cleanup.unshift(() => runtime.close())
  const bot = { botId: f.scope.accountId, groupId: f.scope.roomId, ownerPhoneId: 'owner' } as RuntimeBot
  const files = new BotAttachmentFiles(f.root, runtime, f.files)
  const wire = { ...ref, botId: ref.accountId }
  expect(files.claim(bot, 'owner', [wire])[0].id).toBe(ref.id)
  expect(runtime.upload(ref.id)?.claimed).toBe(true)
  expect(f.store.upload(ref.id)?.claimed).toBe(true)
  expect(() => f.files.cancel(f.scope, 'owner', ref.id)).toThrow()
})

test('legacy upload RPC does not require the router-worker execution mode', async () => {
  const f = fixture(); const bytes = Buffer.from('无需开启模型')
  const store = new BotRuntimeStore(join(f.root, 'runtime.sqlite'))
  const bot = { botId: 'account-a', name: '账号', groupId: 'room-a', ownerPhoneId: 'owner', sourceCwd: '', directory: '', platform: 'claude', policyRevision: 1 } as RuntimeBot
  const service = new BotRuntimeService({ store, rootDir: f.root, getBot: () => bot, sendReply: async () => {}, checkAccess: async () => { throw new Error('not used') }, openTools: () => { throw new Error('not used') } })
  try {
    expect(service.enabled(bot.botId)).toBe(false)
    const result = service.upload(bot.botId, 'owner', { action: 'inline', requestId: 'disabled', name: 'test.txt', mime: 'text/plain', size: bytes.length, hash: digest(bytes), data: bytes.toString('base64') }) as {id:string}
    expect(store.upload(result.id)?.state).toBe('ready')
  } finally { await service.close(); store.close() }
})
