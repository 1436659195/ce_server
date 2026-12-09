import type { GroupAgentCardEvent, LiveAgentCard } from './group-collaboration'

/** Public application facts only. These records never grant permission to execute work. */
export interface GroupActivityDraft {
  taskId: string
  state: 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'
  title: string
  summary: string
  sourceMessageRef: string
  question?: string
  questionId?: string
  questionMessageRef?: string
  resultMessageRef?: string
  updatedAt: number
}
export interface GroupActivityEntry extends GroupActivityDraft {
  botId: string; memberId: string; revision: number
}
export interface GroupActivityEvent {
  type: 'activity'; roomId: string; membershipEpoch: number; entry: GroupActivityEntry
}
export interface GroupAnnouncementEvent {
  type: 'announcement'; roomId: string; membershipEpoch: number; text: string; revision: number
  /** Exact prior announcement event, so delayed delivery cannot replace newer rules. */
  previousMessageRef?: string
}
export interface GroupAnnouncementView extends GroupAnnouncementEvent {
  messageRef: string; authorMemberId: string; createdAt: number
}
export type GroupChatPayload = GroupActivityEvent | GroupAnnouncementEvent | GroupAgentCardEvent
export interface GroupBlackboardView {
  activities: GroupActivityEntry[]; announcement?: GroupAnnouncementView; agents: LiveAgentCard[]
}

const bounded = (value: unknown, max: number, empty = false): value is string => typeof value === 'string' && (empty || !!value.trim()) && value.length <= max && !value.includes('\0')
export function isGroupActivity(value: unknown): value is GroupActivityEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Partial<GroupActivityEvent>, entry = event.entry
  return event.type === 'activity' && bounded(event.roomId, 400) && Number.isSafeInteger(event.membershipEpoch) && Number(event.membershipEpoch) > 0 && !!entry &&
    bounded(entry.taskId, 400) && bounded(entry.botId, 400) && bounded(entry.memberId, 400) && Number.isSafeInteger(entry.revision) && entry.revision > 0 &&
    ['running','waiting','completed','failed','cancelled'].includes(entry.state) && bounded(entry.title, 300) && bounded(entry.summary, 4000, true) && bounded(entry.sourceMessageRef, 400) &&
    Number.isFinite(entry.updatedAt) && entry.updatedAt >= 0 && (entry.question === undefined || bounded(entry.question, 1000)) &&
    (entry.questionId === undefined || bounded(entry.questionId, 400)) && (entry.questionMessageRef === undefined || bounded(entry.questionMessageRef, 400)) &&
    (entry.resultMessageRef === undefined || bounded(entry.resultMessageRef, 400))
}
export function isGroupAnnouncement(value: unknown): value is GroupAnnouncementEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Partial<GroupAnnouncementEvent>
  return event.type === 'announcement' && bounded(event.roomId, 400) && Number.isSafeInteger(event.membershipEpoch) && Number(event.membershipEpoch) > 0 &&
    bounded(event.text, 4000, true) && Number.isSafeInteger(event.revision) && Number(event.revision) > 0 &&
    (event.revision === 1 ? event.previousMessageRef === undefined : bounded(event.previousMessageRef, 400))
}
