import { createHash } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { BlobService, type BlobAttachment, type BlobScope, type BlobStore, type BlobUpload } from '../messaging/blob-service'
import type { BotRuntimeStore } from './store'
import type { RuntimeArtifact, RuntimeAttachment, RuntimeBot, RuntimeUpload } from './types'
export { ATTACHMENT_MAX_BYTES, ATTACHMENT_CHUNK_BYTES, ATTACHMENT_MAX_COUNT, attachmentName, attachmentMime, safeExtension } from '../messaging/blob-service'

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const scope = (bot: RuntimeBot): BlobScope => ({ accountId: bot.botId, roomId: bot.groupId, ownerId: bot.ownerPhoneId })
function blobUpload(upload: RuntimeUpload): BlobUpload {
  const { botId, groupId, ownerPhoneId, ...rest } = upload
  return { ...rest, accountId: botId, roomId: groupId, ownerId: ownerPhoneId }
}
function runtimeUpload(upload: BlobUpload): RuntimeUpload {
  const { accountId, roomId, ownerId, ...rest } = upload
  return { ...rest, botId: accountId, groupId: roomId, ownerPhoneId: ownerId }
}
function runtimeAttachment(file: BlobAttachment): RuntimeAttachment {
  const { accountId, mirrors, ...rest } = file
  return { ...rest, botId: accountId, ...(mirrors ? { mirrors: mirrors.map(({accountId,id}) => ({botId:accountId,id})) } : {}) }
}
function incomingReferences(values: unknown): unknown {
  if (!Array.isArray(values)) return values
  return values.map(value => {
    if (!value || typeof value !== 'object') return value
    const { botId, mirrors, ...rest } = value
    return { ...rest, accountId: rest.accountId ?? botId, ...(Array.isArray(mirrors) ? {mirrors: mirrors.map(m => m && typeof m === 'object' ? {...m,accountId:m.accountId ?? m.botId} : m)} : {}) }
  })
}

export function artifactReference(a: RuntimeArtifact): RuntimeAttachment {
  return { id: a.id, kind: 'artifact', botId: a.botId, name: a.name ?? a.title, mime: a.mime, size: a.size, hash: a.hash }
}
/** Runtime compatibility adapter. Generic upload bytes and lifecycle belong to BlobService. */
export class BotAttachmentFiles {
  private readonly files: BlobService
  constructor(root: string, private readonly store: BotRuntimeStore, shared?: BlobService) {
    // Production imports every legacy account before sharing the new ledger. The
    // fallback adapter remains useful for older embedders and isolated runtime tests.
    const primary = shared?.store
    const remember = (record: BlobUpload | undefined): BlobUpload | undefined => {
      if (record) store.saveUpload(runtimeUpload(record))
      return record
    }
    const find = (id: string): BlobUpload | undefined => {
      const record = primary?.upload(id)
      if (record) return remember(record)
      const legacy = store.upload(id)
      if (!legacy) return undefined
      const converted = blobUpload(legacy)
      primary?.saveUpload(converted)
      return converted
    }
    const records = (accountId: string): BlobUpload[] => {
      for (const legacy of store.uploads(accountId)) if (primary && !primary.upload(legacy.id)) primary.saveUpload(blobUpload(legacy))
      return primary ? primary.uploads(accountId).map(record => remember(record)!) : store.uploads(accountId).map(blobUpload)
    }
    const bridge: BlobStore = {
      upload: find,
      uploads: records,
      saveUpload(record) { primary?.saveUpload(record); store.saveUpload(runtimeUpload(record)) },
      uploadsByOwnerHash(ownerId,hash) {
        const legacy = store.uploadsByOwnerHash(ownerId,hash)
        for (const record of legacy) if (primary && !primary.upload(record.id)) primary.saveUpload(blobUpload(record))
        return primary ? primary.uploadsByOwnerHash(ownerId,hash) : legacy.map(blobUpload)
      },
      countUploadsByPath(path,excludeId) { return primary ? primary.countUploadsByPath(path,excludeId) : store.countUploadsByPath(path,excludeId) },
    }
    this.files = new BlobService(root, bridge)
  }
  uploadMetadata(id: string): RuntimeUpload | undefined {
    const record = this.files.store.upload(id)
    return record ? runtimeUpload(record) : undefined
  }
  begin(bot: RuntimeBot, actor: string, p: Parameters<BlobService['begin']>[2]) {
    const result = this.files.begin(scope(bot),actor,p)
    return { ...result, ...(result.attachment ? {attachment:runtimeAttachment(result.attachment)} : {}) }
  }
  inline(bot: RuntimeBot, actor: string, p: Parameters<BlobService['inline']>[2]): RuntimeAttachment {
    return runtimeAttachment(this.files.inline(scope(bot),actor,p))
  }
  chunk(bot: RuntimeBot, actor: string, p: Parameters<BlobService['chunk']>[2]) { return this.files.chunk(scope(bot),actor,p) }
  finish(bot: RuntimeBot, actor: string, p: Parameters<BlobService['finish']>[2]): RuntimeAttachment { return runtimeAttachment(this.files.finish(scope(bot),actor,p)) }
  cancel(bot: RuntimeBot, actor: string, id: string): void { this.files.cancel(scope(bot),actor,id) }
  gcUnreferencedPaths(paths: string[]): void { this.files.gcUnreferencedPaths(paths) }
  incoming(bot: RuntimeBot, actor: string, values: unknown, opts?: {allowGroupPeerReuse?:boolean}): RuntimeAttachment[] {
    return this.files.incoming(scope(bot),actor,incomingReferences(values),opts).map(runtimeAttachment)
  }
  claim(bot: RuntimeBot, actor: string, values: unknown, opts?: {allowGroupPeerReuse?:boolean}): RuntimeAttachment[] {
    return this.files.claim(scope(bot),actor,incomingReferences(values),opts).map(runtimeAttachment)
  }
  private artifact(bot: RuntimeBot, actor: string, ref: Pick<RuntimeAttachment,'id'|'kind'>): {attachment:RuntimeAttachment;path:string} {
    if (!actor || actor !== bot.ownerPhoneId) throw new Error('只有 owner 可以操作此 Bot 的附件')
    if (ref.kind !== 'artifact') throw new Error('附件引用无效')
    const artifact = this.store.artifact(ref.id)
    if (!artifact || artifact.botId !== bot.botId) throw new Error('成果不存在或无权访问')
    return {attachment:artifactReference(artifact),path:artifact.path}
  }
  bytes(bot: RuntimeBot, actor: string, ref: Pick<RuntimeAttachment,'id'|'kind'>): {attachment:RuntimeAttachment;bytes:Buffer;path:string} {
    if (ref.kind === 'upload') {
      const value = this.files.bytes(scope(bot),actor,{kind:'upload',id:ref.id})
      return {...value,attachment:runtimeAttachment(value.attachment)}
    }
    const {attachment,path} = this.artifact(bot,actor,ref)
    const bytes = readFileSync(path)
    if (bytes.length !== attachment.size || sha256(bytes) !== attachment.hash) throw new Error('附件快照已改变，请重新上传或生成')
    return {attachment,path,bytes}
  }
  read(bot: RuntimeBot, actor: string, ref: Pick<RuntimeAttachment, 'id' | 'kind'>, offset: number, length: number): { data: string; bytes: number; totalSize: number; eof: boolean } {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 524286) throw new Error('附件读取范围无效')
    if (ref.kind === 'upload') return this.files.read(scope(bot), actor, {kind:'upload',id:ref.id}, offset, length)
    const { attachment, path } = this.artifact(bot, actor, ref)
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
