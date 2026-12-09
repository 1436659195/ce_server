import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { GroupCollaborationAssets } from '../src/cli/bot-runtime/group-collaboration-assets'
import type { GroupCollaborationCard, GroupRoomContext, GroupWorkItem, GroupWorkResult } from '../src/shared/group-collaboration'
import type { MessagingMessage } from '../src/shared/messaging'

function fixture() {
  const bytes = new TextEncoder().encode('public verified result'), hash = createHash('sha256').update(bytes).digest('hex')
  const item = { id: 'item', assigneeBotId: 'a', claimEpoch: 1 } as GroupWorkItem
  const card = { id: 'card', roomId: 'room', ownerId: 'owner', goalEpoch: 1, membershipEpoch: 1, items: [item] } as GroupCollaborationCard
  const room: GroupRoomContext = { roomId: 'room', ownerId: 'owner', membershipEpoch: 1, active: true, members: [{ memberId: 'ma', botId: 'a', ownerId: 'owner', human: false }, { memberId: 'mb', botId: 'b', ownerId: 'owner', human: false }] }
  const messages = new Map<string, MessagingMessage>(), sends: any[] = []
  let valid = true, localReads = 0, receivedReads = 0
  const result: GroupWorkResult = { summary: 'done', checks: [], limitations: [], factIds: [], accepted: true, artifacts: [{ id: 'file', accountId: 'a', name: 'result.txt', mime: 'text/plain', hash, size: bytes.length }] }
  const engine = { authority: { issue: () => 'token', resolve: () => ({ accountId: 'a' }), revoke() {} }, sync: async () => {}, store: { visibleMessage: (_id: string, ref: string) => messages.get(ref) }, send: async (_ctx: unknown, body: any) => {
    sends.push(body)
    messages.set('asset-ref', { ref: 'asset-ref', roomId: 'room', timestamp: 1, authorAccountId: 'a', authorMemberId: 'ma', text: '', membershipEpoch: 1, application: body.application, attachments: body.attachments })
    return { state: 'accepted', messageRef: 'asset-ref' }
  } }
  const assets = new GroupCollaborationAssets({ engine: engine as any, context: () => room, assertCurrent: () => { if (!valid) throw new Error('stale_claim') },
    readLocal: () => { localReads++; return bytes },
    encrypt: () => ({ id: 'cipher', kind: 'upload', botId: 'a', name: 'result.txt', mime: 'text/plain', size: bytes.length, hash }),
    prepare: async (_id, _room, message) => message,
    readReceived: () => { receivedReads++; return bytes },
  })
  return { assets, bytes, result, card, item, room, messages, sends, invalidate: () => { valid = false }, reads: () => ({ localReads, receivedReads }) }
}

test('public artifacts publish as hidden application attachments and resolve with verified scope and bytes', async () => {
  const f = fixture(), result = await f.assets.publish('a', f.card, f.item, f.result)
  f.item.result = result
  expect(result.artifacts[0]?.messageRef).toBe('asset-ref')
  expect(f.sends[0].text).toBe('')
  expect(f.sends[0].application.namespace).toBe('ce.group.collaboration.assets')
  const resolved = await f.assets.resolve('b', f.card, f.item, result.artifacts[0]!)
  expect(resolved.bytes).toEqual(f.bytes)
  expect(resolved.hash).toBe(f.result.artifacts[0]!.hash)
})
test('artifact publishing rejects foreign ownership and unaccepted result before reading any file', async () => {
  const f = fixture()
  await expect(f.assets.publish('b', f.card, f.item, f.result)).rejects.toThrow()
  await expect(f.assets.publish('a', f.card, f.item, { ...f.result, accepted: false })).rejects.toThrow()
  expect(f.reads().localReads).toBe(0)
  expect(f.sends).toHaveLength(0)
})
test('a forged member, goal, room or artifact identity cannot authorize remote file reads', async () => {
  for (const mutate of [
    (message: MessagingMessage) => { message.authorMemberId = 'mb' },
    (message: MessagingMessage) => { message.roomId = 'private-room' },
    (message: MessagingMessage) => { (message.application!.payload as any).goalEpoch = 2 },
    (message: MessagingMessage) => { (message.application!.payload as any).artifact.id = 'other-file' },
  ]) {
    const f = fixture(), result = await f.assets.publish('a', f.card, f.item, f.result)
    f.item.result = result
    mutate(f.messages.get('asset-ref')!)
    await expect(f.assets.resolve('b', f.card, f.item, result.artifacts[0]!)).rejects.toThrow()
    expect(f.reads().receivedReads).toBe(0)
  }
})
test('revoked attachments, stale claims and changed bytes cannot escape as a public result', async () => {
  const f = fixture(), result = await f.assets.publish('a', f.card, f.item, f.result)
  f.item.result = result
  f.messages.get('asset-ref')!.revokedAt = 2
  await expect(f.assets.resolve('b', f.card, f.item, result.artifacts[0]!)).rejects.toThrow()
  f.invalidate()
  await expect(f.assets.publish('a', f.card, f.item, f.result)).rejects.toThrow('stale_claim')
  expect(f.reads().receivedReads).toBe(0)
  const changed = fixture(), published = await changed.assets.publish('a', changed.card, changed.item, changed.result)
  changed.item.result = published
  changed.bytes[0] = changed.bytes[0]! ^ 1
  await expect(changed.assets.resolve('b', changed.card, changed.item, published.artifacts[0]!)).rejects.toThrow('group_asset_changed')
})
