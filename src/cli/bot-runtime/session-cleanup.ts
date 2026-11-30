import { Database } from 'bun:sqlite'
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const maxIndexBytes = 64 * 1024 * 1024
type Session = { platform: string; id: string }
type Options = { codexRoot?: string; claudeRoot?: string; protectedIds?: string[]; onSessionsExpanded?: (sessions: Session[]) => void }
type Removal = { path: string; stat: Stats }
type Replacement = Removal & { contents: string }
type DeleteStep = { table: string; columns: string[] }
type SpawnEdge = { parent_thread_id: unknown; child_thread_id: unknown }
type DatabasePlan = { path: string; kind: string; ids: string[]; signature: string; rollouts: Array<{ id: string; rollout_path: string }>; edges: SpawnEdge[]; steps: DeleteStep[] }
type Table = { name: string; sql: string | null }
type Column = { name: string; type: string; pk: number }
type ForeignKey = { id: number; seq: number; table: string; from: string; to: string | null }

function failure(message: string): never { throw new Error(`会话日志清理未完成：${message}`) }
function quote(name: string): string { return `"${name.replaceAll('"', '""')}"` }
function inside(root: string, path: string): boolean { const tail = relative(root, path); return tail !== '' && !tail.startsWith(`..${sep}`) && tail !== '..' && !isAbsolute(tail) }
function owned(stat: Stats): void {
  if (process.getuid && stat.uid !== process.getuid()) failure('目标属于其他系统用户')
  if (stat.isFile() && stat.nlink !== 1) failure('目标存在硬链接，无法保证会话隔离')
}

// Never follow a link, including a link above the configured provider root.
function guardedStat(path: string): Stats | undefined {
  const absolute = resolve(path); const root = parsePath(absolute).root
  const parts = absolute.slice(root.length).split(sep).filter(Boolean)
  let current = root
  let result: Stats | undefined = lstatSync(root)
  for (const part of parts) {
    current = join(current, part)
    try { result = lstatSync(current) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    if (result.isSymbolicLink()) failure('目标路径存在软链接')
  }
  return result
}

function unchanged(path: string, previous: Stats, contents = false): Stats | undefined {
  const current = guardedStat(path)
  if (!current) return
  owned(current)
  if (current.dev !== previous.dev || current.ino !== previous.ino || current.isDirectory() !== previous.isDirectory()
    || (contents && (current.size !== previous.size || current.mtimeMs !== previous.mtimeMs || current.ctimeMs !== previous.ctimeMs))) failure('清理期间文件已变化，请重试')
  return current
}

function validateTree(path: string): void {
  const stat = guardedStat(path)
  if (!stat) return
  owned(stat)
  if (stat.isDirectory()) for (const entry of readdirSync(path)) validateTree(join(path, entry))
  else if (!stat.isFile()) failure('会话目录包含不支持的文件类型')
}

function readIndex(path: string): { stat: Stats; contents: string } | undefined {
  const stat = guardedStat(path)
  if (!stat) return
  owned(stat)
  if (!stat.isFile() || stat.size > maxIndexBytes) failure('共享索引类型或大小不受支持')
  const contents = readFileSync(path, 'utf8')
  if (!unchanged(path, stat, true)) failure('读取期间索引已消失，请重试')
  return { stat, contents }
}

function object(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function parse(text: string): unknown { try { return JSON.parse(text) } catch { return failure('共享索引 JSON 损坏，请修复后重试') } }

function planJsonLines(path: string, keys: string[], ids: Set<string>, replacements: Replacement[]): void {
  const original = readIndex(path)
  if (!original) return
  // Preserve every retained record byte for byte, including line endings.
  const lines = original.contents.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const kept = lines.filter(line => {
    if (!line.trim()) return true
    const row = parse(line)
    if (!object(row)) return failure('共享索引记录格式未知')
    const identities = keys.filter(key => key in row).map(key => row[key])
    if (!identities.length || identities.some(id => typeof id !== 'string' || !id)) return failure('共享索引缺少可信会话标识')
    if (new Set(identities.map(id => (id as string).toLowerCase())).size !== 1) return failure('共享索引会话标识冲突')
    return !ids.has((identities[0] as string).toLowerCase())
  }).join('')
  if (kept !== original.contents) replacements.push({ path, stat: original.stat, contents: kept })
}

function planClaudeIndex(path: string, ids: Set<string>, replacements: Replacement[]): void {
  const original = readIndex(path)
  if (!original) return
  const index = parse(original.contents)
  if (!object(index) || index.version !== 1 || !Array.isArray(index.entries)) failure('Claude 会话索引版本不受支持')
  const kept = index.entries.filter(entry => {
    if (!object(entry) || typeof entry.sessionId !== 'string' || !entry.sessionId) return failure('Claude 会话索引缺少可信会话标识')
    return !ids.has(entry.sessionId.toLowerCase())
  })
  if (kept.length !== index.entries.length) replacements.push({ path, stat: original.stat, contents: JSON.stringify({ ...index, entries: kept }) + '\n' })
}

function matchesCodexFile(name: string, id: string): boolean {
  if (!name.endsWith('.jsonl')) return false
  const lower = name.toLowerCase(); let start = lower.indexOf(id)
  while (start !== -1) {
    if (!/[0-9a-f]/.test(lower[start - 1] ?? '') && !/[0-9a-f]/.test(lower[start + id.length] ?? '')) return true
    start = lower.indexOf(id, start + 1)
  }
  return false
}

const explicitStateOwnership: Record<string, string[]> = {
  thread_read_receipts: ['thread_id'], thread_spawn_edges: ['parent_thread_id', 'child_thread_id'], session_model_ids: ['session_id'],
}
const cacheOwnership: Record<string, string[]> = {
  thread_history: ['thread_turns', 'thread_items', 'thread_history_projection_state', 'thread_realtime_items'],
  logs: ['logs'], queue: ['queued_items', 'queued_thread_revisions'], goals: ['thread_goals', 'thread_goal_continuation_deferrals'], memories: ['stage1_outputs'],
}
// These tables hold global metadata, not owned session rows. Do not infer ownership from generic id/job_key columns.
const metadataTables = new Set(['_sqlx_migrations', 'backfill_state', 'rollout_migration_skipped_rollouts', 'rollout_migration_state', 'external_agent_config_imports', 'projects', 'project_roots', 'project_idempotency_keys', 'thread_sections', 'remote_control_enrollments', 'jobs', 'consolidation_progress'])

function normalizeTrigger(sql: string): string { return sql.replace(/\s+/g, ' ').trim().replace(/;$/, '').toLowerCase() }
// Match the complete provider SQL, not just trigger names. Queue deletes update only the
// owned revision row; that table must be deleted after queued_items to avoid resurrecting it.
const knownCodexTriggers: Record<string, Set<string>> = Object.fromEntries(Object.entries({
  state: [
    'CREATE TRIGGER threads_created_at_ms_after_insert AFTER INSERT ON threads WHEN NEW.created_at_ms IS NULL BEGIN UPDATE threads SET created_at_ms = NEW.created_at * 1000 WHERE id = NEW.id; END',
    'CREATE TRIGGER threads_created_at_ms_after_update AFTER UPDATE OF created_at ON threads WHEN NEW.created_at != OLD.created_at AND NEW.created_at_ms IS OLD.created_at_ms BEGIN UPDATE threads SET created_at_ms = NEW.created_at * 1000 WHERE id = NEW.id; END',
    'CREATE TRIGGER threads_recency_at_after_insert AFTER INSERT ON threads WHEN NEW.recency_at_ms = 0 BEGIN UPDATE threads SET recency_at = NEW.updated_at, recency_at_ms = COALESCE(NEW.updated_at_ms, NEW.updated_at * 1000) WHERE id = NEW.id; END',
    'CREATE TRIGGER threads_updated_at_ms_after_insert AFTER INSERT ON threads WHEN NEW.updated_at_ms IS NULL BEGIN UPDATE threads SET updated_at_ms = NEW.updated_at * 1000 WHERE id = NEW.id; END',
    'CREATE TRIGGER threads_updated_at_ms_after_update AFTER UPDATE OF updated_at ON threads WHEN NEW.updated_at != OLD.updated_at AND NEW.updated_at_ms IS OLD.updated_at_ms BEGIN UPDATE threads SET updated_at_ms = NEW.updated_at * 1000 WHERE id = NEW.id; END',
  ],
  queue: [
    'CREATE TRIGGER queued_items_revision_after_delete AFTER DELETE ON queued_items BEGIN INSERT INTO queued_thread_revisions (thread_id) VALUES (OLD.thread_id) ON CONFLICT(thread_id) DO UPDATE SET revision = (SELECT COALESCE(MAX(revision), 0) + 1 FROM queued_thread_revisions); END',
    'CREATE TRIGGER queued_items_revision_after_insert AFTER INSERT ON queued_items BEGIN INSERT INTO queued_thread_revisions (thread_id) VALUES (NEW.thread_id) ON CONFLICT(thread_id) DO UPDATE SET revision = (SELECT COALESCE(MAX(revision), 0) + 1 FROM queued_thread_revisions); END',
    'CREATE TRIGGER queued_items_revision_after_update AFTER UPDATE ON queued_items BEGIN INSERT INTO queued_thread_revisions (thread_id) VALUES (NEW.thread_id) ON CONFLICT(thread_id) DO UPDATE SET revision = (SELECT COALESCE(MAX(revision), 0) + 1 FROM queued_thread_revisions); END',
  ],
  thread_history: [
    'CREATE TRIGGER thread_realtime_items_projection_cleanup AFTER DELETE ON thread_history_projection_state BEGIN DELETE FROM thread_realtime_items WHERE thread_id = OLD.thread_id; END',
  ],
}).map(([kind, statements]) => [kind, new Set(statements.map(normalizeTrigger))]))

function inspectDatabase(db: Database, kind: string, ids: string[]): Omit<DatabasePlan, 'path' | 'kind' | 'ids'> {
  const schema = db.query<{ type: string; name: string; tbl_name: string; sql: string | null }, []>("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all()
  const tables = schema.filter(row => row.type === 'table') as Table[]
  const names = new Set(tables.map(table => table.name))
  const required = kind === 'state' ? 'threads' : cacheOwnership[kind]?.[0]
  if (!required || !names.has(required)) failure('Codex 数据库缺少已知会话表')
  const steps: DeleteStep[] = []
  for (const table of tables) {
    const columns = db.query<Column, []>(`PRAGMA table_info(${quote(table.name)})`).all()
    const hasText = (name: string) => columns.some(column => column.name === name && column.type.toUpperCase() === 'TEXT')
    let owners: string[] | undefined
    if (kind === 'state' && table.name === 'threads') {
      if (!hasText('id') || !hasText('rollout_path') || !columns.some(column => column.name === 'id' && column.pk === 1)) failure('Codex threads 身份结构不受支持')
      owners = ['id']
    } else if (kind === 'state' && table.name in explicitStateOwnership) owners = explicitStateOwnership[table.name]
    else if (cacheOwnership[kind]?.includes(table.name)) owners = ['thread_id']
    else {
      const foreignKeys = db.query<ForeignKey, []>(`PRAGMA foreign_key_list(${quote(table.name)})`).all()
      const direct = foreignKeys.filter(key => kind === 'state' && key.table === 'threads')
      if (direct.length) {
        if (direct.some(key => key.to !== 'id' || key.seq !== 0 || foreignKeys.filter(other => other.id === key.id).length !== 1)) failure('Codex 复合会话外键不受支持')
        owners = direct.map(key => key.from)
      } else if (columns.some(column => /thread|session/i.test(column.name)) && !metadataTables.has(table.name)) failure('Codex 数据库包含未知会话表')
    }
    if (!owners) continue
    if (owners.some(name => !hasText(name))) failure('Codex 会话归属字段类型不受支持')
    if (table.sql && /^CREATE\s+VIRTUAL/i.test(table.sql)) failure('Codex 虚拟会话表不受支持')
    if (schema.some(row => row.type === 'trigger' && row.tbl_name === table.name && (!row.sql || !knownCodexTriggers[kind]?.has(normalizeTrigger(row.sql))))) failure('Codex 会话表存在未知触发器')
    steps.push({ table: table.name, columns: owners })
  }
  const marks = ids.map(() => '?').join(',')
  const rollouts = kind === 'state' ? db.query<{ id: string; rollout_path: string }, string[]>(`SELECT id,rollout_path FROM threads WHERE id COLLATE NOCASE IN (${marks}) ORDER BY id`).all(...ids) : []
  const edges = kind === 'state' && names.has('thread_spawn_edges') ? db.query<SpawnEdge, []>('SELECT parent_thread_id,child_thread_id FROM thread_spawn_edges ORDER BY parent_thread_id,child_thread_id').all() : []
  // Direct foreign-key rows go first, including RESTRICT relationships.
  const deleteLast = new Set(['threads', 'thread_goals', 'queued_thread_revisions'])
  steps.sort((left, right) => Number(deleteLast.has(left.table)) - Number(deleteLast.has(right.table)))
  return { signature: JSON.stringify(schema), rollouts, edges, steps }
}

function expandCodexSessions(ids: Set<string>, plans: DatabasePlan[], protectedIds: Set<string>): boolean {
  const edges = plans.flatMap(plan => plan.edges)
  const parents = new Map<string, Set<unknown>>()
  for (const edge of edges) {
    if (typeof edge.child_thread_id !== 'string' || !uuid.test(edge.child_thread_id)) continue
    const child = edge.child_thread_id.toLowerCase()
    if (!parents.has(child)) parents.set(child, new Set())
    parents.get(child)!.add(typeof edge.parent_thread_id === 'string' ? edge.parent_thread_id.toLowerCase() : edge.parent_thread_id)
  }
  let expanded = false; let changed: boolean
  do {
    changed = false
    for (const edge of edges) {
      if (typeof edge.parent_thread_id === 'string' && ids.has(edge.parent_thread_id.toLowerCase())
        && (typeof edge.child_thread_id !== 'string' || !uuid.test(edge.child_thread_id))) failure('Codex 子线程归属记录包含无效 UUID')
    }
    for (const [child, knownParents] of parents) {
      if (ids.has(child) || protectedIds.has(child)) continue
      // Across DB versions, an external/unknown parent makes this a shared session. Never walk to a parent.
      if ([...knownParents].every(parent => typeof parent === 'string' && uuid.test(parent) && ids.has(parent))) {
        ids.add(child); changed = true; expanded = true
      }
    }
  } while (changed)
  return expanded
}

function atomicReplace(replacement: Replacement): void {
  if (!unchanged(replacement.path, replacement.stat, true)) failure('共享索引已消失，请重试')
  const temporary = `${replacement.path}.ce-purge-${randomUUID()}`
  let created = false
  try {
    const fd = openSync(temporary, 'wx', replacement.stat.mode & 0o777); created = true
    try { writeFileSync(fd, replacement.contents); fsyncSync(fd) } finally { closeSync(fd) }
    if (!unchanged(replacement.path, replacement.stat, true)) failure('共享索引已消失，请重试')
    renameSync(temporary, replacement.path); created = false
    const directory = openSync(dirname(replacement.path), 'r')
    try { fsyncSync(directory) } finally { closeSync(directory) }
  } finally { if (created) rmSync(temporary, { force: true }) }
}

/**
 * Removes UUID sessions captured in CE's trusted ledger, plus descendants with exclusively owned known parents.
 * The complete expanded ledger must be persisted synchronously by onSessionsExpanded before any provider write.
 * The caller must first stop the Bot's
 * provider clients and retain that ledger until this succeeds. This is retryable, not a transaction across providers.
 * Provider-owned shared writers must be quiescent: index inode/mtime checks detect changes but cannot lock another CLI.
 * Provider backups, unlabelled debug/aggregate memory/plan files and remote replicas are outside this exact-ID contract.
 */
export function purgeBotSessions(sessions: Session[], options: Options = {}): void {
  const protectedIds = new Set((options.protectedIds ?? []).map(id => id.toLowerCase()))
  const grouped = new Map<string, Set<string>>()
  // Validate the entire ledger before touching any provider, even when some entries are protected.
  for (const session of sessions) {
    if (!uuid.test(session.id)) failure('运行账本中的会话 ID 不是 UUID')
    if (!['codex', 'claude'].includes(session.platform)) failure('运行账本包含不支持的平台')
    const id = session.id.toLowerCase()
    if (protectedIds.has(id)) continue
    if (!grouped.has(session.platform)) grouped.set(session.platform, new Set())
    grouped.get(session.platform)!.add(id)
  }
  const removals = new Map<string, Removal>(); const replacements: Replacement[] = []; const databases: DatabasePlan[] = []
  const links: Array<Removal & { target: string }> = []
  let expanded = false
  const remove = (path: string, expected: 'file' | 'directory') => {
    const stat = guardedStat(path)
    if (!stat) return
    if (expected === 'file' ? !stat.isFile() : !stat.isDirectory()) failure('会话路径类型与已知存储格式不符')
    validateTree(path); removals.set(path, { path, stat })
  }
  for (const [platform, ids] of grouped) {
    const configured = platform === 'codex' ? options.codexRoot ?? process.env.CODEX_HOME ?? join(homedir(), '.codex') : options.claudeRoot ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
    if (!configured.trim()) failure('CLI 配置根路径为空')
    const root = resolve(configured)
    if (root === parsePath(root).root) failure('CLI 配置根路径不能是文件系统根目录')
    const rootStat = guardedStat(root)
    if (!rootStat) continue
    owned(rootStat)
    if (!rootStat.isDirectory()) failure('CLI 配置根路径不是目录')
    if (platform === 'codex') {
      const scopes = [join(root, 'sessions'), join(root, 'archived_sessions')]
      const rootDatabases: DatabasePlan[] = []
      for (const name of readdirSync(root).filter(name => name.endsWith('.sqlite'))) {
        const kind = /^(state|thread_history|logs|queue|goals|memories)_\d+\.sqlite$/.exec(name)?.[1]
        if (!kind) failure('Codex 数据库种类未知，请更新清理适配器')
        const path = join(root, name); const stat = guardedStat(path)!
        owned(stat)
        if (!stat.isFile()) failure('Codex 数据库路径不是普通文件')
        for (const suffix of ['-wal', '-shm', '-journal']) { const sidecar = guardedStat(path + suffix); if (sidecar) owned(sidecar) }
        const db = new Database(path, { readonly: true })
        try { rootDatabases.push({ path, kind, ids: [...ids], ...inspectDatabase(db, kind, [...ids]) }) } finally { db.close() }
      }
      if (expandCodexSessions(ids, rootDatabases, protectedIds)) {
        expanded = true
        for (let index = 0; index < rootDatabases.length; index++) {
          const plan = rootDatabases[index]; const db = new Database(plan.path, { readonly: true })
          try {
            const current = inspectDatabase(db, plan.kind, [...ids])
            if (current.signature !== plan.signature || JSON.stringify(current.edges) !== JSON.stringify(plan.edges)) failure('展开期间子线程归属已变化，请重试')
            rootDatabases[index] = { ...plan, ids: [...ids], ...current }
          } finally { db.close() }
        }
      }
      const walk = (directory: string): void => {
        const stat = guardedStat(directory)
        if (!stat) return
        owned(stat)
        if (!stat.isDirectory()) failure('Codex 会话根路径不是目录')
        for (const name of readdirSync(directory)) {
          const path = join(directory, name); const entry = guardedStat(path)!
          if (entry.isDirectory()) {
            if (ids.has(name.toLowerCase())) remove(path, 'directory')
            else if (!uuid.test(name)) walk(path)
          } else if ([...ids].some(id => matchesCodexFile(name, id))) remove(path, 'file')
        }
      }
      for (const scope of scopes) walk(scope)
      planJsonLines(join(root, 'history.jsonl'), ['session_id', 'sessionId'], ids, replacements)
      planJsonLines(join(root, 'session_index.jsonl'), ['id'], ids, replacements)
      for (const plan of rootDatabases) {
        for (const rollout of plan.rollouts) {
          if (typeof rollout.rollout_path !== 'string' || !isAbsolute(rollout.rollout_path) || resolve(rollout.rollout_path) !== rollout.rollout_path
            || !scopes.some(scope => inside(scope, rollout.rollout_path)) || !matchesCodexFile(basename(rollout.rollout_path), rollout.id.toLowerCase())) failure('Codex rollout 路径不属于目标会话的固定存储范围')
          remove(rollout.rollout_path, 'file')
        }
        databases.push(plan)
      }
    } else {
      const projects = join(root, 'projects'); const stat = guardedStat(projects)
      if (stat) {
        if (!stat.isDirectory()) failure('Claude projects 根路径不是目录')
        for (const project of readdirSync(projects)) {
          const directory = join(projects, project); const entry = guardedStat(directory)!
          if (!entry.isDirectory()) continue
          owned(entry)
          for (const name of readdirSync(directory)) {
            if (ids.has(name.toLowerCase())) remove(join(directory, name), 'directory')
            else if (name.endsWith('.jsonl') && ids.has(name.slice(0, -6).toLowerCase())) remove(join(directory, name), 'file')
          }
          planClaudeIndex(join(directory, 'sessions-index.json'), ids, replacements)
        }
      }
      planJsonLines(join(root, 'history.jsonl'), ['sessionId', 'session_id'], ids, replacements)
      for (const directory of ['file-history', 'tasks', 'session-env', 'debug']) {
        const path = join(root, directory); const stat = guardedStat(path)
        if (!stat) continue
        owned(stat)
        if (!stat.isDirectory()) failure('Claude 会话辅助根路径不是目录')
        for (const name of readdirSync(path)) {
          if (directory === 'debug') {
            if (name.endsWith('.txt') && ids.has(name.slice(0, -4).toLowerCase())) remove(join(path, name), 'file')
            // latest is only a pointer; unlink it without following it, and only for an exact owned debug log.
            else if (name === 'latest') {
              const latest = join(path, name); const entry = lstatSync(latest)
              if (entry.isSymbolicLink()) {
                const target = readlinkSync(latest); const destination = resolve(path, target)
                if (dirname(destination) === path && basename(destination).endsWith('.txt') && ids.has(basename(destination).slice(0, -4).toLowerCase())) {
                  owned(entry); links.push({ path: latest, stat: entry, target })
                }
              }
            }
          } else if (ids.has(name.toLowerCase())) remove(join(path, name), 'directory')
        }
      }
    }
  }

  if (expanded && !options.onSessionsExpanded) failure('子线程清理前必须持久化完整会话清单')
  const persisted: unknown = options.onSessionsExpanded?.([...grouped].flatMap(([platform, ids]) => [...ids].map(id => ({ platform, id }))))
  if (persisted && typeof (persisted as { then?: unknown }).then === 'function') failure('会话清单必须同步持久化')

  // Acquire all SQLite write locks before changing files. Unknown schemas and unsafe paths fail during preflight.
  const opened: Database[] = []
  try {
    for (const plan of databases) {
      guardedStat(plan.path)
      const db = new Database(plan.path, { readwrite: true }); opened.push(db)
      db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; BEGIN IMMEDIATE')
      const current = inspectDatabase(db, plan.kind, plan.ids)
      if (current.signature !== plan.signature || JSON.stringify(current.rollouts) !== JSON.stringify(plan.rollouts)
        || JSON.stringify(current.edges) !== JSON.stringify(plan.edges)) failure('锁定期间会话索引已变化，请重试')
    }
    for (const replacement of replacements) atomicReplace(replacement)
    for (const link of links) {
      guardedStat(dirname(link.path))
      const stat = lstatSync(link.path)
      if (!stat.isSymbolicLink() || stat.dev !== link.stat.dev || stat.ino !== link.stat.ino || readlinkSync(link.path) !== link.target) failure('调试日志指针已变化，请重试')
      rmSync(link.path)
    }
    for (const removal of [...removals.values()].sort((left, right) => right.path.length - left.path.length)) {
      if (!unchanged(removal.path, removal.stat, !removal.stat.isDirectory())) continue
      validateTree(removal.path)
      rmSync(removal.path, { recursive: removal.stat.isDirectory() })
    }
    for (let index = 0; index < databases.length; index++) {
      const plan = databases[index]; const db = opened[index]
      const marks = plan.ids.map(() => '?').join(',')
      for (const step of plan.steps) {
        const where = step.columns.map(column => `${quote(column)} COLLATE NOCASE IN (${marks})`).join(' OR ')
        db.query(`DELETE FROM ${quote(step.table)} WHERE ${where}`).run(...step.columns.flatMap(() => plan.ids))
      }
    }
    for (const db of opened) db.exec('COMMIT')
    for (const db of opened) {
      const checkpoint = db.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()
      if (checkpoint?.busy) failure('CLI 数据库仍被占用，等待释放后重试')
    }
  } catch (error) {
    for (const db of opened) try { db.exec('ROLLBACK') } catch { /* already committed or not started */ }
    throw error
  } finally { for (const db of opened) db.close() }
}
