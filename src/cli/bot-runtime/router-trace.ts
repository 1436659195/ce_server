import { appendFileSync, chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CodexToolSpec, CodexTurn } from './codex'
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
const DETAIL_ROTATE_BYTES = 16 * 1024 * 1024
const DETAIL_MAX_EVENT_BYTES = 8 * 1024 * 1024
const DETAIL_MAX_TEXT_CHARS = 4 * 1024 * 1024
const HIDDEN_CREDENTIAL = '[凭据已隐藏]'

function credentialField(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return /^(?:authorization|proxyauthorization|cookie|setcookie|credentials?|password|passwd|pwd|pin|secret|clientsecret|privatekey|signingkey|encryptionkey|sessionkey|apikey|token)$/.test(normalized)
    || /(?:apikey|accesstoken|refreshtoken|authtoken|bearertoken|password|clientsecret|privatekey)$/.test(normalized)
}

/** This is for inspectable inputs and public outputs, never provider reasoning items. */
function redactDetailText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, HIDDEN_CREDENTIAL)
    .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, (_match, prefix: string) => `${prefix}${HIDDEN_CREDENTIAL}`)
    .replace(/\b(?:Bearer|Basic)\s+[^\s,"'<>]+/gi, HIDDEN_CREDENTIAL)
    .replace(/\b(?:sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,})\b/g, HIDDEN_CREDENTIAL)
    .replace(/((?:["']?)(?:authorization|proxy[_-]?authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|pwd|client[_-]?secret|private[_-]?key|secret|pin)(?:["']?)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, (_match, prefix: string) => `${prefix}${HIDDEN_CREDENTIAL}`)
    .replace(/((?:密码|口令|密钥|令牌|验证码)\s*(?:[:=：]|是|为)\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,，;；]+)/g, (_match, prefix: string) => `${prefix}${HIDDEN_CREDENTIAL}`)
    .replace(/(?:https?|wss?):\/\/[^\s"'`<>]+/gi, value => {
      const match = /^((?:https?|wss?):\/\/)([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i.exec(value)
      if (!match) return '[地址已隐藏]'
      const [, protocol, authority, path, query, fragment] = match
      const at = authority!.lastIndexOf('@')
      const host = at < 0 ? authority : `[userinfo已隐藏]@${authority!.slice(at + 1)}`
      return `${protocol}${host}${path}${query ? '?[query已隐藏]' : ''}${fragment ? '#[fragment已隐藏]' : ''}`
    })
}

function jsonValueEnd(text: string, start: number): number {
  if (text[start] === '"') {
    return start + /^"(?:\\.|[^"\\])*"/.exec(text.slice(start))![0].length
  }
  if (text[start] !== '{' && text[start] !== '[') return start + /^[^\s,}\]]+/.exec(text.slice(start))![0].length
  let depth = 0, quoted = false, escaped = false
  for (let i = start; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') quoted = false
    } else if (char === '"') quoted = true
    else if (char === '{' || char === '[') depth++
    else if ((char === '}' || char === ']') && --depth === 0) return i + 1
  }
  return text.length
}

/** Keep the original JSON layout; edit credential values instead of reserializing the request. */
function redactDetailInput(text: string, depth = 0): string {
  if (depth > 20) return '[已截断：嵌套JSON上限]'
  try { JSON.parse(text) } catch { return redactDetailText(text) }
  const strings = /"(?:\\.|[^"\\])*"/g
  const edits: Array<{ start: number; end: number; text: string }> = []
  let skippedUntil = 0
  for (const match of text.matchAll(strings)) {
    const start = match.index!
    if (start < skippedUntil) continue
    const end = start + match[0].length
    const decoded = JSON.parse(match[0]) as string
    const tail = /^\s*:\s*/.exec(text.slice(end))
    if (tail) {
      if (!credentialField(decoded)) continue
      const valueStart = end + tail[0].length
      skippedUntil = jsonValueEnd(text, valueStart)
      edits.push({ start: valueStart, end: skippedUntil, text: JSON.stringify(HIDDEN_CREDENTIAL) })
      continue
    }
    const safe = redactDetailInput(decoded, depth + 1)
    if (safe !== decoded) edits.push({ start, end, text: JSON.stringify(safe) })
  }
  for (const edit of edits.reverse()) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end)
  return text
}

function detailPayload(value: unknown, hasToolDefinitions = false): { value: unknown; truncated: boolean } {
  let truncated = false
  let remainingChars = DETAIL_MAX_TEXT_CHARS
  let remainingNodes = 20_000
  const visited = new Set<object>()
  const cut = (reason: string) => { truncated = true; return `[已截断：${reason}]` }
  const visit = (item: unknown, depth: number, toolDefinition = false): unknown => {
    if (--remainingNodes < 0 || depth > 20) return cut('结构上限')
    if (typeof item === 'string') {
      const redacted = redactDetailInput(item)
      if (redacted.length > remainingChars) {
        const result = redacted.slice(0, Math.max(0, remainingChars)) + cut(`原文${item.length}字符`)
        remainingChars = 0
        return result
      }
      remainingChars -= redacted.length
      return redacted
    }
    if (item === null || typeof item === 'boolean' || typeof item === 'number') return item
    if (typeof item === 'bigint') return String(item)
    if (!item || typeof item !== 'object') return undefined
    if (visited.has(item)) return cut('循环引用')
    visited.add(item)
    try {
      if (item instanceof Error) return visit({ name: item.name, message: item.message, stack: item.stack }, depth + 1)
      if (Array.isArray(item)) {
        const result = item.slice(0, 1000).map(entry => visit(entry, depth + 1, toolDefinition))
        if (item.length > result.length) result.push(cut(`省略${item.length - result.length}项`))
        return result
      }
      const result: Record<string, unknown> = {}
      const entries = Object.entries(item)
      for (const [key, entry] of entries.slice(0, 500)) {
        const schema = toolDefinition || hasToolDefinitions && depth === 0 && key === 'tools'
        result[key] = !schema && credentialField(key) ? HIDDEN_CREDENTIAL : visit(entry, depth + 1, schema)
      }
      if (entries.length > 500) result.$truncated = cut(`省略${entries.length - 500}字段`)
      return result
    } finally { visited.delete(item) }
  }
  return { value: visit(value, 0), truncated }
}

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
    for (const name of ['router-trace.jsonl', 'router-trace.jsonl.1', 'router-detail.jsonl', 'router-detail.jsonl.1']) {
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
  private errorDetail?: string
  private detailSeq = 0
  private threadId?: string
  private turnId?: string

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
    private readonly rootDir?: string,
  ) {}

  request(info: { threadId: string; platform: string; model?: string; effort?: string; instructions: string; tools: CodexToolSpec[]; input: string; inputId: string; sessionReused: boolean }): void {
    if (!this.rootDir) return
    try {
      this.threadId = info.threadId
      this.turnId = undefined
      let input: unknown = info.input
      try { input = JSON.parse(info.input) } catch { /* Plain text nudges are also valid model inputs. */ }
      this.detail('request', {
        instructionsSha256: createHash('sha256').update(info.instructions).digest('hex'),
        instructionsChars: info.instructions.length,
        inputSha256: createHash('sha256').update(info.input).digest('hex'),
        inputChars: info.input.length,
        ...info,
        input,
        inputText: info.input,
      })
    } catch { /* Logging must not change the model request. */ }
  }

  accepted(info: { threadId: string; turnId: string }): void {
    this.threadId = info.threadId
    this.turnId = info.turnId
    this.detail('accepted', info)
  }

  decision(value: unknown): void { this.detail('decision', { decision: value }) }

  toolStarted(name: string, args: Record<string, unknown> | undefined, meta: { startedAt: number; origin?: Origin; callId?: string }): void {
    this.detail('tool_start', { tool: name, args, ...meta })
  }

  private detail(event: string, data: unknown): void {
    if (!this.rootDir) return
    let fd: number | undefined
    try {
      const payload = detailPayload(data, event === 'request')
      const entry = {
        schemaVersion: 1, ...this.source, seq: ++this.detailSeq, event, phase: this.phase, pid: process.pid, timestamp: Date.now(),
        ...(this.groupId ? { groupId: this.groupId } : {}), ...(this.threadId ? { threadId: this.threadId } : {}), ...(this.turnId ? { turnId: this.turnId } : {}), data: payload.value, ...(payload.truncated ? { truncated: true } : {}),
      }
      let line = JSON.stringify(entry) + '\n'
      if (Buffer.byteLength(line) > DETAIL_MAX_EVENT_BYTES) {
        const serialized = JSON.stringify(payload.value)
        const requestMeta: Record<string, unknown> = {}
        if (event === 'request' && payload.value && typeof payload.value === 'object') {
          const request = payload.value as Record<string, unknown>
          for (const field of ['inputSha256', 'inputChars', 'instructionsSha256', 'instructionsChars']) requestMeta[field] = request[field]
        }
        entry.data = { ...requestMeta, originalBytes: Buffer.byteLength(serialized), preview: serialized.slice(0, 32_000), truncated: true }
        entry.truncated = true
        line = JSON.stringify(entry) + '\n'
      }
      const directory = join(this.rootDir, 'bot-runtime')
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const dirStat = lstatSync(directory)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return
      chmodSync(directory, 0o700)
      const path = join(directory, 'router-detail.jsonl')
      try {
        const file = lstatSync(path)
        if (!file.isFile() || file.isSymbolicLink()) return
        if (file.size + Buffer.byteLength(line) > DETAIL_ROTATE_BYTES) renameSync(path, `${path}.1`)
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return }
      fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
      if (!fstatSync(fd).isFile()) return
      fchmodSync(fd, 0o600)
      appendFileSync(fd, line)
    } catch { /* Details must never affect routing, delivery or retries. */ }
    finally { if (fd !== undefined) try { closeSync(fd) } catch { /* Already closed or unavailable. */ } }
  }

  setContext(info: { groupId: string; contextChars: number; sessionReused: boolean }): void {
    this.groupId = info.groupId
    this.contextChars = info.contextChars
    this.sessionReused = info.sessionReused
    this.detail('context', info)
  }

  markNudge(): void {
    this.nudged = true
    this.phase = 'nudge'
    this.detail('nudge', {})
  }

  tool(
    name: string,
    args: Record<string, unknown> | undefined,
    meta: { origin?: Origin; startedAt: number; ok: boolean; output?: unknown; error?: unknown; callId?: string },
  ): void {
    const seq = ++this.totalTools
    this.detail('tool', { toolSeq: seq, tool: name, args, ...(meta.origin ? { origin: meta.origin } : {}), ...(meta.callId ? { callId: meta.callId } : {}), startedAt: meta.startedAt, durationMs: Math.max(0, Date.now() - meta.startedAt), ok: meta.ok, ...(meta.ok ? { output: meta.output } : { error: meta.error }) })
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
    this.detail('turn', { id: result.id, status: result.status, durationMs: Math.max(0, Date.now() - startedAt), messages: (result.items ?? []).filter(item => item.type === 'agentMessage').map(item => ({ ...(typeof item.id === 'string' ? { id: item.id } : {}), text: typeof item.text === 'string' ? item.text : '' })), ...(result.usage ? { usage: result.usage } : {}), ...(result.error ? { error: result.error } : {}) })
  }

  failed(error: unknown): void {
    this.failure = error instanceof Error && error.message === '前台未提交有效决策；原消息已保存，可重试'
      ? error.message : runtimeFailure('Router', error).message
    const raw = error instanceof Error ? `${error.name !== 'Error' ? `${error.name}: ` : ''}${error.message}` : String(error ?? '')
    const detail = redact(raw, 300)
    if (detail && detail !== this.failure) this.errorDetail = detail
    this.detail('failure', { error, reason: this.failure, ...(this.errorDetail ? { errorDetail: this.errorDetail } : {}) })
  }

  write(rootDir: string, committed: boolean, superseded: boolean): void {
    const finishedAt = Date.now()
    this.detail('finish', { startedAt: this.startedAt, finishedAt, durationMs: Math.max(0, finishedAt - this.startedAt), outcome: committed ? 'committed' : superseded ? 'superseded' : 'failed', nudged: this.nudged, ...(this.failure ? { reason: this.failure } : {}), ...(this.errorDetail ? { errorDetail: this.errorDetail } : {}) })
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
        ...(this.errorDetail ? { errorDetail: this.errorDetail } : {}),
        turns: this.turns,
        tools: this.tools,
        droppedTools: this.droppedTools,
      }
      appendFileSync(path, JSON.stringify(entry) + '\n', { mode: 0o600 })
      chmodSync(path, 0o600)
    } catch { /* Tracing must never affect routing, delivery or retry behavior. */ }
  }
}
