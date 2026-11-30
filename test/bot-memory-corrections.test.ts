import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { memoryHash } from '../src/cli/bot-runtime/memory-library'
import { applyMemoryCorrections, previewMemoryCorrections } from '../scripts/bot-memory-corrections'

const cleanup: Array<() => void> = [], now = 1_800_000_000_000
afterEach(() => { for (const close of cleanup.splice(0)) close() })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'memory-correct-')), path = join(dir, 'state.sqlite'), store = new BotRuntimeStore(path)
  const db = new Database(path)
  cleanup.push(() => { db.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  const entries = Array.from({ length: 10 }, (_, index) => {
    const source = store.receive({ botId: index < 5 ? 'b' : 'c', groupId: 'dm', senderId: 'owner', memberId: 'owner', text: `明确要求${index}`, seq: index + 1, createdAt: now - 1000 })
    const memory = { id: `old-${index}`, botId: source.botId, channel: 'dm', senderId: 'owner', tier: 'long' as const, status: 'active' as const, version: 1, needsReview: true, prompt: index === 9 ? 'CE 版本核实后说两边版本已经同步一致' : `保留要求${index}`, source: { inboxId: source.id, quote: source.text, context: '', sentAt: source.createdAt }, triggers: { count: 0 }, createdAt: now - 1000, updatedAt: now - 1000 }
    store.saveMemory(memory)
    return { id: memory.id, botId: memory.botId, channel: memory.channel, senderId: memory.senderId, expectedVersion: 1, expectedMemoryHash: memoryHash(memory), expectedSourceHash: memoryHash([source.id, source.botId, source.groupId, source.senderId, source.text, source.revokedAt ?? null]), action: index < 4 ? 'retire' as const : 'keep' as const, reason: index < 4 ? '已逐条核对，仅当前任务的交付要求，保留任务历史' : '当前原话支持，保留最新已核实约定' }
  })
  return { path, store, db, plan: { id: 'reviewed-specific-records', entries } }
}

test('dry-run uses a read-only database and previews only exact listed records without changing any row', () => {
  const f = fixture(), before = f.db.query('SELECT body FROM memories ORDER BY id').all()
  const ro = new Database(f.path, { readonly: true })
  try {
    const preview = previewMemoryCorrections(ro, f.plan)
    expect(preview).toHaveLength(10)
    expect(preview.filter(row => row.action === 'retire')).toHaveLength(4)
    expect(preview.find(row => row.id === 'old-9')?.prompt).toContain('两边版本已经同步一致')
  } finally { ro.close() }
  expect(f.db.query('SELECT body FROM memories ORDER BY id').all()).toEqual(before)
  expect(f.store.memoryLog('b')).toEqual([])
})

test('apply retires four audited task rules, retains six latest rules, preserves evidence and is idempotent', () => {
  const f = fixture(), sources = f.db.query('SELECT body FROM inbox ORDER BY id').all()
  const first = applyMemoryCorrections(f.db, f.plan, now)
  expect(first).toHaveLength(10)
  expect(f.store.memories('b').filter(m => m.status === 'revoked')).toHaveLength(4)
  expect(f.store.memories('b').concat(f.store.memories('c')).filter(m => m.status === 'active' && !m.needsReview)).toHaveLength(6)
  expect(f.store.memory('old-9')?.prompt).toContain('两边版本已经同步一致')
  expect(f.db.query('SELECT body FROM inbox ORDER BY id').all()).toEqual(sources)
  const logs = f.db.query('SELECT COUNT(*) AS count FROM memory_log').get()
  expect(applyMemoryCorrections(f.db, f.plan, now + 2000)).toEqual(first)
  expect(f.db.query('SELECT COUNT(*) AS count FROM memory_log').get()).toEqual(logs)
  expect(f.store.memoryLibrary.history({ botId: 'b', channel: 'dm', senderId: 'owner' }, 'old-0')).toHaveLength(2)
})

test('stale last record rolls back all earlier corrections and never overwrites newer owner instructions', () => {
  const f = fixture(), last = f.store.memory('old-9')!
  f.store.saveMemory({ ...last, prompt: '更新后的主人指令', version: 2 })
  expect(() => applyMemoryCorrections(f.db, f.plan, now)).toThrow(/变化|版本/)
  expect(f.store.memory('old-0')?.status).toBe('active')
  expect(f.store.memory('old-9')?.prompt).toBe('更新后的主人指令')
  expect(f.db.query('SELECT COUNT(*) AS count FROM memory_log').get()).toEqual({ count: 0 })
})

test('a changed or withdrawn source, an unknown manifest field and another bot identity are rejected', () => {
  for (const kind of ['withdrawn', 'source', 'bot', 'rewrite'] as const) {
    const f = fixture(), sourceId = f.store.memory('old-0')!.source.inboxId
    if (kind === 'withdrawn') f.db.query("UPDATE inbox SET body=json_set(body,'$.revokedAt',?) WHERE id=?").run(now, sourceId)
    if (kind === 'source') f.db.query("UPDATE inbox SET body=json_set(body,'$.text','新原话') WHERE id=?").run(sourceId)
    if (kind === 'bot') f.plan.entries[0].botId = 'c'
    const plan = kind === 'rewrite' ? { ...f.plan, entries: [{ ...f.plan.entries[0], prompt: '随意扩大要求' }] } : f.plan
    expect(() => previewMemoryCorrections(f.db, plan)).toThrow()
  }
})

test('the CLI takes a coherent private SQLite backup before applying any correction', () => {
  const f = fixture(), manifest = join(dirname(f.path), 'manifest.json'), output = join(dirname(f.path), 'applied.json')
  writeFileSync(manifest, JSON.stringify(f.plan))
  const child = Bun.spawnSync(['bun', 'scripts/bot-memory-corrections.ts', `--db=${f.path}`, `--manifest=${manifest}`, `--output=${output}`, '--apply'])
  expect({ exitCode: child.exitCode, stderr: child.stderr.toString() }).toEqual({ exitCode: 0, stderr: '' })
  const before = new Database(`${output}.before.sqlite`, { readonly: true })
  try {
    expect(before.query("SELECT COUNT(*) AS count FROM memories WHERE json_extract(body,'$.status')='active'").get()).toEqual({ count: 10 })
    expect(before.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' })
  } finally { before.close() }
  expect(statSync(`${output}.before.sqlite`).mode & 0o777).toBe(0o600)
  expect(statSync(output).mode & 0o777).toBe(0o600)
})

test('correction success and failure never migrate an unlisted legacy record',()=>{
  for(const fail of [false,true]) {
    const f=fixture(),extra={...f.store.memory('old-0')!,id:'unlisted',version:undefined,needsReview:false}
    f.store.saveMemory(extra)
    const before=f.db.query('SELECT body FROM memories WHERE id=?').get('unlisted')
    if(fail) {
      f.plan.entries[9].expectedMemoryHash='0'.repeat(64)
      expect(()=>applyMemoryCorrections(f.db,f.plan,now)).toThrow()
    } else applyMemoryCorrections(f.db,f.plan,now)
    expect(f.db.query('SELECT body FROM memories WHERE id=?').get('unlisted')).toEqual(before)
  }
})
