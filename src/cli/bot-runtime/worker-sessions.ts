import { createHash } from 'node:crypto'
import type { BotRuntimeStore } from './store'
import type { CodexTurnUsage } from './codex'
import type { RuntimeBot, RuntimeInbox, RuntimeRun, RuntimeSettings, RuntimeTask, SessionHandoff, SessionState } from './types'
import { workerTargets } from './engines'

export const sessionKey = (run: RuntimeRun) => createHash('sha256').update(JSON.stringify([run.botId, run.engine, run.threadId])).digest('hex')
export const workSession = (task: RuntimeTask, room: string) => task.groupId === room && !task.peer && !task.automationOccurrenceId && !task.groupWork
export const contextLevel = (context: RuntimeRun['context']) => {
  if (!context || context.estimated || context.pct < 70) return
  return context.pct >= 95 ? 'limit' : context.pct >= 85 ? 'handoff' : 'prepare'
}

export function measureContext(usage: CodexTurnUsage, model: string): RuntimeRun['context'] {
  const measured = usage.contextTokens != null && Number.isSafeInteger(usage.contextWindow) && Number(usage.contextWindow) > 0
  const tokens = usage.contextTokens ?? usage.inputTokens
  if (!Number.isFinite(tokens) || tokens <= 0) return
  const window = measured ? usage.contextWindow! : /claude|gpt-5/i.test(model) ? 200_000 : 128_000
  return { pct: Math.min(100, Math.floor(tokens * 100 / window)), estimated: !measured }
}

export function sessionProfile(bot: RuntimeBot, settings: RuntimeSettings, run: RuntimeRun) {
  const rows = settings.workerProfiles?.length ? settings.workerProfiles : workerTargets(bot, settings)
  return rows.find(row => row.engine === run.engine && (row.model || '') === (run.model || '') && row.effort === run.effort)
}

export type SessionReview = {
  taskId: string
  feedback?: 'correction' | 'repeated' | 'resolved' | 'restart'
  quote?: string
  verified?: string
  next?: string
}

export function reviewSession(store: BotRuntimeStore, run: RuntimeRun, review: SessionReview, messages: RuntimeInbox[]) {
  const key = sessionKey(run)
  const state = store.sessionState(run.botId, key)
  if (state.archived || state.successor) throw Error('该工作会话已归档或交接')
  if (review.feedback) {
    const quote = review.quote?.trim()
    const input = messages.find(m => m.author !== 'bot' && !m.revokedAt && quote && m.text.includes(quote))
    if (!input || !quote) throw Error('会话反馈需引用本轮用户原话')
    if (review.feedback === 'resolved') {
      delete state.correction
      delete state.restart
      delete state.brief
    } else if (review.feedback === 'restart') state.restart = true
    else {
      const previous = state.correction
      const repeated = review.feedback === 'repeated' && previous && previous.inputId !== input.id
      state.correction = { inputId: input.id, quote, repeated: !!repeated }
    }
  }
  if (review.next) state.brief = { verified: review.verified, next: review.next }
  store.saveSessionState(run.botId, key, state)
}

export function handoffReason(run: RuntimeRun, state: SessionState): SessionHandoff['reason'] | undefined {
  if (state.restart) return 'restart'
  if (state.correction?.repeated) return 'quality'
  if (run.context && !run.context.estimated && run.context.pct >= 85) return 'capacity'
}

export const handoffLabels = {
  capacity: '上下文即将用满', quality: '同一问题多次纠正', restart: '按要求重新分析', configuration: '执行配置已变化',
}

export function sessionHint(store: BotRuntimeStore, task: RuntimeTask, room: string) {
  if (!workSession(task, room) || !task.latestRunId) return
  const run = store.run(task.latestRunId)
  if (!run?.threadId || (run.conversationId ?? room) !== room) return
  const key = sessionKey(run)
  const state = store.sessionState(run.botId, key)
  if (state.archived || state.successor) return
  return {
    branch: key.slice(0, 12),
    engine: run.engine, model: run.model, effort: run.effort,
    contextPct: run.context?.estimated ? undefined : run.context?.pct,
    action: handoffReason(run, state) ?? contextLevel(run.context),
    correction: state.correction?.quote,
  }
}

export function makeHandoff(store: BotRuntimeStore, source: RuntimeTask, task: RuntimeTask, state: SessionState, reason: SessionHandoff['reason']): SessionHandoff {
  const clean = reason === 'quality' || reason === 'restart'
  return {
    reason, fromTaskId: source.id, goal: source.goal.slice(0, 1000),
    progress: clean ? undefined : source.summary.slice(0, 2000),
    corrections: state.correction ? [state.correction.quote] : undefined,
    verified: state.brief?.verified,
    next: state.brief?.next ?? task.goal,
    artifacts: store.queryArtifacts(task.botId, { caseIds: [task.caseId] }).filter(a => a.taskId === source.id).slice(-12).map(a => a.id),
  }
}
