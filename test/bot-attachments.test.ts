import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotAttachmentFiles } from '../src/cli/bot-runtime/attachments'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'

const cleanup: Array<() => void> = []
afterEach(() => { for (const f of cleanup.splice(0)) f() })
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ce-attachment-'))
  let store = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  let files = new BotAttachmentFiles(root, store)
  const bot = { botId: 'bot-a', groupId: 'dm-a', ownerPhoneId: 'owner' } as RuntimeBot
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  return { root, bot, get store() { return store }, get files() { return files }, restart() { store.close(); store = new BotRuntimeStore(join(root, 'runtime.sqlite')); files = new BotAttachmentFiles(root, store) } }
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
function uploaded(f: ReturnType<typeof fixture>, name = '材料.txt', bytes = Buffer.from('用户提供的材料')) {
  const upload = f.files.begin(f.bot, 'owner', { requestId: crypto.randomUUID(), name, size: bytes.length, mime: 'text/plain' })
  f.files.chunk(f.bot, 'owner', { uploadId: upload.id, offset: 0, data: bytes.toString('base64') })
  return f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: hash(bytes) })
}

test('分段上传在重启后可续传；重复分段不重复写入，完成后读取原字节', () => {
  const f = fixture(); const bytes = Buffer.from('你好，上传的正文')
  const begin = { requestId: 'request-one', name: '材料.txt', size: bytes.length, mime: 'text/plain' }
  const upload = f.files.begin(f.bot, 'owner', begin)
  expect(f.files.begin(f.bot, 'owner', begin).id).toBe(upload.id)
  const part = { uploadId: upload.id, offset: 0, data: bytes.subarray(0, 6).toString('base64') }
  expect(f.files.chunk(f.bot, 'owner', part).offset).toBe(6)
  expect(f.files.chunk(f.bot, 'owner', part).offset).toBe(6)
  f.restart()
  f.files.chunk(f.bot, 'owner', { uploadId: upload.id, offset: 6, data: bytes.subarray(6).toString('base64') })
  const ref = f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: hash(bytes) })
  expect(f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: hash(bytes) })).toEqual(ref)
  expect(f.files.read(f.bot, 'owner', ref, 0, 6)).toMatchObject({ bytes: 6, totalSize: bytes.length, eof: false })
  const first = f.files.read(f.bot, 'owner', ref, 0, 6)
  const rest = f.files.read(f.bot, 'owner', ref, 6, 256 * 1024)
  expect(Buffer.concat([Buffer.from(first.data, 'base64'), Buffer.from(rest.data, 'base64')])).toEqual(bytes)
})
test('未完成、哈希错误、越界分段及覆盖已完成附件均拒绝', () => {
  const f = fixture(); const bytes = Buffer.from('hello')
  const upload = f.files.begin(f.bot, 'owner', { requestId: 'r', name: 'x.txt', size: 5, mime: 'text/plain' })
  expect(() => f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: hash(bytes) })).toThrow()
  expect(() => f.files.chunk(f.bot, 'owner', { uploadId: upload.id, offset: 2, data: bytes.toString('base64') })).toThrow()
  f.files.chunk(f.bot, 'owner', { uploadId: upload.id, offset: 0, data: bytes.toString('base64') })
  expect(() => f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: '0'.repeat(64) })).toThrow()
  const ref = f.files.finish(f.bot, 'owner', { uploadId: upload.id, hash: hash(bytes) })
  expect(() => f.files.chunk(f.bot, 'owner', { uploadId: upload.id, offset: 0, data: Buffer.from('other').toString('base64') })).toThrow()
  expect(f.files.read(f.bot, 'owner', ref, 0, 100).data).toBe(bytes.toString('base64'))
})
test('附件绑定 owner、Bot 和私聊；忽略客户端伪造的名称与文件类型', () => {
  const f = fixture(); const ref = uploaded(f)
  expect(() => f.files.incoming(f.bot, 'stranger', [ref])).toThrow()
  expect(() => f.files.incoming({ ...f.bot, botId: 'bot-b' }, 'owner', [ref])).toThrow()
  expect(() => f.files.incoming({ ...f.bot, groupId: 'other-dm' }, 'owner', [ref])).toThrow()
  expect(() => f.files.read(f.bot, 'stranger', ref, 0, 10)).toThrow()
  expect(f.files.incoming(f.bot, 'owner', [{ ...ref, name: '伪造.png', mime: 'image/png' }])[0]).toEqual(ref)
  expect(() => f.files.incoming(f.bot, 'owner', [{ ...ref, kind: 'artifact' }])).toThrow()
})
test('同名材料不覆盖，安全文件名校验；超过大小或数量上限明确拒绝', () => {
  const f = fixture(); const one = uploaded(f); const two = uploaded(f)
  expect(one.id).not.toBe(two.id)
  expect(f.store.upload(one.id)?.path).not.toBe(f.store.upload(two.id)?.path)
  expect(readFileSync(f.store.upload(one.id)!.path, 'utf8')).toBe('用户提供的材料')
  for (const name of ['../x.txt', '/etc/passwd', 'x\\evil', '\0bad']) expect(() => f.files.begin(f.bot, 'owner', { requestId: name, name, size: 1, mime: 'text/plain' })).toThrow()
  expect(() => f.files.begin(f.bot, 'owner', { requestId: 'big', name: 'big.bin', size: 10 * 1024 * 1024 + 1, mime: 'application/octet-stream' })).toThrow()
  expect(() => f.files.incoming(f.bot, 'owner', [one, two, one, two, one])).toThrow()
})
test('发送后附件不可取消；未发送的可取消，取消后不能继续或读取', () => {
  const f = fixture(); const used = uploaded(f)
  f.files.claim(f.bot, 'owner', [used])
  expect(() => f.files.cancel(f.bot, 'owner', used.id)).toThrow()
  const unused = uploaded(f)
  f.files.cancel(f.bot, 'owner', unused.id)
  expect(() => f.files.read(f.bot, 'owner', unused, 0, 10)).toThrow()
  expect(() => f.files.incoming(f.bot, 'owner', [unused])).toThrow()
})
test('扩展名与声明不能伪造图片；真实 PNG 按字节识别', () => {
  const f = fixture()
  const fake = uploaded(f, 'not-an-image.png', Buffer.from('<script>alert(1)</script>'))
  expect(fake.mime).not.toStartWith('image/')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64')
  const image = uploaded(f, '图片.png', png)
  expect(image.mime).toBe('image/png')
  expect(f.store.upload(image.id)?.path.endsWith('.png')).toBe(true)
})

test('inline 1-RTT 直传、同 owner 跨 Bot 秒传复用与不同 owner 物理隔离', () => {
  const f = fixture()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64')
  const h = hash(png)

  // 1. owner A 在 bot-a 上通过 inline 1-RTT 直传
  const refA = f.files.inline(f.bot, 'owner', {
    requestId: 'inline-1',
    name: '截图.png',
    mime: 'image/png',
    size: png.length,
    hash: h,
    data: png.toString('base64'),
  })
  expect(refA.mime).toBe('image/png')
  const upA = f.store.upload(refA.id)!
  expect(upA.path.endsWith('.png')).toBe(true)
  expect(upA.path).toContain('/blobs/owner/')

  // 2. owner A 在 bot-b 上带 hash begin 触发秒传，共享物理 blob 但独立授权记录
  const botB = { botId: 'bot-b', groupId: 'dm-b', ownerPhoneId: 'owner' } as RuntimeBot
  const dedup = f.files.begin(botB, 'owner', {
    requestId: 'dedup-1',
    name: '截图副本.png',
    mime: 'image/png',
    size: png.length,
    hash: h,
  })
  expect(dedup.deduped).toBe(true)
  expect(dedup.attachment?.id).toBe(dedup.id)
  const upB = f.store.upload(dedup.id)!
  expect(upB.path).toBe(upA.path)

  // 3. 不同 owner B 绝对不能命中 owner A 的 blob 或触发秒传，且物理路径隔离
  const botOther = { botId: 'bot-other', groupId: 'dm-other', ownerPhoneId: 'other-user' } as RuntimeBot
  const otherBegin = f.files.begin(botOther, 'other-user', {
    requestId: 'other-1',
    name: '截图.png',
    mime: 'image/png',
    size: png.length,
    hash: h,
  })
  expect(otherBegin.deduped).toBeUndefined()
  expect(otherBegin.offset).toBe(0)
  f.files.chunk(botOther, 'other-user', { uploadId: otherBegin.id, offset: 0, data: png.toString('base64') })
  const refOther = f.files.finish(botOther, 'other-user', { uploadId: otherBegin.id, hash: h })
  const upOther = f.store.upload(refOther.id)!
  expect(upOther.path).toContain('/blobs/other-user/')
  expect(upOther.path).not.toBe(upA.path)

  // 4. 取消 bot-a 的引用，不影响 bot-b 读取共享 blob；全部取消后物理文件被 GC 删除
  f.files.cancel(f.bot, 'owner', refA.id)
  expect(f.files.read(botB, 'owner', dedup.attachment!, 0, 1024).bytes).toBe(png.length)
  f.files.cancel(botB, 'owner', dedup.id)
  expect(() => readFileSync(upA.path)).toThrow()
})

test('chunk 禁止超前乱序，支持断点比对；read 局部偏移读取准确', () => {
  const f = fixture()
  const payload = Buffer.from('0123456789abcdef'.repeat(20))
  const h = hash(payload)
  const started = f.files.begin(f.bot, 'owner', { requestId: 'range-1', name: 'data.txt', mime: 'text/plain', size: payload.length, hash: h })
  expect(() => f.files.chunk(f.bot, 'owner', { uploadId: started.id, offset: 10, data: payload.subarray(10, 20).toString('base64') })).toThrow()
  f.files.chunk(f.bot, 'owner', { uploadId: started.id, offset: 0, data: payload.subarray(0, 64).toString('base64') })
  // 断点重传已接收片段：一致放行，不一致拒绝
  expect(f.files.chunk(f.bot, 'owner', { uploadId: started.id, offset: 16, data: payload.subarray(16, 48).toString('base64') }).offset).toBe(64)
  expect(() => f.files.chunk(f.bot, 'owner', { uploadId: started.id, offset: 16, data: Buffer.from('xxxx').toString('base64') })).toThrow()
  f.files.chunk(f.bot, 'owner', { uploadId: started.id, offset: 64, data: payload.subarray(64).toString('base64') })
  const ref = f.files.finish(f.bot, 'owner', { uploadId: started.id, hash: h })
  const mid = f.files.read(f.bot, 'owner', ref, 100, 50)
  expect(mid).toMatchObject({ bytes: 50, totalSize: payload.length, eof: false })
  expect(Buffer.from(mid.data, 'base64').equals(payload.subarray(100, 150))).toBe(true)
})

function serviceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'ce-att-svc-'))
  const store = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  const bots = new Map<string, RuntimeBot>([
    ['bot-a', { botId: 'bot-a', name: 'BotA', groupId: 'dm-a', ownerPhoneId: 'owner', sourceCwd: root, directory: root, platform: 'claude', workerAccessMode: 'full-access', policyRevision: 1 } as RuntimeBot],
    ['bot-b', { botId: 'bot-b', name: 'BotB', groupId: 'dm-b', ownerPhoneId: 'owner', sourceCwd: root, directory: root, platform: 'claude', workerAccessMode: 'full-access', policyRevision: 1 } as RuntimeBot],
    ['bot-other', { botId: 'bot-other', name: 'BotOther', groupId: 'dm-other', ownerPhoneId: 'other-owner', sourceCwd: root, directory: root, platform: 'claude', workerAccessMode: 'full-access', policyRevision: 1 } as RuntimeBot],
  ])
  for (const b of bots.values()) {
    store.saveSettings({ botId: b.botId, mode: 'router-worker', revision: 1, profile: 'test', model: '' })
    store.conversations.save({
      id: 'g-multi',
      botId: b.botId,
      ownerPhoneId: b.ownerPhoneId,
      kind: 'group',
      name: '协作群',
      active: true,
      epoch: 1,
      revision: 1,
      fromSeq: 0,
      roles: [],
    })
  }
  const service = new BotRuntimeService({
    store,
    rootDir: root,
    getBot: id => {
      const bot = bots.get(id)
      if (!bot) throw new Error(`missing bot ${id}`)
      return bot
    },
    sendReply: async () => {},
    checkAccess: async bot => ({ directory: bot.directory, permissions: bot.permissions, revision: 1 }),
    openTools: () => ({ call: async () => '', close: () => {} }),
    routerQuietMs: 60_000,
    routerMaxWaitMs: 60_000,
  })
  cleanup.push(() => {
    void service.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const authors = new Map([['m_human', 'owner'], ['m_other_human', 'other-owner']])
  service.configureGroupChat({
    verifyGroupObservation(id, input) {
      return input.groupId === 'g-multi' && bots.has(id) && input.conversationEpoch === 1 &&
        input.sourceMessageRef === 'g-multi:' + input.seq && input.author === 'human' &&
        authors.get(input.memberId) === input.senderId && input.createdAt === input.seq
    },
    async publishActivity() {},
    readBlackboard: () => undefined,
  })
  return { root, store, bots, service }
}

test('群聊 >256 KiB 大图经 service.upload 分段 begin/chunk/finish、读取及 cancel 均可正常完成', () => {
  const { service, bots } = serviceFixture()
  const payload = Buffer.alloc(300 * 1024)
  for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251
  const h = hash(payload)

  const begin = service.upload('bot-a', 'owner', {
    action: 'begin',
    requestId: 'grp-big-1',
    name: 'large-diagram.png',
    mime: 'image/png',
    size: payload.length,
    hash: h,
    groupId: 'g-multi',
  }) as { id: string; offset: number }
  expect(begin.offset).toBe(0)

  const chunkSize = 256 * 1024
  const c1 = service.upload('bot-a', 'owner', {
    action: 'chunk',
    uploadId: begin.id,
    offset: 0,
    data: payload.subarray(0, chunkSize).toString('base64'),
  }) as { offset: number }
  expect(c1.offset).toBe(chunkSize)

  // Duplicate chunk retry must also work in group chat
  const c1Retry = service.upload('bot-a', 'owner', {
    action: 'chunk',
    uploadId: begin.id,
    offset: 0,
    data: payload.subarray(0, chunkSize).toString('base64'),
  }) as { offset: number }
  expect(c1Retry.offset).toBe(chunkSize)

  const c2 = service.upload('bot-a', 'owner', {
    action: 'chunk',
    uploadId: begin.id,
    offset: chunkSize,
    data: payload.subarray(chunkSize).toString('base64'),
  }) as { offset: number }
  expect(c2.offset).toBe(payload.length)

  const ref = service.upload('bot-a', 'owner', {
    action: 'finish',
    uploadId: begin.id,
    hash: h,
  }) as { id: string; kind: 'upload'; botId: string; name: string; mime: string; size: number; hash: string }
  expect(ref.hash).toBe(h)
  expect(ref.size).toBe(payload.length)

  const received = service.receive('bot-a', {
    groupId: 'g-multi',
    seq: 1,
    sourceMessageRef: 'g-multi:1', author: 'human', conversationEpoch: 1,
    text: '大图分片测试',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 1,
    mentioned: true,
    attachments: [ref],
  })
  expect(received.state).toBe('pending')
  expect(received.attachments?.[0]?.id).toBe(ref.id)

  const read = service.readAttachment('bot-a', 'owner', { id: ref.id, kind: 'upload' }, 0, payload.length, 'g-multi')
  expect(Buffer.from(read.data, 'base64').equals(payload)).toBe(true)

  // Cancel draft created in group chat and verify it frees pending quota
  const draft = service.upload('bot-a', 'owner', {
    action: 'begin',
    requestId: 'grp-cancel-1',
    name: 'draft.bin',
    mime: 'application/octet-stream',
    size: 4,
    groupId: 'g-multi',
  }) as { id: string }
  expect(service.upload('bot-a', 'owner', { action: 'cancel', uploadId: draft.id })).toEqual({ cancelled: true })
  expect(() => service.upload('bot-a', 'owner', { action: 'chunk', uploadId: draft.id, offset: 0, data: Buffer.from('test').toString('base64') })).toThrow()

  // Stale expired group draft should not block DM begin cleanup
  const stale = service.upload('bot-a', 'owner', {
    action: 'begin',
    requestId: 'grp-stale-1',
    name: 'stale.txt',
    mime: 'text/plain',
    size: 4,
    groupId: 'g-multi',
  }) as { id: string }
  const staleRec = service.store.upload(stale.id)!
  service.store.saveUpload({ ...staleRec, createdAt: Date.now() - 25 * 3600_000 })
  const dmBegin = service.upload('bot-a', 'owner', {
    action: 'begin',
    requestId: 'dm-after-stale',
    name: 'ok.txt',
    mime: 'text/plain',
    size: 3,
  }) as { id: string }
  expect(dmBegin.id).toBeTruthy()
  expect(service.store.upload(stale.id)?.state).toBe('cancelled')
  void bots
})

test('多数字人群聊中，其他成员 Bot 可通过 mirrors 或同机 Per-Owner 绑定认领群附件，跨主人与跨会话仍严格隔离', () => {
  const { service } = serviceFixture()
  const payload = Buffer.from('group shared screenshot bytes')
  const h = hash(payload)

  // 1. Both bots upload in g-multi -> BotB claims via mirrors
  const refA1 = service.upload('bot-a', 'owner', {
    action: 'inline',
    requestId: 'multi-a1',
    name: 'shot.png',
    mime: 'image/png',
    size: payload.length,
    hash: h,
    data: payload.toString('base64'),
    groupId: 'g-multi',
  }) as any
  const refB1 = service.upload('bot-b', 'owner', {
    action: 'inline',
    requestId: 'multi-b1',
    name: 'shot.png',
    mime: 'image/png',
    size: payload.length,
    hash: h,
    data: payload.toString('base64'),
    groupId: 'g-multi',
  }) as any

  const inboxB1 = service.receive('bot-b', {
    groupId: 'g-multi',
    seq: 10,
    sourceMessageRef: 'g-multi:10', author: 'human', conversationEpoch: 1,
    text: '@BotB 看图',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 10,
    mentioned: true,
    attachments: [{ ...refA1, mirrors: [{ botId: 'bot-b', id: refB1.id }] }],
  })
  expect(inboxB1.state).toBe('pending')
  expect(inboxB1.attachments?.[0]?.id).toBe(refB1.id)

  // 2. Uploaded only to BotA -> BotB on the same machine with same owner & group binds cleanly
  const payload2 = Buffer.from('same-machine peer fallback bytes')
  const h2 = hash(payload2)
  const refA2 = service.upload('bot-a', 'owner', {
    action: 'inline',
    requestId: 'multi-a2',
    name: 'spec.md',
    mime: 'text/markdown',
    size: payload2.length,
    hash: h2,
    data: payload2.toString('base64'),
    groupId: 'g-multi',
  }) as any

  const inboxB2 = service.receive('bot-b', {
    groupId: 'g-multi',
    seq: 11,
    sourceMessageRef: 'g-multi:11', author: 'human', conversationEpoch: 1,
    text: '@BotB 看文档',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 11,
    mentioned: true,
    attachments: [refA2],
  })
  expect(inboxB2.state).toBe('pending')
  expect(inboxB2.attachments).toHaveLength(1)
  expect(inboxB2.attachments![0].botId).toBe('bot-b')
  const readB2 = service.readAttachment('bot-b', 'owner', { id: inboxB2.attachments![0].id, kind: 'upload' }, 0, payload2.length, 'g-multi')
  expect(Buffer.from(readB2.data, 'base64').equals(payload2)).toBe(true)

  // 3. Cross-owner or DM upload in group chat must still be rejected
  const inboxOther = service.receive('bot-other', {
    groupId: 'g-multi',
    seq: 12,
    sourceMessageRef: 'g-multi:12', author: 'human', conversationEpoch: 1,
    text: '试图跨主人读取',
    senderId: 'other-owner',
    memberId: 'm_other_human',
    createdAt: 12,
    mentioned: false,
    attachments: [refA2],
  })
  expect(inboxOther.state).toBe('failed')
  expect(inboxOther.error).toContain('附件不可用')

  const dmRefA = service.upload('bot-a', 'owner', {
    action: 'inline',
    requestId: 'dm-only-a',
    name: 'secret-dm.txt',
    mime: 'text/plain',
    size: payload2.length,
    hash: h2,
    data: payload2.toString('base64'),
  }) as any
  const inboxCrossGroup = service.receive('bot-b', {
    groupId: 'g-multi',
    seq: 13,
    sourceMessageRef: 'g-multi:13', author: 'human', conversationEpoch: 1,
    text: '跨会话泄露测试',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 13,
    mentioned: false,
    attachments: [dmRefA],
  })
  expect(inboxCrossGroup.state).toBe('failed')
  expect(inboxCrossGroup.error).toContain('附件不可用')
})

test('未认领群草稿允许 owner 经 readAttachment 读取补传，但已认领未授权或跨人/跨群仍拒绝；明确 @他人 的跨机缺附件不标失败', () => {
  const { service, store } = serviceFixture()
  store.conversations.save({
    id: 'other-group',
    botId: 'bot-a',
    ownerPhoneId: 'owner',
    kind: 'group',
    name: '另一群',
    active: true,
    epoch: 1,
    revision: 1,
    fromSeq: 0,
    roles: [],
  })

  const draftBytes = Buffer.from('unclaimed-group-draft-for-cache-miss-mirror')
  const draftHash = hash(draftBytes)
  const draft = service.upload('bot-a', 'owner', {
    action: 'inline',
    requestId: 'draft-read-1',
    name: 'cache-miss.txt',
    mime: 'text/plain',
    size: draftBytes.length,
    hash: draftHash,
    data: draftBytes.toString('base64'),
    groupId: 'g-multi',
  }) as any

  // 1. Unclaimed draft in matching group succeeds for owner via service.readAttachment
  const readDraft = service.readAttachment('bot-a', 'owner', { id: draft.id, kind: 'upload' }, 0, draftBytes.length, 'g-multi')
  expect(Buffer.from(readDraft.data, 'base64').equals(draftBytes)).toBe(true)

  // Still rejected for wrong conversation or stranger
  expect(() => service.readAttachment('bot-a', 'owner', { id: draft.id, kind: 'upload' }, 0, draftBytes.length, 'other-group')).toThrow()
  expect(() => service.readAttachment('bot-a', 'stranger', { id: draft.id, kind: 'upload' }, 0, draftBytes.length, 'g-multi')).toThrow()

  // Once claimed without a conversation policy for 'other-group', readAttachment must reject 'other-group'
  store.saveUpload({ ...store.upload(draft.id)!, claimed: true })
  expect(() => service.readAttachment('bot-a', 'owner', { id: draft.id, kind: 'upload' }, 0, draftBytes.length, 'g-multi')).toThrow()

  const remoteMissingAtt = {
    id: 'up_remote_machine_only',
    kind: 'upload' as const,
    botId: 'bot-a',
    name: 'only-on-machine-a.png',
    mime: 'image/png',
    size: 42,
    hash: 'e'.repeat(64),
  }
  const passiveB = service.receive('bot-b', {
    groupId: 'g-multi',
    seq: 20,
    sourceMessageRef: 'g-multi:20', author: 'human', conversationEpoch: 1,
    text: '@BotA 看下这张图',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 20,
    mentioned: false,
    groupAddressing: { botIds: ['bot-a'], all: false },
    attachments: [remoteMissingAtt],
  })
  expect(passiveB.state).toBe('pending')
  expect(passiveB.attachments ?? []).toEqual([])

  expect(passiveB.text).toBe('@BotA 看下这张图')
  expect(() => service.receive('bot-b', {
    groupId: 'g-multi', seq: 22, sourceMessageRef: 'incorrect', author: 'human', conversationEpoch: 1,
    text: '@BotA', senderId: 'owner', memberId: 'm_human', createdAt: 22, mentioned: false,
    groupAddressing: { botIds: ['bot-a'], all: false }, attachments: [remoteMissingAtt],
  })).toThrow('群消息来源、成员或纪元未经核实')
  for (const [seq, target] of [[23, {botIds:['bot-a','bot-b'], all:false}], [24, {botIds:['bot-a'], all:true}]] as const) {
    const message = service.receive('bot-b', {
      groupId: 'g-multi', seq, sourceMessageRef: 'g-multi:' + seq, author: 'human', conversationEpoch: 1,
      text: '请看图', senderId: 'owner', memberId: 'm_human', createdAt: seq, mentioned: true,
      groupAddressing: { botIds: [...target.botIds], all: target.all }, attachments: [remoteMissingAtt],
    })
    expect(message.state).toBe('failed')
    expect(message.error).toContain('附件不可用')
  }
  const targetedB = service.receive('bot-b', {
    groupId: 'g-multi',
    seq: 21,
    sourceMessageRef: 'g-multi:21', author: 'human', conversationEpoch: 1,
    text: '大家都看下这张图',
    senderId: 'owner',
    memberId: 'm_human',
    createdAt: 21,
    mentioned: false,
    attachments: [remoteMissingAtt],
  })
  expect(targetedB.state).toBe('failed')
  expect(targetedB.error).toContain('附件不可用')
})
