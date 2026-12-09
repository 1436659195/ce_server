import { describe, test, expect } from 'bun:test'
import { PtyRingBuffer } from '../src/cli/pty-ring-buffer'

describe('PtyRingBuffer', () => {
  test('按顺序保留原始 ANSI 字节并在超限时淘汰最旧内容', () => {
    const ring = new PtyRingBuffer(16)
    ring.append(Buffer.from('\x1b[32mhello\x1b[0m')) // 14 bytes
    expect(ring.byteLength).toBe(14)
    expect(ring.snapshot().toString('utf8')).toBe('\x1b[32mhello\x1b[0m')

    ring.append(Buffer.from('123456')) // +6 = 20 -> drop oldest 4 bytes
    expect(ring.byteLength).toBe(16)
    expect(ring.snapshot().toString('utf8')).toBe('mhello\x1b[0m123456')
  })

  test('单块超过 maxBytes 时只保留尾部且保持 UTF-8 字符边界完整', () => {
    // 每个中文字符 3 字节: '一二三四五' = 15 字节; 限制 10 字节应自动跳过残留续字节, 输出完整 3 个字('三四五' = 9 字节)
    const ring = new PtyRingBuffer(10)
    ring.append(Buffer.from('一二三四五', 'utf8'))
    const text = ring.snapshot().toString('utf8')
    expect(text).toBe('三四五')
    expect(text.includes('\uFFFD')).toBe(false)
  })

  test('多块追加触发部分裁切时不截断 UTF-8 多字节字符', () => {
    const ring = new PtyRingBuffer(8)
    ring.append(Buffer.from('你好世界', 'utf8')) // 12 bytes -> 保留 '世界' (6 bytes)
    expect(ring.snapshot().toString('utf8')).toBe('世界')
    ring.append(Buffer.from('AB', 'utf8')) // 8 bytes -> '世界AB'
    expect(ring.snapshot().toString('utf8')).toBe('世界AB')
    ring.append(Buffer.from('CD', 'utf8')) // 10 -> drop 2 bytes inside '世', skip 3rd byte -> '界ABCD' (7 bytes)
    const out = ring.snapshot().toString('utf8')
    expect(out).toBe('界ABCD')
    expect(out.includes('\uFFFD')).toBe(false)
  })

  test('clear 清空全部缓冲', () => {
    const ring = new PtyRingBuffer(64)
    ring.append(Buffer.from('abc'))
    ring.clear()
    expect(ring.byteLength).toBe(0)
    expect(ring.snapshot().byteLength).toBe(0)
  })
})
