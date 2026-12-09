import type { GroupAttachmentV2 } from './blob-protocol'
/** Independent messaging contracts. No task, model or working-directory concepts. */
import type { GroupAttachment, GroupMessageQuote } from './group'
export type AccountId = string
export type RoomId = string
export type MessageRef = string
export type PageCursor = string
export type ReadCoverageToken = string
/** Opaque application data is encrypted with the message and excluded from chat presentation. */
export interface MessagingApplication { namespace: string; version: number; payload: unknown }
export const MESSAGING_APPLICATION_MAX_BYTES = 64 * 1024
export function isMessagingApplication(value: unknown): value is MessagingApplication {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Record<string, unknown>
  if (typeof item.namespace !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,127}$/.test(item.namespace) || !Number.isSafeInteger(item.version) || Number(item.version) < 1 || !Object.hasOwn(item, 'payload') || item.payload === undefined) return false
  try { return new TextEncoder().encode(JSON.stringify(value)).byteLength <= MESSAGING_APPLICATION_MAX_BYTES } catch { return false }
}
export type MessagingAction = 'inbox' | 'read' | 'search' | 'send' | 'files' | 'ack' | 'watch' | 'rooms' | 'manage'
export interface MessagingAccount { id: AccountId; name: string; ownerId?: string; deviceId?: string; legacyBotId?: string; platform?: string; createdAt: number; disabled?: boolean }
export interface AccountContext { readonly accountId: AccountId; readonly credentialId: string }
export interface MessagingRoom { id: RoomId; name: string; kind?: 'dm' | 'group'; incomplete?: boolean; gaps?: Array<{ from: number; to?: number }>; [key: string]: unknown }
export interface MessagingMembership { accountId: AccountId; roomId: RoomId; memberId: string; fromSeq?: number; toSeq?: number; keyEpoch?: number; active?: boolean; windows?: Array<{ fromSeq: number; toSeq?: number; keyEpoch?: number }> }
/** Local attachment references belong to communication accounts; legacy bot references remain readable. */
export interface AccountAttachment { id: string; kind: 'upload' | 'artifact'; accountId: string; name: string; mime: string; size: number; hash: string; mirrors?: Array<{ accountId: string; id: string }> }
export type MessagingAttachment = AccountAttachment | GroupAttachment | GroupAttachmentV2
export interface MessagingMessage { ref: MessageRef; roomId: RoomId; seq?: number; timestamp: number; authorAccountId: string; authorMemberId?: string; authorName?: string; text: string; quote?: GroupMessageQuote; application?: MessagingApplication; attachments?: MessagingAttachment[]; opKey?: string; replyTo?: string; mentions?: string[]; revokedAt?: number; keyEpoch?: number; eventKind?: string; [key: string]: unknown }
export interface LegacyAlias { sourceSystem: string; accountId: AccountId; roomId: RoomId; legacyId: string }
export interface Page<T> { items: T[]; cursor?: PageCursor; incomplete?: boolean; gaps?: Array<{ from: number; to?: number }> }
export interface ReadQuery { after?: string | number; before?: string | number; limit?: number; cursor?: PageCursor; attachments?: 'metadata' | 'prepare' }
export interface MessagePage extends Page<MessagingMessage> { coverageToken: ReadCoverageToken }
export interface InboxQuery { unread?: boolean; query?: string; limit?: number; cursor?: PageCursor }
export interface ConversationSummary { roomId: RoomId; name: string; unread: number; mentioned: boolean; lastMessage?: MessagingMessage; incomplete: boolean; gaps?: Array<{ from: number; to?: number }> }
export interface SearchQuery { query: string; roomId?: RoomId; room?: RoomId; author?: string; from?: number; to?: number; limit?: number; cursor?: PageCursor }
export interface SearchHit extends MessagingMessage { snippet: string }
export type ReadReason = 'context_read' | 'backlog_archive' | 'human_read'
export interface AckCoverage { roomId: RoomId; coverageToken: ReadCoverageToken; messageRefs?: MessageRef[]; reason?: ReadReason }
export interface ReadState { accountId: AccountId; roomId: RoomId; readRefs: MessageRef[]; contextReadRefs: MessageRef[]; archivedRefs: MessageRef[]; contiguousSeq: number }
export interface SendMessage { roomId: RoomId; text: string; quote?: GroupMessageQuote; application?: MessagingApplication; format?: 'plain' | 'markdown'; files?: string[]; attachments?: MessagingAttachment[]; replyTo?: string; mentions?: string[]; opKey: string; expectedHead?: string; permitId?: string }
export interface SendReceipt { messageRef: MessageRef; opKey: string; state: 'local-pending' | 'accepted' | 'failed'; seq?: number; error?: string }
export type MessengerEventKind = 'message' | 'revoked' | 'read-updated' | 'membership' | 'connection' | 'outbox'
export interface MessengerEvent { id: string; cursor: string; accountId: AccountId; roomId?: RoomId; kind: MessengerEventKind; messageRef?: MessageRef; timestamp: number; data?: unknown }
export interface TransportOutbox { id: string; accountId: AccountId; roomId: RoomId; opKey: string; message: MessagingMessage; state: 'queued' | 'dispatching' | 'unknown' | 'accepted' | 'failed' | 'cancelled'; createdAt: number; updatedAt?: number; attempt?: number; error?: string; receipt?: unknown; permitId?: string; [key: string]: unknown }
export interface MigrationCheckpoint { id: string; version: number; cursor?: string; count: number; digest: string; unresolvedAliases?: number; updatedAt: number; [key: string]: unknown }
