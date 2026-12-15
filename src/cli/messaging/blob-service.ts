import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { Database } from 'bun:sqlite'
/** Account and room must be resolved by an authenticated caller before constructing this scope. */
export interface BlobScope { accountId: string; roomId: string; ownerId: string }
export interface BlobAttachment {
  id: string; kind: 'upload'; accountId: string; name: string; mime: string; size: number; hash: string
  mirrors?: Array<{ accountId: string; id: string }>
}
export interface BlobUpload {
  id: string; accountId: string; roomId: string; ownerId: string; requestId: string
  name: string; mime: string; size: number; hash?: string; path: string; offset: number
  state: 'uploading' | 'ready' | 'cancelled'; createdAt: number; claimed?: boolean; sharedBlob?: boolean
}
/** Narrow storage port: no task, memory, model or execution permissions are available here. */
export interface BlobStore {
  upload(id: string): BlobUpload | undefined
  uploads(accountId: string): BlobUpload[]
  uploadsByOwnerHash(ownerId: string, hash: string): BlobUpload[]
  saveUpload(upload: BlobUpload): void
  countUploadsByPath(path: string, excludeId?: string): number
}
export type BlobUploadRequest =
  | { action: 'begin'; requestId: string; name: string; mime: string; size: number; hash?: string }
  | { action: 'inline'; requestId: string; name: string; mime: string; size: number; hash: string; data: string }
  | { action: 'chunk'; uploadId: string; offset: number; data: string }
  | { action: 'finish'; uploadId: string; hash: string }
  | { action: 'cancel'; uploadId: string }
export interface LegacyBlobUpload {
  id: string; botId: string; groupId: string; ownerPhoneId: string; requestId: string
  name: string; mime: string; size: number; hash?: string; path: string; offset: number
  state: 'uploading' | 'ready' | 'cancelled'; createdAt: number; claimed?: boolean; sharedBlob?: boolean
}

/** Independent durable metadata; importing legacy rows preserves their physical CAS paths. */
export class SqliteBlobStore implements BlobStore {
  private readonly db: Database
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true })
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;')
    this.db.exec(`CREATE TABLE IF NOT EXISTS message_uploads (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, room_id TEXT NOT NULL, owner_id TEXT NOT NULL,
      hash TEXT, path TEXT NOT NULL, state TEXT NOT NULL, record TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS message_uploads_owner_hash ON message_uploads(owner_id, hash);
      CREATE INDEX IF NOT EXISTS message_uploads_account ON message_uploads(account_id);`)
    if (path !== ':memory:') chmodSync(path, 0o600)
  }
  close(): void { this.db.close() }
  purgePrivateUploads(accountId: string, roomId: string, collect: (paths: string[]) => void): void {
    this.db.transaction(() => {
      const paths = this.uploads(accountId).filter(upload => upload.roomId === roomId).map(upload => upload.path)
      this.db.query('DELETE FROM message_uploads WHERE account_id=? AND room_id=?').run(accountId, roomId)
      collect(paths)
    })()
  }
  upload(id: string): BlobUpload | undefined {
    const row = this.db.query('SELECT record FROM message_uploads WHERE id=?').get(id) as {record:string} | null
    return row ? JSON.parse(row.record) : undefined
  }
  uploads(accountId: string): BlobUpload[] {
    return (this.db.query('SELECT record FROM message_uploads WHERE account_id=? ORDER BY rowid').all(accountId) as Array<{record:string}>).map(row => JSON.parse(row.record))
  }
  uploadsByOwnerHash(ownerId: string, hash: string): BlobUpload[] {
    return (this.db.query("SELECT record FROM message_uploads WHERE owner_id=? AND hash=? AND state='ready' ORDER BY rowid").all(ownerId,hash) as Array<{record:string}>).map(row => JSON.parse(row.record))
  }
  saveUpload(upload: BlobUpload): void {
    const previous = this.upload(upload.id)
    if (previous && (previous.ownerId !== upload.ownerId || previous.accountId !== upload.accountId || previous.roomId !== upload.roomId)) throw new Error('附件身份冲突')
    this.db.query(`INSERT INTO message_uploads(id,account_id,room_id,owner_id,hash,path,state,record) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET hash=excluded.hash,path=excluded.path,state=excluded.state,record=excluded.record`)
      .run(upload.id,upload.accountId,upload.roomId,upload.ownerId,upload.hash ?? null,upload.path,upload.state,JSON.stringify(upload))
  }
  countUploadsByPath(path: string, excludeId?: string): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM message_uploads WHERE path=? AND state<>'cancelled' AND id<>?").get(path,excludeId ?? '') as {n:number}
    return row.n
  }
  importLegacyUploads(records: Iterable<LegacyBlobUpload>): number {
    return this.db.transaction(() => {
      let imported = 0
      for (const legacy of records) {
        const { botId, groupId, ownerPhoneId, ...record } = legacy
        if (!botId || !groupId || !ownerPhoneId) throw new Error('旧附件身份无效')
        const existing = this.upload(record.id)
        if (existing) {
          if (existing.accountId !== botId || existing.roomId !== groupId || existing.ownerId !== ownerPhoneId) throw new Error('旧附件身份冲突')
          continue
        }
        this.saveUpload({ ...record, accountId: botId, roomId: groupId, ownerId: ownerPhoneId }); imported++
      }
      return imported
    })()
  }
}

export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024
export const ATTACHMENT_CHUNK_BYTES = 256 * 1024
export const ATTACHMENT_MAX_COUNT = 4
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

export function attachmentName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || /[/\\\x00-\x1f\x7f]/.test(value) || ['.', '..'].includes(value.trim())) throw new Error('附件文件名无效')
  return value.trim()
}
/** 图片只按文件签名识别；SVG 等主动内容按普通文件下载。 */
export function attachmentMime(name: string, bytes: Buffer): string {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (bytes.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf'
  const textTypes: Record<string, string> = { '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.htm': 'text/html', '.json': 'application/json', '.csv': 'text/csv', '.log': 'text/plain', '.ts': 'text/plain', '.js': 'text/plain', '.py': 'text/plain', '.css': 'text/plain' }
  const mime = textTypes[extname(name).toLowerCase()]
  if (mime && !bytes.includes(0)) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return mime } catch { /* 二进制或其他编码仍可原样下载 */ }
  }
  return 'application/octet-stream'
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
}

export function safeExtension(name: string, mime?: string): string {
  if (mime && MIME_TO_EXT[mime]) return MIME_TO_EXT[mime]
  const raw = extname(name).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(raw) ? raw : ''
}

function safeOwnerDir(ownerPhoneId: string): string {
  return /^[a-zA-Z0-9_-]{1,64}$/.test(ownerPhoneId)
    ? ownerPhoneId
    : `owner_${sha256(Buffer.from(ownerPhoneId)).slice(0, 24)}`
}

function uploadReference(upload: BlobUpload): BlobAttachment {
  if (upload.state !== 'ready' || !upload.hash) throw new Error('附件尚未上传完成或已取消')
  return { id: upload.id, kind: 'upload', accountId: upload.accountId, name: upload.name, mime: upload.mime, size: upload.size, hash: upload.hash }
}

/** 仅由已认证的 Bot RPC 和宿主工具调用，文件始终留在 CE 本机，且物理按 ownerId 分舱隔离。 */
export class BlobService {
  constructor(private readonly root: string, readonly store: BlobStore) {}
  private owner(bot: BlobScope, actor: string): void {
    if (!bot.accountId || !bot.roomId || !bot.ownerId) throw new Error('附件账号或会话无效')
    if (!actor || actor !== bot.ownerId) throw new Error('只有账号 owner 可以操作附件')
  }
  private ownerBlobPath(ownerId: string, hash: string, ext: string): string {
    return join(this.root, 'blobs', safeOwnerDir(ownerId), hash.slice(0, 2), `${hash}${ext}`)
  }
  private findReusableOwnerBlob(ownerId: string, hash: string, size: number): BlobUpload | undefined {
    const candidates = this.store.uploadsByOwnerHash(ownerId, hash)
    for (const candidate of candidates) {
      if (candidate.ownerId !== ownerId || candidate.size !== size || !candidate.path) continue
      try {
        const st = statSync(candidate.path)
        if (!st.isFile() || st.size !== size) continue
        if (sha256(readFileSync(candidate.path)) === hash) return candidate
      } catch {
        /* 物理文件已缺失则忽略继续找下一条 */
      }
    }
    return undefined
  }
  private upload(bot: BlobScope, actor: string, id: string): BlobUpload {
    this.owner(bot, actor)
    const upload = this.store.upload(id)
    if (!upload || upload.accountId !== bot.accountId || upload.ownerId !== actor || upload.roomId !== bot.roomId) throw new Error('附件不存在或无权访问')
    if (upload.state === 'cancelled') throw new Error('附件已取消，请重新选择')
    return upload
  }
  private cleanupStalePending(bot: BlobScope, actor: string, incomingSize: number): void {
    const uploads = this.store.uploads(bot.accountId)
    for (const upload of uploads.filter(u => !u.claimed && u.state !== 'cancelled' && u.createdAt < Date.now() - 24 * 3600_000)) {
      this.cancel({ ...bot, roomId: upload.roomId }, actor, upload.id)
    }
    const pending = this.store.uploads(bot.accountId).filter(u => !u.claimed && u.state !== 'cancelled')
    if (pending.length >= 16 || pending.reduce((sum, u) => sum + u.size, incomingSize) > 80 * 1024 * 1024) {
      throw new Error('待发送附件过多，请先发送或移除已有附件')
    }
  }
  begin(bot: BlobScope, actor: string, p: { requestId: string; name: string; mime: string; size: number; hash?: string }): { id: string; offset: number; deduped?: boolean; attachment?: BlobAttachment } {
    this.owner(bot, actor)
    const name = attachmentName(p.name)
    if (typeof p.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.requestId)) throw new Error('上传请求 ID 无效')
    if (!Number.isSafeInteger(p.size) || p.size < 0 || p.size > ATTACHMENT_MAX_BYTES) throw new Error('每个附件最多 10 MiB')
    if (p.hash !== undefined && !/^[a-f0-9]{64}$/.test(p.hash)) throw new Error('附件哈希格式无效')
    const uploads = this.store.uploads(bot.accountId)
    const previous = uploads.find(u => u.requestId === p.requestId && u.ownerId === actor && u.roomId === bot.roomId)
    if (previous) {
      this.upload(bot, actor, previous.id)
      if (previous.name !== name || previous.size !== p.size || (p.hash !== undefined && previous.hash !== p.hash)) throw new Error('上传请求已用于不同文件')
      if (previous.state === 'ready' && previous.hash) {
        return { id: previous.id, offset: previous.size, deduped: true, attachment: uploadReference(previous) }
      }
      return { id: previous.id, offset: previous.offset }
    }
    this.cleanupStalePending(bot, actor, p.size)

    // Per-owner 秒传：仅在同一 ownerId 仓内复用已校验的物理 blob
    if (p.hash && p.size > 0) {
      const reusable = this.findReusableOwnerBlob(actor, p.hash, p.size)
      if (reusable) {
        const id = `upload_${randomUUID()}`
        const rec: BlobUpload = {
          id,
          accountId: bot.accountId,
          roomId: bot.roomId,
          ownerId: actor,
          requestId: p.requestId,
          name,
          mime: reusable.mime,
          size: p.size,
          hash: p.hash,
          path: reusable.path,
          offset: p.size,
          state: 'ready',
          sharedBlob: true,
          createdAt: Date.now(),
        }
        this.store.saveUpload(rec)
        return { id, offset: p.size, deduped: true, attachment: uploadReference(rec) }
      }
    }

    const id = `upload_${randomUUID()}`
    const directory = join(this.root, 'message-uploads', safeOwnerDir(bot.ownerId), safeOwnerDir(bot.accountId))
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const ext = safeExtension(name)
    const path = p.hash ? join(directory, `${id}.part`) : join(directory, `${id}${ext}`)
    writeFileSync(path, Buffer.alloc(0), { flag: 'wx', mode: 0o600 })
    this.store.saveUpload({
      id,
      accountId: bot.accountId,
      roomId: bot.roomId,
      ownerId: actor,
      requestId: p.requestId,
      name,
      mime: 'application/octet-stream',
      size: p.size,
      ...(p.hash ? { hash: p.hash } : {}),
      path,
      offset: 0,
      state: 'uploading',
      createdAt: Date.now(),
    })
    return { id, offset: 0 }
  }
  /** 1-RTT 小文件直传（≤ 256 KiB）：单次完成落盘、哈希校验与 Per-Owner 去重。 */
  inline(bot: BlobScope, actor: string, p: { requestId: string; name: string; mime: string; size: number; hash: string; data: string }): BlobAttachment {
    this.owner(bot, actor)
    const name = attachmentName(p.name)
    if (typeof p.requestId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(p.requestId)) throw new Error('上传请求 ID 无效')
    if (!Number.isSafeInteger(p.size) || p.size < 0 || p.size > ATTACHMENT_CHUNK_BYTES) throw new Error('直传附件大小超出单段限制')
    if (typeof p.hash !== 'string' || !/^[a-f0-9]{64}$/.test(p.hash)) throw new Error('附件哈希格式无效')
    const uploads = this.store.uploads(bot.accountId)
    const previous = uploads.find(u => u.requestId === p.requestId && u.ownerId === actor && u.roomId === bot.roomId)
    if (previous) {
      this.upload(bot, actor, previous.id)
      if (previous.name !== name || previous.size !== p.size || (p.hash !== undefined && previous.hash !== p.hash)) throw new Error('上传请求已用于不同文件')
      if (previous.state === 'ready' && previous.hash === p.hash) return uploadReference(previous)
    }
    if (typeof p.data !== 'string' || p.data.length > Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4 + 4 || !BASE64_RE.test(p.data)) {
      throw new Error('直传附件内容格式无效')
    }
    const bytes = Buffer.from(p.data, 'base64')
    if (bytes.length !== p.size || sha256(bytes) !== p.hash) throw new Error('附件校验失败，请重试上传')
    this.cleanupStalePending(bot, actor, p.size)

    const mime = attachmentMime(name, bytes)
    const ext = safeExtension(name, mime)
    const reusable = this.findReusableOwnerBlob(actor, p.hash, p.size)
    let path: string
    if (reusable) {
      path = reusable.path
    } else {
      path = this.ownerBlobPath(actor, p.hash, ext)
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      if (!existsSync(path)) {
        const tmp = `${path}.${randomUUID()}.tmp`
        writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
        renameSync(tmp, path)
        chmodSync(path, 0o600)
      }
    }
    const id = `upload_${randomUUID()}`
    const completed: BlobUpload = {
      id,
      accountId: bot.accountId,
      roomId: bot.roomId,
      ownerId: actor,
      requestId: p.requestId,
      name,
      mime: reusable?.mime ?? mime,
      size: p.size,
      hash: p.hash,
      path,
      offset: p.size,
      state: 'ready',
      sharedBlob: true,
      createdAt: Date.now(),
    }
    this.store.saveUpload(completed)
    return uploadReference(completed)
  }
  chunk(bot: BlobScope, actor: string, p: { uploadId: string; offset: number; data: string }): { offset: number } {
    const upload = this.upload(bot, actor, p.uploadId)
    if (!Number.isSafeInteger(p.offset) || p.offset < 0 || typeof p.data !== 'string' || p.data.length > Math.ceil(ATTACHMENT_CHUNK_BYTES / 3) * 4 || !BASE64_RE.test(p.data)) throw new Error('上传分段格式无效')
    const bytes = Buffer.from(p.data, 'base64')
    if (!bytes.length || p.offset > upload.offset || p.offset + bytes.length > upload.size) throw new Error('上传分段范围无效')
    const currentLen = statSync(upload.path).size
    // 写入成功而账本更新前进程退出：仅按范围读取已写入片段比对，不再全量 readFileSync。
    if (p.offset < currentLen) {
      const existing = Buffer.alloc(bytes.length)
      const fd = openSync(upload.path, 'r')
      try {
        const n = readSync(fd, existing, 0, bytes.length, p.offset)
        if (n !== bytes.length || !existing.equals(bytes)) throw new Error('上传分段与已接收内容冲突')
      } finally {
        closeSync(fd)
      }
      const offset = Math.max(upload.offset, p.offset + bytes.length)
      this.store.saveUpload({ ...upload, offset }); return { offset }
    }
    if (upload.state !== 'uploading' || currentLen !== p.offset) throw new Error('上传已完成或分段状态不一致')
    appendFileSync(upload.path, bytes)
    const offset = p.offset + bytes.length
    this.store.saveUpload({ ...upload, offset }); return { offset }
  }
  finish(bot: BlobScope, actor: string, p: { uploadId: string; hash: string }): BlobAttachment {
    const upload = this.upload(bot, actor, p.uploadId)
    if (upload.state === 'ready' && upload.hash === p.hash) return uploadReference(upload)
    if (upload.offset !== upload.size) throw new Error('附件尚未上传完整')
    const bytes = readFileSync(upload.path)
    if (!/^[a-f0-9]{64}$/.test(p.hash) || bytes.length !== upload.size || sha256(bytes) !== p.hash) throw new Error('附件校验失败，请重试上传')
    const mime = attachmentMime(upload.name, bytes)
    let finalPath = upload.path
    let sharedBlob = upload.sharedBlob ?? false
    if (upload.path.endsWith('.part')) {
      const ext = safeExtension(upload.name, mime)
      const blobPath = this.ownerBlobPath(actor, p.hash, ext)
      mkdirSync(dirname(blobPath), { recursive: true, mode: 0o700 })
      if (existsSync(blobPath)) {
        rmSync(upload.path, { force: true })
      } else {
        renameSync(upload.path, blobPath)
        chmodSync(blobPath, 0o600)
      }
      finalPath = blobPath
      sharedBlob = true
    }
    const completed: BlobUpload = { ...upload, state: 'ready', hash: p.hash, mime, path: finalPath, ...(sharedBlob ? { sharedBlob: true } : {}) }
    this.store.saveUpload(completed)
    return uploadReference(completed)
  }
  cancel(bot: BlobScope, actor: string, id: string): void {
    const upload = this.upload(bot, actor, id)
    if (upload.claimed) throw new Error('附件已经发送，不能移除原文件')
    this.store.saveUpload({ ...upload, state: 'cancelled' })
    if (this.store.countUploadsByPath(upload.path, upload.id) === 0) {
      rmSync(upload.path, { force: true })
    }
  }
  gcUnreferencedPaths(paths: string[]): void {
    for (const filePath of new Set(paths)) {
      if (!filePath) continue
      if (this.store.countUploadsByPath(filePath) === 0) {
        rmSync(filePath, { force: true })
      }
    }
  }
  private resolveIncomingUpload(bot: BlobScope, actor: string, value: unknown, allowGroupPeerReuse: boolean): BlobUpload {
    if (!value || typeof value !== 'object') throw new Error('用户消息附件引用无效')
    const rec = value as Partial<BlobAttachment>
    if (rec.kind !== 'upload' || typeof rec.id !== 'string') throw new Error('用户消息附件引用无效')
    if (!rec.accountId || rec.accountId === bot.accountId) return this.upload(bot, actor, rec.id)
    if (Array.isArray(rec.mirrors)) {
      const mirror = rec.mirrors.find(m => m && typeof m === 'object' && m.accountId === bot.accountId && typeof m.id === 'string')
      if (mirror) {
        const mirrored = this.upload(bot, actor, mirror.id)
        if (typeof rec.hash === 'string' && mirrored.hash !== rec.hash || typeof rec.size === 'number' && mirrored.size !== rec.size) {
          throw new Error('附件校验失败，请重试上传')
        }
        return mirrored
      }
    }
    if (allowGroupPeerReuse) {
      const source = this.store.upload(rec.id)
      if (
        source &&
        source.ownerId === actor &&
        source.roomId === bot.roomId &&
        source.state === 'ready' &&
        typeof source.hash === 'string' &&
        source.path &&
        (typeof rec.hash !== 'string' || source.hash === rec.hash) &&
        (typeof rec.size !== 'number' || source.size === rec.size)
      ) {
        let verified = false
        try {
          const st = statSync(source.path)
          verified = st.isFile() && st.size === source.size && sha256(readFileSync(source.path)) === source.hash
        } catch {
          verified = false
        }
        if (verified) {
          const requestId = `grp_${source.id}`
          const existing = this.store.uploads(bot.accountId).find(
            u => u.requestId === requestId && u.ownerId === actor && u.roomId === bot.roomId && u.state === 'ready',
          )
          if (existing) return existing
          const bound: BlobUpload = {
            id: `up_${randomUUID().replace(/-/g, '')}`,
            accountId: bot.accountId,
            roomId: bot.roomId,
            ownerId: actor,
            requestId,
            name: source.name,
            mime: source.mime,
            size: source.size,
            hash: source.hash,
            path: source.path,
            offset: source.size,
            state: 'ready',
            createdAt: Date.now(),
            claimed: true,
            sharedBlob: true,
          }
          this.store.saveUpload(bound)
          return bound
        }
      }
    }
    return this.upload(bot, actor, rec.id)
  }
  incoming(bot: BlobScope, actor: string, values: unknown, opts?: { allowGroupPeerReuse?: boolean }): BlobAttachment[] {
    this.owner(bot, actor)
    if (values === undefined) return []
    if (!Array.isArray(values) || values.length > ATTACHMENT_MAX_COUNT) throw new Error('每条消息最多 4 个附件')
    const allowGroupPeerReuse = opts?.allowGroupPeerReuse === true
    return values.map(value => uploadReference(this.resolveIncomingUpload(bot, actor, value, allowGroupPeerReuse)))
      .filter((value, index, all) => all.findIndex(other => other.id === value.id) === index)
  }
  claim(bot: BlobScope, actor: string, values: unknown, opts?: { allowGroupPeerReuse?: boolean }): BlobAttachment[] {
    const refs = this.incoming(bot, actor, values, opts)
    for (const ref of refs) this.store.saveUpload({ ...this.upload(bot, actor, ref.id), claimed: true })
    return refs
  }
  private resolveRef(bot: BlobScope, actor: string, ref: Pick<BlobAttachment, 'id' | 'kind'>): { attachment: BlobAttachment; path: string } {
    this.owner(bot, actor)
    if (ref.kind === 'upload') {
      const upload = this.upload(bot, actor, ref.id)
      return { attachment: uploadReference(upload), path: upload.path }
    }
    throw new Error('附件引用无效')
  }
  bytes(bot: BlobScope, actor: string, ref: Pick<BlobAttachment, 'id' | 'kind'>): { attachment: BlobAttachment; bytes: Buffer; path: string } {
    const { attachment, path } = this.resolveRef(bot, actor, ref)
    const bytes = readFileSync(path)
    if (bytes.length !== attachment.size || sha256(bytes) !== attachment.hash) throw new Error('附件快照已改变，请重新上传或生成')
    return { attachment, bytes, path }
  }
  read(bot: BlobScope, actor: string, ref: Pick<BlobAttachment, 'id' | 'kind'>, offset: number, length: number): { data: string; bytes: number; totalSize: number; eof: boolean } {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 524286) throw new Error('附件读取范围无效')
    const { attachment, path } = this.resolveRef(bot, actor, ref)
    const st = statSync(path)
    if (!st.isFile() || st.size !== attachment.size) throw new Error('附件快照已改变，请重新上传或生成')
    if (offset > st.size) throw new Error('读取位置超过附件长度')
    const toRead = Math.min(length, st.size - offset)
    if (toRead === 0) return { data: '', bytes: 0, totalSize: st.size, eof: true }
    const chunk = Buffer.alloc(toRead)
    const fd = openSync(path, 'r')
    let n = 0
    try {
      n = readSync(fd, chunk, 0, toRead, offset)
    } finally {
      closeSync(fd)
    }
    const sliced = n === toRead ? chunk : chunk.subarray(0, n)
    return { data: sliced.toString('base64'), bytes: sliced.length, totalSize: st.size, eof: offset + sliced.length >= st.size }
  }
}
