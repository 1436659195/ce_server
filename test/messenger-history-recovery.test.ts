import { expect, test } from 'bun:test'
import { ChatHub } from '../src/cli/chat'
import { createDomainRpcRouter } from '../src/cli/rpc-router'
import { MessagingHost } from '../src/cli/messaging/host'

test('runtime polling omits only unchanged views after authenticating every request', async () => {
  let now = 0, status = 'waiting'
  const chatHub = { botRuntime: (_: string, actor: string) => actor === 'owner'
    ? { ok: true, data: { settings: { botId: 'bot' }, tasks: [{ status }], updatedAt: ++now } }
    : { ok: false, error: 'denied' } }
  const route = createDomainRpcRouter({ chatHub: chatHub as unknown as ChatHub })
  const poll = async (ifNoneMatch?: string, srcPhone = 'owner') => {
    const req = { op: 'chat.botRuntime', name: 'bot', ifNoneMatch }
    return (await route(req, { srcPhone }))!.data as any
  }
  expect((await poll()).etag).toBeUndefined()
  const { etag } = await poll('')
  expect(etag).toHaveLength(64)
  expect(await poll(etag)).toEqual({ etag, updatedAt: 3 })
  expect(await poll(etag, 'other')).toBeUndefined()
  status = 'done'
  const changed = await poll(etag)
  expect(changed.etag).not.toBe(etag)
  expect(changed.tasks).toEqual([{ status }])
})

test('a received copy is claimed only after the final visibility check', async () => {
  const copy = { id: 'copy', kind: 'upload' }
  const message = { roomId: 'room', ref: 'ref', attachments: [{ kind: 'blob', v: 2 }] }
  let revokedAt = 0
  const claimed: unknown[] = []
  const host = Object.assign(Object.create(MessagingHost.prototype), {
    engine: { identity: () => ({ account: { ownerId: 'owner' } }), store: { visibleMessage: () => message, message: () => ({ revokedAt }) } },
    communicationScope: () => ({}), attachmentTransport: { download: async () => copy },
    blobs: { claim: (_: unknown, owner: string, files: unknown[]) => claimed.push([owner, files]) },
  })
  await host.prepareIncomingAttachments('bot', 'room', message)
  revokedAt = 1
  await expect(host.prepareIncomingAttachments('bot', 'room', message)).rejects.toThrow('not_visible')
  expect(claimed).toEqual([['owner', [copy]]])
})

test('attachment copies require current ownership, membership and the exact visible message', async () => {
  const account = { id: 'bot', ownerId: 'owner' }
  const message = { roomId: 'room', revokedAt: 0, attachments: [{ kind: 'blob', v: 2, cipherHash: 'cipher', plainHash: 'plain', plainSize: 8 }] }
  let active = true
  const store = { accounts: () => [account], membership: () => ({ active }), visibleMessage: (_: string, ref: string) => ref === 'ref' && message }
  const copy = { accountId: 'bot', roomId: 'room', requestId: 'received_cipher', size: 8, id: 'copy' }
  const hub = Object.assign(Object.create(ChatHub.prototype), {
    communication: { engine: { store }, blobStore: { uploadsByOwnerHash: () => [copy] } },
    botAttachment: (_: string, actor: string, file: { id: string }) => ({ ok: actor === 'owner' && file.id === 'copy' }),
  })
  const read = async (overrides = {}, actor = 'owner') => (await hub.messageOperation({ op: 'attachmentCopy', roomId: 'room', messageRef: 'ref', cipherHash: 'cipher', offset: 0, length: 8, ...overrides }, actor)).ok
  expect(await read()).toBe(true)
  expect(await read({ actor: 'owner' }, 'stranger')).toBe(false)
  for (const bad of [{ roomId: 'other' }, { messageRef: 'other' }, { cipherHash: 'other' }, { offset: -1 }, { length: 9 }]) expect(await read(bad)).toBe(false)
  active = false
  expect(await read()).toBe(false)
  active = true
  message.revokedAt = 1
  expect(await read()).toBe(false)
})
