import { createHash, randomUUID } from 'node:crypto'
import type { RuntimeAttachment } from './types'
import type { PeerAuth } from './peer'

const DEFAULT_CHUNK = 65536
const MAX_CHUNK = 65536
export type GroupFileWire =
  | { id: string; kind: 'file_read'; requestId: string; messageId: string; attachmentId: string; offset: number; length: number }
  | { id: string; kind: 'file_chunk'; requestId: string; data?: string; error?: string }
export interface GroupFileRequest { botId: string; sourceBotId: string; groupId: string; messageId: string; attachmentId: string }
interface Bindings {
  manifest(botId: string, groupId: string, messageId: string, sourceBotId: string, attachmentId: string): { attachment: RuntimeAttachment; epoch: number }
  authorize(auth: PeerAuth): void
  read(botId: string, groupId: string, attachment: RuntimeAttachment, messageId: string): Buffer
  send(from: string, groupId: string, target: string, event: GroupFileWire): Promise<void>
  timeoutMs?: number
  chunkBytes?: number
}
/** Read-only, encrypted peer chunks. No directory grant, permanent cache or automatic absent-file claim. */
export class GroupFiles {
  private pending = new Map<string, { input: GroupFileRequest; epoch: number; resolve(data: string): void; reject(error: Error): void }>()
  constructor(private readonly bindings: Bindings) {}
  async receive(auth: PeerAuth, event: GroupFileWire): Promise<void> {
    this.bindings.authorize(auth)
    if (event.kind === 'file_chunk') {
      const pending = this.pending.get(event.requestId)
      // A restart or timed-out caller has no read to complete; discard its late response.
      if (!pending) return
      if (pending.input.botId !== auth.targetBotId || pending.input.sourceBotId !== auth.botId || pending.input.groupId !== auth.groupId || pending.epoch !== auth.epoch) throw new Error('附件响应身份不匹配')
      if (event.error) pending.reject(new Error('群附件当前不可读取，不能据此认定不存在'))
      else if (typeof event.data !== 'string' || event.data.length > Math.ceil(MAX_CHUNK / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(event.data)) pending.reject(new Error('附件分段无效'))
      else pending.resolve(event.data)
      return
    }
    let reply: GroupFileWire
    try {
      if (!Number.isSafeInteger(event.offset) || event.offset < 0 || !Number.isSafeInteger(event.length) || event.length < 1 || event.length > MAX_CHUNK) throw new Error('range')
      const { attachment, epoch } = this.bindings.manifest(auth.targetBotId, auth.groupId, event.messageId, auth.targetBotId, event.attachmentId)
      if (epoch !== auth.epoch || event.offset > attachment.size) throw new Error('scope')
      const bytes = this.bindings.read(auth.targetBotId, auth.groupId, attachment, event.messageId)
      if (bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== attachment.hash) throw new Error('snapshot')
      reply = { id: randomUUID(), kind: 'file_chunk', requestId: event.id, data: bytes.subarray(event.offset, event.offset + event.length).toString('base64') }
    } catch { reply = { id: randomUUID(), kind: 'file_chunk', requestId: event.id, error: 'unavailable' } }
    await this.bindings.send(auth.targetBotId, auth.groupId, auth.botId, reply)
  }
  async fetch(input: GroupFileRequest): Promise<{ attachment: RuntimeAttachment; bytes: Buffer }> {
    if (this.pending.size >= 8) throw new Error('附件读取繁忙，请稍后重试')
    const { attachment, epoch } = this.bindings.manifest(input.botId, input.groupId, input.messageId, input.sourceBotId, input.attachmentId)
    if (!Number.isSafeInteger(attachment.size) || attachment.size < 0 || attachment.size > 10 * 1024 * 1024 || attachment.botId !== input.sourceBotId) throw new Error('附件清单无效')
    const chunkSize = Math.max(1024, Math.min(MAX_CHUNK, this.bindings.chunkBytes ?? DEFAULT_CHUNK))
    const chunks: Buffer[] = []
    for (let offset = 0; offset < attachment.size || offset === 0; offset += chunkSize) {
      const current = this.bindings.manifest(input.botId, input.groupId, input.messageId, input.sourceBotId, input.attachmentId)
      if (current.epoch !== epoch || JSON.stringify(current.attachment) !== JSON.stringify(attachment)) throw new Error('附件来源或权限已变化')
      const id = randomUUID(), length = Math.min(chunkSize, Math.max(1, attachment.size - offset))
      const data = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('附件来源离线或响应未确认，不能认定没有附件')), this.bindings.timeoutMs ?? 8000)
        this.pending.set(id, { input, epoch, resolve: data => { clearTimeout(timer); resolve(data) }, reject: error => { clearTimeout(timer); reject(error) } })
        void this.bindings.send(input.botId, input.groupId, input.sourceBotId, { id, kind: 'file_read', requestId: id, messageId: input.messageId, attachmentId: input.attachmentId, offset, length }).catch(() => { clearTimeout(timer); reject(new Error('附件传输未确认')) })
      }).finally(() => this.pending.delete(id))
      const chunk = Buffer.from(data, 'base64')
      if (chunk.length !== Math.min(chunkSize, attachment.size - offset)) throw new Error('附件内容不完整')
      chunks.push(chunk)
    }
    const current = this.bindings.manifest(input.botId, input.groupId, input.messageId, input.sourceBotId, input.attachmentId)
    const bytes = Buffer.concat(chunks)
    if (current.epoch !== epoch || JSON.stringify(current.attachment) !== JSON.stringify(attachment) || bytes.length !== attachment.size || createHash('sha256').update(bytes).digest('hex') !== attachment.hash) throw new Error('附件完整性校验失败')
    return { attachment, bytes }
  }
}
