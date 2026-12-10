import type { GroupWireAttachment, GroupMessageQuote } from '../relay/groupProtocol';
import type { SignedMessagingEvent, SignedMessagingRevocation } from './events';

/** Communication identity. A digital-person profile is an optional consumer of it. */
export interface MessagingAccount { accountId: string; name: string; deviceId?: string; legacyBotId?: string; assistantDetached?: boolean }
export interface MessagingContact extends MessagingAccount {
  memberId: string;
  kind: 'person' | 'account';
  isMe: boolean;
}
export interface MessagingRoom {
  roomId: string;
  serverId: string;
  name: string;
  kind: 'dm' | 'group';
  contacts: MessagingContact[];
  latestSeq: number;
  readSeq: number;
}
export interface MessagingMessage {
  messageRef?: string;
  eventId?: string;
  signedEvent?: SignedMessagingEvent;
  signedAcceptedAt?: number;
  signedRevocation?: SignedMessagingRevocation;
  seq: number;
  ts: number;
  from: { memberId: string; name: string; botId?: string; machineId?: string; human?: boolean; guest?: true };
  text: string;
  quote?: GroupMessageQuote;
  application?: { namespace: string; version: number; payload: unknown };
  /** Local-only classification retained when a recalled application's content is erased. */
  applicationMessage?: boolean;
  membershipEpoch?: number;
  targetMemberIds?: string[];
  revoked: boolean;
  replyTo?: number;
  mentions?: string[];
  opKey?: string;
  attachments?: GroupWireAttachment[];
  recipientAccountIds?: string[];
  tokenMeta?: { totalTokens: number; durationSec: number; model?: string };
}
export interface MessagePage { messages: MessagingMessage[]; coverageToken: string; incomplete: boolean; nextAfterSeq?: number; nextCursor?: string }
export interface MessagingSearchQuery { query: string; roomId?: string; authorId?: string; after?: number; before?: number; limit?: number }
export interface MessagingSearchHit { roomId: string; messageRef: string; message: MessagingMessage }
export interface MessagingEvent { cursor: string; roomId: string; kind: 'message' | 'read'; message?: MessagingMessage }
export interface MessagingClient {
  rooms(): MessagingRoom[];
  read(roomId: string, query?: { afterSeq?: number; beforeSeq?: number; limit?: number; cursor?: string }): Promise<MessagePage>;
  search(query: MessagingSearchQuery): Promise<{ hits: MessagingSearchHit[]; incomplete: boolean }>;
  send(roomId: string, text: string, opKey?: string): Promise<MessagingMessage>;
  ack(roomId: string, coverageToken: string): Promise<void>;
  watch(listener: (event: MessagingEvent) => void): () => void;
}

export interface OfflineBufferState { used: number; limit: 20; allOffline: boolean; storageReady?: boolean; blobReady?: boolean }
