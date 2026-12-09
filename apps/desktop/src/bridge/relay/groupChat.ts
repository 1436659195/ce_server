import nacl from 'tweetnacl';
import { base64ToBytes, bytesToBase64 } from './base64';
import { generateKeyPair, open, seal, sharedSecret } from './crypto';

const enc = new TextEncoder();
const dec = new TextDecoder();

const KEYS_STORAGE = 'mori_desktop_group_keys';
const REGISTRY_STORAGE = 'mori_desktop_group_registry';

export interface StoredRoom {
  groupId: string;
  serverId: string;
  name: string;
  isDm: boolean;
  dmBotName?: string;
  dmBotId?: string;
  members: Array<{ memberId: string; name: string; botId?: string; human?: boolean; pubKey?: string }>;
  seq: number;
}

export interface DecryptedRoomMessage {
  groupId: string;
  seq: number;
  ts: number;
  fromName: string;
  fromBotId?: string;
  isMe: boolean;
  text: string;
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

function sealSlot(groupKey: Uint8Array, memberPubKey: Uint8Array): string {
  const eph = generateKeyPair();
  const sk = sharedSecret(eph.privateKey, memberPubKey);
  const box = seal(sk, groupKey);
  const raw = new Uint8Array(eph.publicKey.length + box.length);
  raw.set(eph.publicKey, 0);
  raw.set(box, eph.publicKey.length);
  return bytesToBase64(raw);
}

/**
 * Lightweight, wire-compatible E2E Group/DM Chat Engine over Tunnel FrameType.GroupFrame(9).
 * Compatible with ce-server relay + Mori V3 mobile app (`group-create`, `group-invite`,
 * `group-keyslot-set`, `group-post`, `group-sync`, `group-msg`, `group-meta`, `group-result`).
 */
export class DesktopGroupChat {
  private keys: Record<string, string>;
  private rooms: Record<string, StoredRoom>;
  private senders = new Map<string, (env: Record<string, unknown>) => void>();
  private pending = new Map<
    string,
    { serverId: string; resolve: (data: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private msgListeners = new Set<(msg: DecryptedRoomMessage) => void>();
  private metaListeners = new Set<() => void>();

  constructor() {
    this.keys = readJson<Record<string, string>>(KEYS_STORAGE, {});
    this.rooms = readJson<Record<string, StoredRoom>>(REGISTRY_STORAGE, {});
  }

  onMessage(cb: (msg: DecryptedRoomMessage) => void): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onMeta(cb: () => void): () => void {
    this.metaListeners.add(cb);
    return () => this.metaListeners.delete(cb);
  }

  attachServer(serverId: string, send: (env: Record<string, unknown>) => void): void {
    this.senders.set(serverId, send);
  }

  detachServer(serverId: string): void {
    this.senders.delete(serverId);
    for (const [reqId, p] of this.pending.entries()) {
      if (p.serverId === serverId) {
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        p.reject(new Error('中继连接已断开'));
      }
    }
  }

  listRooms(): StoredRoom[] {
    return Object.values(this.rooms);
  }

  getRoom(groupId: string): StoredRoom | undefined {
    return this.rooms[groupId];
  }

  clearAll(): void {
    this.keys = {};
    this.rooms = {};
    this.persist();
  }

  handleIncomingFrame(serverId: string, env: Record<string, unknown>): void {
    const op = String(env.op ?? '');
    if (op === 'group-result' && env.payload && typeof env.payload === 'object') {
      const res = env.payload as { ok?: boolean; reqId?: string; data?: unknown; error?: string | { message?: string } };
      const reqId = String(res.reqId ?? env.reqId ?? '');
      const p = this.pending.get(reqId);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(reqId);
        if (res.ok) {
          p.resolve(res.data);
        } else {
          const msg = typeof res.error === 'string' ? res.error : res.error?.message || '群操作失败';
          p.reject(new Error(msg));
        }
      }
      return;
    }

    if (op === 'group-msg' && typeof env.groupId === 'string' && env.payload && typeof env.payload === 'object') {
      const stored = env.payload as {
        seq: number;
        ts: number;
        ct: string;
        from?: { memberId?: string; name?: string; botId?: string; human?: boolean };
        revokedAt?: number;
      };
      const room = this.rooms[env.groupId];
      if (room && stored.seq > room.seq) {
        room.seq = stored.seq;
        this.persist();
      }
      const decrypted = this.decryptStored(env.groupId, stored);
      if (decrypted) {
        this.msgListeners.forEach((fn) => fn(decrypted));
      }
      return;
    }

    if (op === 'group-meta' && env.payload && typeof env.payload === 'object') {
      const ev = env.payload as {
        groupId?: string;
        event?: string;
        member?: { memberId: string; name: string; botId?: string; human?: boolean; pubKey?: string };
      };
      const gid = ev.groupId;
      if (!gid || !this.rooms[gid]) return;
      const room = this.rooms[gid];
      if (ev.event === 'member-joined' && ev.member) {
        if (!room.members.some((m) => m.memberId === ev.member!.memberId)) {
          room.members.push(ev.member);
        }
        if (ev.member.pubKey && !ev.member.human) {
          void this.sealAndSendKeyslot(room.serverId || serverId, gid, ev.member.memberId, ev.member.pubKey).catch(
            () => undefined,
          );
        }
        this.persist();
        this.metaListeners.forEach((fn) => fn());
      } else if (ev.event === 'member-left' && ev.member) {
        room.members = room.members.filter((m) => m.memberId !== ev.member!.memberId);
        this.persist();
        this.metaListeners.forEach((fn) => fn());
      }
    }
  }

  async createRoom(params: {
    serverId: string;
    name: string;
    ownerName: string;
    createdBy: string;
    isDm: boolean;
    dmBotName?: string;
    dmBotId?: string;
  }): Promise<StoredRoom> {
    const groupKey = nacl.randomBytes(32);
    const meta = {
      name: params.name,
      createdAt: Date.now(),
      createdBy: params.createdBy,
    };
    const data = (await this.request(params.serverId, {
      op: 'group-create',
      payload: { meta, ownerName: params.ownerName },
    })) as {
      groupId: string;
      snapshot?: { members?: StoredRoom['members']; seq?: number };
    };
    const groupId = data.groupId;
    this.keys[groupId] = bytesToBase64(groupKey);
    const room: StoredRoom = {
      groupId,
      serverId: params.serverId,
      name: params.name,
      isDm: params.isDm,
      dmBotName: params.dmBotName,
      dmBotId: params.dmBotId,
      members: data.snapshot?.members ?? [],
      seq: data.snapshot?.seq ?? 0,
    };
    this.rooms[groupId] = room;
    this.persist();
    return room;
  }

  async createInvite(serverId: string, groupId: string): Promise<{ code: string }> {
    return (await this.request(serverId, {
      op: 'group-invite',
      groupId,
      payload: { groupId },
    })) as { code: string };
  }

  async sealAndSendKeyslot(serverId: string, groupId: string, memberId: string, memberPubKeyB64: string): Promise<void> {
    const keyB64 = this.keys[groupId];
    if (!keyB64) return;
    const slot = sealSlot(base64ToBytes(keyB64), base64ToBytes(memberPubKeyB64));
    await this.request(serverId, {
      op: 'group-keyslot-set',
      groupId,
      payload: { groupId, memberId, slot },
    });
  }

  async postMessage(groupId: string, text: string, mentions: string[] = []): Promise<DecryptedRoomMessage> {
    const room = this.rooms[groupId];
    const keyB64 = this.keys[groupId];
    if (!room || !keyB64) throw new Error('会话密钥缺失');
    const sentAt = Date.now();
    const pt = {
      kind: 'text',
      sentAt,
      recipientAccountIds: room.members.filter((m) => !m.human).map((m) => m.botId ?? m.memberId),
      text,
      mentions,
      format: 'markdown',
    };
    const ct = bytesToBase64(seal(base64ToBytes(keyB64), enc.encode(JSON.stringify(pt))));
    const opKey = `desk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const data = (await this.request(room.serverId, {
      op: 'group-post',
      groupId,
      payload: {
        ct,
        storageVersion: 1,
        messageClass: 'text',
        opKey,
        readUpTo: room.seq,
        ...(mentions.length ? { mentions } : {}),
      },
    })) as { seq?: number; ts?: number };

    const seq = data?.seq ?? room.seq + 1;
    if (seq > room.seq) {
      room.seq = seq;
      this.persist();
    }
    return {
      groupId,
      seq,
      ts: data?.ts ?? sentAt,
      fromName: '我',
      isMe: true,
      text,
    };
  }

  async syncRoom(groupId: string): Promise<DecryptedRoomMessage[]> {
    const room = this.rooms[groupId];
    if (!room) return [];
    const data = (await this.request(room.serverId, {
      op: 'group-sync',
      groupId,
      payload: { groupId, storageVersion: 1, afterSeq: 0, limit: 100 },
    })) as {
      msgs?: Array<{
        seq: number;
        ts: number;
        ct: string;
        from?: { memberId?: string; name?: string; botId?: string; human?: boolean };
        revokedAt?: number;
      }>;
      snapshot?: { members?: StoredRoom['members']; seq?: number };
    };
    if (data.snapshot?.members) room.members = data.snapshot.members;
    if (typeof data.snapshot?.seq === 'number' && data.snapshot.seq > room.seq) room.seq = data.snapshot.seq;
    this.persist();
    const out: DecryptedRoomMessage[] = [];
    for (const raw of data.msgs ?? []) {
      const m = this.decryptStored(groupId, raw);
      if (m) out.push(m);
    }
    return out;
  }

  private decryptStored(
    groupId: string,
    stored: {
      seq: number;
      ts: number;
      ct: string;
      from?: { memberId?: string; name?: string; botId?: string; human?: boolean };
      revokedAt?: number;
    },
  ): DecryptedRoomMessage | null {
    if (stored.revokedAt) return null;
    const keyB64 = this.keys[groupId];
    if (!keyB64 || !stored.ct) return null;
    try {
      const ptBytes = open(base64ToBytes(keyB64), base64ToBytes(stored.ct));
      const pt = JSON.parse(dec.decode(ptBytes)) as { text?: string; sentAt?: number; application?: unknown };
      if (pt.application) return null; // skip internal control application frames
      if (typeof pt.text !== 'string' || !pt.text.trim()) return null;
      return {
        groupId,
        seq: stored.seq,
        ts: typeof pt.sentAt === 'number' ? pt.sentAt : stored.ts,
        fromName: stored.from?.name || (stored.from?.human ? '我' : '数字人'),
        fromBotId: stored.from?.botId,
        isMe: Boolean(stored.from?.human),
        text: pt.text,
      };
    } catch {
      return null;
    }
  }

  private request(serverId: string, env: Record<string, unknown>, timeoutMs = 12_000): Promise<unknown> {
    const send = this.senders.get(serverId);
    if (!send) return Promise.reject(new Error('电脑中继未连接'));
    const reqId = `dg_${Math.random().toString(36).slice(2, 10)}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`群操作超时 (${String(env.op)})`));
      }, timeoutMs);
      this.pending.set(reqId, { serverId, resolve, reject, timer });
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
    writeJson(KEYS_STORAGE, this.keys);
    writeJson(REGISTRY_STORAGE, this.rooms);
  }
}

export const desktopGroupChat = new DesktopGroupChat();
