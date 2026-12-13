import type { RuntimeInbox } from './types'
import { authorizeGroupAction, type GroupAuthorityContext } from './group-authority'

export interface GroupWakeSkipResult {
  skip: boolean
  reason?: 'addressed_to_other_bots' | 'unaddressed_peer_bot'
}

/**
 * Fast zero-token pre-filter for group messages before waking the Router LLM:
 * 1. If a message explicitly @mentions other bot(s) without mentioning/quoting/targeting this bot, skip it.
 * 2. If a peer bot posts an unaddressed message (not @mentioning/quoting/targeting this bot and not from a
 *    verified collaboration-graph commander), skip it so greetings and casual bubbles never cascade LLM turns.
 */
export function evaluateGroupWakeSkip(options: {
  botId: string
  input: RuntimeInbox
  isControl: boolean
  authorityCtx?: GroupAuthorityContext
}): GroupWakeSkipResult {
  const { botId, input, isControl, authorityCtx } = options
  const addressing = input.groupAddressing

  const explicitlyAddressedToMe =
    input.targetTaskId !== undefined ||
    input.mentioned === true ||
    Boolean(addressing?.all) ||
    Boolean(addressing?.botIds.includes(botId)) ||
    addressing?.quote?.authorBotId === botId

  const targetsMe = explicitlyAddressedToMe || (input.author !== 'bot' && isControl)

  // 1) Explicitly addressed solely to other bot(s) -> zero-token skip.
  if (!targetsMe && addressing && !addressing.all && addressing.botIds.length > 0) {
    return { skip: true, reason: 'addressed_to_other_bots' }
  }

  if (input.author === 'bot') {
    const graphCommander = authorityCtx
      ? authorizeGroupAction(authorityCtx, { author: 'bot', senderId: input.senderId, memberId: input.memberId }, 'start').viaGraph === true ||
        authorizeGroupAction(authorityCtx, { author: 'bot', senderId: input.senderId, memberId: input.memberId }, 'stop').viaGraph === true
      : false

    // 2) Tightened peer-to-peer wake gate: ordinary unaddressed peer bot bubbles stay in shared history
    // without waking sibling bots' Router LLM.
    if (!explicitlyAddressedToMe && !graphCommander) {
      return { skip: true, reason: 'unaddressed_peer_bot' }
    }
  }

  return { skip: false }
}

/**
 * Avoid wasteful cascading superseding when sibling bots post ordinary bubbles in the same group
 * while this bot is mid-turn. Human messages, direct @/quotes, targetTaskId, and control utterances still supersede.
 */
export function shouldSupersedeActiveTurn(options: {
  activeGroupId: string
  activeProactive?: boolean
  incoming: RuntimeInbox
  botId: string
  isControl: boolean
}): boolean {
  const { activeGroupId, activeProactive, incoming, botId, isControl } = options
  if (activeProactive || incoming.targetTaskId !== undefined || isControl) return true
  if (activeGroupId !== incoming.groupId) return false
  if (incoming.author !== 'bot') return true
  const addressing = incoming.groupAddressing
  return Boolean(
    incoming.mentioned ||
    addressing?.all ||
    addressing?.botIds.includes(botId) ||
    addressing?.quote?.authorBotId === botId,
  )
}

/**
 * Condenses raw Worker/Router text into a crisp 1-2 sentence public blackboard summary (<= 120 chars)
 * so both humans and peer digital people can scan shared progress at a glance without token bloat.
 */
export function summarizeForGroupBlackboard(
  raw: string,
  state: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled',
  fallbackTitle = '',
  maxChars = 120,
): string {
  const cleaned = (raw || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\b[0-9a-f]{24,64}\b/gi, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) {
    if (state === 'completed') return fallbackTitle ? `${fallbackTitle}已完成。` : '任务已完成。'
    if (state === 'cancelled') return '任务已取消。'
    if (state === 'failed') return '任务未完成，请查看回复详情。'
    return fallbackTitle ? `正在处理：${fallbackTitle}`.slice(0, maxChars) : '正在处理中。'
  }
  if (cleaned.length <= maxChars) return cleaned

  // Prefer keeping 1-2 complete sentences within maxChars.
  const slice = cleaned.slice(0, maxChars)
  const lastBoundary = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('！'), slice.lastIndexOf('？'), slice.lastIndexOf('. '))
  if (lastBoundary >= Math.floor(maxChars * 0.45)) {
    return slice.slice(0, lastBoundary + 1).trim()
  }
  return `${slice.slice(0, maxChars - 1).trimEnd()}…`
}

/**
 * Extracts verified group member mentions (`@成员名`, `@所有人`, `@all`) from message text
 * so digital-person handoffs like `@小花 请同步生产` always produce structured addressing.
 */
export function extractGroupTextMentions(
  text: string,
  members: Array<{ memberId: string; name?: string; botId?: string; human?: boolean; guest?: boolean }>,
): { memberIds: string[]; botIds: string[]; all: boolean } {
  if (!text || !text.includes('@')) return { memberIds: [], botIds: [], all: false }
  const memberIds = new Set<string>()
  const botIds = new Set<string>()
  let all = false

  const candidates = members
    .filter(m => !(m.human && m.guest) && typeof m.name === 'string' && m.name.trim().length > 0)
    .map(m => ({ ...m, cleanName: m.name!.trim() }))
    .sort((a, b) => b.cleanName.length - a.cleanName.length)

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@') continue
    // Ignore email-like occurrences such as user@domain.com
    if (i > 0 && /[A-Za-z0-9._-]/.test(text[i - 1]!)) continue
    const rest = text.slice(i + 1)
    if (/^(?:所有人|all)(?=$|[\s,，。！？!?:：;；、)）\]】])/i.test(rest)) {
      all = true
      continue
    }
    for (const m of candidates) {
      if (!rest.startsWith(m.cleanName)) continue
      const after = rest[m.cleanName.length]
      // For ASCII-ending names (e.g. "小win"), ensure the match doesn't cut mid-identifier.
      const endsAscii = /[A-Za-z0-9_]$/.test(m.cleanName)
      if (endsAscii && after !== undefined && /[A-Za-z0-9_-]/.test(after)) continue
      memberIds.add(m.memberId)
      if (!m.human && m.botId) botIds.add(m.botId)
      i += m.cleanName.length
      break
    }
  }

  return { memberIds: [...memberIds], botIds: [...botIds].sort(), all }
}
