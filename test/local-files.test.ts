import { describe, test, expect } from 'bun:test'
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLocalFileBackend, MAX_READFILE_BYTES, resolveInRoot } from '../src/cli/local-files'
import { resolveOsRoot } from '../src/cli/paths'

function withTempRoot(fn: (root: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), 'ce-local-files-'))
    try {
      await fn(root)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

describe('resolveInRoot & resolveOsRoot', () => {
  test('允许根目录与子路径，拒绝 .. 穿越', () => {
    const root = '/tmp/ce-root-test'
    expect(resolveInRoot(root, '/')).toBe(root)
    expect(resolveInRoot(root, '')).toBe(root)
    expect(resolveInRoot(root, '/a/b.txt')).toBe('/tmp/ce-root-test/a/b.txt')
    expect(() => resolveInRoot(root, '/../../etc/passwd')).toThrow('路径越界')
    expect(() => resolveInRoot(root, '../ce-root-test2/x')).toThrow('路径越界')
  })

  test('支持系统根 / 自身', () => {
    expect(resolveInRoot('/', '/')).toBe('/')
    expect(resolveInRoot('/', '/tmp')).toBe('/tmp')
  })

  test('resolveOsRoot 配置根存在优先，不存在回退 cwd 根', () => {
    expect(resolveOsRoot('D:\\', 'C:\\', () => true)).toBe('D:\\')
    expect(resolveOsRoot('E:\\', 'C:\\', () => false)).toBe('C:\\')
    expect(resolveOsRoot(undefined, '/', () => { throw new Error('不应探测') })).toBe('/')
  })
})

describe('LocalFileBackend', () => {
  test('listDir 返回对齐契约的目录结构并容忍损坏符号链接', withTempRoot(async (root) => {
    mkdirSync(join(root, 'sub'))
    writeFileSync(join(root, 'hello.ts'), 'const x = 1\n')
    symlinkSync(join(root, 'does-not-exist'), join(root, 'broken-link'))

    const fsb = createLocalFileBackend(root)
    const dir = await fsb.listDir('/')
    expect(dir.type).toBe('directory')
    expect(dir.path).toBe('')
    expect(dir.content.map((e) => e.name)).toEqual(['broken-link', 'hello.ts', 'sub'])
    const tsEntry = dir.content.find((e) => e.name === 'hello.ts')!
    expect(tsEntry.type).toBe('file')
    expect(tsEntry.path).toBe('hello.ts')
    expect(tsEntry.size).toBe(12)
    expect(tsEntry.mimetype).toBe('text/typescript')
    const subEntry = dir.content.find((e) => e.name === 'sub')!
    expect(subEntry.type).toBe('directory')
    expect(subEntry.mimetype).toBeNull()
  }))

  test('readFile 区分 UTF-8 文本与二进制，并跳过超大文件直返 tooLarge', withTempRoot(async (root) => {
    writeFileSync(join(root, 'note.md'), '你好，世界')
    writeFileSync(join(root, 'bin.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    writeFileSync(join(root, 'huge.bin'), Buffer.alloc(MAX_READFILE_BYTES + 16, 0x41))

    const fsb = createLocalFileBackend(root)
    const text = await fsb.readFile('/note.md')
    expect(text.format).toBe('text')
    expect(text.content).toBe('你好，世界')
    expect(text.mimetype).toBe('text/markdown')

    const bin = await fsb.readFile('/bin.png')
    expect(bin.format).toBe('base64')
    expect(Buffer.from(bin.content, 'base64')).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
    expect(bin.mimetype).toBe('image/png')

    const huge = await fsb.readFile('/huge.bin')
    expect(huge.tooLarge).toBe(true)
    expect(huge.content).toBe('')
    expect(huge.size).toBe(MAX_READFILE_BYTES + 16)
  }))

  test('createDir / saveFile / renameFile / deleteFile 完整增删改流程', withTempRoot(async (root) => {
    const fsb = createLocalFileBackend(root)
    await fsb.createDir('/a/b')
    await fsb.saveFile('/a/b/doc.txt', 'hello', 'text')
    await fsb.saveFile('/a/b/raw.bin', Buffer.from([1, 2, 3]).toString('base64'), 'base64')

    expect((await fsb.readFile('/a/b/doc.txt')).content).toBe('hello')
    await fsb.renameFile('/a/b/doc.txt', 'a/b/doc2.txt')
    expect(existsSync(join(root, 'a/b/doc.txt'))).toBe(false)
    expect((await fsb.readFile('/a/b/doc2.txt')).content).toBe('hello')

    await fsb.deleteFile('/a')
    expect(existsSync(join(root, 'a'))).toBe(false)
    await expect(fsb.deleteFile('/')).rejects.toThrow('不能删除工作根目录')
  }))

  test('readFileRange 支持定点分段读取且正确报告 eof', withTempRoot(async (root) => {
    writeFileSync(join(root, 'data.bin'), Buffer.from('0123456789'))
    const fsb = createLocalFileBackend(root)

    const p1 = await fsb.readFileRange('/data.bin', 0, 4)
    expect(Buffer.from(p1.data, 'base64').toString()).toBe('0123')
    expect(p1.totalSize).toBe(10)
    expect(p1.bytes).toBe(4)
    expect(p1.eof).toBe(false)

    const p2 = await fsb.readFileRange('/data.bin', 8, 10)
    expect(Buffer.from(p2.data, 'base64').toString()).toBe('89')
    expect(p2.bytes).toBe(2)
    expect(p2.eof).toBe(true)
  }))
})
