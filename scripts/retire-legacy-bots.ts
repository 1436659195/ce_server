/** Bounded offline administration. Default is a read-only plan; never contacts Relay or provider CLIs. */
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MessengerStore } from '../src/cli/messaging/store'
import { RecordCodec } from '../src/cli/messaging/record-codec'
import type { MessagingAccount } from '../src/shared/messaging'

interface Selection { name: string; id: string | null }
interface Agent { bot?: { id?: string; retirement?: { purgedAt?: number } }; groups: Record<string, { memberId: string; meta?: { protocol?: number } }> }
interface ChatState { v: number; agents: Record<string, Agent>; hires?: Record<string, { agent?: string }>; [key: string]: unknown }
interface BotSummary { name: string; id: string | null; accountId: string; mode: string; retired: boolean }
interface Leave { name: string; accountId: string; roomId: string; memberId: string; protocol?: number }
export interface LegacyBotRetirementPlan {
  version: 1; stateDir: string; selections: Selection[]; fingerprint: string; daemonPid: number | null
  bots: BotSummary[]; preservedBots: BotSummary[]; leaves: Leave[]
}
export const LEGACY_BOTS: Selection[] = [
  { name: 'AI 前端开发 BOT', id: null },
  { name: 'cc审查', id: '149962d9-95af-4f5c-b1c1-89945dba5859' },
  { name: 'Codex BOT', id: '5c585407-763f-4d8c-8780-992638f97960' },
  { name: 'ui设计专家', id: '32766411-cb35-444c-8cc4-c4164cd4088b' },
  { name: '租赁验收124', id: '08325f80-911e-4e64-b668-25d44e76ea64' },
  { name: '架构设计', id: '6b3e12d1-8e9f-4f29-819b-d5efee5a8148' },
  { name: 'agent实验 数字员工', id: '672cbbad-555f-4646-adc3-3389db9dedfa' },
  { name: 'walle运维', id: 'd4a2a3f9-1a0d-4d88-9e18-a8ebdb7db13c' },
]
const changedFiles = ['chat-state.json', 'bot-runtime.sqlite', 'messaging/messaging.sqlite']
const sha = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
function assertFile(path: string): void { const stat = lstatSync(path); if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('state file must be a regular file') }
function readState(stateDir: string): { raw: string; state: ChatState } {
  const path = join(stateDir, 'chat-state.json'); assertFile(path)
  const raw = readFileSync(path, 'utf8'), state = JSON.parse(raw) as ChatState
  if (state.v !== 1 || !state.agents || typeof state.agents !== 'object') throw new Error('unsupported chat state')
  return { raw, state }
}
function daemonPid(stateDir: string): number | null {
  const file = join(stateDir, 'daemon.json'); if (!existsSync(file)) return null
  assertFile(file); const pid = (JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }).pid
  if (!Number.isSafeInteger(pid) || Number(pid) < 1) throw new Error('invalid daemon PID')
  return Number(pid)
}
function assertStopped(stateDir: string, priorPid: number | null): void {
  const current = daemonPid(stateDir)
  if (!priorPid && !current) throw new Error('a known stopped daemon PID is required')
  for (const pid of new Set([priorPid, current].filter((value): value is number => value !== null))) {
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('invalid daemon PID')
    try { process.kill(pid, 0) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue; throw new Error('daemon is running or its state cannot be verified') }
    throw new Error('daemon is running; stop CE before applying')
  }
}
function readonlyDb(path: string): Database { assertFile(path); return new Database(path, { readonly: true, strict: true }) }

export function createLegacyBotRetirementPlan(directory: string, selections: Selection[] = LEGACY_BOTS): LegacyBotRetirementPlan {
  const stateDir = resolve(directory), { raw, state } = readState(stateDir)
  if (!selections.length || new Set(selections.map(item => item.name)).size !== selections.length) throw new Error('invalid deletion selection')
  const runtime = readonlyDb(join(stateDir, 'bot-runtime.sqlite')), im = readonlyDb(join(stateDir, 'messaging/messaging.sqlite'))
  const keyPath = join(stateDir, 'messaging/messaging.sqlite.key'); assertFile(keyPath)
  const codec = new RecordCodec(readFileSync(keyPath))
  try {
    const settings = runtime.query('SELECT bot_id,body FROM settings ORDER BY bot_id').all() as Array<{ bot_id: string; body: string }>
    const modes = new Map(settings.map(row => [row.bot_id, (JSON.parse(row.body) as { mode?: string }).mode ?? 'legacy']))
    const summaries = Object.entries(state.agents).filter(([, rec]) => rec.bot).map(([name, rec]) => ({ name, id: rec.bot!.id ?? null, accountId: rec.bot!.id ?? name, mode: modes.get(rec.bot!.id ?? name) ?? 'legacy', retired: !!rec.bot!.retirement }))
    const bots = selections.map(selected => {
      const bot = summaries.find(bot => bot.name === selected.name)
      if (!bot || bot.id !== selected.id) throw new Error(`Bot identity changed: ${selected.name}`)
      if (!['legacy', 'disabled'].includes(bot.mode)) throw new Error(`refusing to delete ${bot.mode} Bot: ${selected.name}`)
      if (state.agents[bot.name].bot?.retirement?.purgedAt) throw new Error('already-purged deletion fences must be preserved')
      return bot
    })
    const selectedNames = new Set(selections.map(item => item.name)), preservedBots = summaries.filter(bot => !selectedNames.has(bot.name) && !bot.retired)
    if (preservedBots.some(bot => bot.mode !== 'router-worker')) throw new Error('unselected old Bot remains; review the deletion selection')
    const accounts = im.query('SELECT id,body FROM accounts ORDER BY id').all() as Array<{ id: string; body: string }>
    for (const bot of bots) {
      const row = accounts.find(row => row.id === bot.accountId)
      if (row && codec.decode<MessagingAccount>(row.body).id !== bot.accountId) throw new Error('messaging account identity mismatch')
    }
    const leaves = bots.flatMap(bot => Object.entries(state.agents[bot.name].groups).map(([roomId, group]) => {
      if (!group.memberId) throw new Error('selected Bot has an invalid group membership')
      return { name: bot.name, accountId: bot.accountId, roomId, memberId: group.memberId, ...(group.meta?.protocol ? { protocol: group.meta.protocol } : {}) }
    }))
    return { version: 1, stateDir, selections: structuredClone(selections), fingerprint: sha(JSON.stringify([sha(raw), settings, accounts])), daemonPid: daemonPid(stateDir), bots, preservedBots, leaves }
  } finally { codec.lock(); runtime.close(); im.close() }
}

function snapshot(stateDir: string, backupDir: string): void {
  if (existsSync(backupDir)) throw new Error('backup directory already exists; use a new private directory')
  mkdirSync(backupDir, { mode: 0o700 })
  for (const relative of changedFiles) {
    const source = join(stateDir, relative), target = join(backupDir, relative)
    mkdirSync(dirname(target), { mode: 0o700, recursive: true })
    if (relative.endsWith('.sqlite')) {
      const db = readonlyDb(source)
      try { db.query('VACUUM INTO ?').run(target); chmodSync(target, 0o600) } finally { db.close() }
    } else writeFileSync(target, readFileSync(source), { mode: 0o600, flag: 'wx' })
  }
}
function restore(stateDir: string, backupDir: string): void {
  for (const relative of changedFiles) {
    const target = join(stateDir, relative)
    if (relative.endsWith('.sqlite')) for (const suffix of ['-wal', '-shm', '-journal']) rmSync(target + suffix, { force: true })
    const temporary = target + '.legacy-restore'
    writeFileSync(temporary, readFileSync(join(backupDir, relative)), { mode: 0o600, flag: 'wx' })
    renameSync(temporary, target)
  }
}
export function applyLegacyBotRetirement(options: { stateDir: string; plan: LegacyBotRetirementPlan; backupDir: string; stoppedPid?: number }): { deletedBots: number; preservedBots: number; remoteMembershipsPending: number; fingerprint: string } {
  const { plan } = options, stateDir = resolve(options.stateDir), backupDir = resolve(options.backupDir)
  if (plan.version !== 1 || plan.stateDir !== stateDir) throw new Error('invalid retirement plan')
  assertStopped(stateDir, options.stoppedPid ?? plan.daemonPid)
  const current = createLegacyBotRetirementPlan(stateDir, plan.selections)
  if (current.fingerprint !== plan.fingerprint) throw new Error('retirement plan has changed; create a fresh plan')
  if (current.leaves.length) throw new Error('selected Bots must leave their Relay groups before deletion')
  const state = readState(stateDir).state
  snapshot(stateDir, backupDir)
  let runtime: BotRuntimeStore | undefined, im: MessengerStore | undefined
  const temporary = join(stateDir, '.legacy-retirement-chat.tmp')
  try {
    assertStopped(stateDir, options.stoppedPid ?? plan.daemonPid)
    runtime = new BotRuntimeStore(join(stateDir, 'bot-runtime.sqlite'))
    im = new MessengerStore(join(stateDir, 'messaging/messaging.sqlite'))
    for (const bot of current.bots) {
      runtime.purgeBot(bot.accountId)
      im.transaction(() => {
        const account = im!.account(bot.accountId)
        if (account) {
          // Disabled identities already reject all membership operations; do not temporarily reactivate them.
          if (!account.disabled) for (const membership of im!.memberships(bot.accountId)) im!.setMembership({ ...membership, active: false })
          im!.upsertAccount({ ...account, disabled: true })
        }
        const bindings = im!.setting<Record<string, Record<string, unknown>>>(`bindings:${bot.accountId}`)
        if (bindings) im!.saveSetting(`bindings:${bot.accountId}`, Object.fromEntries(Object.entries(bindings).map(([id, binding]) => [id, { ...binding, active: false }])))
        im!.saveSetting(`executor-detached:${bot.accountId}`, true)
        im!.saveSetting(`executor-generation:${bot.accountId}`, (im!.setting<number>(`executor-generation:${bot.accountId}`) ?? 0) + 1)
        for (const item of im!.outbox(bot.accountId)) if (!['accepted', 'cancelled'].includes(item.state)) im!.setOutboxState(item.id, 'cancelled', { error: 'Bot permanently deleted by offline administration' })
      })
      delete state.agents[bot.name]
      for (const [id, hire] of Object.entries(state.hires ?? {})) if (hire.agent === bot.name) delete state.hires![id]
    }
    runtime.close(); runtime = undefined; im.close(); im = undefined
    for (const relative of changedFiles.filter(file => file.endsWith('.sqlite'))) {
      const db = readonlyDb(join(stateDir, relative))
      try { if ((db.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw new Error('SQLite integrity verification failed') } finally { db.close() }
    }
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); renameSync(temporary, join(stateDir, 'chat-state.json'))
    const receipt = { deletedBots: current.bots.length, preservedBots: current.preservedBots.length, remoteMembershipsPending: current.leaves.length, fingerprint: plan.fingerprint }
    writeFileSync(join(backupDir, 'receipt.json'), JSON.stringify({ ...receipt, bots: current.bots, leaves: current.leaves }, null, 2), { mode: 0o600, flag: 'wx' })
    return receipt
  } catch (error) {
    runtime?.close(); im?.close(); rmSync(temporary, { force: true })
    assertStopped(stateDir, options.stoppedPid ?? plan.daemonPid)
    restore(stateDir, backupDir)
    throw error
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2), flags = new Map<string, string>()
    let apply = false
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--apply') { apply = true; continue }
      if (!['--state-dir', '--plan', '--backup-dir', '--stopped-pid'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('usage: --state-dir DIR --plan FILE [--apply --backup-dir NEW_DIR --stopped-pid PID]')
      flags.set(args[i], args[++i])
    }
    const stateDir = flags.get('--state-dir'), planPath = flags.get('--plan')
    if (!stateDir || !planPath) throw new Error('--state-dir and --plan are required')
    if (apply) {
      const plan = JSON.parse(readFileSync(planPath, 'utf8')) as LegacyBotRetirementPlan
      if (JSON.stringify(plan.selections) !== JSON.stringify(LEGACY_BOTS)) throw new Error('CLI plan does not match the reviewed deletion allowlist')
      const backupDir = flags.get('--backup-dir'); if (!backupDir) throw new Error('--backup-dir is required to apply')
      console.log(JSON.stringify(applyLegacyBotRetirement({ stateDir, plan, backupDir, ...(flags.has('--stopped-pid') ? { stoppedPid: Number(flags.get('--stopped-pid')) } : {}) })))
    } else {
      const plan = createLegacyBotRetirementPlan(stateDir)
      writeFileSync(planPath, JSON.stringify(plan, null, 2), { mode: 0o600, flag: 'wx' })
      console.log(JSON.stringify({ bots: plan.bots.map(bot => ({ name: bot.name, mode: bot.mode })), preservedBots: plan.preservedBots.length, remoteMembershipsPending: plan.leaves.length, fingerprint: plan.fingerprint }))
    }
  } catch (error) { console.error(error instanceof Error ? error.message : 'retirement failed'); process.exitCode = 1 }
}
