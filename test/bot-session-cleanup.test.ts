import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { purgeBotSessions } from '../src/cli/bot-runtime/session-cleanup'

const own = '11111111-1111-4111-8111-111111111111'
const other = '22222222-2222-4222-8222-222222222222'
const source = '33333333-3333-4333-8333-333333333333'
const child = '44444444-4444-4444-8444-444444444444'
const grandchild = '55555555-5555-4555-8555-555555555555'
const fixtures: string[] = []
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ce-session-purge-')); fixtures.push(root)
  return { root, codexRoot: join(root, 'codex'), claudeRoot: join(root, 'claude') }
}
function put(path: string, contents = 'execution log') { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, contents); return path }
function records(path: string) { return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
function state(path: string, rollout: string) {
  mkdirSync(join(path, '..'), { recursive: true })
  const db = new Database(path, { create: true })
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL); CREATE TABLE attachments (id TEXT PRIMARY KEY, owner TEXT REFERENCES threads(id) ON DELETE CASCADE); CREATE TABLE unrelated (id TEXT PRIMARY KEY, value TEXT);')
  db.query('INSERT INTO threads VALUES (?,?)').run(own, rollout)
  db.query('INSERT INTO threads VALUES (?,?)').run(other, join(join(rollout, '..'), `rollout-${other}.jsonl`))
  db.query('INSERT INTO attachments VALUES (?,?)').run('attachment-owned', own)
  db.query('INSERT INTO attachments VALUES (?,?)').run('attachment-other', other)
  db.query('INSERT INTO unrelated VALUES (?,?)').run(own, 'not a thread relationship')
  db.close()
}
afterEach(() => { for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true }) })

test('purges exact Codex rollouts, owned directory, indexes and direct foreign keys while preserving other sessions', () => {
  const f = fixture()
  const active = put(join(f.codexRoot, 'sessions/2026/11/28', `rollout-2026-11-28-${own}.jsonl`))
  const archived = put(join(f.codexRoot, 'archived_sessions', `rollout-${own}.jsonl`))
  const preserved = put(join(f.codexRoot, 'sessions/2026/11/28', `rollout-${other}.jsonl`))
  const ownedDir = join(f.codexRoot, 'sessions', own); put(join(ownedDir, 'tool-result.txt'))
  const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, active)
  put(join(f.codexRoot, 'history.jsonl'), `${JSON.stringify({ session_id: own, text: 'owned' })}\n${JSON.stringify({ session_id: other, text: 'preserved' })}\n`)
  put(join(f.codexRoot, 'session_index.jsonl'), `${JSON.stringify({ id: own, thread_name: 'owned' })}\n${JSON.stringify({ id: other, thread_name: 'preserved' })}\n`)
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  for (const file of [active, archived, ownedDir]) expect(existsSync(file)).toBe(false)
  expect(readFileSync(preserved, 'utf8')).toBe('execution log')
  expect(records(join(f.codexRoot, 'history.jsonl'))).toEqual([{ session_id: other, text: 'preserved' }])
  expect(records(join(f.codexRoot, 'session_index.jsonl'))).toEqual([{ id: other, thread_name: 'preserved' }])
  const db = new Database(dbPath, { readonly: true })
  expect(db.query('SELECT id FROM threads').all()).toEqual([{ id: other }])
  expect(db.query('SELECT id FROM attachments').all()).toEqual([{ id: 'attachment-other' }])
  expect(db.query('SELECT id FROM unrelated').all()).toEqual([{ id: own }])
  db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).not.toThrow()
})

test('purges Claude exact session artifacts and filtered shared indexes while retaining the shared project', () => {
  const f = fixture(); const project = join(f.claudeRoot, 'projects', '-shared-project')
  const transcript = put(join(project, `${own}.jsonl`))
  const ownedDir = join(project, own); put(join(ownedDir, 'subagents/agent.jsonl'))
  const preserved = put(join(project, `${other}.jsonl`))
  for (const directory of ['file-history', 'tasks', 'session-env']) { put(join(f.claudeRoot, directory, own, 'data')); put(join(f.claudeRoot, directory, other, 'data')) }
  const debug = put(join(f.claudeRoot, 'debug', `${own}.txt`))
  put(join(project, 'sessions-index.json'), JSON.stringify({ version: 1, entries: [{ sessionId: own, fullPath: transcript }, { sessionId: other, fullPath: preserved }], originalPath: '/shared-project' }))
  put(join(f.claudeRoot, 'history.jsonl'), `${JSON.stringify({ sessionId: own, display: 'owned' })}\n${JSON.stringify({ sessionId: other, display: 'preserved' })}\n`)
  purgeBotSessions([{ platform: 'claude', id: own }], f)
  for (const path of [transcript, ownedDir, debug, ...['file-history', 'tasks', 'session-env'].map(d => join(f.claudeRoot, d, own))]) expect(existsSync(path)).toBe(false)
  expect(existsSync(preserved)).toBe(true); expect(existsSync(project)).toBe(true)
  expect(JSON.parse(readFileSync(join(project, 'sessions-index.json'), 'utf8')).entries).toEqual([{ sessionId: other, fullPath: preserved }])
  expect(records(join(f.claudeRoot, 'history.jsonl'))).toEqual([{ sessionId: other, display: 'preserved' }])
  expect(existsSync(join(f.claudeRoot, 'tasks', other, 'data'))).toBe(true)
})

test('protected source IDs win even when the same ID is in the deletion ledger', () => {
  const f = fixture(); const codex = put(join(f.codexRoot, 'sessions', `rollout-${source}.jsonl`)); const claude = put(join(f.claudeRoot, 'projects/shared', `${source}.jsonl`))
  purgeBotSessions([{ platform: 'codex', id: source }, { platform: 'claude', id: source }], { ...f, protectedIds: [source.toUpperCase()] })
  expect(existsSync(codex)).toBe(true); expect(existsSync(claude)).toBe(true)
})

test('missing provider homes are idempotent and do not get created', () => {
  const f = fixture()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }, { platform: 'claude', id: own }], f)).not.toThrow()
  expect(existsSync(f.codexRoot)).toBe(false); expect(existsSync(f.claudeRoot)).toBe(false)
})

test('refuses a non-UUID ledger identity before deleting any valid session', () => {
  const f = fixture(); const path = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`))
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }, { platform: 'claude', id: '../../outside' }], f)).toThrow()
  expect(existsSync(path)).toBe(true)
})

test('refuses unsupported providers rather than reporting successful cleanup', () => {
  const f = fixture(); expect(() => purgeBotSessions([{ platform: 'unknown', id: own }], f)).toThrow()
})

test('does not match a filename that merely embeds the UUID in a longer hex identifier', () => {
  const f = fixture(); const keep = put(join(f.codexRoot, 'sessions', `rollout-0${own}.jsonl`))
  purgeBotSessions([{ platform: 'codex', id: own }], f); expect(existsSync(keep)).toBe(true)
})

test('refuses a Codex DB rollout outside sessions and archived_sessions before deleting any artifact', () => {
  const f = fixture(); const outside = put(join(f.root, `rollout-${own}.jsonl`)); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`))
  state(join(f.codexRoot, 'state_5.sqlite'), outside)
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow()
  expect(existsSync(owned)).toBe(true); expect(existsSync(outside)).toBe(true)
})

test('refuses a DB rollout whose filename belongs to a different session', () => {
  const f = fixture(); const wrong = put(join(f.codexRoot, 'sessions', `rollout-${other}.jsonl`)); state(join(f.codexRoot, 'state_5.sqlite'), wrong)
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(wrong)).toBe(true)
})

test('refuses a symlink in the provider root ancestry', () => {
  const f = fixture(); const actual = join(f.root, 'actual'); const target = put(join(actual, 'codex/sessions', `rollout-${own}.jsonl`)); symlinkSync(actual, join(f.root, 'link'))
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], { ...f, codexRoot: join(f.root, 'link/codex') })).toThrow(); expect(existsSync(target)).toBe(true)
})

test('refuses a symlinked sessions ancestor without following it', () => {
  const f = fixture(); const outside = join(f.root, 'outside'); const target = put(join(outside, `rollout-${own}.jsonl`)); mkdirSync(f.codexRoot, { recursive: true }); symlinkSync(outside, join(f.codexRoot, 'sessions'))
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(target)).toBe(true)
})

test('refuses a symlinked Claude project without traversing another project path', () => {
  const f = fixture(); const outside = join(f.root, 'outside'); const target = put(join(outside, `${own}.jsonl`)); mkdirSync(join(f.claudeRoot, 'projects'), { recursive: true }); symlinkSync(outside, join(f.claudeRoot, 'projects/linked'))
  expect(() => purgeBotSessions([{ platform: 'claude', id: own }], f)).toThrow(); expect(existsSync(target)).toBe(true)
})

test('refuses symlinks inside a session-owned directory before deleting it', () => {
  const f = fixture(); const outside = put(join(f.root, 'outside')); const dir = join(f.claudeRoot, 'projects/shared', own); mkdirSync(dir, { recursive: true }); symlinkSync(outside, join(dir, 'linked-result'))
  expect(() => purgeBotSessions([{ platform: 'claude', id: own }], f)).toThrow(); expect(existsSync(dir)).toBe(true); expect(existsSync(outside)).toBe(true)
})

test('unknown shared history shape fails before either provider is changed', () => {
  const f = fixture(); const codex = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const claude = put(join(f.claudeRoot, 'projects/shared', `${own}.jsonl`))
  const history = put(join(f.claudeRoot, 'history.jsonl'), JSON.stringify({ text: 'no proven session identity' }) + '\n')
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }, { platform: 'claude', id: own }], f)).toThrow()
  for (const path of [codex, claude, history]) expect(existsSync(path)).toBe(true)
})

test('malformed index JSON is a retryable failure with the transcript preserved', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); put(join(f.codexRoot, 'session_index.jsonl'), '{broken\n')
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

test('unknown Claude session-index version is rejected without removing the session', () => {
  const f = fixture(); const project = join(f.claudeRoot, 'projects/shared'); const owned = put(join(project, `${own}.jsonl`)); put(join(project, 'sessions-index.json'), JSON.stringify({ version: 99, entries: [{ sessionId: own }] }))
  expect(() => purgeBotSessions([{ platform: 'claude', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

test('unknown SQLite identity schema is rejected before changing files', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const db = new Database(join(f.codexRoot, 'state_99.sqlite'), { create: true }); db.exec('CREATE TABLE threads (new_id TEXT PRIMARY KEY, path TEXT)'); db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

test('an unknown table carrying thread ownership is not silently skipped', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const db = new Database(dbPath); db.exec('CREATE TABLE future_history (thread_id TEXT, body TEXT)'); db.query('INSERT INTO future_history VALUES (?,?)').run(own, 'must not claim purged'); db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

test('cleans explicit thread ownership from provider caches and preserves unowned global logs', () => {
  const f = fixture(); mkdirSync(f.codexRoot, { recursive: true })
  const stores: Record<string, string[]> = {
    'thread_history_1.sqlite': ['thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items'],
    'logs_2.sqlite': ['logs'], 'queue_1.sqlite': ['queued_items', 'queued_thread_revisions'],
    'goals_1.sqlite': ['thread_goals', 'thread_goal_continuation_deferrals'], 'memories_1.sqlite': ['stage1_outputs'],
  }
  for (const [name, tables] of Object.entries(stores)) {
    const db = new Database(join(f.codexRoot, name), { create: true })
    for (const table of tables) { db.exec(`CREATE TABLE ${table} (thread_id TEXT, payload TEXT)`); db.query(`INSERT INTO ${table} VALUES (?,?)`).run(own, 'owned'); db.query(`INSERT INTO ${table} VALUES (?,?)`).run(other, 'keep') }
    if (name.startsWith('logs')) db.exec("INSERT INTO logs VALUES (NULL,'global log')")
    db.close()
  }
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  for (const [name, tables] of Object.entries(stores)) {
    const db = new Database(join(f.codexRoot, name), { readonly: true })
    for (const table of tables) { expect(db.query(`SELECT * FROM ${table} WHERE thread_id=?`).all(own)).toEqual([]); expect(db.query(`SELECT * FROM ${table} WHERE thread_id=?`).all(other)).toHaveLength(1) }
    if (name.startsWith('logs')) expect(db.query('SELECT * FROM logs WHERE thread_id IS NULL').all()).toHaveLength(1)
    db.close()
  }
})

test('cleans state tables without foreign keys only by their verified ownership columns', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const db = new Database(dbPath)
  db.exec('CREATE TABLE thread_read_receipts (thread_id TEXT); CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT); CREATE TABLE session_model_ids (session_id TEXT, kind TEXT)')
  for (const id of [own, other]) { db.query('INSERT INTO thread_read_receipts VALUES (?)').run(id); db.query('INSERT INTO session_model_ids VALUES (?,?)').run(id, 'model') }
  db.query('INSERT INTO thread_spawn_edges VALUES (?,?)').run(own, other)
  db.query('INSERT INTO thread_spawn_edges VALUES (?,?)').run(source, other)
  db.close()
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  const check = new Database(dbPath, { readonly: true })
  expect(check.query('SELECT * FROM thread_read_receipts').all()).toEqual([{ thread_id: other }])
  expect(check.query('SELECT * FROM session_model_ids').all()).toEqual([{ session_id: other, kind: 'model' }])
  expect(check.query('SELECT * FROM thread_spawn_edges').all()).toEqual([{ parent_thread_id: source, child_thread_id: other }])
  expect(check.query('SELECT id FROM threads').all()).toEqual([{ id: other }]); check.close()
})

test('shared history retains other sessions byte for byte', () => {
  const f = fixture(); const retained = `  {"session_id":"${other}", "text":"exact spacing"}  \r\n\n`
  const history = put(join(f.codexRoot, 'history.jsonl'), `{"session_id":"${own}"}\n${retained}`)
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  expect(readFileSync(history, 'utf8')).toBe(retained)
})

test('uses configured provider roots without changing the environment', () => {
  const f = fixture(); const originalCodex = process.env.CODEX_HOME; const originalClaude = process.env.CLAUDE_CONFIG_DIR
  const codex = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const claude = put(join(f.claudeRoot, 'projects/shared', `${own}.jsonl`))
  try {
    process.env.CODEX_HOME = f.codexRoot; process.env.CLAUDE_CONFIG_DIR = f.claudeRoot
    purgeBotSessions([{ platform: 'codex', id: own }, { platform: 'claude', id: own }])
    expect(existsSync(codex)).toBe(false); expect(existsSync(claude)).toBe(false)
    expect(process.env.CODEX_HOME).toBe(f.codexRoot); expect(process.env.CLAUDE_CONFIG_DIR).toBe(f.claudeRoot)
  } finally {
    if (originalCodex === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = originalCodex
    if (originalClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = originalClaude
  }
})

test('unknown cache schema is rejected rather than partially purging its rollout', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const db = new Database(join(f.codexRoot, 'thread_history_99.sqlite'), { create: true }); db.exec('CREATE TABLE renamed_history (session TEXT)'); db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

test('refuses provider DB sidecar links without changing their destinations', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const outside = put(join(f.root, 'outside'), 'preserve'); symlinkSync(outside, dbPath + '-journal')
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(readFileSync(outside, 'utf8')).toBe('preserve'); expect(existsSync(owned)).toBe(true)
})

test('unrecognized SQL triggers cannot copy deleted content into another session table', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const db = new Database(dbPath); db.exec('CREATE TRIGGER copy_deleted AFTER DELETE ON threads BEGIN INSERT INTO unrelated VALUES (OLD.rollout_path,OLD.id); END'); db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow(); expect(existsSync(owned)).toBe(true)
})

// Captured from the real provider databases during the browser lifecycle acceptance test.
const codexTriggers = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures/codex-session-triggers.json'), 'utf8')) as Record<string, Array<{ name: string; table: string; sql: string }>>

test('purges current Codex databases with official timestamp, queue revision and projection triggers', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`))
  const databases: Array<{ name: string; kind: string; sql: string }> = [
    { name: 'state_5.sqlite', kind: 'state', sql: 'CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER, updated_at INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, recency_at INTEGER, recency_at_ms INTEGER DEFAULT 0)' },
    { name: 'queue_1.sqlite', kind: 'queue', sql: 'CREATE TABLE queued_items (id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT); CREATE TABLE queued_thread_revisions (revision INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL UNIQUE)' },
    { name: 'thread_history_1.sqlite', kind: 'thread_history', sql: 'CREATE TABLE thread_turns (thread_id TEXT, payload TEXT); CREATE TABLE thread_history_projection_state (thread_id TEXT PRIMARY KEY); CREATE TABLE thread_realtime_items (thread_id TEXT, payload TEXT)' },
  ]
  for (const { name, kind, sql } of databases) {
    const db = new Database(join(f.codexRoot, name), { create: true }); db.exec(sql)
    for (const trigger of codexTriggers[kind]) db.exec(trigger.sql)
    for (const id of [own, other]) {
      if (kind === 'state') db.query('INSERT INTO threads (id,rollout_path,created_at,updated_at) VALUES (?,?,1,2)').run(id, join(f.codexRoot, 'sessions', `rollout-${id}.jsonl`))
      if (kind === 'queue') db.query('INSERT INTO queued_items VALUES (?,?,?)').run(id, id, `payload-${id}`)
      if (kind === 'thread_history') {
        db.query('INSERT INTO thread_turns VALUES (?,?)').run(id, `turn-${id}`)
        db.query('INSERT INTO thread_history_projection_state VALUES (?)').run(id)
        db.query('INSERT INTO thread_realtime_items VALUES (?,?)').run(id, `item-${id}`)
      }
    }
    db.close()
  }
  const preserved = databases.map(({ name }) => {
    const db = new Database(join(f.codexRoot, name), { readonly: true })
    const rows = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>
    const data = rows.map(({ name }) => [name, db.query(`SELECT * FROM ${name} WHERE ${name === 'threads' ? 'id' : 'thread_id'}=?`).all(other)])
    db.close(); return data
  })
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).not.toThrow()
  expect(existsSync(owned)).toBe(false)
  for (const [index, { name, kind }] of databases.entries()) {
    const db = new Database(join(f.codexRoot, name), { readonly: true })
    for (const [table, rows] of preserved[index] as Array<[string, unknown[]]>) {
      const column = table === 'threads' ? 'id' : 'thread_id'
      expect(db.query(`SELECT * FROM ${table} WHERE ${column}=?`).all(own)).toEqual([])
      expect(db.query(`SELECT * FROM ${table} WHERE ${column}=?`).all(other)).toEqual(rows)
    }
    expect(db.query("SELECT name FROM sqlite_master WHERE type='trigger'").all()).toHaveLength(codexTriggers[kind].length)
    db.close()
  }
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).not.toThrow()
})

test('a known Codex trigger name with altered SQL is still rejected before deleting any artifact', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const db = new Database(dbPath)
  db.exec('CREATE TRIGGER threads_created_at_ms_after_insert AFTER DELETE ON threads BEGIN INSERT INTO unrelated VALUES (OLD.rollout_path,OLD.id); END')
  db.close()
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow('未知触发器')
  expect(existsSync(owned)).toBe(true)
})

test('Claude UUID identities match the actual filename regardless of UUID letter casing', () => {
  const f = fixture(); const id = 'a1111111-1111-4111-8111-111111111111'; const owned = put(join(f.claudeRoot, 'projects/shared', `${id.toUpperCase()}.jsonl`))
  const aux = put(join(f.claudeRoot, 'tasks', id.toUpperCase(), 'data'))
  purgeBotSessions([{ platform: 'claude', id }], f)
  expect(existsSync(owned)).toBe(false); expect(existsSync(aux)).toBe(false)
})

test('removes a debug latest pointer only when it points at the owned file inside debug', () => {
  const f = fixture(); const debug = put(join(f.claudeRoot, 'debug', `${own}.txt`)); const latest = join(f.claudeRoot, 'debug/latest'); symlinkSync(debug, latest)
  purgeBotSessions([{ platform: 'claude', id: own }], f)
  expect(() => lstatSync(latest)).toThrow()
})

test('an external debug latest pointer is retained without following it', () => {
  const f = fixture(); const outside = put(join(f.root, `${own}.txt`)); const debug = join(f.claudeRoot, 'debug'); mkdirSync(debug, { recursive: true }); const latest = join(debug, 'latest'); symlinkSync(outside, latest)
  purgeBotSessions([{ platform: 'claude', id: own }], f)
  expect(lstatSync(latest).isSymbolicLink()).toBe(true); expect(existsSync(outside)).toBe(true)
})

test('refuses an empty configured home rather than treating the current project as provider storage', () => {
  const f = fixture(); expect(() => purgeBotSessions([{ platform: 'codex', id: own }], { ...f, codexRoot: '' })).toThrow()
})

test('reports a busy WAL as incomplete and succeeds when retried after the reader exits', () => {
  const f = fixture(); const owned = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, owned)
  const writer = new Database(dbPath); writer.exec('PRAGMA journal_mode=WAL')
  const reader = new Database(dbPath, { readonly: true }); reader.exec('BEGIN'); reader.query('SELECT id FROM threads').all()
  try { expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow('数据库仍被占用') }
  finally { reader.exec('ROLLBACK'); reader.close(); writer.close() }
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).not.toThrow()
  expect(existsSync(owned)).toBe(false)
  const check = new Database(dbPath, { readonly: true }); expect(check.query('SELECT id FROM threads').all()).toEqual([{ id: other }]); check.close()
})

function edges(path: string, values: Array<[string, string]>, codexRoot: string) {
  const db = new Database(path)
  db.exec("CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL DEFAULT 'complete')")
  for (const [parent, descendant] of values) {
    db.query('INSERT INTO thread_spawn_edges (parent_thread_id,child_thread_id) VALUES (?,?)').run(parent, descendant)
    if (descendant !== own && descendant !== other) db.query('INSERT OR IGNORE INTO threads VALUES (?,?)').run(descendant, join(codexRoot, 'sessions', `rollout-${descendant}.jsonl`))
  }
  db.close()
}

test('expands owned Codex descendants transitively before cleaning their transcripts, indexes and caches', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`)); const grandchildLog = put(join(f.codexRoot, 'sessions', `rollout-${grandchild}.jsonl`))
  const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[own, child], [child, grandchild]], f.codexRoot)
  put(join(f.codexRoot, 'session_index.jsonl'), [own, child, grandchild, other].map(id => JSON.stringify({ id })).join('\n') + '\n')
  const cache = new Database(join(f.codexRoot, 'thread_history_1.sqlite'), { create: true }); cache.exec('CREATE TABLE thread_turns (thread_id TEXT); CREATE TABLE thread_items (thread_id TEXT, body TEXT)')
  for (const id of [own, child, grandchild, other]) cache.query('INSERT INTO thread_items VALUES (?,?)').run(id, 'execution content')
  cache.close()
  let persisted: Array<{ platform: string; id: string }> = []
  purgeBotSessions([{ platform: 'codex', id: own }], { ...f, onSessionsExpanded: sessions => { persisted = sessions; expect(existsSync(childLog)).toBe(true) } })
  expect(persisted).toEqual([own, child, grandchild].map(id => ({ platform: 'codex', id })))
  for (const path of [rootLog, childLog, grandchildLog]) expect(existsSync(path)).toBe(false)
  expect(records(join(f.codexRoot, 'session_index.jsonl'))).toEqual([{ id: other }])
  const check = new Database(dbPath, { readonly: true }); expect(check.query('SELECT id FROM threads').all()).toEqual([{ id: other }]); expect(check.query('SELECT * FROM thread_spawn_edges').all()).toEqual([]); check.close()
  const cacheCheck = new Database(join(f.codexRoot, 'thread_history_1.sqlite'), { readonly: true }); expect(cacheCheck.query('SELECT thread_id FROM thread_items').all()).toEqual([{ thread_id: other }]); cacheCheck.close()
})

test('protected descendant IDs stop expansion and retain their own descendants', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`)); const grandchildLog = put(join(f.codexRoot, 'sessions', `rollout-${grandchild}.jsonl`))
  const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[own, child], [child, grandchild]], f.codexRoot)
  purgeBotSessions([{ platform: 'codex', id: own }], { ...f, protectedIds: [child] })
  expect(existsSync(rootLog)).toBe(false); expect(existsSync(childLog)).toBe(true); expect(existsSync(grandchildLog)).toBe(true)
})

test('multiple known parent relationships across state DBs preserve a shared child if any parent is outside the purge', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`))
  for (const [version, parent] of [[4, own], [5, other]] as const) { const dbPath = join(f.codexRoot, `state_${version}.sqlite`); state(dbPath, rootLog); edges(dbPath, [[parent, child]], f.codexRoot) }
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  expect(existsSync(rootLog)).toBe(false); expect(existsSync(childLog)).toBe(true)
  const db = new Database(join(f.codexRoot, 'state_5.sqlite'), { readonly: true }); expect(db.query('SELECT id FROM threads WHERE id=?').all(child)).toEqual([{ id: child }]); db.close()
})

test('a child with multiple known parents is owned when every parent is explicitly being purged', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`))
  for (const [version, parent] of [[4, own], [5, other]] as const) { const dbPath = join(f.codexRoot, `state_${version}.sqlite`); state(dbPath, rootLog); edges(dbPath, [[parent, child]], f.codexRoot) }
  purgeBotSessions([{ platform: 'codex', id: own }, { platform: 'codex', id: other }], { ...f, onSessionsExpanded: () => {} })
  expect(existsSync(childLog)).toBe(false)
})

test('does not expand backwards to a source parent or through a disconnected cycle', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const sourceLog = put(join(f.codexRoot, 'sessions', `rollout-${source}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`)); put(join(f.codexRoot, 'sessions', `rollout-${grandchild}.jsonl`))
  const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[source, own], [child, grandchild], [grandchild, child]], f.codexRoot)
  purgeBotSessions([{ platform: 'codex', id: own }], f)
  expect(existsSync(rootLog)).toBe(false); expect(existsSync(sourceLog)).toBe(true); expect(existsSync(childLog)).toBe(true)
})

test('descendant expansion requires a durable callback before any artifacts can be removed', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[own, child]], f.codexRoot)
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], f)).toThrow('持久化')
  expect(existsSync(rootLog)).toBe(true); expect(existsSync(childLog)).toBe(true)
})

test('failure to persist the expanded ledger leaves provider files and rows untouched', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const childLog = put(join(f.codexRoot, 'sessions', `rollout-${child}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[own, child]], f.codexRoot)
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], { ...f, onSessionsExpanded: () => { throw new Error('manifest unavailable') } })).toThrow('manifest unavailable')
  expect(existsSync(rootLog)).toBe(true); expect(existsSync(childLog)).toBe(true)
  const db = new Database(dbPath, { readonly: true }); expect(db.query('SELECT id FROM threads WHERE id=?').all(own)).toEqual([{ id: own }]); expect(db.query('SELECT * FROM thread_spawn_edges').all()).toHaveLength(1); db.close()
})

test('malformed descendant identities fail before deleting the root session', () => {
  const f = fixture(); const rootLog = put(join(f.codexRoot, 'sessions', `rollout-${own}.jsonl`)); const dbPath = join(f.codexRoot, 'state_5.sqlite'); state(dbPath, rootLog); edges(dbPath, [[own, '../not-a-session']], f.codexRoot)
  expect(() => purgeBotSessions([{ platform: 'codex', id: own }], { ...f, onSessionsExpanded: () => {} })).toThrow()
  expect(existsSync(rootLog)).toBe(true)
})
