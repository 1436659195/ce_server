import { afterEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MessengerStore } from '../src/cli/messaging/store'
import { applyLegacyBotRetirement, createLegacyBotRetirementPlan } from '../scripts/retire-legacy-bots'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const selection = [{ name: 'old', id: 'old-id' }, { name: 'unowned', id: null }]
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ce-legacy-delete-')); roots.push(root)
  const stateDir = join(root, 'state'); mkdirSync(stateDir)
  const state = { v: 1, keys: { shared: 'keep' }, agents: {
    old: { bot: { id: 'old-id', policy: { ownerPhoneId: 'old-owner' } }, groups: { shared: { memberId: 'old-member', groupName: 'shared' } } },
    unowned: { bot: { sourceSessionId: 'provider-source' }, groups: {} },
    current: { bot: { id: 'current-id' }, groups: { shared: { memberId: 'current-member' } } },
    terminal: { cwd: '/project', groups: { shared: { memberId: 'term-member' } } },
    purged: { bot: { id: 'purged-id', retirement: { purgedAt: 1 } }, groups: {} },
  }, hires: { unrelated: { agent: 'terminal' }, legacyHire: { agent: 'old' } } }
  writeFileSync(join(stateDir, 'chat-state.json'), JSON.stringify(state))
  writeFileSync(join(stateDir, 'daemon.json'), JSON.stringify({ pid: 2147483647 }))
  for (const name of ['identity.json', 'terminal-registry.json', 'authorized-phones.json']) writeFileSync(join(stateDir, name), 'must-stay-identical')
  const runtime = new BotRuntimeStore(join(stateDir, 'bot-runtime.sqlite'))
  const db = new Database(runtime.path)
  db.query('INSERT INTO settings VALUES(?,?,?)').run('old-id', 'old-id', JSON.stringify({ id: 'old-id', botId: 'old-id', mode: 'legacy', revision: 0 }))
  runtime.saveSettings({ botId: 'current-id', mode: 'router-worker', revision: 7, profile: 'keep', model: '' })
  for (const id of ['old-id', 'unowned', 'current-id']) {
    db.query('INSERT INTO tasks VALUES(?,?,?)').run(`${id}-task`, id, JSON.stringify({ id: `${id}-task`, botId: id, state: 'running' }))
    db.query('INSERT INTO outbox VALUES(?,?,?)').run(`${id}-out`, id, JSON.stringify({ id: `${id}-out`, botId: id, key: 'reply', state: 'pending' }))
    db.query('INSERT INTO im_consumer_offsets VALUES(?,?)').run(id, 9)
  }
  runtime.purgeBot('purged-id'); db.close(); runtime.close()
  const im = new MessengerStore(join(stateDir, 'messaging', 'messaging.sqlite'))
  for (const id of ['old-id', 'unowned', 'current-id']) {
    im.upsertAccount({ id, name: id, createdAt: 1 })
    im.setMembership({ accountId: id, roomId: 'shared', memberId: `${id}-member`, active: true })
    im.enqueueOutbox({ id: `${id}-send`, accountId: id, roomId: 'shared', opKey: 'send', message: { ref: `${id}-msg`, roomId: 'shared', authorAccountId: id, timestamp: 1, text: 'queued' }, state: 'queued', createdAt: 1 })
  }
  im.upsertRoom({ id: 'shared', name: 'shared' })
  im.putMessage({ ref: 'history', roomId: 'shared', authorAccountId: 'old-id', timestamp: 1, text: 'history survives' }, { accountIds: ['old-id', 'current-id'] })
  im.close()
  return { root, stateDir, backupDir: join(root, 'backup'), state }
}
function digest(path: string) { return createHash('sha256').update(readFileSync(path)).digest('hex') }
function completeLeaves(f: ReturnType<typeof fixture>) {
  delete (f.state.agents.old.groups as Record<string, unknown>).shared
  writeFileSync(join(f.stateDir, 'chat-state.json'), JSON.stringify(f.state))
}

test('dry-run is read-only and distinguishes selected old Bots from current Bots and terminal agents', () => {
  const f = fixture(), before = digest(join(f.stateDir, 'chat-state.json'))
  const plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  expect(plan.bots.map(bot => bot.name)).toEqual(['old', 'unowned'])
  expect(plan.preservedBots.map(bot => bot.name)).toEqual(['current'])
  expect(plan.leaves).toEqual([{ name: 'old', accountId: 'old-id', roomId: 'shared', memberId: 'old-member' }])
  expect(digest(join(f.stateDir, 'chat-state.json'))).toBe(before)
  const db = new Database(join(f.stateDir, 'bot-runtime.sqlite'), { readonly: true })
  expect(JSON.parse((db.query('SELECT body FROM settings WHERE bot_id=?').get('old-id') as { body: string }).body).mode).toBe('legacy'); db.close()
})

test('offline apply deletes only selected Bot execution data and fences replay while preserving shared chat and workbench', () => {
  const f = fixture(); completeLeaves(f)
  const plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  const receipt = applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir })
  expect(receipt.deletedBots).toBe(2); expect(receipt.remoteMembershipsPending).toBe(0)
  const state = JSON.parse(readFileSync(join(f.stateDir, 'chat-state.json'), 'utf8'))
  expect(Object.keys(state.agents).sort()).toEqual(['current', 'purged', 'terminal'])
  expect(state.keys).toEqual(f.state.keys); expect(state.hires).toEqual({ unrelated: { agent: 'terminal' } })
  for (const name of ['identity.json', 'terminal-registry.json', 'authorized-phones.json']) expect(readFileSync(join(f.stateDir, name), 'utf8')).toBe('must-stay-identical')
  const runtime = new BotRuntimeStore(join(f.stateDir, 'bot-runtime.sqlite'))
  try {
    expect(runtime.isPurged('old-id')).toBe(true); expect(runtime.isPurged('unowned')).toBe(true); expect(runtime.isPurged('purged-id')).toBe(true)
    expect(runtime.tasks('old-id')).toEqual([]); expect(runtime.replies('old-id')).toEqual([])
    expect(runtime.settings('current-id')).toMatchObject({ mode: 'router-worker', revision: 7 })
    expect(runtime.tasks('current-id')).toHaveLength(1)
  } finally { runtime.close() }
  const im = new MessengerStore(join(f.stateDir, 'messaging', 'messaging.sqlite'))
  try {
    expect(im.account('old-id')?.disabled).toBe(true); expect(im.account('unowned')?.disabled).toBe(true)
    expect(im.membership('old-id', 'shared')?.active).toBe(false)
    expect(im.getOutbox('old-id-send')?.state).toBe('cancelled')
    expect(im.account('current-id')?.disabled).toBeUndefined(); expect(im.getOutbox('current-id-send')?.state).toBe('queued')
    expect(im.visibleMessage('current-id', 'history')?.text).toBe('history survives')
    expect(im.setting<boolean>('executor-detached:old-id')).toBe(true)
  } finally { im.close() }
  expect(readFileSync(join(f.backupDir, 'chat-state.json'), 'utf8')).toBe(JSON.stringify(f.state))
})

test('apply refuses to operate while the daemon PID is alive', () => {
  const f = fixture(); writeFileSync(join(f.stateDir, 'daemon.json'), JSON.stringify({ pid: process.pid }))
  const plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  expect(() => applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir })).toThrow(/daemon.*running/)
})

test('apply refuses deletion until all selected Bots have left their Relay groups', () => {
  const f = fixture(), plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  expect(plan.leaves).toHaveLength(1)
  expect(() => applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir })).toThrow(/leave.*groups/)
  expect(JSON.parse(readFileSync(join(f.stateDir, 'chat-state.json'), 'utf8'))).toEqual(f.state)
  expect(existsSync(f.backupDir)).toBe(false)
})

test('selection rejects a Bot whose mode or immutable ID no longer matches the deletion scope', () => {
  const f = fixture()
  const db = new Database(join(f.stateDir, 'bot-runtime.sqlite'))
  db.query("UPDATE settings SET body=json_set(body,'$.mode','router-worker') WHERE bot_id='old-id'").run(); db.close()
  expect(() => createLegacyBotRetirementPlan(f.stateDir, selection)).toThrow(/router-worker/)
  expect(() => createLegacyBotRetirementPlan(f.stateDir, [{ name: 'old', id: 'different' }])).toThrow(/identity/)
})

test('apply refuses a stale plan before changing registration or databases', () => {
  const f = fixture(), plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  f.state.agents.terminal.cwd = '/changed'; writeFileSync(join(f.stateDir, 'chat-state.json'), JSON.stringify(f.state))
  expect(() => applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir })).toThrow(/plan.*changed/)
  expect(JSON.parse(readFileSync(join(f.stateDir, 'chat-state.json'), 'utf8')).agents.old).toBeDefined()
})

test('already-disabled retired accounts remain disabled and do not block permanent cleanup', () => {
  const f = fixture(); completeLeaves(f)
  const im = new MessengerStore(join(f.stateDir, 'messaging', 'messaging.sqlite'))
  im.upsertAccount({ ...im.account('old-id')!, disabled: true }); im.close()
  const plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  expect(applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir }).deletedBots).toBe(2)
  const after = new MessengerStore(join(f.stateDir, 'messaging', 'messaging.sqlite'))
  try { expect(after.account('old-id')?.disabled).toBe(true); expect(after.getOutbox('old-id-send')?.state).toBe('cancelled') } finally { after.close() }
})

test('an apply failure restores both databases and registration from its private backup', () => {
  const f = fixture(); completeLeaves(f)
  const plan = createLegacyBotRetirementPlan(f.stateDir, selection)
  const original = BotRuntimeStore.prototype.purgeBot
  const mock = spyOn(BotRuntimeStore.prototype, 'purgeBot').mockImplementation(function (this: BotRuntimeStore, id) {
    if (id === 'unowned') throw new Error('simulated purge failure')
    return original.call(this, id)
  })
  try { expect(() => applyLegacyBotRetirement({ stateDir: f.stateDir, plan, backupDir: f.backupDir })).toThrow(/simulated purge failure/) } finally { mock.mockRestore() }
  expect(JSON.parse(readFileSync(join(f.stateDir, 'chat-state.json'), 'utf8'))).toEqual(f.state)
  const runtime = new BotRuntimeStore(join(f.stateDir, 'bot-runtime.sqlite'))
  try { expect(runtime.isPurged('old-id')).toBe(false); expect(runtime.tasks('old-id')).toHaveLength(1) } finally { runtime.close() }
  const im = new MessengerStore(join(f.stateDir, 'messaging', 'messaging.sqlite'))
  try { expect(im.account('old-id')?.disabled).toBeUndefined(); expect(im.getOutbox('old-id-send')?.state).toBe('queued') } finally { im.close() }
})
