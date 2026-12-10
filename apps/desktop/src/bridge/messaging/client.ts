import { groupMessageReference } from './messageReference';
import type { GroupEngine, StoredGroupEntry } from '../groups/groupEngine';
import type { GroupMember } from '../relay/groupProtocol';
import { EncryptedMessageStore } from './store';
import type { MessagePage, MessagingClient, MessagingContact, MessagingEvent, MessagingMessage, MessagingRoom, MessagingSearchQuery } from './types';

type Engine = Pick<GroupEngine, 'listGroups' | 'getGroup' | 'syncGroup' | 'ackMessages' | 'ackSignedMessages' | 'postMessage'>;
/** Ordinary communication client; never reads assistant settings, tasks or model state. */
export class GroupMessagingClient implements MessagingClient {
  private readonly coverage = new Map<string, { roomId: string; seqs: number[]; eventIds: string[]; expires: number }>();
  private readonly snapshots = new Map<string, { roomId: string; refs: string[]; offset: number; expires: number }>();
  private readonly listeners = new Set<(event: MessagingEvent) => void>();
  private eventCursor = 0;
  readonly store: EncryptedMessageStore;
  constructor(private readonly engine: Engine, private readonly identity: { accountId: string; displayName: () => string }, store?: EncryptedMessageStore) {
    this.store = store ?? new EncryptedMessageStore(identity.accountId);
  }
  contact(member: GroupMember): MessagingContact {
    const isMe = member.phoneId === this.identity.accountId || member.memberId === this.identity.accountId;
    return { accountId: member.botId ?? member.phoneId ?? member.memberId, memberId: member.memberId, name: member.name,
      kind: member.human ? 'person' : 'account', isMe,
      ...(member.machineId ? { deviceId: member.machineId } : {}),
      ...(member.botId ? { legacyBotId: member.botId } : {}) };
  }
  rooms(): MessagingRoom[] {
    return this.engine.listGroups().map(entry => {
      const contacts = entry.members.map(member => this.contact(member));
      const otherContacts = contacts.filter(c => !c.isMe);
      const self = entry.members.find(member => this.contact(member).isMe);
      entry.explicitReadSeq = Math.max(entry.explicitReadSeq ?? 0, self?.explicitReadUpTo ?? 0);
      entry.explicitReadSeqs = [...new Set([...(entry.explicitReadSeqs ?? []), ...(self?.explicitReadSeqs ?? []), ...(self?.archivedReadSeqs ?? [])])]
        .filter(seq => seq > entry.explicitReadSeq!).sort((a,b) => a-b);
      return { roomId: entry.groupId, serverId: entry.serverId, name: entry.meta.name,
        kind: entry.dmBotId || (entry.meta.name.startsWith('私聊') && otherContacts.length <= 1) ? 'dm' : 'group',
        contacts, latestSeq: entry.seq, readSeq: entry.explicitReadSeq ?? 0 };
    });
  }
  private requireRoom(roomId: string): StoredGroupEntry {
    const entry = this.engine.getGroup(roomId);
    if (!entry) throw new Error('Communication room not authorized');
    return entry;
  }
  mapMessage(roomId: string, message: MessagingMessage): MessagingMessage & { isMe: boolean; author: string; accountId: string } {
    const entry = this.requireRoom(roomId);
    const member = entry.members.find(m => m.memberId === message.from.memberId);
    const contact = member ? this.contact(member) : undefined;
    const isMe = contact?.isMe ?? message.from.memberId === this.identity.accountId;
    return { ...message, isMe, author: isMe ? this.identity.displayName() : message.from.name,
      accountId: contact?.accountId ?? message.from.botId ?? message.from.memberId };
  }
  async ingest(roomId: string, message: MessagingMessage): Promise<void> {
    this.requireRoom(roomId);
    await this.store.put(roomId, message);
    this.publish({ roomId, kind: 'message', message });
  }
  async read(roomId: string, query: { afterSeq?: number; beforeSeq?: number; limit?: number; cursor?: string } = {}): Promise<MessagePage> {
    const entry = this.requireRoom(roomId);
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    if (!query.cursor) {
      const synced = await this.engine.syncGroup(roomId, { afterSeq: query.afterSeq ?? 0, limit: 200, markRead: false, readMode: 'explicit' });
      for (const message of synced.msgs) await this.ingest(roomId, message);
    }
    const all = (await this.store.read(roomId)).filter(message => this.visible(entry, message));
    let messages: MessagingMessage[], nextCursor: string | undefined;
    if (entry.signedControl) {
      const ref = (message: MessagingMessage) => message.eventId ?? `legacy:${message.seq}`;
      const snapshot = query.cursor ? this.snapshots.get(query.cursor) : { roomId, refs: all.map(ref), offset: 0, expires: Date.now() + 10 * 60_000 };
      if (!snapshot || snapshot.roomId !== roomId || snapshot.expires <= Date.now()) throw new Error('Invalid message snapshot cursor');
      const selected = snapshot.refs.slice(snapshot.offset, snapshot.offset + limit), byRef = new Map(all.map(message => [ref(message), message]));
      messages = selected.flatMap(value => byRef.has(value) ? [byRef.get(value)!] : []);
      if (snapshot.offset + limit < snapshot.refs.length) {
        nextCursor = crypto.randomUUID();
        this.snapshots.set(nextCursor, { ...snapshot, offset: snapshot.offset + limit });
      }
      for (const [cursor, value] of this.snapshots) if (value.expires <= Date.now()) this.snapshots.delete(cursor);
      while (this.snapshots.size > 200) this.snapshots.delete(this.snapshots.keys().next().value!);
    } else {
      if (query.cursor) throw new Error('Snapshot cursors require signed messaging');
      messages = all.filter(message => message.seq > (query.afterSeq ?? 0) && (query.beforeSeq === undefined || message.seq < query.beforeSeq)).slice(0, limit);
    }
    const token = `read_${crypto.randomUUID()}`;
    this.coverage.set(token, { roomId, seqs: messages.filter(message => !message.eventId).map(message => message.seq), eventIds: messages.flatMap(message => message.eventId ? [message.eventId] : []), expires: Date.now() + 10 * 60_000 });
    this.pruneCoverage();
    return { messages, coverageToken: token, incomplete: this.incomplete(entry, all), ...(nextCursor ? { nextCursor } : {}),
      ...(!entry.signedControl && messages.length === limit ? { nextAfterSeq: messages[messages.length - 1].seq } : {}) };
  }
  async search(query: MessagingSearchQuery) {
    const rooms = query.roomId ? [this.requireRoom(query.roomId)] : this.engine.listGroups();
    const needle = query.query.trim().toLocaleLowerCase();
    if (!needle) return { hits: [], incomplete: false };
    const hits = [];
    let incomplete = false;
    for (const room of rooms) {
      const messages = (await this.store.read(room.groupId)).filter(message => this.visible(room, message));
      incomplete ||= this.incomplete(room, messages);
      for (const message of messages) {
        if (message.revoked || !message.text.toLocaleLowerCase().includes(needle)) continue;
        if (query.authorId && this.mapMessage(room.groupId, message).accountId !== query.authorId) continue;
        if (query.after !== undefined && message.ts < query.after) continue;
        if (query.before !== undefined && message.ts > query.before) continue;
        hits.push({ roomId: room.groupId, messageRef: groupMessageReference(room.groupId, message), message });
      }
    }
    return { hits: hits.sort((a,b) => b.message.ts - a.message.ts).slice(0, Math.min(200, Math.max(1, query.limit ?? 50))), incomplete };
  }
  async ack(roomId: string, coverageToken: string): Promise<void> {
    const entry = this.requireRoom(roomId);
    const token = this.coverage.get(coverageToken);
    if (!token || token.roomId !== roomId || token.expires < Date.now()) throw new Error('Invalid read coverage token');
    if (token.eventIds.length) {
      await this.engine.ackSignedMessages(roomId, token.eventIds, 'human_read');
      this.publish({ roomId, kind: 'read' });
    } else if (token.seqs.length) {
      if (entry.messengerApiVersion !== 1) throw new Error('Relay upgrade required for explicit read receipts');
      await this.engine.ackMessages(roomId, token.seqs, 'human_read');
      this.publish({ roomId, kind: 'read' });
    }
    this.coverage.delete(coverageToken);
  }
  async send(roomId: string, text: string, opKey = crypto.randomUUID()): Promise<MessagingMessage> {
    const entry = this.requireRoom(roomId);
    if (!entry.signedControl && entry.messengerApiVersion !== 1) throw new Error('Relay upgrade required for explicit messaging');
    const message = await this.engine.postMessage({ groupId: roomId, text, opKey, readMode: 'explicit' });
    await this.ingest(roomId, message);
    return message;
  }
  watch(listener: (event: MessagingEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  lock(): void { this.store.lock(); this.coverage.clear(); this.snapshots.clear(); }
  private publish(event: Omit<MessagingEvent, 'cursor'>): void {
    const value = { ...event, cursor: String(++this.eventCursor) };
    this.listeners.forEach(listener => listener(value));
  }
  private pruneCoverage(): void {
    for (const [key, value] of this.coverage) if (value.expires < Date.now()) this.coverage.delete(key);
    while (this.coverage.size > 200) this.coverage.delete(this.coverage.keys().next().value!);
  }
  private visible(entry: StoredGroupEntry, message: MessagingMessage): boolean {
    const self = entry.members.find(member => this.contact(member).isMe);
    if (message.signedEvent) return Boolean(self && entry.signedControl?.members.includes(self.memberId));
    if (self?.membershipWindows?.length) return self.membershipWindows.some(window => message.seq >= window.fromSeq && (window.toSeq === undefined || message.seq <= window.toSeq));
    return !self?.historyFromSeq || message.seq >= self.historyFromSeq;
  }
  private incomplete(entry: StoredGroupEntry, messages: MessagingMessage[]): boolean {
    if (entry.historyIncomplete || entry.historyGaps?.length) return true;
    if (entry.signedControl) return false;
    if (entry.seq === 0) return false;
    const member = entry.members.find(m => this.contact(m).isMe);
    const start = member?.historyFromSeq ?? 1;
    const relevant = messages.filter(m => m.seq >= start && m.seq <= entry.seq);
    return relevant.length !== Math.max(0, entry.seq - start + 1);
  }
}
