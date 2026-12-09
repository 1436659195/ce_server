import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { CollaborationStore, type CollaborationProposal, type CollaborationOrchestrator } from '../src/cli/bot-runtime/collaboration'

function fixture() {
  const db = new Database(':memory:')
  let now = 1000
  let revision = 1
  let active = true
  const bindings = {
    now: () => now,
    task: (id: string) => id === 'task' ? { botId: 'a', ownerPhoneId: 'owner', revision, active } : undefined,
    humanRoot: (source: string, actor: string, task: string) => source === 'human-message' && actor === 'owner' && task === 'task',
  }
  const store = new CollaborationStore(db, bindings)
  const root = store.start({ id: 'root', taskId: 'task', sourceId: 'human-message', actorPhoneId: 'owner' })
  const proposal = (id = 'request', helper = 'b', parentRequestId?: string) => store.propose({ actorBotId: parentRequestId ? 'b' : 'a', rootId: root.id, requestId: id, parentRequestId, taskId: 'task', taskRevision: 1, helperBotId: helper, beneficiaryBotId: 'a', providerId: 'machine', directory: '/work', operations: ['read'], expiresAt: 2000 })
  return { db, store, bindings, proposal, setNow: (value: number) => { now = value }, setTask: (r: number, a = true) => { revision = r; active = a } }
}
function orchestrator(events: string[] = []): CollaborationOrchestrator {
  return {
    async issue(p) { events.push('issue'); return { grantId: 'grant', providerId: p.scope.providerId, helperBotId: p.scope.helperBotId, scopeDigest: p.scopeDigest, expiresAt: p.expiresAt } },
    async register(p, receipt) { events.push('register'); return { grantId: receipt.grantId, helperBotId: p.scope.helperBotId, scopeDigest: p.scopeDigest } },
    async revoke() { events.push('revoke') },
  }
}
const approve = (s: CollaborationStore, p: CollaborationProposal, adapter?: CollaborationOrchestrator) => s.control({ actorPhoneId: 'owner', requestId: p.id, expectedRevision: p.revision, action: 'approve' }, adapter)

describe('durable collaboration authority and budgets', () => {
  test('requires real human root and immutable exact proposal; reload preserves receipts', () => {
    const f = fixture()
    expect(() => f.store.start({ id: 'fake', taskId: 'task', sourceId: 'model said owner', actorPhoneId: 'owner' })).toThrow()
    const p = f.proposal()
    expect(() => f.store.start({ id: 'another-root', taskId: 'task', sourceId: 'human-message', actorPhoneId: 'owner' })).toThrow(/额度/)
    expect(f.proposal()).toEqual(p)
    expect(() => f.store.propose({ ...p.scope, actorBotId: 'a', requestId: p.id, rootId: p.rootId, operations: ['write'] })).toThrow()
    const reload = new CollaborationStore(f.db, f.bindings)
    expect(reload.get(p.id)?.scopeDigest).toBe(p.scopeDigest)
    expect(reload.root('root')?.used).toBe(1)
  })
  test('reserves six children atomically, never replenishes rejected budget, limits depth and cycles', async () => {
    const f = fixture()
    const p = f.proposal()
    expect(() => f.proposal('cycle', 'a', p.id)).toThrow(/循环/)
    const child = f.proposal('child', 'c', p.id)
    expect(child.depth).toBe(2)
    expect(() => f.store.propose({ ...child.scope, actorBotId: 'c', rootId: 'root', requestId: 'deep', parentRequestId: child.id, helperBotId: 'd' })).toThrow(/深度/)
    await f.store.control({ actorPhoneId: 'owner', requestId: p.id, expectedRevision: p.revision, action: 'reject' })
    for (let i = 0; i < 4; i++) f.proposal(`extra-${i}`, `helper-${i}`)
    expect(() => f.proposal('seventh', 'other')).toThrow(/额度/)
    f.setNow(601001)
    expect(() => f.proposal('late', 'other')).toThrow(/到期/)
  })
  test('rejects spoofed actors, task versions, unsafe paths and expanded scopes', () => {
    const f = fixture()
    const p = f.proposal()
    for (const patch of [{ actorBotId: 'evil' }, { taskRevision: 2 }, { directory: '/work/../private' }, { operations: ['root'] }]) {
      expect(() => f.store.propose({ ...p.scope, rootId: 'root', requestId: JSON.stringify(patch), actorBotId: 'a', ...patch } as never)).toThrow()
    }
    f.setTask(2)
    expect(() => f.proposal('stale')).toThrow(/版本/)
  })
})

describe('owner approval requires actual provider issue AND helper registration', () => {
  test('no adapter means pending and wrong owner/version cannot approve', async () => {
    const f = fixture(); const p = f.proposal()
    await expect(f.store.control({ actorPhoneId: 'other', requestId: p.id, expectedRevision: p.revision, action: 'approve' }, orchestrator())).rejects.toThrow(/主人/)
    await expect(f.store.control({ actorPhoneId: 'owner', requestId: p.id, expectedRevision: 99, action: 'approve' }, orchestrator())).rejects.toThrow(/版本/)
    expect((await approve(f.store, p)).status).toBe('pending')
  })
  test('issues exact scope, registers helper then approves; duplicate control is idempotent', async () => {
    const f = fixture(); const p = f.proposal(); const events: string[] = []; const adapter = orchestrator(events)
    const result = await approve(f.store, p, adapter)
    expect(result.status).toBe('approved')
    expect(events).toEqual(['issue', 'register'])
    expect((await approve(f.store, p, adapter)).status).toBe('approved')
    expect(events).toEqual(['issue', 'register'])
    expect(f.store.authorize(p.id, p.scopeDigest).id).toBe(p.id)
  })
  test('mismatched provider receipt or failed registration never becomes approved and compensates', async () => {
    for (const failure of ['issue', 'register']) {
      const f = fixture(); const p = f.proposal(); const events: string[] = []; const adapter = orchestrator(events)
      if (failure === 'issue') adapter.issue = async () => ({ grantId: 'bad', providerId: 'other', helperBotId: 'b', scopeDigest: p.scopeDigest, expiresAt: p.expiresAt })
      else adapter.register = async () => { throw new Error('helper offline') }
      const result = await approve(f.store, p, adapter)
      expect(result.status).toBe('pending')
      expect(result.error).toBeTruthy()
      expect(events).toContain('revoke')
      expect(() => f.store.authorize(p.id, p.scopeDigest)).toThrow()
    }
  })
  test('parent revocation blocks child results immediately and result task update rolls back on failure', async () => {
    const f = fixture(); const p = f.proposal(); const adapter = orchestrator()
    const parent = await approve(f.store, p, adapter)
    const child = f.proposal('child', 'c', p.id)
    const approved = await approve(f.store, child, adapter)
    expect(approved.status).toBe('approved')
    const result = { requestId: child.id, resultId: 'r', actorBotId: 'c', scopeDigest: child.scopeDigest, taskRevision: 1 }
    expect(() => f.store.acceptResult(result, () => { throw new Error('task commit rejected') })).toThrow()
    expect(f.store.get(child.id)?.resultId).toBeUndefined()
    await f.store.control({ actorPhoneId: 'owner', requestId: p.id, expectedRevision: parent.revision, action: 'revoke' }, adapter)
    expect(f.store.get(child.id)?.status).toBe('cancelled')
    expect(f.store.get(child.id)?.providerReceipt).toBeUndefined()
    expect(() => f.store.acceptResult(result)).toThrow()
  })

  test('interrupted approval is durable pending after recovery, never optimistic approval', async () => {
    const f = fixture(); const p = f.proposal(); const events: string[] = []; const adapter = orchestrator(events)
    const register = adapter.register
    adapter.register = async (value, receipt) => {
      expect(f.store.get(p.id)?.status).toBe('approving')
      expect(f.store.pendingRevocations()).toHaveLength(0)
      await f.store.recover()
      return register(value, receipt)
    }
    const result = await approve(f.store, p, adapter)
    expect(result.status).toBe('pending')
    expect(events).toContain('revoke')
    expect(() => f.store.authorize(p.id, p.scopeDigest)).toThrow()
  })

  test('cancel during asynchronous issuance cannot resurrect approved and revokes issued grant', async () => {
    const f = fixture(); const p = f.proposal(); const events: string[] = []; const adapter = orchestrator(events)
    const issue = adapter.issue
    adapter.issue = async value => { await f.store.cancelRoot('root', 'owner', adapter); return issue(value) }
    const result = await approve(f.store, p, adapter)
    expect(result.status).toBe('cancelled')
    expect(events).toContain('revoke')
    expect(events).not.toContain('register')
  })
  test('verified helper results commit once and cannot revive a stopped root', async () => {
    const f = fixture(); const p = f.proposal(); await approve(f.store, p, orchestrator())
    let commits = 0
    const result = { requestId: p.id, resultId: 'logical-result', actorBotId: 'b', scopeDigest: p.scopeDigest, taskRevision: 1 }
    expect(f.store.acceptResult(result, () => { commits++ }).duplicate).toBe(false)
    expect(f.store.acceptResult(result, () => { commits++ }).duplicate).toBe(true)
    expect(commits).toBe(1)
    expect(() => f.store.acceptResult({ ...result, actorBotId: 'spoof' })).toThrow()
    await f.store.cancelRoot('root', 'owner', orchestrator())
    expect(() => f.store.acceptResult(result)).toThrow()
  })

  test('current task changes and expiry block use even before cleanup; failed revocation stays visible', async () => {
    const f = fixture(); const p = f.proposal(); const adapter = orchestrator()
    const approved = await approve(f.store, p, adapter)
    f.setTask(2)
    expect(() => f.store.authorize(p.id, p.scopeDigest)).toThrow()
    f.setTask(1); f.setNow(2000)
    expect(() => f.store.authorize(p.id, p.scopeDigest)).toThrow()
    adapter.revoke = async () => { throw new Error('provider offline') }
    const result = await f.store.control({ actorPhoneId: 'owner', requestId: p.id, expectedRevision: approved.revision, action: 'revoke' }, adapter)
    expect(result.status).toBe('revoked')
    expect(result.revocationPending).toBe(true)
    expect(f.store.pendingRevocations()).toHaveLength(1)
  })
})

// Transport is verified separately with real encrypted WebSockets in remote-peer.test.ts.
// These tests exercise the ChatHub approval adapter against the durable ledger and actual helper registry.
test('ChatHub same-host approval needs provider verification and real helper registration; APP flags cannot approve', async () => {
  const { ChatHub } = await import('../src/cli/chat')
  const { spyOn } = await import('bun:test')
  const remote = await import('../src/cli/remote-peer')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { join } = await import('node:path')
  const dir = mkdtempSync(join(import.meta.dir, '.collaboration-chat-'))
  const db = new Database(':memory:')
  const now = Date.now()
  const store = new CollaborationStore(db, { task: () => ({ botId: 'a', ownerPhoneId: 'owner', revision: 1, active: true }), humanRoot: () => true })
  store.start({ id: 'root', taskId: 'task', sourceId: 'source', actorPhoneId: 'owner' })
  let chat: InstanceType<typeof ChatHub> | undefined
  const verified = spyOn(remote, 'verifyRemoteCollaborationTicket')
  const revoke = spyOn(remote, 'revokeRemoteCollaborationTicket').mockResolvedValue(undefined)
  try {
    chat = new ChatHub({ cid: 'machine', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), statePath: join(dir, 'chat.json'), sendEnvelope: () => {} })
    const state = (chat as unknown as { state: { agents: Record<string, unknown> } }).state
    for (const id of ['a', 'b']) state.agents[id] = { bot: { id, sourceSessionId: id, policy: { ownerPhoneId: 'owner', revision: 1 } }, joinedAt: now, groups: {} }
    spyOn(chat, 'runtimeBot').mockImplementation(id => ({ botId: id, name: id, ownerPhoneId: 'owner' } as never))
    ;(chat as unknown as { runtime: unknown }).runtime = {
      collaborationGet: (_bot: string, actor: string, id: string) => { if (actor !== 'owner') throw new Error('denied'); return store.get(id)! },
      collaborationControl: (_bot: string, actorPhoneId: string, control: Omit<Parameters<CollaborationStore['control']>[0], 'actorPhoneId'>, adapter?: CollaborationOrchestrator) => store.control({ ...control, actorPhoneId }, adapter),
      dropComputer: async () => {},
      refreshComputers:()=>{},
      view:()=>({collaborations:store.list().map(p=>({id:p.id,state:p.status,revocationPending:p.revocationPending}))}),
    }
    const propose = (id: string) => store.propose({ actorBotId: 'a', rootId: 'root', requestId: id, taskId: 'task', taskRevision: 1, helperBotId: 'b', beneficiaryBotId: 'a', providerId: 'provider-sid', directory: '/work', operations: ['read'], expiresAt: now + 60_000 })
    const noTicket = propose('no-ticket')
    expect(await chat.botCollaborationControl('a', 'owner', { requestId: noTicket.id, expectedRevision: 1, action: 'approve' })).toMatchObject({ ok: true, data: { collaborations:[{id:noTicket.id,state:'pending'}] } })
    const p = propose('real')
    const collaboration = { requestId: p.id, taskId: 'task', initiatorBotId: 'a', helperBotId: 'b', beneficiaryBotId: 'a', operations: ['read'] as Array<'read'>, expiresAt: p.expiresAt, revision: 1 }
    const ticket = { grantId: 'grant_abc123', peerId: 'grant-abc123', key: Buffer.alloc(32, 3).toString('base64'), label: '协作', directory: '/work', directoryAbs: '/srv/work', relayUrl: 'ws://provider', sid: 'provider-sid', cliPub: 'pub', token: 'token', collaboration }
    verified.mockResolvedValue({ grantId: ticket.grantId, peerId: ticket.peerId, directory: ticket.directory, directoryAbs: ticket.directoryAbs, collaboration })
    expect(await chat.botCollaborationControl('a', 'intruder', { requestId: p.id, expectedRevision: 1, action: 'approve' }, ticket)).toMatchObject({ ok: false })
    const result = await chat.botCollaborationControl('a', 'owner', { requestId: p.id, expectedRevision: 1, action: 'approve' }, ticket)
    expect(result).toMatchObject({ok:true,data:{collaborations:expect.arrayContaining([{id:p.id,state:'approved',revocationPending:false}])}})
    expect(verified).toHaveBeenCalledTimes(2)
    expect(chat.remoteTicket('b', ticket.grantId)?.collaboration).toEqual(collaboration)
    const approved = store.get(p.id)!
    expect(await chat.botCollaborationControl('a', 'owner', { requestId: p.id, expectedRevision: approved.revision, action: 'revoke' })).toMatchObject({ ok: true, data: {collaborations:expect.arrayContaining([{id:p.id,state:'revoked',revocationPending:false}])} })
    expect(revoke).toHaveBeenCalledTimes(1)
    expect(chat.remoteTicket('b', ticket.grantId)).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain(ticket.key)
    const local = propose('local-direct')
    const localTicket = { ...ticket, grantId: 'grant_abcdef', collaboration: { ...collaboration, requestId: local.id } }
    let issued = 0
    ;(chat as unknown as { opts: { localCollaborationProvider: unknown } }).opts.localCollaborationProvider = {
      sid: () => 'provider-sid',
      issue: (actor: string, proposal: CollaborationProposal) => { expect(actor).toBe('owner'); expect(proposal.id).toBe(local.id); issued++; return localTicket },
      verify: () => ({ grantId: localTicket.grantId, peerId: localTicket.peerId, directory: localTicket.directory, directoryAbs: localTicket.directoryAbs, collaboration: localTicket.collaboration }),
      revoke: () => {},
    }
    expect(await chat.botCollaborationControl('a', 'owner', { requestId: local.id, expectedRevision: 1, action: 'approve' })).toMatchObject({ ok: true, data: {collaborations:expect.arrayContaining([{id:local.id,state:'approved',revocationPending:false}])} })
    expect(issued).toBe(1)
    expect(chat.remoteTicket('b', localTicket.grantId)?.collaboration?.requestId).toBe(local.id)
    const rec = state.agents.a as { cwd: string; bot: { dmGroupId: string; policy: { permissions: unknown } }; groups: Record<string, unknown> }
    rec.cwd = dir; rec.bot.dmGroupId = 'dm'
    rec.bot.policy.permissions = { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'members', allowedPhoneIds: [] }
    rec.groups.dm = { botMembers: [{ memberId: 'dm-owner', phoneId: 'owner', human: true }] }
    rec.groups.team = { meta: { protocol: 2, createdBy: 'owner' }, botMembers: [{ memberId: 'team-owner', phoneId: 'owner', human: true }, { memberId: 'group-human', phoneId: 'other', human: true }] }
    chat.messenger.importIdentity({ account: { id: 'a', name: 'a', ownerId: 'owner', createdAt: 1 }, groups: {
      dm: { memberId: 'a-dm', groupName: 'dm', members: [{ memberId: 'dm-owner', name: 'Owner', phoneId: 'owner', human: true, joinedAt: 0, lastSeenAt: 0, readUpTo: 0 }] },
      team: { memberId: 'a-team', groupName: 'team', meta: { name: 'team', protocol: 2, createdBy: 'owner', createdAt: 0 }, members: [{ memberId: 'team-owner', name: 'Owner', phoneId: 'owner', human: true, joinedAt: 0, lastSeenAt: 0, readUpTo: 0 }, { memberId: 'group-human', name: 'Other', phoneId: 'other', human: true, joinedAt: 0, lastSeenAt: 0, readUpTo: 0 }] },
    } })
    ;(chat as unknown as { runtime: { enabled: () => boolean } }).runtime.enabled = () => true
    spyOn(chat, 'runtimeBot').mockImplementation(id => ({ botId: id, name: id, ownerPhoneId: 'owner', groupId: 'dm' } as never))
    spyOn(chat as never, 'refreshBotMembers' as never).mockResolvedValue(undefined as never)
    expect(await chat.checkRuntimeAccess('a', 'team-owner', 'read', 'team')).toMatchObject({ directory: dir, revision: 1 })
    await expect(chat.checkRuntimeAccess('a', 'group-human', 'execute', 'team')).rejects.toThrow(/权限/)


  } finally { verified.mockRestore(); revoke.mockRestore(); await chat?.close(); db.close(); rmSync(dir, { recursive: true, force: true }) }
})
