import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, linkSync } from 'node:fs'
import { join } from 'node:path'
import * as grantsApi from '../src/cli/remote-grants'
import type { RemoteCollaborationScope } from '../src/cli/remote-grants'
import type { GrantFileContext } from '../src/cli/remote-provider'

const roots: string[] = []
function fixture() {
  const root = mkdtempSync(join(import.meta.dir, '.remote-provider-'))
  roots.push(root)
  mkdirSync(join(root, 'allowed'))
  mkdirSync(join(root, 'sibling'))
  writeFileSync(join(root, 'allowed', 'note.txt'), 'allowed content')
  writeFileSync(join(root, 'sibling', 'secret.txt'), 'OUTSIDE-GRANT')
  const store = new grantsApi.RemoteGrants(join(root, 'grants.json'))
  return { root, store, directoryAbs: join(root, 'allowed') }
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function scope(overrides: Partial<RemoteCollaborationScope> = {}): RemoteCollaborationScope {
  return { requestId: 'request-1', taskId: 'task-1', initiatorBotId: 'bot-a', helperBotId: 'bot-b', beneficiaryBotId: 'bot-a', operations: ['read'], expiresAt: 2000, revision: 1, ...overrides }
}
function approve(store: grantsApi.RemoteGrants, directoryAbs: string, overrides: Partial<RemoteCollaborationScope> = {}) {
  return store.createCollaboration({ label: 'B assists A', directory: '/allowed', directoryAbs, createdBy: 'owner', collaboration: scope(overrides) }, { actorPhoneId: 'owner', ownerPhoneId: 'owner', now: 1000 })
}
function context(grant: grantsApi.RemoteGrant, overrides: Partial<GrantFileContext> = {}): GrantFileContext {
  return { grantId: grant.id, peerId: grant.peerId, taskId: 'task-1', helperBotId: 'bot-b', revision: 1, now: 1500, ...overrides }
}
async function provider() { return import('../src/cli/remote-provider') }

describe('task-bound provider grants', () => {
  test('requires an authenticated owner approval and persists its concrete scope', () => {
    const { store, directoryAbs, root } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    expect(() => store.createCollaboration({ label: 'B assists A', directory: '/allowed', directoryAbs, createdBy: 'owner', collaboration: scope() }, { actorPhoneId: 'other', ownerPhoneId: 'owner', now: 1000 })).toThrow(/主人/)
    const grant = approve(store, directoryAbs)
    expect(grant.collaboration).toEqual(scope())
    expect(new grantsApi.RemoteGrants(join(root, 'grants.json')).get(grant.id)?.collaboration).toEqual(scope())
    expect(approve(store, directoryAbs).id).toBe(grant.id)
    expect(() => approve(store, directoryAbs, { operations: ['read', 'write'] })).toThrow(/申请/)
  })

  test('expired or malformed restrictions cannot become a legacy grant after reload', () => {
    const { store, directoryAbs, root } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    expect(store.byPeer(grant.peerId, 2000)).toBeUndefined()
    const file = join(root, 'grants.json')
    writeFileSync(file, JSON.stringify([{ ...grant, collaboration: { ...scope(), operations: 'read' } }]))
    expect(grantsApi.loadRemoteGrants(file)).toEqual([])
    expect(grantsApi.grantHandshake({ grants: [], phoneId: grant.peerId, phonePubB64: 'unused' }).kind).toBe('reject')
    expect(grantsApi.grantHandshake({ grants: [], phoneId: 'phone-normal', phonePubB64: 'unused' }).kind).toBe('pass')
  })

  test('restricted grant never opens an arbitrary terminal but permits only provider file RPC', () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    expect(grantsApi.grantRpcAllowed('createTerminal', grant, 1500)).toBe(false)
    expect(grantsApi.grantRpcAllowed('remoteGrantFile', grant, 1500)).toBe(true)
    expect(grantsApi.grantRpcAllowed('remoteGrantStatus', grant, 1500)).toBe(true)
    expect(grantsApi.grantRpcAllowed('remoteGrantSelfRevoke', grant, 1500)).toBe(true)
    expect(grantsApi.grantRpcAllowed('remoteGrantFile', grant, 2000)).toBe(false)
    expect(grantsApi.grantTerminalAllowed({ id: grant.peerId }, grant.peerId, '1', grant, 1500)).toBe(false)
    expect(grantsApi.grantRpcAllowed('createTerminal')).toBe(true)
  })

  test('expiry also rejects a fresh handshake while preserving registered-peer fencing', () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    const pub = Buffer.from('ephemeral').toString('base64')
    const claim = { id: grant.id, mac: grantsApi.grantMac(grant.key, pub) }
    expect(grantsApi.grantHandshake({ grants: [grant], phoneId: grant.peerId, claim, phonePubB64: pub, now: 1500 }).kind).toBe('admit')
    expect(grantsApi.grantHandshake({ grants: [grant], phoneId: grant.peerId, claim, phonePubB64: pub, now: 2000 }).kind).toBe('reject')
    expect(grantsApi.grantHandshake({ grants: [grant], phoneId: grant.peerId, phonePubB64: pub, now: 2000 }).kind).toBe('reject')
  })
})

describe('restricted provider file operations', () => {
  test('reads bounded UTF-8 content and lists only the authorized directory', async () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    const api = await provider()
    const read = api.executeGrantFileOperation(store, context(grant), { operation: 'read', path: 'note.txt', offset: 0, length: 7 })
    expect(read).toMatchObject({ operation: 'read', content: 'allowed', hasMore: true, nextOffset: 7 })
    expect(api.executeGrantFileOperation(store, context(grant), { operation: 'list', path: '' })).toMatchObject({ operation: 'list', entries: [{ name: 'note.txt', kind: 'file' }] })
  })

  test('rejects a symlink replacing an ancestor of the approved root', async () => {
    const { store, directoryAbs, root } = fixture()
    const grant = approve(store, directoryAbs)
    const api = await provider()
    mkdirSync(join(root, 'replacement'))
    writeFileSync(join(root, 'replacement', 'note.txt'), 'OUTSIDE-GRANT')
    rmSync(directoryAbs, { recursive: true })
    symlinkSync(join(root, 'replacement'), directoryAbs)
    expect(() => api.executeGrantFileOperation(store, context(grant), { operation: 'read', path: 'note.txt' })).toThrow()
  })

  test('checks identity, task, revision, expiry and revocation on every operation', async () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    const api = await provider()
    for (const patch of [{ peerId: 'other' }, { taskId: 'other' }, { helperBotId: 'other' }, { revision: 2 }, { now: 2000 }]) {
      expect(() => api.executeGrantFileOperation(store, context(grant, patch), { operation: 'read', path: 'note.txt' })).toThrow()
    }
    store.revoke(grant.id)
    expect(() => api.executeGrantFileOperation(store, context(grant), { operation: 'read', path: 'note.txt' })).toThrow(/授权/)
  })

  test('readonly rejects mutations and all restricted grants reject arbitrary execute', async () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs)
    const api = await provider()
    for (const operation of ['write', 'delete', 'execute'] as const) expect(() => api.executeGrantFileOperation(store, context(grant), { operation, path: 'note.txt', content: 'changed', command: 'echo unsafe' })).toThrow()
    expect(readFileSync(join(directoryAbs, 'note.txt'), 'utf8')).toBe('allowed content')
    expect(() => approve(store, directoryAbs, { requestId: 'request-exec', operations: ['execute'] })).toThrow(/受限命令.*阻塞/)
    expect(store.list().filter(item => item.collaboration?.requestId === 'request-exec')).toHaveLength(0)
  })

  test('rejects absolute, traversal and symlink paths without touching sibling files', async () => {
    const { store, directoryAbs, root } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    symlinkSync(join(root, 'sibling'), join(directoryAbs, 'escape'))
    symlinkSync(join(root, 'sibling', 'secret.txt'), join(directoryAbs, 'link.txt'))
    linkSync(join(root, 'sibling', 'secret.txt'), join(directoryAbs, 'hard.txt'))
    const grant = approve(store, directoryAbs, { operations: ['read', 'write'] })
    const api = await provider()
    for (const path of ['../sibling/secret.txt', join(root, 'sibling', 'secret.txt'), 'escape/secret.txt', 'link.txt', 'hard.txt', 'a/../note.txt', 'a\\b']) {
      expect(() => api.executeGrantFileOperation(store, context(grant), { operation: 'read', path })).toThrow()
      expect(() => api.executeGrantFileOperation(store, context(grant), { operation: 'write', path, content: 'changed' })).toThrow()
    }
    expect(readFileSync(join(root, 'sibling', 'secret.txt'), 'utf8')).toBe('OUTSIDE-GRANT')
  })

  test('read-write grant creates, updates and deletes bounded ordinary files', async () => {
    const { store, directoryAbs } = fixture()
    expect(typeof store.createCollaboration).toBe('function')
    const grant = approve(store, directoryAbs, { operations: ['read', 'write'] })
    const api = await provider()
    expect(api.executeGrantFileOperation(store, context(grant), { operation: 'write', path: 'new.txt', content: 'hello' })).toMatchObject({ operation: 'write', bytes: 5 })
    api.executeGrantFileOperation(store, context(grant), { operation: 'write', path: 'new.txt', content: 'update' })
    expect(readFileSync(join(directoryAbs, 'new.txt'), 'utf8')).toBe('update')
    api.executeGrantFileOperation(store, context(grant), { operation: 'delete', path: 'new.txt' })
    expect(() => readFileSync(join(directoryAbs, 'new.txt'))).toThrow()
    expect(() => api.executeGrantFileOperation(store, context(grant), { operation: 'write', path: 'large.txt', content: 'x'.repeat(200001) })).toThrow(/大小/)
  })
})
