import { Database } from 'bun:sqlite'
import { z } from 'zod/v4'
import { mkdirSync, writeFileSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { MemoryLibrary, inspectMemoryCorrection, memoryHash } from '../src/cli/bot-runtime/memory-library'

const text = z.string().trim().min(1).max(500)
const schema = z.strictObject({ id: text, entries: z.array(z.strictObject({
  id: text, botId: text, channel: text, senderId: text, expectedVersion: z.number().int().positive(),
  expectedMemoryHash: z.string().regex(/^[a-f0-9]{64}$/), expectedSourceHash: z.string().regex(/^[a-f0-9]{64}$/),
  action: z.enum(['keep', 'retire']), reason: text,
})).min(1).max(100) })
type CorrectionPlan = z.infer<typeof schema>
function parsePlan(value: unknown): CorrectionPlan {
  const plan = schema.parse(value)
  if (new Set(plan.entries.map(c => c.id)).size !== plan.entries.length) throw new Error('同一纠偏方案不能重复指定记忆')
  return plan
}

export function previewMemoryCorrections(db: Database, value: unknown) {
  const plan = parsePlan(value)
  return plan.entries.map(entry => {
    const memory = inspectMemoryCorrection(db, entry)
    return { ...entry, prompt: memory.prompt, sourceInboxId: memory.source.inboxId, quote: memory.source.quote }
  })
}

export function applyMemoryCorrections(db: Database, value: unknown, now = Date.now()) {
  const plan = parsePlan(value)
  return db.transaction(() => {
    const library = new MemoryLibrary(db, botId => !!db.query('SELECT 1 FROM bot_deletions WHERE bot_id=?').get(botId), false)
    return plan.entries.flatMap(entry => library.correctLegacy(entry, plan.id, now).items)
  }).immediate()
}

if (import.meta.main) {
  const arg = (name: string) => process.argv.find(v => v.startsWith(`--${name}=`))?.slice(name.length + 3)
  const path = arg('db'), manifest = arg('manifest'), output = arg('output'), apply = process.argv.includes('--apply')
  if (!path || !manifest || !output) throw new Error('用法: bun scripts/bot-memory-corrections.ts --db=... --manifest=... --output=... [--apply]；输出含原话，请保存到私有目录')
  const plan = parsePlan(await Bun.file(manifest).json())
  const db = new Database(path, apply ? { readwrite: true } : { readonly: true })
  try {
    if (apply) {
      const backupPath = `${output}.before.sqlite`
      if (await Bun.file(backupPath).exists()) throw new Error('备份文件已存在，请使用新的输出路径')
      mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
      // VACUUM INTO reads a coherent SQLite snapshot, including committed WAL pages.
      db.query('VACUUM INTO ?').run(backupPath); chmodSync(backupPath, 0o600)
    }
    const rows = apply ? applyMemoryCorrections(db, plan) : previewMemoryCorrections(db, plan)
    mkdirSync(dirname(output), { recursive: true, mode: 0o700 })
    writeFileSync(output, JSON.stringify({ plan: plan.id, manifestSha256: memoryHash(plan), mode: apply ? 'applied' : 'preview', rows }, null, 2) + '\n', { mode: 0o600 })
    chmodSync(output, 0o600)
    console.log(JSON.stringify({ mode: apply ? 'applied' : 'preview', records: rows.length, output }))
  } finally { db.close() }
}
