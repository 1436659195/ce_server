import type { RuntimeInbox } from './types'
import { authorizeGroupAction, type GroupAuthorityContext } from './group-authority'

export const DEFAULT_MAX_BOT_TO_BOT_TURNS = 3

export interface GroupWakeSkipResult {
  skip: boolean
  reason?: 'addressed_to_other_bots' | 'unaddressed_peer_bot' | 'bot_chatter_limit_reached'
}

/**
 * Tracks consecutive bot-to-bot reply turns per (botId, groupId) since the last human message
 * to enforce a hard host-side circuit breaker against endless bot chatter loops.
 */
export class GroupChatterTracker {
  private readonly turns = new Map<string, number>()

  private key(botId: string, groupId: string): string {
    return `${botId}\0${groupId}`
  }

  observeHuman(botId: string, groupId: string): void {
    this.turns.delete(this.key(botId, groupId))
  }

  recordBotReply(botId: string, groupId: string): number {
    const k = this.key(botId, groupId)
    const next = (this.turns.get(k) ?? 0) + 1
    this.turns.set(k, next)
    return next
  }

  count(botId: string, groupId: string): number {
    return this.turns.get(this.key(botId, groupId)) ?? 0
  }

  isBraked(botId: string, groupId: string, maxTurns = DEFAULT_MAX_BOT_TO_BOT_TURNS): boolean {
    return this.count(botId, groupId) >= maxTurns
  }

  clear(botId: string, groupId?: string): void {
    if (groupId !== undefined) { this.turns.delete(this.key(botId, groupId)); return }
    const prefix = `${botId}\0`
    for (const k of this.turns.keys()) if (k.startsWith(prefix)) this.turns.delete(k)
  }
}

/**
 * Fast zero-token pre-filter for group messages before waking the Router LLM:
 * 1. If a message explicitly @mentions other bot(s) without mentioning/quoting/targeting this bot, skip it.
 * 2. If a peer bot posts an unaddressed message (not @mentioning/quoting/targeting this bot and not from a
 *    verified collaboration-graph commander), skip it so greetings and casual bubbles never cascade LLM turns.
 * 3. If a peer bot message (even when @mentioning this bot) arrives after reaching the bot-to-bot chatter brake
 *    and is not a graph-authorized command, skip it.
 */
export function evaluateGroupWakeSkip(options: {
  botId: string
  input: RuntimeInbox
  isControl: boolean
  authorityCtx?: GroupAuthorityContext
  chatterCount: number
  maxBotToBotTurns?: number
}): GroupWakeSkipResult {
  const { botId, input, isControl, authorityCtx, chatterCount } = options
  const maxTurns = options.maxBotToBotTurns ?? DEFAULT_MAX_BOT_TO_BOT_TURNS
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

    // 3) Bot-to-bot chatter brake: stop endless @mention ping-pong when no human has spoken recently.
    if (chatterCount >= maxTurns && !input.targetTaskId && !graphCommander) {
      return { skip: true, reason: 'bot_chatter_limit_reached' }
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
    .filter(m => !m.guest && typeof m.name === 'string' && m.name.trim().length > 0)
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
