import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CodexTurn } from './codex'
import { runtimeFailure } from './compatibility'

type Phase = 'initial' | 'nudge'
type Origin = 'model' | 'host'
export type RouterTriggerKind = 'user' | 'worker' | 'automation' | 'proactive' | 'mixed'

export interface RouterTraceToolEntry {
  seq: number
  phase: Phase
  tool: string
  origin?: Origin
  startedAt: number
  durationMs: number
  ok: boolean
  args?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: string
}

export interface RouterTraceTurnEntry {
  phase: Phase
  status: string
  durationMs: number
  textChars: number
}

const TRACE_ROTATE_BYTES = 2_000_000
const MAX_TOOLS_PER_ROUND = 40

function redact(text: string, maxLen = 200): string {
  return text
    .replace(/Unrecognized keys?:[\s\S]*/g, '存在未定义字段（字段名已隐藏）')
    .replace(/\b(?:Bearer\s+\S+|(?:api[_-]?key|token|password|secret|pin)\s*[=:]\s*\S+)/gi, '[凭据已隐藏]')
    .replace(/(?:https?|wss?):\/\/[^\s"'`]+/gi, url => {
      try {
        const parsed = new URL(url)
        return parsed.search ? `${parsed.origin}${parsed.pathname}?[query已隐藏]` : `${parsed.origin}${parsed.pathname}`
      } catch {
        return '[地址已隐藏]'
      }
    })
    .replace(/[\r\n\x00-\x1f]+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function summarizeScalar(value: unknown, maxLen = 120): unknown {
  if (typeof value === 'string') return redact(value, maxLen)
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) return `[len=${value.length}]`
  if (value && typeof value === 'object') return `{keys:${Object.keys(value).slice(0, 6).join(',')}}`
  return undefined
}

function pickFields(obj: Record<string, unknown>, keys: string[], maxLen = 120): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (obj[key] !== undefined) out[key] = summarizeScalar(obj[key], maxLen)
  }
  return out
}

function summarizeArgs(tool: string, args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!args || typeof args !== 'object') return undefined
  if (tool === 'router_decide') {
    const decision = (args.decision && typeof args.decision === 'object' ? args.decision : {}) as Record<string, unknown>
    const dossier = decision.dossier && typeof decision.dossier === 'object' ? decision.dossier as Record<string, unknown> : undefined
    const replies = Array.isArray(args.replies) ? args.replies : undefined
    const out: Record<string, unknown> = {}
    if (typeof decision.action === 'string') out.action = decision.action
    if (typeof args.feasibility === 'string') out.feasibility = args.feasibility
    if (replies) {
      out.replyCount = replies.length
      out.replyChars = replies.slice(0, 3).map(item => typeof item === 'string' ? item.length : 0)
    }
    if (typeof decision.taskId === 'string') out.taskId = decision.taskId
    if (typeof decision.delivery === 'string') out.delivery = decision.delivery
    if (dossier) {
      if (typeof dossier.kind === 'string') out.dossierKind = dossier.kind
      if (typeof dossier.caseId === 'string') out.caseId = dossier.caseId
    }
    if (Array.isArray(decision.experienceRefs) && decision.experienceRefs.length) out.experienceRefCount = decision.experienceRefs.length
    if (Array.isArray(args.memoryIds) && args.memoryIds.length) out.memoryIdCount = args.memoryIds.length
    if (Array.isArray(args.cancelReplyIds) && args.cancelReplyIds.length) out.cancelReplyCount = args.cancelReplyIds.length
    if (typeof args.acceptLesson === 'boolean') out.acceptLesson = args.acceptLesson
    if (args.proactive !== undefined) out.hasProactive = true
    if (args.expression !== undefined) out.hasExpression = true
    return out
  }
  if (tool === 'experience_save') {
    const out = pickFields(args, ['id', 'title', 'kind', 'expectedVersion', 'sourceTaskId'], 120)
    if (Array.isArray(args.steps)) out.stepCount = args.steps.length
    if (Array.isArray(args.pitfalls)) out.pitfallCount = args.pitfalls.length
    return out
  }
  if (tool === 'experience_state') return pickFields(args, ['id', 'state', 'expectedVersion'])
  if (tool === 'experience_search' || tool === 'memory_search' || tool === 'chat_search' || tool === 'case_search') {
    const out = pickFields(args, ['query', 'conversationId', 'taskId', 'artifactId', 'author', 'limit', 'offset', 'order'], 120)
    if (args.cursor !== undefined) out.hasCursor = true
    return out
  }
  if (tool === 'experience_read' || tool === 'memory_read' || tool === 'chat_read' || tool === 'artifact_read') {
    return pickFields(args, ['id', 'experienceId', 'version', 'messageId', 'artifactId', 'conversationId', 'offset', 'length'])
  }
  if (tool === 'memory_write') return pickFields(args, ['action', 'id', 'kind', 'scope', 'requestId'])
  if (tool === 'task_inspect') return pickFields(args, ['taskId'])
  if (tool === 'group_members' || tool === 'conversation_list' || tool === 'chat_recent') {
    const out = pickFields(args, ['conversationId', 'memberId', 'query', 'limit', 'offset', 'order', 'author'], 80)
    if (args.cursor !== undefined) out.hasCursor = true
    return out
  }
  if (tool === 'automation') return pickFields(args, ['action', 'jobId', 'slot', 'revision'])
  if (tool === 'history_share_propose' || tool === 'history_shared') {
    return pickFields(args, ['requestId', 'sourceId', 'targetConversationId', 'conversationId', 'offset', 'length', 'query'], 80)
  }
  const fallback: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args).slice(0, 8)) {
    fallback[key] = summarizeScalar(value, 80)
  }
  return fallback
}

function summarizeOutput(output: unknown): Record<string, unknown> {
  let bytes = 0
  try { bytes = JSON.stringify(output)?.length ?? 0 } catch { bytes = 0 }
  if (Array.isArray(output)) return { itemCount: output.length, bytes }
  if (!output || typeof output !== 'object') return { bytes }
  const obj = output as Record<string, unknown>
  const out: Record<string, unknown> = { bytes }
  for (const key of ['accepted', 'superseded', 'saved', 'id', 'version', 'state', 'status', 'hasMore', 'completeness', 'nextOffset']) {
    if (obj[key] !== undefined && (typeof obj[key] === 'string' || typeof obj[key] === 'number' || typeof obj[key] === 'boolean')) {
      out[key] = obj[key]
    }
  }
  if (typeof obj.error === 'string') out.error = redact(obj.error, 200)
  if (Array.isArray(obj.items)) out.itemCount = obj.items.length
  if (Array.isArray(obj.jobs)) out.jobCount = obj.jobs.length
  if (Array.isArray(obj.runs)) out.runCount = obj.runs.length
  if (Array.isArray(obj.members)) out.memberCount = obj.members.length
  if (obj.experienceReceipt && typeof obj.experienceReceipt === 'object') {
    const receipt = obj.experienceReceipt as Record<string, unknown>
    out.experienceReceipt = pickFields(receipt, ['id', 'version', 'action'])
  }
  return out
}

/** 轻量结构化 Router 轨迹日志：每轮记录触发来源、轮次耗时与完整工具调用链，支持按大小轮转和删除数字人时同步清理。 */
export class RouterTrace {
  static purge(rootDir: string, botId: string): void {
    const directory = join(rootDir, 'bot-runtime')
    try {
      if (lstatSync(directory).isSymbolicLink()) throw new Error('轨迹日志目录是软链接，未清理')
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
    for (const name of ['router-trace.jsonl', 'router-trace.jsonl.1']) {
      const path = join(directory, name)
      try {
        const stat = lstatSync(path)
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('轨迹日志不是普通文件，未清理')
      } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      let removed = false
      const lines = readFileSync(path, 'utf8').split('\n').filter(line => {
        if (!line.trim()) return true
        let row: { botId?: unknown } | null
        try { row = JSON.parse(line) } catch { throw new Error('轨迹日志格式无法识别，未清理') }
        if (!row || typeof row.botId !== 'string') throw new Error('轨迹日志格式无法识别，未清理')
        if (row.botId !== botId) return true
        removed = true; return false
      })
      if (!removed) continue
      const temporary = `${path}.${randomUUID()}.tmp`
      try {
        writeFileSync(temporary, lines.join('\n'), { flag: 'wx', mode: 0o600 })
        renameSync(temporary, path)
      } finally { rmSync(temporary, { force: true }) }
    }
  }

  private readonly startedAt = Date.now()
  private phase: Phase = 'initial'
  private nudged = false
  private groupId?: string
  private contextChars?: number
  private sessionReused?: boolean
  private tools: RouterTraceToolEntry[] = []
  private turns: RouterTraceTurnEntry[] = []
  private totalTools = 0
  private droppedTools = 0
  private failure?: string

  constructor(
    private readonly source: {
      id: string
      botId: string
      trigger: RouterTriggerKind
      inputIds: string[]
      workerReplyId?: string
      automationOccurrenceId?: string
      proactiveKind?: string
    },
  ) {}

  setContext(info: { groupId: string; contextChars: number; sessionReused: boolean }): void {
    this.groupId = info.groupId
    this.contextChars = info.contextChars
    this.sessionReused = info.sessionReused
  }

  markNudge(): void {
    this.nudged = true
    this.phase = 'nudge'
  }

  tool(
    name: string,
    args: Record<string, unknown> | undefined,
    meta: { origin?: Origin; startedAt: number; ok: boolean; output?: unknown; error?: unknown },
  ): void {
    const seq = ++this.totalTools
    const entry: RouterTraceToolEntry = {
      seq,
      phase: this.phase,
      tool: name,
      ...(meta.origin ? { origin: meta.origin } : {}),
      startedAt: meta.startedAt,
      durationMs: Math.max(0, Date.now() - meta.startedAt),
      ok: meta.ok,
      ...(summarizeArgs(name, args) ? { args: summarizeArgs(name, args) } : {}),
      ...(meta.ok ? { result: summarizeOutput(meta.output) } : { error: redact(meta.error instanceof Error ? meta.error.message : String(meta.error ?? '工具调用失败'), 400) }),
    }
    if (this.tools.length >= MAX_TOOLS_PER_ROUND) {
      this.droppedTools++
      return
    }
    this.tools.push(entry)
  }

  turn(result: CodexTurn, startedAt: number): void {
    const last = [...(result.items ?? [])].reverse().find(item => item.type === 'agentMessage')
    this.turns.push({
      phase: this.phase,
      status: ['completed', 'failed', 'interrupted'].includes(result.status) ? result.status : 'unknown',
      durationMs: Math.max(0, Date.now() - startedAt),
      textChars: typeof last?.text === 'string' ? last.text.length : 0,
    })
  }

  failed(error: unknown): void {
    this.failure = error instanceof Error && error.message === '前台未提交有效决策；原消息已保存，可重试'
      ? error.message : runtimeFailure('Router', error).message
  }

  write(rootDir: string, committed: boolean, superseded: boolean): void {
    if (!this.turns.length && !this.tools.length && !this.failure) return
    try {
      const directory = join(rootDir, 'bot-runtime')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const path = join(directory, 'router-trace.jsonl')
      try {
        if (statSync(path).size >= TRACE_ROTATE_BYTES) renameSync(path, `${path}.1`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
      const finishedAt = Date.now()
      const entry = {
        ...this.source,
        ...(this.groupId ? { groupId: this.groupId } : {}),
        ...(this.contextChars !== undefined ? { contextChars: this.contextChars } : {}),
        ...(this.sessionReused !== undefined ? { sessionReused: this.sessionReused } : {}),
        startedAt: this.startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - this.startedAt),
        outcome: committed ? 'committed' : superseded ? 'superseded' : 'failed',
        nudged: this.nudged,
        ...(this.failure ? { reason: this.failure } : {}),
        turns: this.turns,
        tools: this.tools,
        droppedTools: this.droppedTools,
      }
      appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 })
      chmodSync(path, 0o600)
    } catch { /* Tracing must never affect routing, delivery or retry behavior. */ }
  }
}
