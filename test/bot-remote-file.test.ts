import { expect, test } from 'bun:test'
import { runRemoteFile, RemoteFileError, type RemoteFileAuthority } from '../src/cli/bot-runtime/remote-file'
import type { RemoteGrantStatus, RemoteTicket } from '../src/cli/remote-peer'

const now = Date.now()
const ticket: RemoteTicket = {
  grantId: 'grant_file', peerId: 'grant-file', key: 'secret', directory: '/work', directoryAbs: '/srv/work',
  relayUrl: 'ws://provider', sid: 'provider', cliPub: 'public', token: 'token',
  collaboration: { requestId: 'approval', taskId: 'root-task', initiatorBotId: 'a', helperBotId: 'b', beneficiaryBotId: 'a', operations: ['read', 'write'], expiresAt: now + 60_000, revision: 3 },
}
const authority = (patch: Partial<RemoteFileAuthority> = {}): RemoteFileAuthority => ({ taskId: 'root-task', taskRevision: 3, helperBotId: 'b', requestId: 'approval', now: () => now, isCurrent: () => true, ...patch })
function connection(response: unknown = { ok: true, data: { operation: 'read', content: '测试', offset: 0, nextOffset: 2, hasMore: false, totalChars: 2 } }) {
  let closes = 0
  const calls: Record<string, unknown>[] = []
  let onRequest = () => {}
  const status: RemoteGrantStatus = { grantId: ticket.grantId, peerId: ticket.peerId, directory: ticket.directory!, directoryAbs: ticket.directoryAbs!, collaboration: ticket.collaboration! }
  const peer = { confirmedCollaboration: status, close: () => { closes++ }, rpc: async <T>(request: Record<string, unknown>): Promise<T> => { calls.push(request); onRequest(); return response as T } }
  return { peer, calls, closes: () => closes, onRequest: (callback: () => void) => { onRequest = callback } }
}
test('scoped file RPC binds host identities, returns bounded provider result, and always closes', async () => {
  const c = connection()
  expect(await runRemoteFile(ticket, authority(), { operation: 'read', path: '文档.txt' }, async () => c.peer)).toMatchObject({ operation: 'read', content: '测试' })
  expect(c.calls).toEqual([{ op: 'remoteGrantFile', taskId: 'root-task', helperBotId: 'b', revision: 3, operation: 'read', path: '文档.txt', length: 4000 }])
  expect(c.closes()).toBe(1)
})
test('unknown, wrong-task, wrong-helper, stale, expired, and forbidden operations never connect', async () => {
  let connects = 0
  const connect = async () => { connects++; return connection().peer }
  for (const patch of [{ taskId: 'other' }, { taskRevision: 2 }, { helperBotId: 'other' }, { requestId: 'other' }, { isCurrent: () => false }, { now: () => now + 70_000 }]) {
    await expect(runRemoteFile(ticket, authority(patch), { operation: 'read', path: 'x' }, connect)).rejects.toThrow()
  }
  await expect(runRemoteFile({ ...ticket, collaboration: undefined }, authority(), { operation: 'read', path: 'x' }, connect)).rejects.toThrow()
  await expect(runRemoteFile({ ...ticket, collaboration: { ...ticket.collaboration!, operations: ['read'] } }, authority(), { operation: 'write', path: 'x', content: 'x' }, connect)).rejects.toThrow()
  expect(connects).toBe(0)
})
test('path and input bounds fail before a side effect; no command execution fallback exists', async () => {
  let connects = 0
  const connect = async () => { connects++; return connection().peer }
  for (const path of ['/etc/passwd', '../x', 'a/../x', 'a\\x', 'a\0x']) await expect(runRemoteFile(ticket, authority(), { operation: 'read', path }, connect)).rejects.toThrow()
  await expect(runRemoteFile(ticket, authority(), { operation: 'write', path: 'x', content: 'x'.repeat(200_001) }, connect)).rejects.toThrow()
  await expect(runRemoteFile(ticket, authority(), { operation: 'execute', path: '', command: 'pwd' } as never, connect)).rejects.toThrow()
  expect(connects).toBe(0)
})
test('authority is rechecked after connect and after result; uncertain writes are not retried', async () => {
  let current = true
  const c = connection({ ok: true, data: { operation: 'write', bytes: 1 } })
  c.onRequest(() => { current = false })
  await expect(runRemoteFile(ticket, authority({ isCurrent: () => current }), { operation: 'write', path: 'x', content: 'x' }, async () => c.peer)).rejects.toThrow(/已变化|未知/)
  expect(c.calls).toHaveLength(1)
  expect(c.closes()).toBe(1)
  const changed = connection()
  current = true
  await expect(runRemoteFile(ticket, authority({ isCurrent: () => current }), { operation: 'read', path: 'x' }, async () => { current = false; return changed.peer })).rejects.toThrow()
  expect(changed.calls).toHaveLength(0)
  expect(changed.closes()).toBe(1)
})
test('provider refusal and malformed or excessive output are not returned as successful file reads', async () => {
  for (const response of [
    { ok: false, error: '已撤销' },
    { ok: true, data: { operation: 'read', content: 'x'.repeat(12_001), offset: 0, nextOffset: 12_001, totalChars: 12_001, hasMore: false } },
    { ok: true, data: { operation: 'write', bytes: 1 } },
    { ok: true, data: { operation: 'read', content: 'x', offset: 0, nextOffset: 500, totalChars: 1, hasMore: false } },
  ]) {
    const c = connection(response)
    await expect(runRemoteFile(ticket, authority(), { operation: 'read', path: 'x' }, async () => c.peer)).rejects.toThrow()
    expect(c.closes()).toBe(1)
  }
})

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { WebSocketServer } from 'ws'
import { generateKeyPair, sharedSecret, open, seal } from '../src/shared/crypto'
import { decodeFrame, encodeFrame, FrameType } from '../src/shared/frame'
import { grantMac, grantUsable, RemoteGrants } from '../src/cli/remote-grants'
import { executeGrantFileOperation } from '../src/cli/remote-provider'

test('real encrypted connection reaches scoped provider file operations and rejects a revoked ticket', async () => {
  const directory = mkdtempSync(resolve('.task-unified/remote-file-network-'))
  const grants = new RemoteGrants(join(directory, 'grants.json'))
  const scope = { ...ticket.collaboration!, expiresAt: Date.now() + 60_000 }
  const grant = grants.createCollaboration({ label: 'B协助A', directory, directoryAbs: directory, createdBy: 'owner', collaboration: scope }, { actorPhoneId: 'owner', ownerPhoneId: 'owner' })
  writeFileSync(join(directory, 'note.txt'), '原文件')
  const keys = generateKeyPair(), server = createServer(), wss = new WebSocketServer({ server })
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
  const calls: string[] = []
  wss.on('connection', socket => {
    let shared: Uint8Array | undefined
    socket.on('message', raw => {
      const frame = decodeFrame(new Uint8Array(raw as ArrayBuffer))
      if (!shared) {
        const handshake = JSON.parse(new TextDecoder().decode(frame.payload))
        if (handshake.g?.id !== grant.id || handshake.g?.mac !== grantMac(grant.key, handshake.k) || !grantUsable(grants.get(grant.id))) { socket.close(); return }
        shared = sharedSecret(keys.privateKey, new Uint8Array(Buffer.from(handshake.k, 'base64')))
        return
      }
      const request = JSON.parse(new TextDecoder().decode(open(shared, frame.payload)))
      calls.push(request.op)
      let response: unknown
      try {
        if (!grantUsable(grants.get(grant.id))) throw Error('已撤销')
        const data = request.op === 'remoteGrantStatus' ? { grantId: grant.id, peerId: grant.peerId, directory, directoryAbs: directory, collaboration: scope }
          : executeGrantFileOperation(grants, { grantId: grant.id, peerId: grant.peerId, taskId: request.taskId, helperBotId: request.helperBotId, revision: request.revision }, request)
        response = { ok: true, data }
      } catch (error) { response = { ok: false, error: String(error) } }
      socket.send(encodeFrame({ type: FrameType.RPCResp, reqId: frame.reqId, payload: seal(shared, encode(response)) }))
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const actual: RemoteTicket = { ...ticket, grantId: grant.id, peerId: grant.peerId, key: grant.key, collaboration: scope, directory, directoryAbs: directory, relayUrl: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, cliPub: Buffer.from(keys.publicKey).toString('base64') }
  const active = authority({ now: Date.now })
  try {
    expect(await runRemoteFile(actual, active, { operation: 'read', path: 'note.txt' })).toMatchObject({ content: '原文件' })
    expect(await runRemoteFile(actual, active, { operation: 'write', path: 'note.txt', content: '新文件' })).toMatchObject({ bytes: 9 })
    expect(readFileSync(join(directory, 'note.txt'), 'utf8')).toBe('新文件')
    grants.revoke(grant.id)
    await expect(runRemoteFile(actual, active, { operation: 'read', path: 'note.txt' })).rejects.toThrow()
    expect(calls.filter(op => op === 'remoteGrantFile')).toHaveLength(2)
    expect(calls).not.toContain('createTerminal')
  } finally {
    for (const socket of wss.clients) socket.terminate()
    wss.close()
    server.closeAllConnections()
    await new Promise<void>(done => { server.close(() => done()); setTimeout(done, 500) })
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a failed mutation acknowledgement remains uncertain and is never retried', async () => {
  const c = connection({ ok: false, error: 'write failed after truncation' })
  let failure: unknown
  try { await runRemoteFile(ticket, authority(), { operation: 'write', path: 'x', content: 'x' }, async () => c.peer) } catch (error) { failure = error }
  expect(failure).toBeInstanceOf(RemoteFileError)
  expect((failure as RemoteFileError).uncertain).toBe(true)
  expect(c.calls).toHaveLength(1)
  expect(c.closes()).toBe(1)
})
