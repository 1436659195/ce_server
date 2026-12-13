import { GroupEngine, type DecryptedGroupMsg, type StoredGroupEntry } from '../groups/groupEngine';
import type { GroupEnvelope, GroupMetaEvent, GroupWireAttachment } from '../relay/groupProtocol';
import { GroupMessagingClient } from './client';
import type { KeyPackageLite } from './keyPackages';
import { MemorySigningStorage, MessagingSigningVault } from './signingVault';

export interface MessagingAccountEntry {
  accountId: string;
  name: string;
  serverId: string;
  deviceId: string;
  legacyBotId?: string;
  disabled?: boolean;
  assistantDetached?: boolean;
}

export interface SigningContactRecord {
  name: string;
  ownerId: string;
  deviceId?: string;
  keyPackage: KeyPackageLite;
}

export interface RpcCaller {
  rpc<T = unknown>(req: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: boolean; data?: T; error?: string }>;
  isOpen: boolean;
}

const SIGNING_CONTACTS_KEY = 'ce_messaging_signing_contacts';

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

/**
 * Decoupled Desktop Messaging Service — wire-compatible with Mori V3 mobile app & CE MessagingHost:
 * - Independent communication accounts (`msg.accounts`)
 * - Signed Messaging Protocol 1 (`MessagingSigningVault` + `GroupEngine` + `GroupMessagingClient`)
 * - Owner custody host enrollment (`msg.custodyDeviceKeys` / `msg.custodyDeviceAuthorize`)
 * - Signed member KeyPackage authorization (`msg.deviceKeys` / `msg.deviceAuthorize`)
 * - Room join (`msg.join`), storage upgrade (`msg.prepareStorageUpgrade`), and executor unbind (`msg.executorUnbind`).
 */
export class DesktopMessagingService {
  private readonly ownerId: string;
  readonly signingVault: MessagingSigningVault;
  readonly groupEngine: GroupEngine;
  readonly client: GroupMessagingClient;

  private readonly accounts = new Map<string, MessagingAccountEntry>();
  private readonly custodyHosts = new Map<string, { deviceId: string; ownerId: string }>();
  private readonly custodyInFlight = new Map<string, Promise<void>>();
  private readonly signedDeviceAuthInFlight = new Map<string, Promise<void>>();
  private readonly signingContacts: Record<string, SigningContactRecord>;

  private readonly msgListeners = new Set<(groupId: string, msg: DecryptedGroupMsg) => void>();
  private readonly metaListeners = new Set<(event?: GroupMetaEvent) => void>();

  constructor(ownerId: string, displayName = '我') {
    this.ownerId = ownerId;
    this.signingContacts = readJson<Record<string, SigningContactRecord>>(SIGNING_CONTACTS_KEY, {});
    this.signingVault =
      typeof indexedDB === 'undefined'
        ? new MessagingSigningVault(ownerId, new MemorySigningStorage())
        : new MessagingSigningVault(ownerId);
    this.groupEngine = new GroupEngine({
      identity: { accountId: ownerId, vault: this.signingVault },
      onMessage: (groupId, msg) => {
        void this.client.ingest(groupId, msg).catch(() => undefined);
        this.msgListeners.forEach((cb) => cb(groupId, msg));
      },
      onMeta: (event) => {
        this.metaListeners.forEach((cb) => cb(event));
      },
    });
    this.client = new GroupMessagingClient(this.groupEngine, {
      accountId: ownerId,
      displayName: () => displayName,
    });
  }

  getOwnerId(): string {
    return this.ownerId;
  }

  onMessage(cb: (groupId: string, msg: DecryptedGroupMsg) => void): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onMeta(cb: (event?: GroupMetaEvent) => void): () => void {
    this.metaListeners.add(cb);
    return () => this.metaListeners.delete(cb);
  }

  attachServer(serverId: string, send: (env: GroupEnvelope) => void): void {
    this.groupEngine.attachServer(serverId, send);
  }

  detachServer(serverId: string): void {
    this.custodyHosts.delete(serverId);
    this.groupEngine.detachServer(serverId);
  }

  handleIncomingFrame(serverId: string, env: GroupEnvelope): void {
    this.groupEngine.handleIncomingFrame(serverId, env);
  }

  listRooms(): StoredGroupEntry[] {
    return this.groupEngine.listGroups();
  }

  getRoom(groupId: string): StoredGroupEntry | undefined {
    return this.groupEngine.getGroup(groupId);
  }

  listAccounts(): MessagingAccountEntry[] {
    return [...this.accounts.values()].filter((a) => !a.disabled);
  }

  getAccount(accountIdOrLegacy: string): MessagingAccountEntry | undefined {
    const direct = this.accounts.get(accountIdOrLegacy);
    if (direct) return direct;
    for (const acc of this.accounts.values()) {
      if (acc.legacyBotId === accountIdOrLegacy || acc.name === accountIdOrLegacy) return acc;
    }
    return undefined;
  }

  isCustodyReady(serverId: string): boolean {
    return this.custodyHosts.has(serverId);
  }

  /**
   * Independent communication account discovery (`msg.accounts`).
   * Runs BEFORE and WITHOUT depending on digital-person runtime availability.
   */
  async syncServerAccounts(serverId: string, tunnel: RpcCaller): Promise<MessagingAccountEntry[]> {
    if (!tunnel.isOpen) return [];
    const resp = await tunnel
      .rpc<
        Array<{
          id: string;
          name: string;
          deviceId: string;
          legacyBotId?: string;
          disabled?: boolean;
          assistantDetached?: boolean;
        }>
      >({ op: 'msg.accounts' }, 8000)
      .catch(() => null);

    if (!resp?.ok || !Array.isArray(resp.data)) return [];

    // Enroll this machine as an authenticated owner custody host in the background.
    void this.authorizeCustodyHost(serverId, tunnel).catch(() => undefined);

    // Replace accounts previously mapped to this serverId.
    for (const [id, existing] of this.accounts.entries()) {
      if (existing.serverId === serverId) this.accounts.delete(id);
    }

    const active: MessagingAccountEntry[] = [];
    for (const raw of resp.data) {
      const entry: MessagingAccountEntry = {
        accountId: raw.id,
        name: raw.name,
        serverId,
        deviceId: raw.deviceId,
        legacyBotId: raw.legacyBotId,
        disabled: raw.disabled,
        assistantDetached: raw.assistantDetached,
      };
      this.accounts.set(entry.accountId, entry);
      if (!entry.disabled) {
        active.push(entry);
        void this.prepareSigningContact(serverId, tunnel, entry.accountId).catch(() => undefined);
        for (const room of this.groupEngine.listGroups()) {
          if (room.signedControl && room.members.some((m) => m.botId === entry.accountId || m.memberId === entry.accountId)) {
            void this.authorizeSignedDevice(serverId, tunnel, entry.accountId, room.groupId).catch(() => undefined);
          }
        }
      }
    }
    return active;
  }

  async authorizeCustodyHost(serverId: string, tunnel: RpcCaller): Promise<void> {
    if (this.custodyHosts.has(serverId) || this.custodyInFlight.has(serverId)) return;
    const job = (async () => {
      if (!tunnel.isOpen) return;
      const result = await this.groupEngine.authorizeCustody(serverId);
      if (!result.authorized || result.ownerId !== this.ownerId || !tunnel.isOpen) return;

      const keysResp = await tunnel.rpc<{
        ownerId: string;
        deviceId: string;
        accountId: string;
        serial: number;
        signingPublicKey: string;
        encryptionPublicKey: string;
      }>({ op: 'msg.custodyDeviceKeys' }, 8000);
      const keys = keysResp.data;
      if (
        !keysResp.ok ||
        !keys ||
        keys.ownerId !== this.ownerId ||
        keys.deviceId !== result.deviceId ||
        keys.accountId !== `custody:${result.deviceId}`
      ) {
        return;
      }

      const ownerSigningPublicKey = await this.signingVault.ownerSigningPublicKey();
      await this.groupEngine.pinOwnerSigningRoot(serverId, ownerSigningPublicKey);
      const certificate = await this.signingVault.authorizeDevice({
        accountId: keys.accountId,
        deviceId: keys.deviceId,
        serial: keys.serial,
        signingPublicKey: keys.signingPublicKey,
        encryptionPublicKey: keys.encryptionPublicKey,
      });
      const authResp = await tunnel.rpc<{ authorized: boolean }>(
        { op: 'msg.custodyDeviceAuthorize', certificate, ownerSigningPublicKey },
        8000,
      );
      if (authResp.ok && authResp.data?.authorized) {
        this.custodyHosts.set(serverId, { deviceId: result.deviceId, ownerId: result.ownerId });
        this.metaListeners.forEach((cb) => cb());
      }
    })();

    this.custodyInFlight.set(serverId, job);
    try {
      await job;
    } finally {
      this.custodyInFlight.delete(serverId);
    }
  }

  async authorizeSignedDevice(serverId: string, tunnel: RpcCaller, accountId: string, roomId: string): Promise<void> {
    const key = JSON.stringify([serverId, accountId, roomId]);
    const existing = this.signedDeviceAuthInFlight.get(key);
    if (existing) return existing;

    const job = (async () => {
      if (!tunnel.isOpen) throw new Error('请先连接通信账号所在的电脑');
      const result = await tunnel.rpc<{
        accountId: string;
        ownerId: string;
        deviceId: string;
        memberId?: string;
        signingPublicKey: string;
        encryptionPublicKey: string;
        serial: number;
      }>({ op: 'msg.deviceKeys', accountId, roomId }, 8000);

      const device = result.data;
      if (!result.ok || !device || device.ownerId !== this.ownerId || device.accountId !== accountId || !device.memberId) {
        throw new Error(result.error || '成员签名设备尚未就绪');
      }

      const certificate = await this.signingVault.authorizeDevice({
        accountId: device.memberId,
        deviceId: device.deviceId,
        signingPublicKey: device.signingPublicKey,
        encryptionPublicKey: device.encryptionPublicKey,
        serial: device.serial,
      });
      const authorized = await tunnel.rpc<{ authorized: boolean; keyPackage: KeyPackageLite }>(
        {
          op: 'msg.deviceAuthorize',
          accountId,
          roomId,
          certificate,
          ownerSigningPublicKey: await this.signingVault.ownerSigningPublicKey(),
        },
        8000,
      );
      if (!authorized.ok || !authorized.data?.authorized || !authorized.data.keyPackage) {
        throw new Error(authorized.error || '成员签名授权尚未完成');
      }
      await this.groupEngine.publishKeyPackage(serverId, authorized.data.keyPackage);
      this.groupEngine.setMemberSigningDevice(roomId, device.memberId, device.deviceId);

      const acc = this.accounts.get(accountId);
      this.signingContacts[accountId] = {
        name: acc?.name ?? accountId,
        ownerId: this.ownerId,
        deviceId: acc?.deviceId ?? this.custodyHosts.get(serverId)?.deviceId,
        keyPackage: authorized.data.keyPackage,
      };
      writeJson(SIGNING_CONTACTS_KEY, this.signingContacts);
    })();

    this.signedDeviceAuthInFlight.set(key, job);
    try {
      await job;
    } catch (err) {
      this.signedDeviceAuthInFlight.delete(key);
      throw err;
    }
  }

  async prepareSigningContact(serverId: string, tunnel: RpcCaller, accountId: string): Promise<void> {
    if (!tunnel.isOpen) return;
    const result = await tunnel.rpc<{
      ownerId: string;
      memberships?: Array<{ roomId: string; memberId: string }>;
      keyPackages?: Array<{ roomId: string; keyPackage: KeyPackageLite }>;
    }>({ op: 'msg.deviceKeys', accountId }, 8000);
    if (!result.ok || result.data?.ownerId !== this.ownerId) return;

    const validPkgs = (result.data.keyPackages ?? []).filter((item) => item.keyPackage.expiresAt > Date.now());
    if (validPkgs.length > 0) {
      for (const item of validPkgs) {
        await this.groupEngine.publishKeyPackage(serverId, item.keyPackage);
      }
      const acc = this.accounts.get(accountId);
      this.signingContacts[accountId] = {
        name: acc?.name ?? accountId,
        ownerId: this.ownerId,
        deviceId: acc?.deviceId ?? this.custodyHosts.get(serverId)?.deviceId,
        keyPackage: validPkgs[0].keyPackage,
      };
      writeJson(SIGNING_CONTACTS_KEY, this.signingContacts);
    } else {
      for (const membership of result.data.memberships ?? []) {
        await this.authorizeSignedDevice(serverId, tunnel, accountId, membership.roomId);
      }
    }
  }

  async createRoom(params: {
    serverId: string;
    name: string;
    dmBotId?: string;
  }): Promise<StoredGroupEntry> {
    const entry = await this.groupEngine.createGroup({
      serverId: params.serverId,
      name: params.name,
      ownerName: '我',
      createdBy: this.ownerId,
      protocol: 2,
    });
    if (params.dmBotId) {
      this.groupEngine.setDmBotId(entry.groupId, params.dmBotId);
    }
    return entry;
  }

  async createInvite(serverId: string, groupId: string) {
    return this.groupEngine.createInvite(serverId, groupId);
  }

  /**
   * Decoupled communication join (`msg.join` on non-signed rooms; `addSignedMember` on signed rooms).
   */
  async joinAccountToRoom(
    roomId: string,
    accountId: string,
    getTunnel: (serverId: string) => RpcCaller | null,
  ): Promise<void> {
    const entry = this.groupEngine.getGroup(roomId);
    if (!entry) throw new Error('会话不存在');

    const acc = this.getAccount(accountId);
    const targetServerId = acc?.serverId ?? entry.serverId;
    const tunnel = getTunnel(targetServerId);

    if (entry.signedControl) {
      if (tunnel?.isOpen) {
        await this.prepareSigningContact(targetServerId, tunnel, acc?.accountId ?? accountId);
      }
      const contact = this.signingContacts[acc?.accountId ?? accountId];
      if (!contact || contact.keyPackage.expiresAt <= Date.now()) {
        throw new Error('该成员的通信名片尚未就绪，请先连接其电脑完成设备授权');
      }
      await this.groupEngine.addSignedMember(roomId, { accountId: acc?.accountId ?? accountId, ...contact });
      return;
    }

    if (!tunnel?.isOpen) throw new Error(`通信账号 ${accountId} 所在电脑未在线`);
    const invite = await this.groupEngine.createInvite(entry.serverId, roomId);
    const res = await tunnel.rpc({
      op: 'msg.join',
      accountId: acc?.accountId ?? accountId,
      code: invite.code,
      roomId,
    });
    if (!res.ok) throw new Error(res.error || '邀请加入通信房间失败');
    await this.groupEngine.syncGroup(roomId, { markRead: false, readMode: 'explicit' }).catch(() => undefined);
  }

  async upgradeRoomStorage(roomId: string, getTunnel: (serverId: string) => RpcCaller | null): Promise<void> {
    const entry = this.groupEngine.getGroup(roomId);
    if (!entry) throw new Error('会话不存在');
    await this.groupEngine.syncGroup(roomId, { markRead: false, readMode: 'explicit' });
    if (entry.storageMode === 'custody') return;

    const tunnel = getTunnel(entry.serverId);
    if (!tunnel?.isOpen) throw new Error('请先连接本机或目标电脑以完成离线托管');
    try {
      const prepared = await tunnel.rpc<{ throughSeq: number; inventoryDigest: string; deviceId: string }>(
        { op: 'msg.prepareStorageUpgrade', roomId },
        15_000,
      );
      if (!prepared.ok || !prepared.data) throw new Error(prepared.error || '离线托管准备失败');
      await this.groupEngine.upgradeRoomStorage(roomId, prepared.data);
    } catch (err) {
      const recovered = await this.groupEngine.syncGroup(roomId, { markRead: false, readMode: 'explicit' });
      if (recovered.entry.storageMode !== 'custody') throw err;
    }
    this.metaListeners.forEach((cb) => cb());
  }

  async enableSignedMessaging(roomId: string, getTunnel: (serverId: string) => RpcCaller | null): Promise<void> {
    const entry = this.groupEngine.getGroup(roomId);
    if (!entry) throw new Error('会话不存在');
    if (entry.meta.createdBy !== this.ownerId) throw new Error('只有群主能开启签名通信');
    if (entry.storageMode !== 'custody') {
      await this.upgradeRoomStorage(roomId, getTunnel);
    }
    for (const member of entry.members.filter((m) => !m.human)) {
      const accountId = member.botId ?? member.memberId;
      const acc = this.getAccount(accountId);
      const serverId = acc?.serverId ?? entry.serverId;
      const tunnel = getTunnel(serverId);
      if (tunnel?.isOpen) {
        await this.authorizeSignedDevice(serverId, tunnel, acc?.accountId ?? accountId, roomId);
      }
    }
    await this.groupEngine.enableSignedMessaging(roomId);
    this.metaListeners.forEach((cb) => cb());
  }

  async postMessage(
    roomId: string,
    text: string,
    mentions?: string[],
    opts?: { attachments?: GroupWireAttachment[]; opKey?: string },
  ): Promise<DecryptedGroupMsg> {
    const posted = await this.groupEngine.postMessage({
      groupId: roomId,
      text,
      mentions,
      ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      opKey: opts?.opKey ?? crypto.randomUUID(),
      readMode: 'explicit',
    });
    await this.client.ingest(roomId, posted).catch(() => undefined);
    return posted;
  }

  async revokeMessage(roomId: string, opts: { eventId?: string; seq?: number }): Promise<DecryptedGroupMsg | null> {
    if (opts.eventId) {
      const tombstone = await this.groupEngine.revokeSignedMessage(roomId, opts.eventId);
      await this.client.ingest(roomId, tombstone).catch(() => undefined);
      return tombstone;
    }
    if (opts.seq !== undefined) {
      await this.groupEngine.revokeMessage(roomId, opts.seq);
    }
    return null;
  }

  async syncRoom(roomId: string): Promise<DecryptedGroupMsg[]> {
    const entry = this.groupEngine.getGroup(roomId);
    if (!entry) return [];
    const synced = await this.groupEngine.syncGroup(roomId, {
      afterSeq: 0,
      limit: 200,
      markRead: false,
      readMode: 'explicit',
    });
    for (const m of synced.msgs) {
      await this.client.ingest(roomId, m).catch(() => undefined);
    }
    const stored = await this.client.store.read(roomId).catch(() => synced.msgs);
    return stored.length > 0 ? stored : synced.msgs;
  }

  async markRoomRead(roomId: string, msgs: DecryptedGroupMsg[]): Promise<void> {
    const entry = this.groupEngine.getGroup(roomId);
    if (!entry || msgs.length === 0) return;
    if (entry.signedControl) {
      const eventIds = msgs.map((m) => m.eventId).filter((id): id is string => Boolean(id));
      if (eventIds.length > 0) {
        await this.groupEngine.ackSignedMessages(roomId, eventIds, 'human_read').catch(() => undefined);
      }
      return;
    }
    if (entry.messengerApiVersion === 1) {
      const seqs = msgs.map((m) => m.seq).filter((n) => n > 0);
      if (seqs.length > 0) {
        await this.groupEngine.ackMessages(roomId, seqs, 'human_read').catch(() => undefined);
      }
    } else {
      const maxSeq = msgs.reduce((m, x) => Math.max(m, x.seq), 0);
      if (maxSeq > 0) {
        await this.groupEngine.ackGroup(roomId, maxSeq).catch(() => undefined);
      }
    }
  }

  /**
   * Decoupled executor unbind (`msg.executorUnbind`): detaches digital-person runtime
   * while keeping the communication account and all chat history intact!
   */
  async unbindExecutor(accountId: string, tunnel: RpcCaller): Promise<boolean> {
    if (!tunnel.isOpen) throw new Error('目标电脑未在线');
    const acc = this.getAccount(accountId);
    const resolvedId = acc?.accountId ?? accountId;
    const res = await tunnel.rpc<{ accountId: string; unbound: boolean; assistantDetached?: boolean }>(
      { op: 'msg.executorUnbind', accountId: resolvedId },
      10_000,
    );
    if (!res.ok || res.data?.unbound !== true) {
      throw new Error(res.error || '解绑执行器失败');
    }
    if (acc) {
      acc.assistantDetached = true;
    }
    return true;
  }

  clearAll(): void {
    this.accounts.clear();
    this.custodyHosts.clear();
    this.client.lock();
    try {
      localStorage.removeItem('ce_group_keys');
      localStorage.removeItem('ce_group_registry');
      localStorage.removeItem('ce_group_key_history');
      localStorage.removeItem('ce_messaging_owner_pins');
      localStorage.removeItem(SIGNING_CONTACTS_KEY);
    } catch {
      // ignore
    }
  }
}
