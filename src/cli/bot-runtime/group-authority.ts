import type { GroupCollaborationGraph } from '../../shared/group-blackboard'

/** Four-tier actor classification designed for multi-human × multi-agent group chats. */
export type GroupSenderRole = 'my_owner' | 'other_human' | 'my_sibling_bot' | 'other_bot'

export type GroupActionKind =
  | 'reply'
  | 'request_access'
  | 'start'
  | 'append'
  | 'ask_worker'
  | 'answer'
  | 'stop'
  | 'resume'
  | 'approve_directory'
  | 'revise'

export interface GroupAuthorityMember {
  memberId: string
  human: boolean
  botId?: string
  ownerId?: string
  roomRole?: 'owner' | 'commander' | 'member'
}

export interface GroupAuthorityContext {
  botId: string
  botOwnerId: string
  roomOwnerId: string
  commanderIds?: string[]
  members?: GroupAuthorityMember[]
  graph?: GroupCollaborationGraph
}

export interface GroupSenderRef {
  author?: 'human' | 'bot'
  senderId: string
  memberId: string
}

export interface GroupAuthorityDecision {
  allowed: boolean
  senderRole: GroupSenderRole
  viaGraph?: boolean
  reason?: string
}

const COMMAND_ACTIONS = new Set<GroupActionKind>(['start', 'append', 'ask_worker', 'answer', 'resume'])

/** Resolve the sender's relationship to this digital person using authenticated host metadata. */
export function resolveGroupSenderRole(ctx: GroupAuthorityContext, sender: GroupSenderRef): GroupSenderRole {
  const member = ctx.members?.find(item => item.memberId === sender.memberId)
  const isBot = sender.author === 'bot' || (sender.author === undefined && member?.human === false)
  if (!isBot) {
    const humanOwnerId = member?.ownerId || sender.senderId
    return humanOwnerId === ctx.botOwnerId ? 'my_owner' : 'other_human'
  }
  const botOwnerId = member?.ownerId
  if (botOwnerId) return botOwnerId === ctx.botOwnerId ? 'my_sibling_bot' : 'other_bot'
  // Legacy single-owner snapshots omit per-member ownerId; if roomOwner === botOwner they share owner.
  return ctx.roomOwnerId === ctx.botOwnerId ? 'my_sibling_bot' : 'other_bot'
}

function hasHumanCommandAuthority(ctx: GroupAuthorityContext, sender: GroupSenderRef, senderRole: GroupSenderRole): boolean {
  const member = ctx.members?.find(item => item.memberId === sender.memberId)
  const humanId = member?.ownerId || sender.senderId
  if (humanId === ctx.roomOwnerId) return true
  if (member?.roomRole === 'owner' || member?.roomRole === 'commander') return true
  if (ctx.commanderIds?.includes(humanId) || ctx.commanderIds?.includes(sender.memberId)) return true
  // A digital person's own owner retains direct authority over their own digital person.
  return senderRole === 'my_owner'
}

function graphPermitsBotAction(ctx: GroupAuthorityContext, sender: GroupSenderRef, action: GroupActionKind): boolean {
  const edges = ctx.graph?.edges
  if (!edges?.length) return false
  const member = ctx.members?.find(item => item.memberId === sender.memberId)
  const fromBotId = member?.botId || sender.senderId
  const edge = edges.find(item => item.fromBotId === fromBotId && item.toBotId === ctx.botId)
  if (!edge) return false
  if (action === 'stop') return edge.permissions.includes('stop') || edge.permissions.includes('command')
  if (COMMAND_ACTIONS.has(action)) return edge.permissions.includes('command')
  return false
}

/**
 * Hard host-side authorization gate for group actions.
 *
 * Rules aligned with product boundary spec:
 * - Discussion actions (`reply`, `request_access`, `revise`) are always permitted.
 * - Directory approval (`approve_directory`) is strictly limited to `my_owner`.
 * - Human command authority belongs to the room owner, owner-delegated human commanders, and `my_owner`.
 * - Bot-to-bot command/stop actions are denied by default and allowed ONLY when explicitly authorized
 *   in the room owner's verified group announcement collaboration graph.
 */
export function authorizeGroupAction(
  ctx: GroupAuthorityContext,
  sender: GroupSenderRef,
  action: GroupActionKind,
): GroupAuthorityDecision {
  const senderRole = resolveGroupSenderRole(ctx, sender)
  if (action === 'reply' || action === 'request_access' || action === 'revise') {
    return { allowed: true, senderRole }
  }
  if (action === 'approve_directory') {
    if (senderRole === 'my_owner') return { allowed: true, senderRole }
    return { allowed: false, senderRole, reason: '只有数字人自己的主人可以批准修改工作目录' }
  }
  if (senderRole === 'my_owner' || senderRole === 'other_human') {
    if (hasHumanCommandAuthority(ctx, sender, senderRole)) {
      return { allowed: true, senderRole }
    }
    return {
      allowed: false,
      senderRole,
      reason: '该群成员未被群主授予指挥权，仅可正常讨论，不能直接指挥派工或控制任务',
    }
  }
  if (graphPermitsBotAction(ctx, sender, action)) {
    return { allowed: true, senderRole, viaGraph: true }
  }
  return {
    allowed: false,
    senderRole,
    reason: action === 'stop'
      ? '该数字人未在群公告协作图谱中获得停活权限，不能直接停止任务'
      : '该数字人未在群公告协作图谱中获得指挥权限，不能直接派工或控制任务',
  }
}

export function summarizeBotGraphAuthority(ctx: GroupAuthorityContext) {
  const edges = ctx.graph?.edges ?? []
  return {
    roomOwnerId: ctx.roomOwnerId,
    commanderIds: ctx.commanderIds ?? [],
    canCommandMe: edges.filter(edge => edge.toBotId === ctx.botId && edge.permissions.includes('command')).map(edge => edge.fromBotId),
    canStopMe: edges.filter(edge => edge.toBotId === ctx.botId && (edge.permissions.includes('stop') || edge.permissions.includes('command'))).map(edge => edge.fromBotId),
    iCanCommand: edges.filter(edge => edge.fromBotId === ctx.botId && edge.permissions.includes('command')).map(edge => edge.toBotId),
    iCanAssist: edges.filter(edge => edge.fromBotId === ctx.botId && edge.permissions.includes('assist')).map(edge => edge.toBotId),
  }
}
