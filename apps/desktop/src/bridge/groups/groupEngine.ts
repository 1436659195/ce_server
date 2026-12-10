import { groupMessageReference } from '../messaging/messageReference';
import { isBlobAttachment } from '../attachments/blobProtocol';
import { messagingEventDigest, verifyMessagingEvent, verifyMessagingRequest, type SignedMessagingRevocation, type MessagingEventProof, type SignedMessagingEvent, type DeviceTrust } from '../messaging/events';
import { MessagingSigningVault } from '../messaging/signingVault';
import { verifyKeyPackage, type InviteRoomState, type KeyPackageLite, type OfflineInvite } from '../messaging/keyPackages';
import { MessagingRelayPool, type SignedRelaySource } from '../messaging/relayPool';
import type { OfflineBufferState } from '../messaging/types';
import { base64ToBytes, bytesToBase64 } from '../relay/base64';
import { generateKeyPair, open, randomBytes, seal, sharedSecret } from '../relay/crypto';
import { parseMessageMentions, parseMessageQuote } from '../relay/groupProtocol';
import type {
  GroupAgentCodeInfo,
  GroupWireAttachment,
  GroupEnvelope,
  GroupHireInfo,
  GroupInvite,
  GroupKeyRotateReq,
  GroupMember,
  GroupMeta,
  GroupMetaEvent,
  GroupPlaintext,
  GroupMessageQuote,
  GroupPostReq,
  GroupResult,
  GroupRoleSetReq,
  GroupSnapshot,
  GroupStoredMsg,
} from '../relay/groupProtocol';

const enc = new TextEncoder();
const dec = new TextDecoder();

const KEYS_STORAGE = 'ce_group_keys';
const REGISTRY_STORAGE = 'ce_group_registry';
const KEY_HISTORY_STORAGE = 'ce_group_key_history';

export interface StoredGroupEntry {
  groupId: string;
  serverId: string;
  meta: GroupMeta;
  members: GroupMember[];
  seq: number;
  readSeq: number;
  explicitReadSeq?: number;
  explicitReadSeqs?: number[];
  messengerApiVersion?: 1;
  storageMode?: 'legacy' | 'custody';
  offlineBuffer?: OfflineBufferState;
  historyIncomplete?: boolean;
  historyGaps?: Array<{ from: number; to?: number }>;
  signedControl?: InviteRoomState & { controlIndex: number };
  signedReadState?: Array<{ accountId: string; eventIds: string[]; reason: 'human_read' | 'context_read' | 'backlog_archive' }>;
  pinned?: boolean;
  dmBotId?: string;
}

export interface DecryptedGroupMsg {
  /** Computed locally from the authenticated event or legacy sender and operation. */
  messageRef?: string;
  eventId?: string;
  signedEvent?: SignedMessagingEvent;
  signedAcceptedAt?: number;
  signedRevocation?: SignedMessagingRevocation;
  seq: number;
  ts: number;
  from: GroupStoredMsg['from'];
  text: string;
  quote?: GroupMessageQuote;
  application?: { namespace: string; version: number; payload: unknown };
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

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage errors
  }
}

/** Relay metadata is canonical; older Relay responses used a top-level mode. */
function updateStorageMode(entry: StoredGroupEntry, legacyMode?: 'legacy' | 'custody' | 'custody-v1'): void {
  const mode = entry.meta.storageMode ?? legacyMode ?? entry.storageMode;
  entry.storageMode = mode === 'custody-v1' || mode === 'custody' ? 'custody' : 'legacy';
}

/**
 * Clean, self-contained E2E Group protocol engine over Tunnel GroupFrame(9).
 * Handles key generation, sealed keyslot distribution, encrypted message post/sync/revoke,
 * protocol-2 role encryption, and epoch key rotation.
 */
export class GroupEngine {
  private keys: Record<string, string>;
  private keyHistory: Record<string, Record<number, string>>;
  private registry: Record<string, StoredGroupEntry>;
  private pending = new Map<
    string,
    { serverId: string; resolve: (r: GroupResult) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private senders = new Map<string, (env: GroupEnvelope) => void>();
  private readonly messagingRelays = new Map<string, Set<string>>();
  private storageCapabilitiesReported = new Set<string>();
  private onMessageCb?: (groupId: string, msg: DecryptedGroupMsg) => void;
  private onMetaCb?: (event: GroupMetaEvent) => void;
  private readonly identity?: { accountId: string; vault: MessagingSigningVault };
  private readonly signedDigests = new Map<string, string>();
  private readonly signedRevocations = new Map<string, SignedMessagingRevocation>();
  private readonly applicationEventIds = new Set<string>();

  constructor(opts?: {
    identity?: { accountId: string; vault: MessagingSigningVault };
    onMessage?: (groupId: string, msg: DecryptedGroupMsg) => void;
    onMeta?: (event: GroupMetaEvent) => void;
  }) {
    this.keys = readJson<Record<string, string>>(KEYS_STORAGE, {});
    this.keyHistory = readJson<Record<string, Record<number, string>>>(KEY_HISTORY_STORAGE, {});
    this.registry = readJson<Record<string, StoredGroupEntry>>(REGISTRY_STORAGE, {});
    for (const entry of Object.values(this.registry)) updateStorageMode(entry);
    this.onMessageCb = opts?.onMessage;
    this.onMetaCb = opts?.onMeta;
    this.identity = opts?.identity;
  }

  attachServer(serverId: string, send: (env: GroupEnvelope) => void): void {
    this.senders.set(serverId, send);
  }

  detachServer(serverId: string): void {
    this.senders.delete(serverId);
    for (const [reqId, pending] of this.pending) if (pending.serverId === serverId) {
      clearTimeout(pending.timer);
      this.pending.delete(reqId);
      pending.reject(new Error('中继连接已断开'));
    }
  }

  attachMessagingRelay(serverId: string, relayId: string, send: (env: GroupEnvelope) => void): void {
    this.senders.set(relayId, send);
    const sources = this.messagingRelays.get(serverId) ?? new Set<string>();
    sources.add(relayId);
    this.messagingRelays.set(serverId, sources);
  }

  detachMessagingRelay(serverId: string, relayId: string): void {
    this.detachServer(relayId);
    this.messagingRelays.get(serverId)?.delete(relayId);
  }

  private messagingServers(serverId: string): string[] {
    return [serverId, ...this.messagingRelays.get(serverId) ?? []];
  }

  private async signedRequest(serverId: string, envelope: GroupEnvelope): Promise<GroupResult> {
    let failure: unknown;
    for (const source of this.messagingServers(serverId)) {
      try { return await this.request(source, envelope); } catch (error) { failure = error; }
    }
    throw failure;
  }

  listGroups(): StoredGroupEntry[] {
    return Object.values(this.registry);
  }

  getGroup(groupId: string): StoredGroupEntry | undefined {
    return this.registry[groupId];
  }

  getGroupKeyB64(groupId: string): string | undefined {
    return this.keys[groupId];
  }

  setPinned(groupId: string, pinned: boolean): void {
    const entry = this.registry[groupId];
    if (!entry) return;
    entry.pinned = pinned;
    this.persist();
  }

  setDmBotId(groupId: string, botId: string): void {
    const entry = this.registry[groupId];
    if (!entry || entry.dmBotId === botId) return;
    entry.dmBotId = botId;
    this.persist();
  }

  handleIncomingFrame(serverId: string, env: GroupEnvelope): void {
    if (env.op === 'group-result' && env.payload) {
      const res = env.payload as GroupResult;
      const p = this.pending.get(res.reqId ?? env.reqId ?? '');
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(res.reqId ?? env.reqId ?? '');
        p.resolve(res);
      }
      return;
    }

    if (env.op === 'group-msg' && env.groupId && env.payload) {
      const stored = env.payload as GroupStoredMsg;
      const entry = this.registry[env.groupId];
      if (entry && stored.seq > entry.seq) {
        entry.seq = stored.seq;
        this.persist();
      }
      const decMsg = this.decryptMsg(env.groupId, stored);
      if (decMsg) this.onMessageCb?.(env.groupId, decMsg);
      return;
    }

    if (env.op === 'group-meta' && env.payload) {
      const ev = env.payload as GroupMetaEvent;
      const entry = this.registry[ev.groupId];
      if (entry) {
        if (ev.offlineBuffer) entry.offlineBuffer = ev.offlineBuffer;
        if (ev.meta) entry.meta = ev.meta;
        updateStorageMode(entry);
        if (ev.event === 'member-joined' && ev.member) {
          const exists = entry.members.some((m) => m.memberId === ev.member!.memberId);
          if (!exists) entry.members.push(ev.member);
          // Automatically seal & deliver groupKey to newly joined agent member
          if (ev.member.pubKey && !ev.member.human && !entry.signedControl) {
            void this.sealAndSendKeyslot(entry.serverId || serverId, ev.groupId, ev.member.memberId, ev.member.pubKey).catch(
              () => undefined,
            );
          }
        } else if (ev.event === 'read-updated' && ev.member) {
          const index = entry.members.findIndex(m => m.memberId === ev.member!.memberId);
          if (index >= 0) entry.members[index] = ev.member;
        } else if (ev.event === 'member-left' && ev.member) {
          entry.members = entry.members.filter((m) => m.memberId !== ev.member!.memberId);
        } else if (ev.event === 'dissolved') {
          delete this.registry[ev.groupId];
        }
        this.persist();
      }
      this.onMetaCb?.(ev);
    }
  }

  async pinOwnerSigningRoot(serverId: string, signingPublicKey: string): Promise<void> {
    if (!this.identity || signingPublicKey !== await this.identity.vault.ownerSigningPublicKey()) throw new Error('通信身份根密钥不匹配');
    await this.signedRequest(serverId, { op: 'group-owner-pin', payload: { signingPublicKey } });
  }

  async authorizeCustody(serverId: string): Promise<{ authorized: boolean; deviceId: string; ownerId: string; custodyVersion: 1 }> {
    const result = await this.request(serverId, { op: 'custody-authorize', payload: { v: 1 } });
    return result.data as { authorized: boolean; deviceId: string; ownerId: string; custodyVersion: 1 };
  }

  /** The relay sees only the opaque read capability and encrypted byte range. */
  async readVaultRange(groupId: string, input: { deviceId: string; token: string; offset: number; length: number }): Promise<Uint8Array> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('会话不存在');
    if (!Number.isSafeInteger(input.offset) || input.offset < 0 || !Number.isSafeInteger(input.length) || input.length < 1 || input.length > 262_144) throw new Error('无效的附件读取范围');
    const result = await this.request(entry.serverId, { op: 'vault-read', groupId, payload: input });
    const range = result.data as { data: string; offset: number };
    if (range.offset !== input.offset || typeof range.data !== 'string') throw new Error('附件分片偏移不匹配');
    return base64ToBytes(range.data);
  }

  private memberProfiles(entry: StoredGroupEntry, members = entry.members): NonNullable<InviteRoomState['memberProfiles']> {
    return Object.fromEntries(members.map(member => [member.memberId, { accountId: member.botId ?? member.phoneId ?? member.memberId,
      name: member.name, roleCt: member.roleCt, roleRevision: member.roleRevision, roleKeyEpoch: member.roleKeyEpoch ?? entry.meta.keyEpoch ?? 1, deviceId: member.machineId, signingDeviceId: member.signingDeviceId, human: Boolean(member.human), ownerId: member.ownerPhoneId ?? member.phoneId ?? entry.meta.createdBy }]));
  }

  private selfMember(groupId: string): GroupMember {
    const entry = this.registry[groupId];
    const member = entry?.members.find(value => value.phoneId === this.identity?.accountId || value.memberId === this.identity?.accountId);
    if (!member || !this.identity) throw new Error('缺少本机通信身份');
    return member;
  }

  async enableSignedMessaging(groupId: string): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry || !this.identity || entry.meta.createdBy !== this.identity.accountId) throw new Error('只有群主能开启签名通信');
    const self = this.selfMember(groupId);
    const signingPublicKey = await this.identity.vault.ownerSigningPublicKey();
    await this.signedRequest(entry.serverId, { op: 'group-owner-pin', payload: { signingPublicKey } });
    const keyPackage = await this.identity.vault.keyPackage(self.memberId);
    await this.signedRequest(entry.serverId, { op: 'group-key-package-put', payload: { keyPackage } });
    for (const member of entry.members.filter(member => member.memberId !== self.memberId)) {
      if (!member.signingDeviceId && !member.machineId) throw new Error(`${member.name} 尚未发布设备密钥包，请先升级该成员`);
      const ownerId = member.ownerPhoneId ?? member.phoneId ?? entry.meta.createdBy;
      const result = await this.signedRequest(entry.serverId, { op: 'group-key-package-get', payload: { ownerId, accountId: member.memberId, deviceId: member.signingDeviceId ?? member.machineId } });
      const peer = (result.data as { keyPackage?: KeyPackageLite }).keyPackage;
      if (!peer || !verifyKeyPackage(peer, await this.signedTrust(entry.serverId, ownerId))) throw new Error(`${member.name} 的设备密钥包尚未就绪`);
    }
    const keyHistory = { ...(this.keyHistory[groupId] ?? {}), [entry.meta.keyEpoch ?? 1]: this.keys[groupId] };
    for (const [epoch, key] of Object.entries(keyHistory)) if (key) await this.identity.vault.storeRoomKey(groupId, Number(epoch), key);
    const state: InviteRoomState = { roomId: groupId, ownerId: this.identity.accountId, version: 1,
      membershipEpoch: entry.meta.membershipEpoch ?? 1, keyEpoch: entry.meta.keyEpoch ?? 1,
      members: entry.members.map(member => member.memberId),
      memberOwners: Object.fromEntries(entry.members.map(member => [member.memberId, member.ownerPhoneId ?? member.phoneId ?? entry.meta.createdBy])),
      memberProfiles: this.memberProfiles(entry) };
    const result = await this.signedRequest(entry.serverId, { op: 'group-control-bootstrap', groupId,
      payload: { state, opId: `bootstrap:${groupId}` } });
    const commit = result.data as { state: InviteRoomState; controlIndex: number };
    if (!commit.state || !Number.isSafeInteger(commit.controlIndex) || commit.controlIndex < 1) throw new Error('控制面未确认升级');
    entry.signedControl = { ...commit.state, controlIndex: commit.controlIndex };
    this.persist();
    await this.publishOfflineInvites(groupId);
  }

  setMemberSigningDevice(groupId: string, memberId: string, deviceId: string): void {
    const member = this.registry[groupId]?.members.find(value => value.memberId === memberId);
    if (member) { member.signingDeviceId = deviceId; this.persist(); }
  }

  async publishKeyPackage(serverId: string, keyPackage: KeyPackageLite): Promise<void> {
    if (!this.identity) throw new Error('缺少本机签名身份');
    const signingPublicKey = await this.identity.vault.ownerSigningPublicKey();
    if (!verifyKeyPackage(keyPackage, { ownerSigningPublicKey: signingPublicKey, now: Date.now() })) throw new Error('设备密钥包签名无效');
    await this.signedRequest(serverId, { op: 'group-owner-pin', payload: { signingPublicKey } });
    await this.signedRequest(serverId, { op: 'group-key-package-put', payload: { keyPackage } });
  }

  private async loadSignedKeys(groupId: string): Promise<void> {
    if (!this.identity) throw new Error('缺少本机签名身份');
    const keys = await this.identity.vault.roomKeys(groupId), epoch = this.registry[groupId].signedControl?.keyEpoch;
    this.keyHistory[groupId] = { ...this.keyHistory[groupId], ...keys };
    if (epoch && keys[epoch]) this.keys[groupId] = keys[epoch];
  }

  private async publishOfflineInvites(groupId: string): Promise<void> {
    const entry = this.registry[groupId], state = entry.signedControl, self = this.selfMember(groupId);
    if (!state || !this.identity || state.ownerId !== this.identity.accountId) return;
    await this.loadSignedKeys(groupId);
    const groupKey = this.keys[groupId];
    if (!groupKey) throw new Error('缺少当前群密钥');
    for (const member of entry.members.filter(member => member.memberId !== self.memberId && state.members.includes(member.memberId))) {
      if (!member.signingDeviceId && !member.machineId) continue;
      const result = await this.signedRequest(entry.serverId, { op: 'group-key-package-get', payload: { ownerId: member.ownerPhoneId ?? member.phoneId ?? entry.meta.createdBy, accountId: member.memberId, deviceId: member.signingDeviceId ?? member.machineId } });
      const keyPackage = (result.data as { keyPackage?: KeyPackageLite }).keyPackage;
      if (!keyPackage) continue;
      const invite = await this.identity.vault.createInvite({ version: 1, invitationId: `${groupId}:${state.version}:${member.memberId}:${keyPackage.packageVersion}`,
        roomId: groupId, accountId: member.memberId, deviceId: (member.signingDeviceId ?? member.machineId)!, membershipEpoch: state.membershipEpoch, keyEpoch: state.keyEpoch,
        controlVersion: state.version, expiresAt: Math.min(Date.now() + 7 * 24 * 3600_000, keyPackage.expiresAt) }, keyPackage, base64ToBytes(groupKey), self.memberId);
      await this.signedRequest(entry.serverId, { op: 'group-offline-invite-put', groupId, payload: { invite } });
    }
  }

  private async acceptOfflineInvites(groupId: string): Promise<void> {
    if (!this.identity) return;
    const entry = this.registry[groupId], self = this.selfMember(groupId), certificate = await this.identity.vault.deviceCertificate(self.memberId);
    const result = await this.signedRequest(entry.serverId, { op: 'group-offline-invite-get', payload: { ownerId: this.identity.accountId, accountId: self.memberId, deviceId: certificate.deviceId } });
    const invites = (result.data as { invites?: OfflineInvite[] }).invites ?? [];
    if (!invites.length) return;
    const own = await this.signedRequest(entry.serverId, { op: 'group-key-package-get', payload: { ownerId: this.identity.accountId, accountId: self.memberId, deviceId: certificate.deviceId } });
    const keyPackage = (own.data as { keyPackage?: KeyPackageLite }).keyPackage;
    if (!keyPackage || !entry.signedControl) throw new Error('离线入群密钥包尚未就绪');
    for (const invite of invites.filter(value => value.roomId === groupId)) {
      const key = await this.identity.vault.acceptInvite(invite, keyPackage, entry.signedControl,
        await this.signedTrust(entry.serverId, entry.signedControl.ownerId), await this.signedTrust(entry.serverId, this.identity.accountId));
      await this.identity.vault.storeRoomKey(groupId, invite.keyEpoch, bytesToBase64(key));
      this.keys[groupId] = bytesToBase64(key);
      this.keyHistory[groupId] = { ...this.keyHistory[groupId], [invite.keyEpoch]: bytesToBase64(key) };
      await this.signedRequest(entry.serverId, { op: 'group-offline-invite-ack', payload: { ownerId: this.identity.accountId, accountId: self.memberId, deviceId: certificate.deviceId, invitationId: invite.invitationId } });
    }
  }

  private async refreshSignedControl(groupId: string): Promise<InviteRoomState & { controlIndex: number }> {
    const entry = this.registry[groupId];
    const result = await this.signedRequest(entry.serverId, { op: 'group-control-get', groupId, payload: { accountId: this.selfMember(groupId).memberId } });
    const current = result.data as { state: InviteRoomState; controlIndex?: number };
    if (!current.state || current.state.roomId !== groupId) throw new Error('无效的通信控制状态');
    const controlIndex = current.controlIndex ?? (current.state.version === entry.signedControl?.version ? entry.signedControl.controlIndex : undefined);
    if (!controlIndex) throw new Error('控制面版本待同步');
    entry.signedControl = { ...current.state, controlIndex };
    if (current.state.memberProfiles) entry.members = current.state.members.map(memberId => {
      const previous = entry.members.find(member => member.memberId === memberId), profile = current.state.memberProfiles![memberId];
      if (!profile) { if (!previous) throw new Error('成员通讯名片尚未同步'); return previous; }
      const ownerId = current.state.memberOwners?.[memberId] ?? profile.ownerId;
      return { joinedAt: 0, lastSeenAt: 0, readUpTo: 0, ...previous, memberId, name: profile.name, machineId: profile.deviceId, signingDeviceId: profile.signingDeviceId,
        roleCt: profile.roleCt, roleRevision: profile.roleRevision, roleKeyEpoch: profile.roleKeyEpoch, human: profile.human, ownerPhoneId: ownerId, ...(profile.human ? { phoneId: ownerId } : { botId: profile.accountId }) };
    });
    this.persist();
    return entry.signedControl;
  }

  private async signedTrust(serverId: string, ownerId: string): Promise<DeviceTrust> {
    const result = await this.signedRequest(serverId, { op: 'group-owner-trust-get', payload: { ownerId } });
    const trust = result.data as { ownerSigningPublicKey: string; revokedSerials?: number[] };
    const pins = readJson<Record<string, string>>('ce_messaging_owner_pins', {});
    const expected = ownerId === this.identity?.accountId ? await this.identity.vault.ownerSigningPublicKey() : pins[ownerId];
    if (!trust.ownerSigningPublicKey || expected && trust.ownerSigningPublicKey !== expected) throw new Error('通信身份根密钥发生冲突');
    pins[ownerId] = trust.ownerSigningPublicKey;
    writeJson('ce_messaging_owner_pins', pins);
    return { ...trust, now: Date.now() };
  }

  private tombstone(revocation: SignedMessagingRevocation): DecryptedGroupMsg {
    const member = this.registry[revocation.roomId]?.members.find(value => value.memberId === revocation.accountId);
    return { seq: 0, eventId: revocation.eventId, messageRef: revocation.eventId, ts: revocation.revokedAt, text: '消息已撤回', revoked: true,
      ...(this.applicationEventIds.has(revocation.eventId) ? { applicationMessage: true } : {}),
      signedRevocation: revocation, from: { memberId: revocation.accountId, name: member?.name ?? revocation.accountId, ...(member?.human ? { human: true } : {}), ...(member?.botId ? { botId: member.botId } : {}) } };
  }

  private async loadSignedRevocations(groupId: string): Promise<void> {
    for (const record of await this.identity?.vault.roomRevocations(groupId) ?? []) this.signedRevocations.set(record.eventId, record);
  }

  private async eventProof(groupId: string, eventId: string): Promise<MessagingEventProof> {
    const entry = this.registry[groupId], self = this.selfMember(groupId);
    const result = await this.signedRequest(entry.serverId, { op: 'group-event-proof', groupId, payload: { accountId: self.memberId, eventId } });
    const proof = (result.data as { proof?: MessagingEventProof }).proof;
    if (!proof || proof.eventId !== eventId || proof.header.eventId !== eventId || proof.header.roomId !== groupId) throw new Error('通信事件证明缺失');
    return proof;
  }

  private async verifyAcceptedEvent(groupId: string, event: SignedMessagingEvent, position: { controlIndex: number; acceptedAt: number }): Promise<void> {
    const proof = await this.eventProof(groupId, event.eventId), state = proof.state;
    const header = { ...event } as Partial<SignedMessagingEvent>; delete header.ciphertext;
    if (proof.digest !== await messagingEventDigest(event) || JSON.stringify(Object.entries(proof.header).sort()) !== JSON.stringify(Object.entries(header).sort()) ||
      proof.controlIndex !== position.controlIndex || proof.acceptedAt !== position.acceptedAt || state.roomId !== groupId || state.version !== event.controlVersion ||
      state.keyEpoch !== event.keyEpoch || state.membershipEpoch !== event.membershipEpoch || !state.members.includes(event.authorAccountId) ||
      state.memberOwners?.[event.authorAccountId] !== event.certificate.ownerId) throw new Error('通信事件成员证明无效');
    if (proof.revocation) await this.acceptSignedRevocation(groupId, proof.revocation, proof);
  }

  private async acceptSignedRevocation(groupId: string, record: SignedMessagingRevocation, proof?: MessagingEventProof): Promise<DecryptedGroupMsg> {
    const entry = this.registry[groupId];
    if (!this.identity || record.roomId !== groupId || record.requestAuth?.certificate.accountId !== record.accountId || !/^evt_[a-f0-9]{64}$/.test(record.eventId)) throw new Error('无效的撤回记录');
    const accepted = proof ?? await this.eventProof(groupId, record.eventId);
    if (JSON.stringify(accepted.revocation) !== JSON.stringify(record)) throw new Error('撤回记录未经控制面确认');
    const result = await this.signedRequest(entry.serverId, { op: 'group-control-get', groupId, payload: { accountId: this.selfMember(groupId).memberId, version: record.controlVersion } });
    const committed = result.data as { state: InviteRoomState; controlIndex: number }, ownerId = record.requestAuth.certificate.ownerId;
    const trust = await this.signedTrust(entry.serverId, ownerId);
    if (committed.controlIndex !== record.controlIndex || committed.state.version !== record.controlVersion || !committed.state.members.includes(record.accountId) ||
      committed.state.memberOwners?.[record.accountId] !== ownerId || record.accountId !== accepted.header.authorAccountId && committed.state.ownerId !== ownerId ||
      !verifyMessagingRequest('group-event-revoke', groupId, { accountId: record.accountId, eventId: record.eventId, opKey: record.opKey, requestAuth: record.requestAuth }, { ...trust, now: record.revokedAt, revokedSerials: [] })) throw new Error('撤回签名或历史成员证明无效');
    await this.identity.vault.storeRevocation(record);
    this.signedRevocations.set(record.eventId, record);
    return this.tombstone(record);
  }

  async revokeSignedMessage(groupId: string, eventId: string): Promise<DecryptedGroupMsg> {
    const entry = this.registry[groupId], self = this.selfMember(groupId);
    if (!entry.signedControl || !this.identity) throw new Error('会话尚未开启签名通信');
    await this.loadSignedRevocations(groupId);
    const old = this.signedRevocations.get(eventId); if (old) return this.tombstone(old);
    const payload = await this.identity.vault.signRequest(self.memberId, 'group-event-revoke', groupId, { accountId: self.memberId, eventId, opKey: `revoke:${eventId}` });
    const result = await this.signedRequest(entry.serverId, { op: 'group-event-revoke', groupId, payload });
    const message = await this.acceptSignedRevocation(groupId, (result.data as { revocation: SignedMessagingRevocation }).revocation);
    this.onMessageCb?.(groupId, message);
    return message;
  }

  private async decodeSignedMessage(groupId: string, event: SignedMessagingEvent, position: number, trust: DeviceTrust): Promise<DecryptedGroupMsg> {
    if (event.roomId !== groupId || !await verifyMessagingEvent(event, trust)) throw new Error('通信事件签名无效');
    const digest = await messagingEventDigest(event), previous = this.signedDigests.get(event.eventId);
    if (previous && previous !== digest) throw new Error('event_conflict');
    const member = this.registry[groupId].members.find(value => value.memberId === event.authorAccountId);
    const message = this.decryptMsg(groupId, { seq: position, ts: event.certificate.issuedAt, ct: event.ciphertext,
      keyEpoch: event.keyEpoch, opKey: event.opKey, membershipEpoch: event.membershipEpoch, targetMemberIds: event.routes,
      from: { memberId: event.authorAccountId, name: member?.name ?? event.authorAccountId,
        ...(member?.botId ? { botId: member.botId } : {}), ...(member?.human ? { human: true } : {}) } });
    if (!message) throw new Error('无法解密签名消息');
    if (message.application) this.applicationEventIds.add(event.eventId);
    this.signedDigests.set(event.eventId, digest);
    return { ...message, eventId: event.eventId, messageRef: event.eventId, signedEvent: event, signedAcceptedAt: trust.now };
  }

  /** Only authenticated encrypted local-cache records may enter this recovery path. */
  async restoreCachedMessages(groupId: string, messages: DecryptedGroupMsg[]): Promise<void> {
    await this.loadSignedRevocations(groupId);
    const pins = readJson<Record<string, string>>('ce_messaging_owner_pins', {});
    for (const message of messages) {
      if (message.eventId && (message.application || message.applicationMessage)) this.applicationEventIds.add(message.eventId);
      if (message.signedRevocation) {
        const durable = this.signedRevocations.get(message.eventId ?? '');
        if (!durable || JSON.stringify(durable) !== JSON.stringify(message.signedRevocation)) throw new Error('无效的本机撤回缓存');
        continue;
      }
      const event = message.signedEvent;
      if (!event || this.signedRevocations.has(event.eventId)) continue;
      const ownerSigningPublicKey = event.certificate.ownerId === this.identity?.accountId
        ? await this.identity.vault.ownerSigningPublicKey() : pins[event.certificate.ownerId];
      if (!ownerSigningPublicKey || !message.signedAcceptedAt || event.roomId !== groupId || message.eventId !== event.eventId || !await verifyMessagingEvent(event, { ownerSigningPublicKey, now: message.signedAcceptedAt })) throw new Error('无效的本机签名消息缓存');
      const digest = await messagingEventDigest(event), previous = this.signedDigests.get(event.eventId);
      if (previous && previous !== digest) throw new Error('event_conflict');
      this.signedDigests.set(event.eventId, digest);
    }
    for (let index = 0; index < messages.length; index++) {
      const revoked = this.signedRevocations.get(messages[index].eventId ?? '');
      if (revoked) messages[index] = this.tombstone(revoked);
    }
    for (const record of this.signedRevocations.values()) if (record.roomId === groupId && !messages.some(message => message.eventId === record.eventId)) messages.push(this.tombstone(record));
  }

  private async postSignedMessage(params: Parameters<GroupEngine['postMessage']>[0]): Promise<DecryptedGroupMsg> {
    const entry = this.registry[params.groupId], identity = this.identity;
    if (!identity) throw new Error('缺少签名身份');
    const state = await this.refreshSignedControl(params.groupId), self = this.selfMember(params.groupId);
    await this.loadSignedKeys(params.groupId);
    if (entry.meta.keyRotationRequired || !state.members.includes(self.memberId) || (state as { keyRotationRequired?: boolean }).keyRotationRequired) throw new Error('通信成员或群钥版本待更新');
    const key = this.keyHistory[params.groupId]?.[state.keyEpoch] ?? this.keys[params.groupId];
    if (!key) throw new Error('缺少当前群密钥');
    const plaintext = { kind: 'text', text: params.text, sentAt: Date.now(), mentions: params.mentions ?? [],
      ...(params.quote ? { quote: params.quote } : {}),
      ...(params.application ? { application: params.application } : {}),
      recipientAccountIds: entry.members.filter(member => member.memberId !== self.memberId).map(member => member.botId ?? member.phoneId ?? member.memberId),
      ...(params.attachments?.length ? { attachments: params.attachments } : {}) };
    const event = await identity.vault.event({ version: 1, roomId: params.groupId, authorAccountId: self.memberId,
      opKey: params.opKey ?? crypto.randomUUID(), membershipEpoch: state.membershipEpoch, keyEpoch: state.keyEpoch,
      controlVersion: state.version, controlIndex: state.controlIndex, lamportTs: Date.now(),
      messageClass: params.attachments?.length ? 'file' : 'text', routes: params.application && params.targetMemberIds ? params.targetMemberIds : state.members.filter(memberId => memberId !== self.memberId),
      ciphertext: bytesToBase64(seal(base64ToBytes(key), enc.encode(JSON.stringify(plaintext)))) });
    await this.loadSignedRevocations(params.groupId);
    const revoked = this.signedRevocations.get(event.eventId); if (revoked) return this.tombstone(revoked);
    const trust = await this.signedTrust(entry.serverId, identity.accountId);
    const decoded = await this.decodeSignedMessage(params.groupId, event, 0, trust);
    if (decoded.text !== params.text || JSON.stringify(decoded.quote ?? null) !== JSON.stringify(params.quote ?? null) || JSON.stringify(decoded.mentions ?? []) !== JSON.stringify(params.mentions ?? []) || JSON.stringify(decoded.attachments ?? []) !== JSON.stringify(params.attachments ?? []) || JSON.stringify(decoded.application ?? null) !== JSON.stringify(params.application ?? null)) throw new Error('operation_conflict');
    const sources: SignedRelaySource[] = this.messagingServers(entry.serverId).map(serverId => ({
      id: serverId,
      post: async event => {
        const response = await this.request(serverId, { op: 'group-event-post', groupId: params.groupId, payload: { event } });
        return response.data as { status: 'accepted'; eventId: string; controlIndex: number; offlineBuffer?: { used: number; limit: 20 } };
      },
      sync: async () => [],
    }));
    const receipt = await new MessagingRelayPool(sources).post(event);
    const accepted = receipt.receipts[0] as unknown as { eventId: string; controlIndex: number; offlineBuffer?: { used: number; limit: 20 } };
    if (accepted.eventId !== event.eventId || !Number.isSafeInteger(accepted.controlIndex)) throw new Error('签名消息尚未确认');
    if (accepted.offlineBuffer) entry.offlineBuffer = { ...entry.offlineBuffer, ...accepted.offlineBuffer, allOffline: entry.offlineBuffer?.allOffline ?? false };
    this.persist();
    return { ...decoded, seq: accepted.controlIndex };
  }

  private async syncSignedGroup(groupId: string): Promise<{ entry: StoredGroupEntry; msgs: DecryptedGroupMsg[] }> {
    const entry = this.registry[groupId], self = this.selfMember(groupId);
    await this.refreshSignedControl(groupId);
    await this.loadSignedRevocations(groupId);
    await this.loadSignedKeys(groupId);
    await this.acceptOfflineInvites(groupId);
    if (entry.meta.keyRotationRequired && entry.signedControl?.ownerId === this.identity?.accountId) {
      await this.publishOfflineInvites(groupId);
      entry.meta.keyRotationRequired = false;
    }
    const owners = [...new Set([entry.meta.createdBy, ...entry.members.map(member => member.ownerPhoneId ?? member.phoneId).filter((owner): owner is string => Boolean(owner))])];
    const messages = new Map<string, DecryptedGroupMsg>();
    let incomplete = false;
    const covered = new Map<string, { accountId: string; eventIds: string[]; reason: 'human_read' | 'context_read' | 'backlog_archive' }>();
    for (const ownerId of owners) {
      const positions = new Map<string, { controlIndex: number; acceptedAt: number }>();
      const sources: SignedRelaySource[] = this.messagingServers(entry.serverId).map(serverId => ({
        id: serverId,
        post: async () => { throw new Error('read-only operation'); },
        sync: async () => {
          const result = await this.request(serverId, { op: 'group-event-sync', groupId, payload: { ownerId, accountId: self.memberId } });
          const data = result.data as { events: SignedMessagingEvent[]; positions: Array<{ eventId: string; controlIndex: number; acceptedAt: number }>; readState?: StoredGroupEntry['signedReadState']; gaps?: string[]; revocations?: SignedMessagingRevocation[] };
          incomplete ||= Boolean(data.gaps?.length);
          for (const record of data.revocations ?? []) await this.acceptSignedRevocation(groupId, record);
          for (const position of data.positions ?? []) {
            const previous = positions.get(position.eventId);
            if (previous && (previous.controlIndex !== position.controlIndex || previous.acceptedAt !== position.acceptedAt)) throw new Error('event_position_conflict');
            positions.set(position.eventId, position);
          }
          for (const read of data.readState ?? []) {
            const key = JSON.stringify([read.accountId, read.reason]), old = covered.get(key);
            covered.set(key, { ...read, eventIds: [...new Set([...(old?.eventIds ?? []), ...read.eventIds])] });
          }
          return data.events ?? [];
        },
      }));
      const page = await new MessagingRelayPool(sources).sync(groupId, async (_owner, event) => {
        const position = event && positions.get(event.eventId);
        if (!position || !Number.isSafeInteger(position.acceptedAt) || position.acceptedAt < 1) throw new Error('签名消息接收回执缺失');
        return { ...await this.signedTrust(entry.serverId, event!.certificate.ownerId), now: position.acceptedAt, revokedSerials: [] };
      });
      incomplete ||= page.unavailable.length > 0;
      for (const event of page.events) {
        const position = positions.get(event.eventId);
        if (!position || !Number.isSafeInteger(position.controlIndex) || position.controlIndex < 1) throw new Error('签名消息传输位置缺失');
        if (this.signedRevocations.has(event.eventId)) continue;
        await this.verifyAcceptedEvent(groupId, event, position);
        if (this.signedRevocations.has(event.eventId)) continue;
        const message = await this.decodeSignedMessage(groupId, event, position.controlIndex, { ...await this.signedTrust(entry.serverId, event.certificate.ownerId), now: position.acceptedAt, revokedSerials: [] });
        messages.set(event.eventId, message);
      }
    }
    entry.historyIncomplete = incomplete;
    entry.signedReadState = [...covered.values()];
    for (const record of this.signedRevocations.values()) if (record.roomId === groupId) messages.set(record.eventId, this.tombstone(record));
    const msgs = [...messages.values()].sort((a, b) => (a.signedEvent?.membershipEpoch ?? Number.MAX_SAFE_INTEGER) - (b.signedEvent?.membershipEpoch ?? Number.MAX_SAFE_INTEGER) || (a.signedEvent?.lamportTs ?? a.ts) - (b.signedEvent?.lamportTs ?? b.ts) || a.eventId!.localeCompare(b.eventId!));
    this.persist();
    return { entry, msgs };
  }

  private async commitSignedMembers(groupId: string, members: GroupMember[], operation: string): Promise<void> {
    const entry = this.registry[groupId], identity = this.identity;
    if (!identity || entry.signedControl?.ownerId !== identity.accountId) throw new Error('只有群主能更改签名成员或轮钥');
    const current = await this.refreshSignedControl(groupId), memberIds = members.map(member => member.memberId);
    const changed = JSON.stringify([...current.members].sort()) !== JSON.stringify([...memberIds].sort());
    await this.loadSignedKeys(groupId);
    const nextEpoch = current.keyEpoch + 1;
    const keys = await identity.vault.roomKeys(groupId), key = keys[nextEpoch] ?? bytesToBase64(randomBytes(32));
    await identity.vault.storeRoomKey(groupId, nextEpoch, key);
    members = members.map(member => {
      if (!member.roleCt) return member;
      const roleKey = this.keyHistory[groupId]?.[member.roleKeyEpoch ?? current.keyEpoch];
      if (!roleKey) throw new Error('缺少群内角色的历史密钥');
      const role = open(base64ToBytes(roleKey), base64ToBytes(member.roleCt));
      return { ...member, roleCt: bytesToBase64(seal(base64ToBytes(key), role)), roleKeyEpoch: nextEpoch };
    });
    const next = { ...current, version: current.version + 1, membershipEpoch: current.membershipEpoch + (changed ? 1 : 0), keyEpoch: current.keyEpoch + 1,
      members: memberIds, memberOwners: Object.fromEntries(members.map(member => [member.memberId, member.ownerPhoneId ?? member.phoneId ?? entry.meta.createdBy])), memberProfiles: this.memberProfiles(entry, members), keyRotationRequired: false };
    const result = await this.signedRequest(entry.serverId, { op: 'group-control-commit', groupId,
      payload: { expectedVersion: current.version, next, opId: `${operation}:${groupId}:${current.version}` } });
    const commit = result.data as { state: InviteRoomState; controlIndex: number };
    if (commit.state?.version !== next.version || !Number.isSafeInteger(commit.controlIndex)) throw new Error('控制面尚未确认成员变更');
    entry.signedControl = { ...commit.state, controlIndex: commit.controlIndex };
    entry.members = members;
    this.keys[groupId] = key;
    this.keyHistory[groupId] = { ...this.keyHistory[groupId], [next.keyEpoch]: key };
    entry.meta = { ...entry.meta, membershipEpoch: next.membershipEpoch, keyEpoch: next.keyEpoch, keyRotationRequired: true };
    this.persist();
    await this.publishOfflineInvites(groupId);
    entry.meta.keyRotationRequired = false;
    this.persist();
  }

  async addSignedMember(groupId: string, contact: { accountId: string; name: string; ownerId: string; deviceId?: string; keyPackage: KeyPackageLite }): Promise<void> {
    const entry = this.registry[groupId], certificate = contact.keyPackage.certificate;
    if (certificate.ownerId !== contact.ownerId || !verifyKeyPackage(contact.keyPackage, await this.signedTrust(entry.serverId, contact.ownerId))) throw new Error('通信名片的设备签名无效或已过期');
    if (entry.members.some(member => member.memberId === certificate.accountId)) return;
    const now = Date.now();
    const member: GroupMember = { memberId: certificate.accountId, botId: contact.accountId, name: contact.name,
      machineId: contact.deviceId, signingDeviceId: certificate.deviceId, ownerPhoneId: contact.ownerId, pubKey: certificate.encryptionPublicKey,
      human: false, joinedAt: now, lastSeenAt: now, readUpTo: 0 };
    await this.commitSignedMembers(groupId, [...entry.members, member], `add:${certificate.accountId}`);
  }

  async removeSignedMember(groupId: string, accountId: string): Promise<void> {
    const entry = this.registry[groupId], self = this.selfMember(groupId);
    const target = entry.members.find(member => member.memberId === accountId || member.botId === accountId || member.phoneId === accountId);
    if (!target) throw new Error('群成员不存在');
    if (target.memberId === self.memberId) throw new Error('不能移除群主');
    await this.commitSignedMembers(groupId, entry.members.filter(member => member.memberId !== target.memberId), `remove:${target.memberId}`);
  }

  async ackSignedMessages(groupId: string, eventIds: string[], reason: 'human_read' | 'context_read' | 'backlog_archive' = 'human_read'): Promise<void> {
    const entry = this.registry[groupId], self = this.selfMember(groupId);
    if (!entry.signedControl) throw new Error('会话尚未开启签名通信');
    const ids = [...new Set(eventIds)];
    if (ids.some(id => !this.signedDigests.has(id))) throw new Error('未读取该签名消息');
    if (!ids.length) return;
    for (let offset = 0; offset < ids.length; offset += 200) {
      const batch = ids.slice(offset, offset + 200);
      await this.signedRequest(entry.serverId, { op: 'group-event-ack', groupId, payload: { accountId: self.memberId, eventIds: batch, reason } });
      entry.signedReadState = [...(entry.signedReadState ?? []).filter(read => read.accountId !== self.memberId || read.reason !== reason),
        { accountId: self.memberId, eventIds: [...new Set([...(entry.signedReadState ?? []).filter(read => read.accountId === self.memberId && read.reason === reason).flatMap(read => read.eventIds), ...batch])], reason }];
      this.persist();
    }
  }

  async upgradeRoomStorage(groupId: string, migration: { throughSeq: number; inventoryDigest: string; deviceId: string }): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('Room not found');
    try {
      await this.request(entry.serverId, { op: 'group-storage-upgrade', groupId, payload: { v: 1, capabilities: { custody: 1, readCoverage: 1 }, migration } });
    } catch (error) {
      // The Relay may have committed the upgrade before its response was lost.
      await this.syncGroup(groupId, { markRead: false, readMode: 'explicit' });
      if (entry.storageMode === 'custody') return;
      throw error;
    }
    await this.syncGroup(groupId, { markRead: false, readMode: 'explicit' });
    if (entry.storageMode !== 'custody') throw new Error('离线保护状态尚未确认，请同步后重试');
  }

  async createGroup(params: {
    serverId: string;
    name: string;
    ownerName: string;
    createdBy: string;
    protocol?: 2;
    kind?: 'hire';
    dmBotId?: string;
  }): Promise<StoredGroupEntry> {
    const groupKey = randomBytes(32);
    const meta: GroupMeta = {
      name: params.name,
      createdAt: Date.now(),
      createdBy: params.createdBy,
      ...(params.protocol ? { protocol: params.protocol } : {}),
      ...(params.kind ? { kind: params.kind } : {}),
    };
    const res = await this.request(params.serverId, {
      op: 'group-create',
      payload: { meta, ownerName: params.ownerName },
    });
    const data = res.data as { groupId: string; snapshot?: GroupSnapshot };
    const groupId = data.groupId;
    const keyB64 = bytesToBase64(groupKey);
    this.keys[groupId] = keyB64;
    this.keyHistory[groupId] = { 1: keyB64 };
    const entry: StoredGroupEntry = {
      groupId,
      serverId: params.serverId,
      meta: data.snapshot?.meta ?? meta,
      members: data.snapshot?.members ?? [],
      seq: data.snapshot?.seq ?? 0,
      readSeq: data.snapshot?.seq ?? 0,
      ...(params.dmBotId ? { dmBotId: params.dmBotId } : {}),
    };
    updateStorageMode(entry);
    this.registry[groupId] = entry;
    this.persist();
    return entry;
  }

  async createInvite(serverId: string, groupId: string): Promise<GroupInvite> {
    const res = await this.request(serverId, { op: 'group-invite', groupId, payload: { groupId } });
    return res.data as GroupInvite;
  }

  async sealAndSendKeyslot(serverId: string, groupId: string, memberId: string, memberPubKeyB64: string): Promise<void> {
    const keyB64 = this.keys[groupId];
    if (!keyB64) throw new Error('本地缺少该群密钥');
    const slot = this.sealSlot(base64ToBytes(keyB64), base64ToBytes(memberPubKeyB64));
    await this.request(serverId, {
      op: 'group-keyslot-set',
      groupId,
      payload: { groupId, memberId, slot },
    });
  }

  async postMessage(params: {
    groupId: string;
    text: string;
    quote?: GroupMessageQuote;
    application?: { namespace: string; version: number; payload: unknown };
    attachments?: GroupWireAttachment[];
    replyTo?: number;
    mentions?: string[];
    targetMemberIds?: string[];
    opKey?: string;
    readMode?: 'explicit';
  }): Promise<DecryptedGroupMsg> {
    const quote = parseMessageQuote(params.quote), mentions = parseMessageMentions(params.mentions);
    params = { ...params, quote, mentions };
    if (params.application !== undefined) {
      const application = params.application;
      if (!application || typeof application !== 'object' || Array.isArray(application) || typeof application.namespace !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,127}$/.test(application.namespace) || !Number.isSafeInteger(application.version) || application.version < 1 || !Object.hasOwn(application, 'payload') || application.payload === undefined) throw new Error('invalid_application');
      if (new TextEncoder().encode(JSON.stringify(application)).byteLength > 65_536) throw new Error('application_payload_too_large');
    }
    const entry = this.registry[params.groupId];
    if (!entry) throw new Error('群聊不存在');
    if (entry.signedControl) return this.postSignedMessage(params);
    const keyB64 = this.keys[params.groupId];
    if (!keyB64) throw new Error('缺少群密钥，无法加密发送');

    const sentAt = Date.now();
    const pt: GroupPlaintext = {
      kind: 'text',
      sentAt,
      recipientAccountIds: entry.members.filter(member => !member.human).map(member => member.botId ?? member.memberId),
      text: params.text,
      mentions: mentions ?? [],
      ...(quote ? { quote } : {}),
      ...(params.application ? { application: params.application } : {}),
      format: 'markdown',
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    };
    const ct = bytesToBase64(seal(base64ToBytes(keyB64), enc.encode(JSON.stringify(pt))));
    const req: GroupPostReq = {
      ct,
      storageVersion: 1,
      messageClass: params.attachments?.length ? 'attachment' : 'text',
      opKey: params.opKey ?? `ph_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      ...(params.readMode === 'explicit' ? { readMode: 'explicit' as const } : { readUpTo: entry.seq }),
      ...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
      ...(params.mentions?.length ? { mentions: params.mentions } : {}),
      ...(params.application && params.targetMemberIds?.length ? { targetMemberIds: params.targetMemberIds } : {}),
      ...(entry.meta.protocol === 2
        ? {
            protocol: 2,
            membershipEpoch: entry.meta.membershipEpoch ?? 1,
            keyEpoch: entry.meta.keyEpoch ?? 1,
          }
        : {}),
    };
    const res = await this.request(entry.serverId, {
      op: 'group-post',
      groupId: params.groupId,
      payload: req,
    });
    let receipt = res.data as Partial<GroupStoredMsg> & { seq: number; dedup?: boolean; offlineBuffer?: OfflineBufferState };
    // A retry can refer to an older ciphertext and original send time. Read that
    // exact record instead of inventing a second local source for the same opKey.
    if (receipt.dedup && !receipt.ct) {
      const replay = await this.request(entry.serverId, { op: 'group-sync', groupId: params.groupId,
        payload: { groupId: params.groupId, storageVersion: 1, afterSeq: receipt.seq - 1, limit: 1, markRead: false, readMode: 'explicit' } });
      const original = (replay.data as { msgs?: GroupStoredMsg[] }).msgs?.find(message => message.seq === receipt.seq && message.opKey === req.opKey);
      if (!original) throw new Error('已发送记录暂未同步，请同步后重试原操作');
      receipt = { ...receipt, ...original };
    }
    // Legacy Relay receipts contain only seq. Rebuild our own accepted message from
    // the submitted ciphertext and established local membership, never a Relay ref.
    const localMember = entry.members.find(member => member.human && member.phoneId === this.identity?.accountId)
      ?? entry.members.find(member => member.human && member.ownerPhoneId === this.identity?.accountId)
      ?? (entry.members.filter(member => member.human).length === 1 ? entry.members.find(member => member.human) : undefined);
    const from = receipt.from ?? (localMember ? { memberId: localMember.memberId, name: localMember.name, human: true } : undefined);
    if (!from) throw new Error('无法确认消息发送身份，请先同步群成员');
    const stored: GroupStoredMsg & { offlineBuffer?: OfflineBufferState } = { ...receipt, seq: receipt.seq,
      ct: receipt.ct ?? ct, ts: receipt.ts ?? sentAt, from, opKey: receipt.opKey ?? req.opKey,
      membershipEpoch: receipt.membershipEpoch ?? req.membershipEpoch, targetMemberIds: receipt.targetMemberIds ?? req.targetMemberIds,
      replyTo: receipt.replyTo ?? req.replyTo, mentions: receipt.mentions ?? req.mentions };

    if (stored.offlineBuffer) entry.offlineBuffer = stored.offlineBuffer;
    if (stored.seq > entry.seq) {
      entry.seq = stored.seq;
      if (params.readMode !== 'explicit') entry.readSeq = stored.seq;
      this.persist();
    }
    return this.decryptMsg(params.groupId, stored) ?? {
      seq: stored.seq,
      messageRef: groupMessageReference(params.groupId, stored),
      ts: stored.ts,
      from: stored.from,
      text: params.text,
      ...(quote ? { quote } : {}),
      revoked: false,
      opKey: stored.opKey,
      ...(params.attachments?.length ? { attachments: params.attachments } : {}),
    };
  }

  async syncGroup(
    groupId: string,
    opts: { afterSeq?: number; limit?: number; markRead?: boolean; readMode?: 'explicit' } = {},
  ): Promise<{ entry: StoredGroupEntry; msgs: DecryptedGroupMsg[]; nextAfterSeq?: number }> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('群聊不存在');
    updateStorageMode(entry);
    if (entry.signedControl) return this.syncSignedGroup(groupId);
    const res = await this.request(entry.serverId, {
      op: 'group-sync',
      groupId,
      payload: {
        groupId,
        storageVersion: 1,
        ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
        limit: opts.limit ?? 50,
        markRead: opts.markRead ?? false,
        ...(opts.readMode ? { readMode: opts.readMode } : {}),
      },
    });
    const data = res.data as {
      msgs: GroupStoredMsg[];
      seq: number;
      members?: GroupMember[];
      meta?: GroupMeta;
      messengerApiVersion?: 1;
      storageMode?: 'legacy' | 'custody' | 'custody-v1';
      offlineBuffer?: OfflineBufferState;
      historyIncomplete?: boolean;
      gaps?: Array<{ from: number; to?: number }>;
    };
    if (data.offlineBuffer) entry.offlineBuffer = data.offlineBuffer;
    if (typeof data.historyIncomplete === 'boolean') entry.historyIncomplete = data.historyIncomplete;
    if (Array.isArray(data.gaps)) entry.historyGaps = data.gaps;
    if (data.meta) entry.meta = data.meta;
    updateStorageMode(entry, data.storageMode ?? 'legacy');
    if (data.members) entry.members = data.members;
    if (data.messengerApiVersion === 1) {
      entry.messengerApiVersion = 1;
    }
    if (typeof data.seq === 'number') entry.seq = Math.max(entry.seq, data.seq);
    if (opts.markRead && opts.readMode !== 'explicit') entry.readSeq = entry.seq;
    this.persist();

    if ((data.meta?.storageMode || data.storageMode) && !this.storageCapabilitiesReported.has(groupId)) {
      try {
        await this.request(entry.serverId, { op: 'group-storage-capabilities', groupId, payload: { custody: 1, readCoverage: 1 } });
        this.storageCapabilitiesReported.add(groupId);
      } catch { /* A legacy/mixed room remains readable until every member can upgrade. */ }
    }

    const msgs = (data.msgs ?? [])
      .map((m) => this.decryptMsg(groupId, m))
      .filter((m): m is DecryptedGroupMsg => m !== null);
    // Pagination follows transport envelopes, including ones that could not be decrypted.
    const nextAfterSeq = Math.max(opts.afterSeq ?? 0, ...(data.msgs ?? []).map(message => message.seq));
    return { entry, msgs, nextAfterSeq };
  }

  async ackGroup(groupId: string, upToSeq?: number, readMode?: 'explicit'): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) return;
    if (readMode === 'explicit') throw new Error('Use ackMessages with exact message coverage');
    const seq = upToSeq ?? entry.seq;
    await this.request(entry.serverId, {
      op: 'group-ack',
      groupId,
      payload: { groupId, upToSeq: seq, ...(readMode ? { readMode } : {}) },
    });
    entry.readSeq = Math.max(entry.readSeq, seq);
    this.persist();
  }

  /** Confirms the exact messages the caller read, preserving gaps and legacy state. */
  async ackMessages(groupId: string, seqs: number[], reason: 'human_read' | 'context_read' | 'backlog_archive' = 'human_read'): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry || entry.messengerApiVersion !== 1) throw new Error('Relay upgrade required for explicit read receipts');
    const unique = [...new Set(seqs)].filter(seq => Number.isSafeInteger(seq) && seq > 0 && seq <= entry.seq);
    if (unique.length !== new Set(seqs).size) throw new Error('Invalid read coverage');
    if (!unique.length) return;
    for (let offset = 0; offset < unique.length; offset += 512) {
      const batch = unique.slice(offset, offset + 512);
      await this.request(entry.serverId, { op: 'group-ack', groupId,
        payload: { groupId, readMode: 'explicit', upToSeq: 0, seqs: batch, reason } });
      const covered = new Set([...(entry.explicitReadSeqs ?? []), ...batch]);
      let contiguous = entry.explicitReadSeq ?? 0;
      while (covered.has(contiguous + 1)) { covered.delete(++contiguous); }
      entry.explicitReadSeq = contiguous;
      entry.explicitReadSeqs = [...covered].filter(seq => seq > contiguous).sort((a,b) => a-b);
      this.persist();
    }
  }

  async revokeMessage(groupId: string, seq: number): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('群聊不存在');
    await this.request(entry.serverId, {
      op: 'group-revoke',
      groupId,
      payload: { seq },
    });
  }

  async setMemberRole(groupId: string, memberId: string, role: string, description: string): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('群聊不存在');
    if (entry.signedControl) await this.loadSignedKeys(groupId);
    const keyB64 = this.keys[groupId];
    if (!keyB64) throw new Error('缺少群密钥');
    const roleCt = bytesToBase64(
      seal(base64ToBytes(keyB64), enc.encode(JSON.stringify({ role, description }))),
    );
    if (entry.signedControl) {
      const target = entry.members.find(member => member.memberId === memberId);
      if (!target) throw new Error('群成员不存在');
      await this.commitSignedMembers(groupId, entry.members.map(member => member.memberId === memberId
        ? { ...member, roleCt, roleRevision: (member.roleRevision ?? 0) + 1, roleKeyEpoch: entry.signedControl!.keyEpoch } : member), `role:${memberId}:${(target.roleRevision ?? 0) + 1}`);
      return;
    }
    const req: GroupRoleSetReq = {
      memberId,
      roleCt,
      expectedRevision: entry.meta.roleRevision ?? 0,
    };
    await this.request(entry.serverId, { op: 'group-role-set', groupId, payload: req });
  }

  memberRoles(groupId: string): Record<string, { role: string; description: string }> {
    const entry = this.registry[groupId], roles: Record<string, { role: string; description: string }> = {};
    for (const member of entry?.members ?? []) if (member.roleCt) {
      const key = this.keyHistory[groupId]?.[member.roleKeyEpoch ?? entry.meta.keyEpoch ?? 1] ?? this.keys[groupId];
      if (!key) continue;
      try { const value = JSON.parse(dec.decode(open(base64ToBytes(key), base64ToBytes(member.roleCt)))); if (typeof value.role === 'string' && typeof value.description === 'string') roles[member.botId ?? member.phoneId ?? member.memberId] = value; } catch { /* A not-yet-delivered epoch remains unavailable. */ }
    }
    return roles;
  }

  async rotateGroupKey(groupId: string): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) throw new Error('群聊不存在');
    if (entry.signedControl) return this.commitSignedMembers(groupId, [...entry.members], 'rotate');
    const newKey = randomBytes(32);
    const nextEpoch = (entry.meta.keyEpoch ?? 1) + 1;
    const slots = entry.members
      .filter((m) => !m.human && m.pubKey)
      .map((m) => ({
        memberId: m.memberId,
        slot: this.sealSlot(newKey, base64ToBytes(m.pubKey!)),
      }));
    const req: GroupKeyRotateReq = {
      membershipEpoch: entry.meta.membershipEpoch ?? 1,
      keyEpoch: nextEpoch,
      slots,
    };
    await this.request(entry.serverId, { op: 'group-key-rotate', groupId, payload: req });
    const newKeyB64 = bytesToBase64(newKey);
    this.keys[groupId] = newKeyB64;
    this.keyHistory[groupId] = { ...(this.keyHistory[groupId] ?? {}), [nextEpoch]: newKeyB64 };
    entry.meta = { ...entry.meta, keyEpoch: nextEpoch, keyRotationRequired: false };
    this.persist();
  }

  async dissolveGroup(groupId: string, authenticatedServerId?: string): Promise<void> {
    const entry = this.registry[groupId];
    const serverId = authenticatedServerId ?? entry?.serverId;
    if (!serverId) return;
    await this.request(serverId, { op: 'group-dissolve', groupId, payload: { groupId } });
    delete this.registry[groupId];
    delete this.keys[groupId];
    delete this.keyHistory[groupId];
    this.persist();
  }

  async purgeBotDm(groupId: string, memberId?: string): Promise<void> {
    const entry = this.registry[groupId];
    if (!entry) return;
    await this.request(entry.serverId, {
      op: 'group-bot-purge',
      groupId,
      payload: { groupId, ...(memberId ? { memberId } : {}) },
    });
    delete this.registry[groupId];
    delete this.keys[groupId];
    delete this.keyHistory[groupId];
    this.persist();
  }

  async setHireCode(serverId: string, groupId: string): Promise<GroupHireInfo> {
    const res = await this.request(serverId, { op: 'group-hire-set', groupId, payload: { groupId } });
    return res.data as GroupHireInfo;
  }

  async createExternalAgentCode(serverId: string, groupId: string): Promise<GroupAgentCodeInfo> {
    const res = await this.request(serverId, { op: 'group-agent-code-set', groupId, payload: { groupId } });
    return res.data as GroupAgentCodeInfo;
  }

  decryptMsg(groupId: string, stored: GroupStoredMsg): DecryptedGroupMsg | null {
    const messageRef = groupMessageReference(groupId, stored);
    if (stored.revokedAt) {
      return {
        ...(this.applicationEventIds.has(`${groupId}:${stored.seq}`) ? { applicationMessage: true } : {}),
        seq: stored.seq,
        messageRef,
        ts: stored.ts,
        from: stored.from,
        text: '消息已撤回',
        revoked: true,
        replyTo: stored.replyTo,
        mentions: stored.mentions,
        opKey: stored.opKey,
      };
    }
    const candidateKeys: string[] = [];
    if (stored.keyEpoch && this.keyHistory[groupId]?.[stored.keyEpoch]) {
      candidateKeys.push(this.keyHistory[groupId][stored.keyEpoch]);
    }
    if (this.keys[groupId]) candidateKeys.push(this.keys[groupId]);
    for (const hist of Object.values(this.keyHistory[groupId] ?? {})) {
      if (!candidateKeys.includes(hist)) candidateKeys.push(hist);
    }
    for (const keyB64 of candidateKeys) {
      try {
        const ptBytes = open(base64ToBytes(keyB64), base64ToBytes(stored.ct));
        const pt = JSON.parse(dec.decode(ptBytes)) as GroupPlaintext;
        const text = typeof pt.text === 'string' ? pt.text : '[不支持的消息类型]';
        const quote = parseMessageQuote(pt.kind === 'text' ? pt.quote : undefined);
        const mentions = parseMessageMentions('mentions' in pt ? pt.mentions : stored.mentions);
        const rawAttachments =
          pt.kind === 'text' && 'attachments' in pt && Array.isArray(pt.attachments)
            ? (pt.attachments as GroupWireAttachment[]).filter(
                (a): a is GroupWireAttachment => isBlobAttachment(a) || (
                  !!a &&
                  typeof a.id === 'string' &&
                  (a.kind === 'upload' || a.kind === 'artifact') &&
                  typeof a.botId === 'string' &&
                  typeof a.name === 'string' &&
                  typeof a.mime === 'string' &&
                  typeof a.size === 'number' &&
                  typeof a.hash === 'string'),
              ).map((a) => {
                if (a.kind === 'blob') return a;
                const mirrors = Array.isArray(a.mirrors)
                  ? a.mirrors.filter(
                      (m): m is { botId: string; id: string } =>
                        Boolean(m && typeof m.botId === 'string' && typeof m.id === 'string'),
                    )
                  : undefined;
                return mirrors?.length ? { ...a, mirrors } : { ...a, mirrors: undefined };
              })
            : undefined;
        const attachments = rawAttachments?.length ? rawAttachments : undefined;
        if ('application' in pt && pt.application) this.applicationEventIds.add(`${groupId}:${stored.seq}`);
        const tokenMeta =
          pt.kind === 'text' && 'tokenMeta' in pt && pt.tokenMeta
            ? (pt.tokenMeta as { totalTokens: number; durationSec: number; model?: string })
            : undefined;
        return {
          seq: stored.seq,
          messageRef,
          ts: 'sentAt' in pt && typeof pt.sentAt === 'number' ? pt.sentAt : stored.ts,
          from: stored.from,
          text,
          ...(quote ? { quote } : {}),
          membershipEpoch: stored.membershipEpoch,
          targetMemberIds: stored.targetMemberIds,
          ...('application' in pt && pt.application && typeof pt.application === 'object' && typeof (pt.application as { namespace?: unknown }).namespace === 'string' && Number.isInteger((pt.application as { version?: unknown }).version)
            ? { application: pt.application as { namespace: string; version: number; payload: unknown } } : {}),
          revoked: false,
          replyTo: stored.replyTo,
          mentions,
          opKey: stored.opKey,
          ...(attachments ? { attachments } : {}),
          tokenMeta,
          ...('recipientAccountIds' in pt && Array.isArray(pt.recipientAccountIds) ? { recipientAccountIds: pt.recipientAccountIds.filter((id: unknown): id is string => typeof id === 'string') } : {}),
        };
      } catch {
        // try next key epoch
      }
    }
    return null;
  }

  private sealSlot(groupKey: Uint8Array, memberPubKey: Uint8Array): string {
    const eph = generateKeyPair();
    const sk = sharedSecret(eph.privateKey, memberPubKey);
    const box = seal(sk, groupKey);
    const raw = new Uint8Array(eph.publicKey.length + box.length);
    raw.set(eph.publicKey, 0);
    raw.set(box, eph.publicKey.length);
    return bytesToBase64(raw);
  }

  private request(serverId: string, env: GroupEnvelope, timeoutMs = 12_000): Promise<GroupResult> {
    const send = this.senders.get(serverId);
    if (!send) return Promise.reject(new Error('目标电脑中继未连接'));
    const reqId = `gq_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`群操作超时 (${env.op})`));
      }, timeoutMs);
      this.pending.set(reqId, {
        serverId,
        resolve: (res) => {
          if (!res.ok) reject(new Error(typeof res.error === 'string' ? res.error : res.error?.message ?? `群操作失败 (${env.op})`));
          else resolve(res);
        },
        reject,
        timer,
      });
      try {
        send({ ...env, reqId });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private persist(): void {
    writeJson(KEYS_STORAGE, Object.fromEntries(Object.entries(this.keys).filter(([id]) => !this.registry[id]?.signedControl)));
    writeJson(KEY_HISTORY_STORAGE, Object.fromEntries(Object.entries(this.keyHistory).filter(([id]) => !this.registry[id]?.signedControl)));
    writeJson(REGISTRY_STORAGE, this.registry);
  }
}
