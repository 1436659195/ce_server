/**
 * 终端原始 ANSI 字节环形缓冲。
 *
 * 相比 term-buffers.ts(剥离 ANSI、仅留纯文本给管家读),本缓冲保留完整原始控制序列,
 * 用于手机/前端关 App 重开、断网重连或 ce daemon 重启后回放终端历史与当前画面。
 * 淘汰旧头部字节时自动跳过 UTF-8 续字节(0x80..0xbf),避免回放首字节落入多字节字符中间导致乱码。
 */
export const DEFAULT_PTY_RING_BYTES = 512 * 1024

export class PtyRingBuffer {
  private chunks: Buffer[] = []
  private totalBytes = 0

  constructor(private readonly maxBytes: number = DEFAULT_PTY_RING_BYTES) {}

  get byteLength(): number {
    return this.totalBytes
  }

  /** 追加一段终端输出字节,超限时从头部淘汰并保持 UTF-8 边界对齐。 */
  append(data: Uint8Array | Buffer): void {
    if (data.byteLength === 0 || this.maxBytes <= 0) return
    const buf = Buffer.from(data)
    if (buf.byteLength >= this.maxBytes) {
      const sliced = trimUtf8LeadingContinuation(buf.subarray(buf.byteLength - this.maxBytes))
      this.chunks = sliced.byteLength > 0 ? [Buffer.from(sliced)] : []
      this.totalBytes = sliced.byteLength
      return
    }
    this.chunks.push(buf)
    this.totalBytes += buf.byteLength
    this.evictOverflow()
  }

  /** 获取当前完整历史快照(按写入顺序拼接)。 */
  snapshot(): Buffer {
    if (this.chunks.length === 0) return Buffer.alloc(0)
    if (this.chunks.length === 1) return Buffer.from(this.chunks[0]!)
    return Buffer.concat(this.chunks, this.totalBytes)
  }

  clear(): void {
    this.chunks = []
    this.totalBytes = 0
  }

  private evictOverflow(): void {
    let overflow = this.totalBytes - this.maxBytes
    while (overflow > 0 && this.chunks.length > 0) {
      const head = this.chunks[0]!
      if (head.byteLength <= overflow) {
        this.chunks.shift()
        this.totalBytes -= head.byteLength
        overflow -= head.byteLength
      } else {
        const trimmed = trimUtf8LeadingContinuation(head.subarray(overflow))
        const removed = head.byteLength - trimmed.byteLength
        if (trimmed.byteLength === 0) {
          this.chunks.shift()
        } else {
          this.chunks[0] = Buffer.from(trimmed)
        }
        this.totalBytes -= removed
        overflow = 0
      }
    }
  }
}

/** 跳过开头残留的 UTF-8 continuation bytes(10xxxxxx),最多跳过 3 字节。 */
function trimUtf8LeadingContinuation(buf: Buffer): Buffer {
  let i = 0
  while (i < buf.byteLength && i < 3 && (buf[i]! & 0xc0) === 0x80) i++
  return i > 0 ? buf.subarray(i) : buf
}
