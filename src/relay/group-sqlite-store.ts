import { Database } from 'bun:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Incremental per-group SQLite persistence for Relay GroupRegistry.
 * Replaces full-JSON rewrite of all groups on every single message so 20-30 member
 * active groups write only the mutated group row.
 */
export class SqliteGroupRegistryStore {
  private readonly db: Database
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true, strict: true })
    if (path !== ':memory:') {
      try { chmodSync(path, 0o600) } catch { /* ignore on special fs */ }
    }
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS relay_groups(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)), updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS relay_dissolved_groups(id TEXT PRIMARY KEY, body TEXT NOT NULL CHECK(json_valid(body)));
    `)
  }

  loadAll(): string | null {
    const groups = (this.db.query('SELECT body FROM relay_groups ORDER BY rowid').all() as { body: string }[]).map(r => JSON.parse(r.body))
    const dissolved = (this.db.query('SELECT id, body FROM relay_dissolved_groups').all() as { id: string; body: string }[]).map(r => [r.id, JSON.parse(r.body)])
    if (!groups.length && !dissolved.length) return null
    return JSON.stringify({ v: 1, groups, dissolved })
  }

  saveGroup(groupId: string, bodyJson: string): void {
    this.db.query('INSERT INTO relay_groups(id,body,updated_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body, updated_at=excluded.updated_at')
      .run(groupId, bodyJson, Date.now())
  }

  deleteGroup(groupId: string, dissolvedInfo?: unknown): void {
    this.db.transaction(() => {
      this.db.query('DELETE FROM relay_groups WHERE id=?').run(groupId)
      if (dissolvedInfo !== undefined) {
        this.db.query('INSERT OR REPLACE INTO relay_dissolved_groups(id,body) VALUES(?,?)').run(groupId, JSON.stringify(dissolvedInfo))
      }
    }).immediate()
  }

  saveAll(plain: string): void {
    const parsed = JSON.parse(plain) as { groups?: Array<{ id: string }>; dissolved?: Array<[string, unknown]> }
    this.db.transaction(() => {
      this.db.query('DELETE FROM relay_groups').run()
      this.db.query('DELETE FROM relay_dissolved_groups').run()
      const now = Date.now()
      for (const g of parsed.groups ?? []) {
        this.db.query('INSERT INTO relay_groups(id,body,updated_at) VALUES(?,?,?)').run(g.id, JSON.stringify(g), now)
      }
      for (const [id, info] of parsed.dissolved ?? []) {
        this.db.query('INSERT INTO relay_dissolved_groups(id,body) VALUES(?,?)').run(id, JSON.stringify(info))
      }
    }).immediate()
  }

  close(): void {
    this.db.close()
  }
}
