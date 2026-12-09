import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ChatHub } from '../src/cli/chat'
import { seal } from '../src/shared/crypto'

for (const queuedReply of [false, true]) test(`Runtime unavailable never executes or publishes a queued legacy ${queuedReply ? 'reply' : 'input'}`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'ce-retire-executor-'))
  const marker = join(root, 'model-started')
  const roomKey = new Uint8Array(32).fill(7)
  const executable = join(root, 'fake-claude')
  writeFileSync(executable, `#!/bin/sh\nprintf started > '${marker}'\nprintf '%s' '{"result":"retired reply","session_id":"test"}'\n`)
  chmodSync(executable, 0o700)
  const statePath = join(root, 'chat.json')
  const item = { seq: 1, text: 'pending input', fromName: 'Owner', fromHuman: true,
    ...(queuedReply ? { reply: { text: 'queued private result', system: false, offset: 0 } } : {}) }
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: { room: Buffer.from(roomKey).toString('base64') }, hires: {}, agents: {
    Retired: { cwd: root, platform: 'claude', joinedAt: 1, bot: { id: 'retired', sourceSessionId: 'source' },
      groups: { room: { memberId: 'bot', groupName: 'Room', joinedAt: 1, seq: 0, readUpTo: 0, botQueue: [item] } } },
  } }))
  const sent: string[] = []
  let chat!: ChatHub
  chat = new ChatHub({ cid: 'machine', statePath, rootDir: root, pubKey: new Uint8Array(32), privKey: new Uint8Array(32),
    botCliPaths: { claude: executable }, procLister: () => [], sendEnvelope: envelope => {
      sent.push(envelope.op)
      queueMicrotask(() => chat.onEnvelope({ op: 'group-result', payload: { reqId: envelope.reqId, ok: true, data: { messengerApiVersion: 1, members: [], msgs: [], seq: 0 } } }))
    } })
  try {
    chat.onEnvelope({ op: 'group-msg', groupId: 'room', payload: { seq: 2, ts: 2, from: { memberId: 'owner-member', name: 'Owner', human: true },
      ct: Buffer.from(seal(roomKey, new TextEncoder().encode(JSON.stringify({ kind: 'text', text: 'communication still receives' })))).toString('base64') } })
    chat.bootSync()
    await chat.communication.bootSync()
    const token = chat.messenger.authority.issue({ accountIds: ['retired'], actions: ['read'] })
    try {
      const page = await chat.messenger.read(chat.messenger.authority.resolve(token, 'retired', 'read'), 'room')
      expect(page.items.map(message => message.text)).toEqual(['communication still receives'])
    } finally { chat.messenger.authority.revoke(token) }
    expect(existsSync(marker)).toBe(false)
    expect(sent).not.toContain('group-post')
    const saved = JSON.parse(readFileSync(statePath, 'utf8'))
    expect(saved.agents.Retired.groups.room.botQueue).toHaveLength(1)
  } finally { await chat.close(); rmSync(root, { recursive: true, force: true }) }
})
