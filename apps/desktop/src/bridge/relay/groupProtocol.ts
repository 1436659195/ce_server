import type { GroupAttachmentV2 } from '../attachments/blobProtocol';
import type { MessagingEventOp } from '../messaging/events';
/**
 * Agent group wire protocol types synced with ce-server/src/shared/group.ts.
 * Relay parses only the outer envelope (op/groupId/reqId/seq/from); message body `ct` is E2E sealed with groupKey.
 */

import type { OfflineBufferState } from '../messaging/types';

export type GroupOp =
  | MessagingEventOp
  | 'custody-authorize'
  | 'vault-read'
  | 'group-storage-upgrade'
  | 'group-storage-capabilities'
  | 'group-create'
  | 'group-role-set'
  | 'group-key-rotate'
  | 'group-invite'
  | 'group-join'
  | 'group-membership-resolve'
  | 'group-post'
  | 'group-sync'
  | 'group-ack'
  | 'group-leave'
  | 'group-dissolve'
  | 'group-bot-purge'
  | 'group-keyslot-set'
  | 'group-hire-set'
  | 'group-agent-code-set'
  | 'group-agent-code-revoke'
  | 'group-revoke'
  | 'group-keyslot'
  | 'group-msg'
  | 'group-meta'
  | 'group-result';

export interface GroupEnvelope {
  op: GroupOp;
  groupId?: string;
  reqId?: string;
  payload?: unknown;
}

export interface GroupMeta {
  storageMode?: 'custody-v1';
  protocol?: 2;
  membershipEpoch?: number;
  keyEpoch?: number;
  roleRevision?: number;
  keyRotationRequired?: boolean;
  name: string;
  topic?: string;
  rules?: string;
  kind?: 'hire';
  createdAt: number;
  createdBy: string;
}

export interface GroupMember {
  botId?: string;
  ownerPhoneId?: string;
  protocol?: 2;
  roleCt?: string;
  roleKeyEpoch?: number;
  roleRevision?: number;
  historyFromSeq?: number;
  membershipWindows?: Array<{ fromSeq: number; toSeq?: number; epoch: number }>;
  memberId: string;
  name: string;
  platform?: string;
  machineId?: string;
  signingDeviceId?: string;
  phoneId?: string;
  pubKey?: string;
  human?: boolean;
  guest?: true;
  cwd?: string;
  joinedAt: number;
  lastSeenAt: number;
  readUpTo: number;
  explicitReadUpTo?: number;
  explicitReadSeqs?: number[];
  archivedReadSeqs?: number[];
}

export interface GroupPeerReference {
  rootId: string;
  requestId: string;
  parentTaskId?: string;
  resultId?: string;
}

export interface GroupStoredMsg {
  protocol?: 2;
  membershipEpoch?: number;
  keyEpoch?: number;
  targetMemberIds?: string[];
  eventKind?: 'human_message' | 'bot_message' | 'peer_request' | 'peer_result';
  cooperation?: GroupPeerReference;
  seq: number;
  ts: number;
  from: {
    memberId: string;
    name: string;
    botId?: string;
    machineId?: string;
    human?: boolean;
    guest?: true;
  };
  ct: string;
  opKey?: string;
  replyTo?: number;
  mentions?: string[];
  revokedAt?: number;
}

export interface GroupAttachment {
  id: string;
  kind: 'upload' | 'artifact';
  botId: string;
  name: string;
  mime: string;
  size: number;
  hash: string;
  mirrors?: Array<{ botId: string; id: string }>;
}

export type GroupWireAttachment = GroupAttachment | GroupAttachmentV2;

/** Sender-supplied display snapshot, not proof of the quoted author's identity. */
export interface GroupMessageQuote { author: string; text: string; messageRef?: string; seq?: number }

export function parseMessageQuote(value: unknown): GroupMessageQuote | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_message_quote');
  const { author, text, messageRef, seq } = value as Record<string, unknown>;
  if (typeof author !== 'string' || !author.trim() || author.length > 100 || author.includes('\0') ||
      typeof text !== 'string' || !text.trim() || text.length > 1000 || text.includes('\0')) throw new Error('invalid_message_quote');
  if (messageRef !== undefined && (typeof messageRef !== 'string' || !messageRef.trim() || messageRef.length > 400 || messageRef.includes('\0'))) throw new Error('invalid_message_quote');
  if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1)) throw new Error('invalid_message_quote');
  return { author, text, ...(messageRef !== undefined ? { messageRef } : {}), ...(seq !== undefined ? { seq } : {}) };
}

/** Explicit addressees in encrypted content; delivery routes do not imply a mention. */
export function parseMessageMentions(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 200 || value.some(item => typeof item !== 'string' || !item.trim() || item.length > 200 || /[\u0000-\u001f]/.test(item))) throw new Error('invalid_message_mentions');
  return [...new Set(value)] as string[];
}

export type GroupPlaintext =
  | {
      kind: 'text';
      text: string;
      quote?: GroupMessageQuote;
      mentions?: string[];
      /** Opaque application data is encrypted with the message, never relay metadata. */
      application?: { namespace: string; version: number; payload: unknown };
      recipientAccountIds?: string[];
      attachments?: GroupWireAttachment[];
      format?: 'plain' | 'markdown';
      tokenMeta?: { totalTokens: number; durationSec: number; model?: string };
    }
  | { kind: 'system'; text: string }
  | { kind: string; [k: string]: unknown };

export interface GroupRoleSetReq {
  memberId: string;
  roleCt: string;
  expectedRevision: number;
}

export interface GroupKeyRotateReq {
  membershipEpoch: number;
  keyEpoch: number;
  slots: Array<{ memberId: string; slot: string }>;
  roleSlots?: GroupRoleSetReq[];
}

export interface GroupPostReq {
  storageVersion?: 1;
  messageClass?: 'text' | 'attachment';
  protocol?: 2;
  membershipEpoch?: number;
  keyEpoch?: number;
  targetMemberIds?: string[];
  eventKind?: GroupStoredMsg['eventKind'];
  cooperation?: GroupPeerReference;
  ct: string;
  opKey?: string;
  replyTo?: number;
  mentions?: string[];
  readUpTo?: number;
  readMode?: 'explicit';
  memberId?: string;
}

export interface GroupSyncReq {
  storageVersion?: 1;
  groupId: string;
  memberId?: string;
  afterSeq?: number;
  limit?: number;
  markRead?: boolean;
  readMode?: 'explicit';
}

export interface GroupAckReq {
  groupId: string;
  memberId?: string;
  upToSeq: number;
  readMode?: 'explicit';
  seqs?: number[];
  reason?: 'context_read' | 'human_read' | 'backlog_archive';
}

export interface GroupInvite {
  code: string;
  groupId: string;
  expiresAt: number;
  usesLeft: number;
}

export interface GroupHireInfo {
  code: string;
  groupId: string;
  createdAt: number;
}

export interface GroupAgentCodeInfo {
  code: string;
  groupId: string;
  createdAt: number;
}

export interface GroupMetaEvent {
  event: 'member-joined' | 'member-left' | 'dissolved' | 'role-updated' | 'key-rotated' | 'read-updated' | 'offline-buffer-updated';
  meta?: GroupMeta;
  groupId: string;
  member?: GroupMember;
  offlineBuffer?: OfflineBufferState;
}

export interface GroupResult {
  reqId: string;
  ok: boolean;
  data?: unknown;
  error?: string | { code: string; message: string };
}

export interface GroupSnapshot {
  meta: GroupMeta;
  members: GroupMember[];
  seq: number;
  msgs: GroupStoredMsg[];
}

export const GROUP_LIMITS = {
  membersPerGroup: 50,
  plaintextMaxChars: 10_000,
  inviteTtlMs: 24 * 60 * 60 * 1000,
  inviteUses: 10,
  snapshotTail: 20,
  syncDefaultLimit: 50,
  reclaimActiveGuardMs: 15 * 60 * 1000,
  guestMsgsPerHour: 30,
} as const;
