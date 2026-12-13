import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { localCeBridge } from '@/bridge/localCeBridge';
import { machineTunnelHub, type LiveDirEntry } from '@/bridge/machineSync';
import type { DecryptedGroupMsg, StoredGroupEntry } from '@/bridge/groups/groupEngine';
import type { MessagingAccountEntry } from '@/bridge/messaging/desktopMessagingService';
import { parseConnectionCode } from '@/bridge/relay/qrParse';
import { terminalStreams } from '@/bridge/relay/terminalStreams';
import { ALL_FELT_SRCS, FELT_AVATARS } from '@/data/avatars';
import type {
  BotPermissionsInfo,
  BotPolicyInfo,
  CeDaemonState,
  CeServiceStatus,
  ChatMessage,
  ChatThread,
  DeliverableDoc,
  DigitalPerson,
  EngineKind,
  FileFolderGroup,
  MachineNode,
  ModalKind,
  PageId,
  PairedDevice,
  TerminalSession,
  TodoItem,
  WorkbenchActiveTab,
  WorkspaceFile,
} from '@/types/mori';
import { deriveServiceNotice, type ServiceNotice } from '@/state/serviceNotice';
import { mapAutomations, toggleAutomationWithRetry } from '@/state/botAutomations';
import {
  ATTACHMENT_MAX_BYTES,
  AttachmentDraftCache,
  IMAGE_MAX_BYTES,
  claimUploadedBlob,
  readManifestBytes,
  unwrapVaultResponse,
  uploadBlindBlob,
  type VaultHost,
} from '@/bridge/attachments/vaultTransport';
import type { GroupAttachmentV2 } from '@/bridge/attachments/blobProtocol';
import { groupMessageReference } from '@/bridge/messaging/messageReference';

const SAVED_REMOTES_KEY = 'mori_desktop_saved_remotes';
const UNLOCKED_SESSION_KEY = 'mori_desktop_unlocked_session';

function nowHHMM(ts?: number): string {
  const d = ts ? new Date(ts) : new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function randomPin(): string {
  const n = Math.floor(100000 + Math.random() * 900000);
  const s = String(n);
  return `${s.slice(0, 3)} ${s.slice(3)}`;
}

function hasUnlockedSession(): boolean {
  try {
    return Boolean(localStorage.getItem(UNLOCKED_SESSION_KEY));
  } catch {
    return false;
  }
}

function persistUnlockedSession(meta: { unlockedBy?: string }): void {
  try {
    localStorage.setItem(UNLOCKED_SESSION_KEY, JSON.stringify({ ...meta, at: Date.now() }));
  } catch {
    // ignore
  }
}

function clearUnlockedSession(): void {
  try {
    localStorage.removeItem(UNLOCKED_SESSION_KEY);
  } catch {
    // ignore
  }
}

function stableAvatarFor(seed: string, avatarId?: string): string {
  if (avatarId) {
    const hit = FELT_AVATARS.find((a) => a.id === avatarId || a.src === avatarId);
    if (hit) return hit.src;
  }
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return ALL_FELT_SRCS[hash % ALL_FELT_SRCS.length];
}

function avatarIdFromSrc(src: string): string {
  const hit = FELT_AVATARS.find((a) => a.src === src);
  return hit?.id ?? 'felt-01';
}

function guessLang(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TypeScript',
    js: 'JavaScript',
    jsx: 'JavaScript',
    json: 'JSON',
    md: 'Markdown',
    rs: 'Rust',
    py: 'Python',
    sh: 'Shell',
    ps1: 'PowerShell',
    css: 'CSS',
    html: 'HTML',
    yaml: 'YAML',
    yml: 'YAML',
    toml: 'TOML',
  };
  return map[ext] || 'Text';
}

function formatSize(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function formatTokCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function createEmptyLocalMachine(): MachineNode {
  return {
    id: 'local-pc',
    name: '本机电脑',
    kind: 'local',
    shell: 'PowerShell',
    conn: '连接中...',
    defaultDir: '/',
    liveConnected: false,
    metrics: { cpu: 0, mem: 0, disk: 0 },
    terminals: [],
    files: [],
  };
}

function mapRootListingToGroups(entries: LiveDirEntry[]): FileFolderGroup[] {
  const dirs = entries
    .filter((e) => e.type === 'directory' && !e.name.startsWith('.') && e.name !== 'node_modules')
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = entries
    .filter((e) => e.type === 'file')
    .sort((a, b) => a.name.localeCompare(b.name));

  const groups: FileFolderGroup[] = [];
  if (files.length > 0) {
    groups.push({
      folder: '/',
      path: '',
      open: true,
      loaded: true,
      items: files.map((f) => ({
        path: f.path,
        name: f.name,
        lang: guessLang(f.name),
        size: formatSize(f.size),
        content: '',
        loaded: false,
      })),
    });
  }
  for (const d of dirs.slice(0, 32)) {
    groups.push({
      folder: d.name,
      path: d.path,
      open: false,
      loaded: false,
      items: [],
    });
  }
  return groups;
}

function mapStoredRoomToThread(entry: StoredGroupEntry, existing?: ChatThread): ChatThread {
  const nonHumans = entry.members.filter((m) => !m.human);
  const isDm = Boolean(entry.dmBotId || (entry.meta.name.startsWith('私聊') && nonHumans.length <= 1));
  const dmBotId = entry.dmBotId ?? nonHumans[0]?.botId ?? nonHumans[0]?.memberId;
  const dmTitle = nonHumans[0]?.name || entry.meta.name.replace(/^私聊\s*·\s*/, '');
  return {
    id: entry.groupId,
    serverId: entry.serverId,
    type: isDm ? 'dm' : 'group',
    name: isDm ? dmTitle : entry.meta.name,
    botId: isDm ? dmBotId : undefined,
    signedMessaging: Boolean(entry.signedControl),
    storageMode: entry.storageMode,
    tag: isDm
      ? entry.signedControl
        ? { text: '签名通信', cls: 'pine' }
        : undefined
      : entry.signedControl
        ? { text: '签名群', cls: 'pine' }
        : { text: '协作群', cls: 'group' },
    time: existing?.time ?? '',
    previewText: existing?.previewText ?? '',
    unread: existing?.unread ?? 0,
    working: existing?.working ?? false,
    memberIds: nonHumans.map((m) => m.botId ?? m.memberId),
    messages: existing?.messages ?? [],
  };
}

function mapDecryptedToChatMessage(groupId: string, msg: DecryptedGroupMsg): ChatMessage {
  const ownerId = machineTunnelHub.messaging.getOwnerId();
  const isMe = msg.from.memberId === ownerId;
  const id = msg.eventId ?? `seq_${groupId}_${msg.seq}`;
  const blobAttachments = (msg.attachments ?? []).filter(
    (a): a is import('@/bridge/attachments/blobProtocol').GroupAttachmentV2 => a.kind === 'blob',
  );
  return {
    id,
    eventId: msg.eventId,
    seq: msg.seq,
    revoked: msg.revoked,
    side: isMe ? 'self' : 'peer',
    botId: msg.from.botId ?? msg.from.memberId,
    fromName: isMe ? '我' : msg.from.name,
    time: nowHHMM(msg.ts),
    text: msg.revoked ? (isMe ? '你撤回了一条消息' : `${msg.from.name} 撤回了一条消息`) : msg.text,
    read: isMe,
    ...(blobAttachments.length
      ? {
          attachments: blobAttachments.map((m) => ({
            name: m.name,
            mime: m.mime,
            size: m.plainSize,
            manifest: m,
          })),
        }
      : {}),
  };
}

export function getAllFilesOfMachine(machine: MachineNode): WorkspaceFile[] {
  return machine.files.flatMap((g) => g.items);
}

interface DesktopContextValue {
  locked: boolean;
  page: PageId;
  setPage: (p: PageId) => void;
  lockApp: () => void;
  unlockWithPin: (inputPin: string) => boolean;
  unlockFromPairedPhone: () => void;

  daemon: CeDaemonState | null;
  serviceRunning: boolean;
  pin: string;
  refreshPin: () => Promise<void>;
  restartService: () => Promise<void>;
  toggleServiceRunning: () => Promise<void>;
  logoutAll: () => void;

  messagingAccounts: MessagingAccountEntry[];
  threads: ChatThread[];
  activeThreadId: string;
  setActiveThreadId: (id: string) => void;
  sendMessage: (threadId: string, text: string) => Promise<void>;
  /** 发送附件/图片（vault 盲传密文 + 加密消息带 manifest + 成功后 claim）。失败会抛出可读错误，opKey 可复用实现幂等重试 */
  sendFileMessage: (
    threadId: string,
    text: string,
    file: File,
    opts?: { onProgress?: (ratio: number) => void; cancelled?: () => boolean; opKey?: string },
  ) => Promise<void>;
  /** 下载并解密消息附件（校验通过后落盘），返回 objectURL */
  downloadMessageAttachment: (threadId: string, manifest: GroupAttachmentV2) => Promise<string>;
  revokeMessage: (threadId: string, msgId: string) => Promise<void>;
  inviteBotToGroup: (threadId: string, botId: string) => Promise<void>;
  upgradeRoomStorage: (threadId: string) => Promise<void>;
  enableSignedMessaging: (threadId: string) => Promise<void>;

  todos: TodoItem[];
  decideTodo: (id: string, decision: 'approved' | 'rejected') => Promise<void>;
  totalUnread: number;

  bots: DigitalPerson[];
  activeBotId: string;
  setActiveBotId: (id: string) => void;
  getBot: (id: string) => DigitalPerson | undefined;
  swapBotAvatar: (botId: string, avatarSrc: string) => Promise<void>;
  addMemoryRule: (botId: string, rule: string) => Promise<void>;
  toggleBotCron: (botId: string, idx: number) => Promise<void>;
  unbindBotExecutor: (botId: string) => Promise<void>;
  /** 数字人权限策略（按 botId 缓存；null=尚未加载） */
  botPolicyMap: Record<string, BotPolicyInfo>;
  loadBotPolicy: (botId: string) => Promise<BotPolicyInfo | null>;
  /** 写入完整权限结构（不含目录），返回服务端规范化后的策略 */
  saveBotPolicy: (botId: string, permissions: BotPermissionsInfo) => Promise<{ ok: boolean; error?: string }>;
  /** 修改独立数字人工作目录（chat.botDirectory + expectedRevision） */
  changeBotDirectory: (botId: string, directory: string) => Promise<{ ok: boolean; error?: string }>;
  createDigitalPerson: (input: { name: string; role: string; engine: EngineKind; machineId: string; avatar: string }) => Promise<void>;
  createGroupChat: (input: { name: string; memberIds: string[] }) => Promise<void>;
  openDmWithBot: (botId: string) => Promise<void>;
  openBotDossier: (botId: string) => void;

  machines: MachineNode[];
  activeMachineId: string;
  activeMachine: MachineNode;
  selectMachine: (machineId: string) => void;
  openFilesByMachine: Record<string, string[]>;
  activeTabByMachine: Record<string, WorkbenchActiveTab>;
  toggleFolder: (machineId: string, folderIdx: number) => void;
  openFileTab: (machineId: string, path: string) => void;
  closeFileTab: (machineId: string, path: string) => void;
  selectTerminalTab: (machineId: string, termId: number) => void;
  createTerminal: (input: { name: string; cwd: string }) => Promise<void>;
  clearTerminal: (machineId: string, termId: number) => void;
  sendLiveTerminalData: (machineId: string, remoteSid: string, data: string) => void;
  resizeLiveTerminal: (machineId: string, remoteSid: string, rows: number, cols: number, finger?: string) => void;
  connectMachineByCode: (rawCode: string, pairPin: string) => boolean;

  pairedDevices: PairedDevice[];
  disconnectDevice: (deviceId: string) => Promise<void>;

  modal: ModalKind;
  openModal: (kind: ModalKind) => void;
  closeModal: () => void;
  previewDoc: DeliverableDoc | null;
  openDocPreview: (doc: DeliverableDoc) => void;

  toast: string | null;
  showToast: (msg: string) => void;

  /** 本机后台服务启动状态提示（null=一切正常，不打扰） */
  serviceNotice: ServiceNotice | null;
  /** 手动重试启动本机后台服务（界面上「重试启动」入口） */
  retryServiceStart: () => Promise<void>;
}

const DesktopContext = createContext<DesktopContextValue | null>(null);

export const DesktopProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const attachmentDraftsRef = useRef(new AttachmentDraftCache());
  // First launch starts LOCKED so the user scans QR with Mori mobile app to unlock.
  const [locked, setLocked] = useState<boolean>(() => !hasUnlockedSession());
  const [page, setPageState] = useState<PageId>('messages');
  const [daemon, setDaemon] = useState<CeDaemonState | null>(null);
  const [serviceRunning, setServiceRunning] = useState<boolean>(false);
  const [pin, setPin] = useState<string>('');

  // 100% REAL DATA — decoupled messaging accounts + rooms + optional digital-person runtimes.
  const [messagingAccounts, setMessagingAccounts] = useState<MessagingAccountEntry[]>([]);
  const [bots, setBots] = useState<DigitalPerson[]>([]);
  const [todos, setTodos] = useState<TodoItem[]>([]);
  const [threads, setThreads] = useState<ChatThread[]>(() =>
    machineTunnelHub.messaging.listRooms().map((r) => mapStoredRoomToThread(r)),
  );
  const [activeThreadId, setActiveThreadIdState] = useState<string>(
    () => machineTunnelHub.messaging.listRooms()[0]?.groupId ?? '',
  );
  const [activeBotId, setActiveBotId] = useState<string>('');

  const [machines, setMachines] = useState<MachineNode[]>(() => {
    const local = createEmptyLocalMachine();
    try {
      const raw = localStorage.getItem(SAVED_REMOTES_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as Array<{
          id: string;
          name: string;
          relay: NonNullable<MachineNode['relay']>;
          pairPin?: string;
        }>;
        if (Array.isArray(saved)) {
          const extras: MachineNode[] = saved.map((s) => ({
            id: s.id,
            name: s.name,
            kind: 'remote',
            shell: s.relay.platform?.toLowerCase().includes('win') ? 'PowerShell' : 'zsh',
            conn: 'E2E 隧道连接中...',
            spec: s.relay.platform || '远程电脑',
            defaultDir: '/',
            relay: s.relay,
            pairPin: s.pairPin,
            liveConnected: false,
            metrics: { cpu: 0, mem: 0, disk: 0 },
            terminals: [],
            files: [],
          }));
          return [local, ...extras];
        }
      }
    } catch {
      // ignore
    }
    return [local];
  });
  const [activeMachineId, setActiveMachineId] = useState<string>('local-pc');
  const [openFilesByMachine, setOpenFilesByMachine] = useState<Record<string, string[]>>({});
  const [activeTabByMachine, setActiveTabByMachine] = useState<Record<string, WorkbenchActiveTab>>({});
  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>([]);

  const [modal, setModal] = useState<ModalKind>(null);
  const [previewDoc, setPreviewDoc] = useState<DeliverableDoc | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const hydratedMachinesRef = useRef<Set<string>>(new Set());
  const initialPhoneIdsRef = useRef<Set<string> | null>(null);
  const autoCreatedTermRef = useRef<Set<string>>(new Set());

  // 本机后台服务启动跟踪：Rust 侧探测/拉起/等待就绪的状态推送 + 界面提示派生
  const [serviceStatus, setServiceStatus] = useState<CeServiceStatus | null>(null);
  const relayFailPollsRef = useRef(0);
  const userStoppedRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const rebuildThreadsFromMessaging = useCallback(() => {
    const rooms = machineTunnelHub.messaging.listRooms();
    setThreads((prev) => {
      const byId = new Map(prev.map((t) => [t.id, t]));
      return rooms.map((r) => mapStoredRoomToThread(r, byId.get(r.groupId)));
    });
  }, []);

  const mergeIncomingMessage = useCallback((groupId: string, msg: DecryptedGroupMsg) => {
    if (msg.applicationMessage) return; // hide internal runtime control frames from chat bubbles
    const mapped = mapDecryptedToChatMessage(groupId, msg);
    const timeStr = mapped.time ?? nowHHMM(msg.ts);
    setThreads((prev) => {
      const exists = prev.some((t) => t.id === groupId);
      const room = machineTunnelHub.messaging.getRoom(groupId);
      const list = exists ? prev : room ? [mapStoredRoomToThread(room), ...prev] : prev;
      return list.map((t) => {
        if (t.id !== groupId) return t;
        const idx = t.messages.findIndex(
          (m) => (mapped.eventId && m.eventId === mapped.eventId) || (mapped.seq && m.seq === mapped.seq),
        );
        const nextMsgs =
          idx >= 0
            ? t.messages.map((m, i) => (i === idx ? mapped : m))
            : [...t.messages, mapped];
        const preview = mapped.revoked
          ? mapped.text ?? '消息已撤回'
          : t.type === 'group' && mapped.side !== 'self'
            ? `${mapped.fromName}：${mapped.text ?? ''}`
            : mapped.text ?? '';
        return {
          ...t,
          signedMessaging: Boolean(room?.signedControl) || t.signedMessaging,
          storageMode: room?.storageMode ?? t.storageMode,
          time: timeStr,
          previewText: preview,
          unread: idx >= 0 || mapped.side === 'self' ? t.unread : t.unread + 1,
          messages: nextMsgs,
        };
      });
    });
  }, []);

  // Subscribe to live incoming Signed/Legacy GroupEngine messages & meta changes
  useEffect(() => {
    const unsubMsg = machineTunnelHub.messaging.onMessage((gid, msg) => mergeIncomingMessage(gid, msg));
    const unsubMeta = machineTunnelHub.messaging.onMeta(() => rebuildThreadsFromMessaging());
    return () => {
      unsubMsg();
      unsubMeta();
    };
  }, [mergeIncomingMessage, rebuildThreadsFromMessaging]);

  /**
   * Hydrate REAL machine state in decoupled order:
   * 1. Independent communication accounts (`msg.accounts`) + owner custody enrollment (works even with `--communication-only`!)
   * 2. Real terminals + real file tree + real host metrics
   * 3. Optional digital-person runtime (`chat.roster` / `chat.botRuntime` / `chat.botPolicy`)
   * 4. Sync persisted encrypted rooms (Signed Messaging Protocol 1 + v2)
   */
  const hydrateLiveMachine = useCallback(
    async (machineId: string, machineName: string) => {
      const tunnel = machineTunnelHub.get(machineId);
      // Step 1: Decoupled communication accounts & custody enrollment (independent of bot runtime)
      const commAccounts = tunnel
        ? await machineTunnelHub.messaging.syncServerAccounts(machineId, tunnel).catch(() => [])
        : [];
      setMessagingAccounts(machineTunnelHub.messaging.listAccounts());

      // Step 2: Real workbench & optional digital-person roster
      const [termsRaw, rootEntries, metrics, agents] = await Promise.all([
        machineTunnelHub.listTerminals(machineId).catch(() => null),
        machineTunnelHub.listDir(machineId, '').catch(() => null),
        machineTunnelHub.sampleMetrics(machineId).catch(() => null),
        machineTunnelHub.fetchRoster(machineId).catch(() => []),
      ]);

      // Auto-spawn real Terminal #1 if this workspace has 0 live terminals yet
      let terms = termsRaw;
      if (terms && terms.length === 0 && !autoCreatedTermRef.current.has(machineId)) {
        autoCreatedTermRef.current.add(machineId);
        const created = await machineTunnelHub.createTerminal(machineId, '/').catch(() => null);
        if (created) {
          terms = [{ name: created.name, finger: created.finger, cwd: '/' }];
        }
      }

      const mappedTerms: TerminalSession[] = (terms ?? []).map((t, idx) => {
        const numeric = /^\d+$/.test(t.name) ? Number(t.name) : idx + 1;
        return {
          id: numeric,
          name: /^\d+$/.test(t.name) ? '' : t.name,
          cwd: t.cwd || '/',
          remoteSid: t.name,
          finger: t.finger,
          lines: [],
        };
      });

      const resolvedName = metrics?.hostname || machineName;

      setMachines((prev) =>
        prev.map((m) => {
          if (m.id !== machineId) return m;
          const nextFiles = rootEntries ? mapRootListingToGroups(rootEntries) : m.files;
          const nextMetrics = metrics
            ? {
                cpu: Math.round(metrics.cpuPct),
                mem: metrics.memTotalGb > 0 ? Math.round((metrics.memUsedGb / metrics.memTotalGb) * 100) : 0,
                disk: Math.round(metrics.diskUsedPct),
              }
            : m.metrics;
          return {
            ...m,
            name: resolvedName,
            shell:
              metrics?.platform === 'Windows'
                ? 'PowerShell'
                : metrics?.platform === 'macOS'
                  ? 'zsh'
                  : metrics?.platform === 'Linux'
                    ? 'bash'
                    : m.shell,
            liveConnected: true,
            conn: m.kind === 'local' ? '127.0.0.1 · E2E 已连接' : 'E2E 隧道已连接',
            metrics: nextMetrics,
            terminals: terms !== null ? mappedTerms : m.terminals,
            files: nextFiles,
          };
        }),
      );

      if (mappedTerms.length > 0) {
        setActiveTabByMachine((prev) => ({
          ...prev,
          [machineId]: prev[machineId] ?? { kind: 'term', id: mappedTerms[0].id },
        }));
      }

      if (rootEntries) {
        setOpenFilesByMachine((prev) => {
          if (prev[machineId]?.length) return prev;
          const firstFile = rootEntries.find((e) => e.type === 'file');
          return { ...prev, [machineId]: firstFile ? [firstFile.path] : [] };
        });
      }

      // Step 3: Merge digital-person runtime with independent communication accounts
      const realBots: DigitalPerson[] = [];
      const realTodos: TodoItem[] = [];
      const matchedAccountIds = new Set<string>();

      for (const ag of agents) {
        const [rt, approvals] = await Promise.all([
          machineTunnelHub.fetchBotRuntime(machineId, ag.name).catch(() => null),
          machineTunnelHub.fetchBotApprovals(machineId, ag.name).catch(() => []),
        ]);
        const linkedAcc = commAccounts.find(
          (a) => a.name === ag.name || (rt?.settings?.botId && (a.accountId === rt.settings.botId || a.legacyBotId === rt.settings.botId)),
        );
        if (linkedAcc) matchedAccountIds.add(linkedAcc.accountId);
        const detached = Boolean(rt?.assistantDetached || linkedAcc?.assistantDetached);

        const botId = linkedAcc?.accountId || rt?.settings?.botId || `${machineId}:${ag.name}`;
        const rawPlat = String(ag.platform || rt?.settings?.model || '').toLowerCase();
        const engine: EngineKind = rawPlat.includes('codex')
          ? 'Codex'
          : rawPlat.includes('gemini')
            ? 'Gemini'
            : 'Claude Code';
        const totalTok = (rt?.tasks ?? []).reduce((s, t) => s + (t.tokens?.totalTokens ?? 0), 0);
        const totalCost = (rt?.tasks ?? []).reduce((s, t) => s + (t.tokens?.estCostUsd ?? 0), 0);
        const activeTask = !detached && (rt?.tasks ?? []).some((t) => t.state === 'running' || t.state === 'queued');

        realBots.push({
          id: botId,
          accountId: linkedAcc?.accountId ?? botId,
          detached,
          name: ag.name,
          engine,
          avatar: stableAvatarFor(ag.name, rt?.settings?.avatarId),
          machine: resolvedName,
          machineId,
          working: activeTask,
          role: detached
            ? '已解绑执行器 · 独立通信账号'
            : rt?.onboarding?.guidance?.role ||
              rt?.settings?.scope ||
              rt?.settings?.profile ||
              `${resolvedName} 数字人`,
          kpis: {
            tokens: formatTokCount(totalTok),
            tasks: String((rt?.tasks ?? []).filter((t) => t.state === 'completed').length),
            cost: `$${totalCost.toFixed(2)}`,
          },
          deliverables: (rt?.tasks ?? []).slice(0, 10).map((t) => ({
            title: t.title || t.goal || t.summary || '任务',
            meta: `${nowHHMM(t.updatedAt)} · ${resolvedName}`,
            status: t.state === 'completed' ? '已完成' : t.state === 'running' ? '进行中' : t.state || '处理中',
            cls: t.state === 'completed' ? 'pine' : t.state === 'running' ? 'indigo' : 'neutral',
          })),
          memories: (rt?.memory?.active ?? []).map((m) => m.text || m.prompt || '').filter(Boolean),
          crons: mapAutomations(rt?.automations),
          perms: {
            cwd: ag.cwd || '/',
            access: detached ? '仅通信（执行器已解绑）' : '读写 + 终端',
            autoRead: !detached,
            confirmWrite: true,
            hosts: [{ name: resolvedName, badge: '主工作机', cls: 'pine' }],
          },
        });

        if (!detached) {
          for (const ap of approvals) {
            realTodos.push({
              id: `ap:${machineId}:${ag.name}:${ap.id}`,
              botId,
              botName: ag.name,
              machineId,
              approvalId: ap.id,
              source: resolvedName,
              title: `${ag.name} 请求执行操作`,
              kv: [
                ['操作', ap.operation || ap.tool || 'execute'],
                ['摘要', ap.summary || '待确认'],
                ['电脑', resolvedName],
              ],
              status: 'pending',
            });
          }
        }
      }

      // Include pure/detached communication accounts from `msg.accounts` not in `chat.roster`
      for (const acc of commAccounts) {
        if (matchedAccountIds.has(acc.accountId) || acc.disabled) continue;
        realBots.push({
          id: acc.accountId,
          accountId: acc.accountId,
          detached: acc.assistantDetached !== false,
          name: acc.name,
          engine: 'Claude Code',
          avatar: stableAvatarFor(acc.name),
          machine: resolvedName,
          machineId,
          working: false,
          role: '独立通信账号（未绑定执行器）',
          kpis: { tokens: '0', tasks: '0', cost: '$0.00' },
          deliverables: [],
          memories: [],
          crons: [],
          perms: {
            cwd: '/',
            access: '仅通信',
            autoRead: false,
            confirmWrite: true,
            hosts: [{ name: resolvedName, badge: '通信宿主', cls: 'neutral' }],
          },
        });
      }

      setBots((prev) => {
        const others = prev.filter((b) => b.machineId !== machineId);
        return [...others, ...realBots];
      });
      if (realBots.length > 0) {
        setActiveBotId((cur) => cur || realBots[0].id);
      }

      setTodos((prev) => {
        const others = prev.filter((t) => t.machineId !== machineId);
        return [...others, ...realTodos];
      });

      // Step 4: Sync persisted E2E/Signed rooms hosted on this machine
      rebuildThreadsFromMessaging();
      for (const room of machineTunnelHub.messaging.listRooms()) {
        if (room.serverId !== machineId) continue;
        const msgs = await machineTunnelHub.messaging.syncRoom(room.groupId).catch(() => []);
        for (const m of msgs) mergeIncomingMessage(room.groupId, m);
      }
    },
    [mergeIncomingMessage, rebuildThreadsFromMessaging],
  );

  const attachMachineTunnel = useCallback(
    (machineId: string, machineName: string, relay: NonNullable<MachineNode['relay']>, pairPin?: string) => {
      machineTunnelHub.ensure(machineId, relay, {
        pairPin,
        onStatusChange: (connected) => {
          setMachines((prev) =>
            prev.map((m) => (m.id === machineId ? { ...m, liveConnected: connected } : m)),
          );
          if (connected && !hydratedMachinesRef.current.has(machineId)) {
            hydratedMachinesRef.current.add(machineId);
            void hydrateLiveMachine(machineId, machineName);
          }
        },
        onPairRejected: (reason) => {
          showToast(reason === 'pin_mismatch' ? `${machineName} 配对 PIN 不正确` : `${machineName} 尚未授权配对`);
        },
        onTermGone: (sid) => {
          setMachines((prev) =>
            prev.map((m) =>
              m.id !== machineId
                ? m
                : { ...m, terminals: m.terminals.filter((t) => t.remoteSid !== sid) },
            ),
          );
        },
      });
    },
    [hydrateLiveMachine, showToast],
  );

  // Poll live local ce daemon, sync real QR/PIN/paired devices, and auto-unlock on phone scan
  useEffect(() => {
    let active = true;
    const syncDaemon = async () => {
      const state = await localCeBridge.getState();
      if (!active) return;
      setDaemon(state);
      if (!state?.running) {
        relayFailPollsRef.current = 0;
        setServiceRunning(false);
        return;
      }

      // 中继连通性：连续多次都未连上才提示（慢启动/慢连不误报）
      relayFailPollsRef.current = state.wsConnected === false ? relayFailPollsRef.current + 1 : 0;

      setServiceRunning(true);
      if (state.pin && /^\d{6}$/.test(state.pin)) {
        setPin(`${state.pin.slice(0, 3)} ${state.pin.slice(3)}`);
      }

      const myDeskId = machineTunnelHub.getDeviceId();
      const onlinePhones = (state.phones ?? []).filter((p) => p.id !== myDeskId);
      if (initialPhoneIdsRef.current === null) {
        initialPhoneIdsRef.current = new Set(onlinePhones.map((p) => p.id));
      } else if (locked) {
        const newlyConnectedPhone = onlinePhones.find((p) => !initialPhoneIdsRef.current!.has(p.id));
        if (state.localDesktop?.unlocked || newlyConnectedPhone) {
          persistUnlockedSession({ unlockedBy: newlyConnectedPhone?.name || state.localDesktop?.unlockedBy });
          setLocked(false);
          showToast(newlyConnectedPhone?.name ? `已由「${newlyConnectedPhone.name}」扫码解锁` : '已解锁本机工作区');
        }
      }

      if (state.connectionCode) {
        const parsed = parseConnectionCode(state.connectionCode);
        if (parsed) {
          setMachines((prev) =>
            prev.map((m) =>
              m.id === 'local-pc'
                ? {
                    ...m,
                    name: parsed.name || m.name,
                    defaultDir: state.workdir || m.defaultDir,
                    relay: parsed,
                    pairPin: state.pin,
                  }
                : m,
            ),
          );
          if (!locked) {
            attachMachineTunnel('local-pc', parsed.name || '本机电脑', parsed, state.pin);
          }
        }
      }

      if (Array.isArray(state.paired)) {
        const liveDevices: PairedDevice[] = state.paired.map((d) => ({
          id: d.id,
          name: d.name || (d.kind === 'desktop' ? '本机电脑' : d.id),
          role: d.kind === 'desktop' ? '当前电脑' : d.authorizedBy ? '副设备' : '手机端',
          roleCls: d.kind === 'desktop' || d.authorizedBy ? 'neutral' : 'pine',
          detail: d.workspaceId ? `工作区 ${d.workspaceId.slice(0, 8)} · 已配对` : '已配对',
          removable: d.id !== myDeskId,
        }));
        setPairedDevices(liveDevices);
      }
    };

    void syncDaemon();
    const timer = window.setInterval(() => void syncDaemon(), 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [attachMachineTunnel, locked, showToast]);

  // 订阅 Rust 侧后台服务启动跟踪状态（启动失败/超时/就绪），挂载时补拉一次最近状态
  useEffect(() => {
    let unlisten = () => {};
    let active = true;
    void localCeBridge.fetchServiceStatus().then((status) => {
      if (active && status) setServiceStatus(status);
    });
    void localCeBridge.subscribeServiceStatus((payload) => setServiceStatus(payload)).then((fn) => {
      unlisten = fn;
    });
    return () => {
      active = false;
      unlisten();
    };
  }, []);

  // Connect saved remote machines on startup (once unlocked)
  useEffect(() => {
    if (locked) return;
    for (const m of machines) {
      if (m.kind === 'remote' && m.relay) {
        attachMachineTunnel(m.id, m.name, m.relay, m.pairPin);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked]);

  useEffect(() => {
    return () => {
      machineTunnelHub.closeAll();
    };
  }, []);

  // Live host metrics polling (every 4s) for active machine
  useEffect(() => {
    const timer = window.setInterval(async () => {
      if (!machineTunnelHub.isConnected(activeMachineId)) return;
      const metrics = await machineTunnelHub.sampleMetrics(activeMachineId).catch(() => null);
      if (!metrics) return;
      setMachines((prev) =>
        prev.map((m) =>
          m.id !== activeMachineId
            ? m
            : {
                ...m,
                metrics: {
                  cpu: Math.round(metrics.cpuPct),
                  mem: metrics.memTotalGb > 0 ? Math.round((metrics.memUsedGb / metrics.memTotalGb) * 100) : 0,
                  disk: Math.round(metrics.diskUsedPct),
                },
              },
        ),
      );
    }, 4000);
    return () => window.clearInterval(timer);
  }, [activeMachineId]);

  useEffect(() => {
    let unlisten = () => {};
    void localCeBridge
      .subscribeTrayEvents({
        onLock: () => {
          clearUnlockedSession();
          setLocked(true);
        },
        onRestarted: () => showToast('本机服务已重启，终端保持在线'),
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => unlisten();
  }, [showToast]);

  const setPage = useCallback((p: PageId) => {
    setPageState(p);
  }, []);

  const lockApp = useCallback(() => {
    clearUnlockedSession();
    const myDeskId = machineTunnelHub.getDeviceId();
    initialPhoneIdsRef.current = new Set((daemon?.phones ?? []).filter((p) => p.id !== myDeskId).map((p) => p.id));
    setLocked(true);
  }, [daemon?.phones]);

  const unlockWithPin = useCallback(
    (inputPin: string): boolean => {
      const cleanInput = inputPin.replace(/\s+/g, '');
      const cleanTarget = pin.replace(/\s+/g, '');
      if (!cleanTarget || cleanInput !== cleanTarget) {
        showToast('PIN 码不正确');
        return false;
      }
      persistUnlockedSession({ unlockedBy: 'local-pin' });
      setLocked(false);
      setPageState('messages');
      showToast('已解锁本机工作区');
      return true;
    },
    [pin, showToast],
  );

  const unlockFromPairedPhone = useCallback(() => {
    persistUnlockedSession({ unlockedBy: daemon?.phones?.[0]?.name || 'paired-phone' });
    setLocked(false);
    setPageState('messages');
    showToast('已进入本机工作区');
  }, [daemon?.phones, showToast]);

  const refreshPin = useCallback(async () => {
    const nextFormatted = randomPin();
    const digits = nextFormatted.replace(/\s+/g, '');
    setPin(nextFormatted);
    if (daemon?.running) {
      await localCeBridge.updatePin(digits);
    }
    showToast('配对码已刷新');
  }, [daemon?.running, showToast]);

  const restartService = useCallback(async () => {
    if (daemon?.running) await localCeBridge.restart();
    showToast('本机服务已重启，终端保持在线');
  }, [daemon?.running, showToast]);

  const toggleServiceRunning = useCallback(async () => {
    if (serviceRunning) {
      if (daemon?.running) await localCeBridge.stop();
      machineTunnelHub.close('local-pc');
      hydratedMachinesRef.current.delete('local-pc');
      setServiceRunning(false);
      setMachines((prev) => prev.map((m) => (m.id === 'local-pc' ? { ...m, liveConnected: false, terminals: [] } : m)));
      userStoppedRef.current = true;
      setServiceStatus(null);
      showToast('本机服务已停止');
    } else {
      userStoppedRef.current = false;
      const res = await localCeBridge.start();
      if (res.ok === false) {
        setServiceStatus({ phase: 'start-failed', detail: res.error });
        showToast('本机后台服务启动失败');
      } else {
        setServiceStatus({ phase: 'starting' });
        showToast('正在启动本机后台服务…');
      }
    }
  }, [daemon?.running, serviceRunning, showToast]);

  // 「重试启动」入口：与开机自动启动共用同一条 Rust 跟踪路径（探测→按需拉起→等就绪→状态回报）
  const retryServiceStart = useCallback(async () => {
    userStoppedRef.current = false;
    setServiceStatus({ phase: 'starting' });
    const res = await localCeBridge.start();
    if (res.ok === false) {
      setServiceStatus({ phase: 'start-failed', detail: res.error });
      showToast('本机后台服务启动失败');
    }
  }, [showToast]);

  const serviceNotice = useMemo(
    () => deriveServiceNotice(daemon, serviceStatus, relayFailPollsRef.current, userStoppedRef.current),
    [daemon, serviceStatus],
  );

  const logoutAll = useCallback(() => {
    machineTunnelHub.closeAll();
    machineTunnelHub.messaging.clearAll();
    hydratedMachinesRef.current.clear();
    clearUnlockedSession();
    try {
      localStorage.removeItem(SAVED_REMOTES_KEY);
    } catch {
      // ignore
    }
    setMachines([createEmptyLocalMachine()]);
    setMessagingAccounts([]);
    setBots([]);
    setThreads([]);
    setTodos([]);
    setActiveThreadIdState('');
    setActiveBotId('');
    setActiveMachineId('local-pc');
    setOpenFilesByMachine({});
    setActiveTabByMachine({});
    setLocked(true);
    showToast('已退出登录');
  }, [showToast]);

  const getBot = useCallback((id: string) => bots.find((b) => b.id === id || b.accountId === id), [bots]);

  const setActiveThreadId = useCallback((id: string) => {
    setActiveThreadIdState(id);
    setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, unread: 0 } : t)));
    if (id && id !== 'todo-inbox') {
      void machineTunnelHub.messaging.syncRoom(id).then((msgs) => {
        for (const m of msgs) mergeIncomingMessage(id, m);
        void machineTunnelHub.messaging.markRoomRead(id, msgs);
      }).catch(() => undefined);
    }
  }, [mergeIncomingMessage]);

  const sendMessage = useCallback(
    async (threadId: string, rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      if (!machineTunnelHub.messaging.getRoom(threadId)) {
        showToast('该会话尚未绑定加密通信房间');
        return;
      }
      const mentions = Array.from(text.matchAll(/@([\u4e00-\u9fa5A-Za-z0-9_]+)/g)).map((m) => m[1]);
      try {
        const sent = await machineTunnelHub.messaging.postMessage(threadId, text, mentions);
        mergeIncomingMessage(threadId, sent);
      } catch (e) {
        showToast(`发送失败：${(e as Error).message}`);
      }
    },
    [mergeIncomingMessage, showToast],
  );

  /** 在线的授权存储机 = 所有已连上的电脑隧道（只有密文跨这些通道） */
  const openVaultHosts = useCallback((): VaultHost[] => {
    const hosts: VaultHost[] = [];
    for (const m of machines) {
      const t = machineTunnelHub.get(m.id);
      if (!t?.isOpen) continue;
      hosts.push({
        call: async <T,>(body: Record<string, unknown>, timeoutMs?: number) => {
          const res = await t.rpc<T>(body, timeoutMs ?? 30000);
          return unwrapVaultResponse<T>(res, '附件托管操作失败');
        },
      });
    }
    return hosts;
  }, [machines]);

  /**
   * 发送附件/图片：先盲传密文到在线授权存储机（vault.begin/chunk/finish），再随加密消息
   * 发送 manifest（postMessage 与 signedEvent 两条路径都带 attachments），发送成功后
   * vault.claim。上传完成 ≠ 已发出；失败保留 opKey 供原样重试（服务端按 opKey 幂等）。
   */
  const sendFileMessage = useCallback(
    async (
      threadId: string,
      rawText: string,
      file: File,
      opts?: { onProgress?: (ratio: number) => void; cancelled?: () => boolean; opKey?: string },
    ): Promise<void> => {
      const text = rawText.trim();
      if (!machineTunnelHub.messaging.getRoom(threadId)) {
        throw new Error('该会话尚未绑定加密通信房间');
      }
      if (file.size > ATTACHMENT_MAX_BYTES) throw new Error('每个附件最多 10 MiB');
      const mime = file.type || 'application/octet-stream';
      if (mime.startsWith('image/') && file.size > IMAGE_MAX_BYTES) throw new Error('用于识图的图片最多 4 MiB');
      const hosts = openVaultHosts();
      if (!hosts.length) throw new Error('没有在线的授权存储机：请确认本机后台服务已连接后再发附件');
      const opKey = opts?.opKey ?? crypto.randomUUID();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const signature = JSON.stringify([threadId, text, file.name, file.size, file.lastModified, mime]);
      const { manifest, drafts } = await attachmentDraftsRef.current.prepare(opKey, signature, () => uploadBlindBlob({
        bytes,
        name: file.name,
        mime,
        roomId: threadId,
        hosts,
        requestId: opKey,
        cancelled: opts?.cancelled,
        onProgress: opts?.onProgress,
      }));
      if (opts?.cancelled?.()) {
        await Promise.allSettled(drafts.map((d) => d.host.call({ op: 'vault.cancel', token: d.token, uploadId: d.uploadId })));
        attachmentDraftsRef.current.remove(opKey);
        throw new Error('已取消发送');
      }
      const mentions = Array.from(text.matchAll(/@([一-龥A-Za-z0-9_]+)/g)).map((m) => m[1]);
      const sent = await machineTunnelHub.messaging.postMessage(threadId, text || file.name, mentions, {
        attachments: [manifest],
        opKey,
      });
      mergeIncomingMessage(threadId, sent);
      attachmentDraftsRef.current.remove(opKey);
      const messageRef = groupMessageReference(threadId, sent);
      // 认领失败不影响「已发出」：尽力重试几次，最终失败仅提示
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await Promise.all(drafts.map((d) => claimUploadedBlob(d, messageRef)));
          return;
        } catch {
          if (attempt === 2) showToast('消息已发出，但附件保存确认失败，附件可能过期');
          else await new Promise((r) => setTimeout(r, 3000));
        }
      }
    },
    [mergeIncomingMessage, openVaultHosts, showToast],
  );

  /** 下载并解密附件：校验长度/密文 hash/明文 hash，全部通过才落盘 */
  const downloadMessageAttachment = useCallback(
    async (threadId: string, manifest: GroupAttachmentV2): Promise<string> => {
      const bytes = await readManifestBytes({
        manifest, roomId: threadId, hosts: openVaultHosts(),
        readRange: (capability, offset, length) => machineTunnelHub.messaging.groupEngine.readVaultRange(threadId, {
          deviceId: capability.deviceId, token: capability.token, offset, length,
        }),
      });
      const blob = new Blob([bytes.slice().buffer as ArrayBuffer], { type: manifest.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = manifest.name || 'attachment';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      return url;
    },
    [openVaultHosts],
  );

  const revokeMessage = useCallback(
    async (threadId: string, msgId: string) => {
      const thread = threads.find((t) => t.id === threadId);
      const target = thread?.messages.find((m) => m.id === msgId);
      if (!target || target.revoked) return;
      try {
        const tombstone = await machineTunnelHub.messaging.revokeMessage(threadId, {
          eventId: target.eventId,
          seq: target.seq,
        });
        if (tombstone) {
          mergeIncomingMessage(threadId, tombstone);
        } else {
          setThreads((prev) =>
            prev.map((t) =>
              t.id !== threadId
                ? t
                : {
                    ...t,
                    messages: t.messages.map((m) =>
                      m.id === msgId ? { ...m, revoked: true, text: '你撤回了一条消息' } : m,
                    ),
                  },
            ),
          );
        }
        showToast('消息已撤回');
      } catch (e) {
        showToast(`撤回失败：${(e as Error).message}`);
      }
    },
    [mergeIncomingMessage, showToast, threads],
  );

  const inviteBotToGroup = useCallback(
    async (threadId: string, botId: string) => {
      const bot = getBot(botId);
      if (!bot) return;
      try {
        await machineTunnelHub.messaging.joinAccountToRoom(
          threadId,
          bot.accountId ?? bot.id,
          (sid) => machineTunnelHub.get(sid),
        );
        rebuildThreadsFromMessaging();
        showToast(`已邀请 ${bot.name} 加入群聊`);
      } catch (e) {
        showToast(`邀请失败：${(e as Error).message}`);
      }
    },
    [getBot, rebuildThreadsFromMessaging, showToast],
  );

  const upgradeRoomStorage = useCallback(
    async (threadId: string) => {
      try {
        await machineTunnelHub.messaging.upgradeRoomStorage(threadId, (sid) => machineTunnelHub.get(sid));
        rebuildThreadsFromMessaging();
        showToast('已开启离线托管存储');
      } catch (e) {
        showToast(`开启托管失败：${(e as Error).message}`);
      }
    },
    [rebuildThreadsFromMessaging, showToast],
  );

  const enableSignedMessaging = useCallback(
    async (threadId: string) => {
      try {
        await machineTunnelHub.messaging.enableSignedMessaging(threadId, (sid) => machineTunnelHub.get(sid));
        rebuildThreadsFromMessaging();
        showToast('已升级为签名通信协议 v1');
      } catch (e) {
        showToast(`开启签名通信失败：${(e as Error).message}`);
      }
    },
    [rebuildThreadsFromMessaging, showToast],
  );

  const decideTodo = useCallback(
    async (id: string, decision: 'approved' | 'rejected') => {
      const todo = todos.find((t) => t.id === id);
      if (todo?.machineId && todo.botName && todo.approvalId) {
        const ok = await machineTunnelHub.approveBotTool(
          todo.machineId,
          todo.botName,
          todo.approvalId,
          decision === 'approved',
        );
        if (!ok) {
          showToast('审批提交失败，请检查本机连接');
          return;
        }
      }
      setTodos((prev) => prev.map((t) => (t.id === id ? { ...t, status: decision } : t)));
      showToast(decision === 'approved' ? '已同意执行' : '已拒绝申请');
    },
    [showToast, todos],
  );

  const swapBotAvatar = useCallback(
    async (botId: string, avatarSrc: string) => {
      const bot = getBot(botId);
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, avatar: avatarSrc } : b)));
      if (bot?.machineId && !bot.detached) {
        await machineTunnelHub.updateBotAvatar(bot.machineId, bot.name, avatarIdFromSrc(avatarSrc));
      }
      showToast('已更新数字人形象');
    },
    [getBot, showToast],
  );

  const addMemoryRule = useCallback(
    async (botId: string, rule: string) => {
      const trimmed = rule.trim();
      if (!trimmed) return;
      const bot = getBot(botId);
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, memories: [trimmed, ...b.memories] } : b)));
      if (bot?.machineId && !bot.detached) {
        await machineTunnelHub.addBotMemory(bot.machineId, bot.name, trimmed, bot.id);
      }
      showToast('已添加记忆规则');
    },
    [getBot, showToast],
  );

  // 定时开关：走 chat.botAutomationControl（requestId 幂等 + expectedRevision 冲突重取），
  // 成功后以服务端返回的 automations 刷新该数字人列表；失败提示原因，不本地假翻转。
  const toggleBotCron = useCallback(
    async (botId: string, idx: number) => {
      const bot = getBot(botId);
      const item = bot?.crons?.[idx];
      if (!bot?.machineId || !item?.id) {
        showToast('该电脑未连接或定时任务信息缺失，无法修改');
        return;
      }
      if (bot.detached) {
        showToast('独立通信账号没有可管理的定时任务');
        return;
      }
      const requestId = crypto.randomUUID();
      const result = await toggleAutomationWithRetry(
        {
          toggle: (target, req) =>
            machineTunnelHub.toggleBotAutomation(bot.machineId!, bot.accountId ?? bot.id, target, req),
          fetchLatest: async () => {
            const rt = await machineTunnelHub
              .fetchBotRuntime(bot.machineId!, bot.name)
              .catch(() => null);
            return (rt?.automations ?? []).map((a) => ({
              id: a.id,
              revision: a.revision,
              enabled: a.status === 'enabled',
            }));
          },
        },
        { id: item.id, revision: item.revision, enabled: !item.on },
        requestId,
      );
      if (!result.ok) {
        showToast(result.error || '操作失败，请稍后重试');
        return;
      }
      const nextCrons = mapAutomations(result.automations);
      setBots((prev) => prev.map((b) => (b.id !== botId ? b : { ...b, crons: nextCrons })));
      showToast(nextCrons.find((c) => c.id === item.id)?.on ? '定时任务已开启' : '定时任务已暂停');
    },
    [getBot, showToast],
  );

  // —— 数字人权限策略（chat.botPolicy 读/写 + chat.botDirectory 改目录，目录不混入权限写） ——
  const [botPolicyMap, setBotPolicyMap] = useState<Record<string, BotPolicyInfo>>({});
  const botPolicyLoadingRef = useRef<Set<string>>(new Set());

  const loadBotPolicy = useCallback(
    async (botId: string): Promise<BotPolicyInfo | null> => {
      const bot = getBot(botId);
      if (!bot?.machineId) return null;
      if (botPolicyLoadingRef.current.has(botId)) return botPolicyMap[botId] ?? null;
      botPolicyLoadingRef.current.add(botId);
      try {
        const policy = await machineTunnelHub.fetchBotPolicy(bot.machineId, bot.name).catch(() => null);
        if (policy) setBotPolicyMap((prev) => ({ ...prev, [botId]: policy }));
        return policy;
      } finally {
        botPolicyLoadingRef.current.delete(botId);
      }
    },
    [getBot, botPolicyMap],
  );

  const saveBotPolicy = useCallback(
    async (botId: string, permissions: BotPermissionsInfo): Promise<{ ok: boolean; error?: string }> => {
      const bot = getBot(botId);
      if (!bot?.machineId) return { ok: false, error: '目标电脑未连接' };
      const res = await machineTunnelHub.saveBotPolicy(bot.machineId, bot.name, permissions);
      if (res.ok && res.policy) {
        setBotPolicyMap((prev) => ({ ...prev, [botId]: res.policy! }));
        showToast('权限已保存（以服务端返回为准）');
      } else if (!res.ok) {
        showToast(res.error || '权限保存失败');
      }
      return res;
    },
    [getBot, showToast],
  );

  const changeBotDirectory = useCallback(
    async (botId: string, directory: string): Promise<{ ok: boolean; error?: string }> => {
      const bot = getBot(botId);
      const policy = botPolicyMap[botId];
      if (!bot?.machineId || !policy) return { ok: false, error: '请先等待权限信息加载' };
      const res = await machineTunnelHub.setBotDirectory(bot.machineId, bot.name, policy.revision, directory);
      if (res.ok && res.policy) {
        setBotPolicyMap((prev) => ({ ...prev, [botId]: res.policy! }));
        showToast('工作目录已更新');
      } else if (!res.ok) {
        showToast(res.error || '工作目录修改失败');
      }
      return res;
    },
    [getBot, botPolicyMap, showToast],
  );

  const unbindBotExecutor = useCallback(
    async (botId: string) => {
      const bot = getBot(botId);
      if (!bot || !bot.machineId) return;
      const tunnel = machineTunnelHub.get(bot.machineId);
      if (!tunnel?.isOpen) {
        showToast('目标电脑未在线，无法解绑');
        return;
      }
      try {
        await machineTunnelHub.messaging.unbindExecutor(bot.accountId ?? bot.id, tunnel);
        setBots((prev) =>
          prev.map((b) =>
            b.id === bot.id
              ? {
                  ...b,
                  detached: true,
                  working: false,
                  role: '已解绑执行器 · 独立通信账号',
                  perms: { ...b.perms, access: '仅通信（执行器已解绑）', autoRead: false },
                }
              : b,
          ),
        );
        setMessagingAccounts(machineTunnelHub.messaging.listAccounts());
        showToast(`已解绑「${bot.name}」执行器（通信账号与历史消息保留）`);
      } catch (e) {
        showToast(`解绑失败：${(e as Error).message}`);
      }
    },
    [getBot, showToast],
  );

  const createDigitalPerson = useCallback(
    async (input: { name: string; role: string; engine: EngineKind; machineId: string; avatar: string }) => {
      const machine = machines.find((m) => m.id === input.machineId) ?? machines[0];
      if (!machine || !machineTunnelHub.isConnected(machine.id)) {
        showToast('目标电脑尚未连接，无法创建真实数字人');
        return;
      }
      try {
        showToast(`正在 ${machine.name} 上创建 ${input.name}...`);
        const room = await machineTunnelHub.messaging.createRoom({
          serverId: machine.id,
          name: `私聊 · ${input.name}`,
        });
        const invite = await machineTunnelHub.messaging.createInvite(machine.id, room.groupId);
        const res = await machineTunnelHub.addAgentToGroup(machine.id, {
          code: invite.code,
          groupId: room.groupId,
          name: input.name,
          cwd: machine.defaultDir || '/',
          platform: input.engine === 'Codex' ? 'codex' : 'claude',
          role: input.role || '协助处理日常开发与自动化任务',
        });
        if (!res.ok) {
          showToast(res.error || '新建数字人失败');
          return;
        }
        await machineTunnelHub.updateBotAvatar(machine.id, input.name, avatarIdFromSrc(input.avatar));
        hydratedMachinesRef.current.delete(machine.id);
        await hydrateLiveMachine(machine.id, machine.name);
        rebuildThreadsFromMessaging();
        setActiveThreadIdState(room.groupId);
        setModal(null);
        setPageState('messages');
        showToast(`已创建数字人 ${input.name}`);
      } catch (e) {
        showToast(`创建失败：${(e as Error).message}`);
      }
    },
    [hydrateLiveMachine, machines, rebuildThreadsFromMessaging, showToast],
  );

  const createGroupChat = useCallback(
    async (input: { name: string; memberIds: string[] }) => {
      const firstBot = getBot(input.memberIds[0]);
      const hostMachine =
        (firstBot?.machineId ? machines.find((m) => m.id === firstBot.machineId && machineTunnelHub.isConnected(m.id)) : undefined) ??
        machines.find((m) => machineTunnelHub.isConnected(m.id));
      if (!hostMachine) {
        showToast('请先等待本机或远程电脑连接完成');
        return;
      }
      try {
        const room = await machineTunnelHub.messaging.createRoom({
          serverId: hostMachine.id,
          name: input.name,
        });
        for (const botId of input.memberIds) {
          const b = getBot(botId);
          if (!b) continue;
          await machineTunnelHub.messaging.joinAccountToRoom(
            room.groupId,
            b.accountId ?? b.id,
            (sid) => machineTunnelHub.get(sid),
          );
        }
        await machineTunnelHub.messaging.syncRoom(room.groupId).catch(() => []);
        rebuildThreadsFromMessaging();
        setActiveThreadIdState(room.groupId);
        setModal(null);
        setPageState('messages');
        showToast(`已发起协作群「${input.name}」`);
      } catch (e) {
        showToast(`建群失败：${(e as Error).message}`);
      }
    },
    [getBot, machines, rebuildThreadsFromMessaging, showToast],
  );

  const openDmWithBot = useCallback(
    async (botId: string) => {
      const bot = getBot(botId);
      const existing = threads.find(
        (t) => t.type === 'dm' && (t.botId === botId || (bot?.accountId && t.botId === bot.accountId)),
      );
      if (existing) {
        setActiveThreadId(existing.id);
        setPageState('messages');
        return;
      }
      if (!bot || !bot.machineId || !machineTunnelHub.isConnected(bot.machineId)) {
        showToast('目标账号所在电脑未在线');
        return;
      }
      try {
        const room = await machineTunnelHub.messaging.createRoom({
          serverId: bot.machineId,
          name: `私聊 · ${bot.name}`,
          dmBotId: bot.accountId ?? bot.id,
        });
        await machineTunnelHub.messaging.joinAccountToRoom(
          room.groupId,
          bot.accountId ?? bot.id,
          (sid) => machineTunnelHub.get(sid),
        );
        rebuildThreadsFromMessaging();
        setActiveThreadIdState(room.groupId);
        setPageState('messages');
      } catch (e) {
        showToast(`打开对话失败：${(e as Error).message}`);
      }
    },
    [getBot, rebuildThreadsFromMessaging, setActiveThreadId, showToast, threads],
  );

  const openBotDossier = useCallback((botId: string) => {
    setActiveBotId(botId);
    setPageState('contacts');
  }, []);

  const activeMachine = useMemo(
    () => machines.find((m) => m.id === activeMachineId) ?? machines[0],
    [activeMachineId, machines],
  );

  const selectMachine = useCallback(
    (machineId: string) => {
      setActiveMachineId(machineId);
      const target = machines.find((m) => m.id === machineId);
      if (target) {
        setOpenFilesByMachine((prev) => {
          if (prev[machineId]) return prev;
          const first = getAllFilesOfMachine(target)[0];
          return { ...prev, [machineId]: first ? [first.path] : [] };
        });
        setActiveTabByMachine((prev) => {
          if (prev[machineId]) return prev;
          const t0 = target.terminals[0];
          return t0 ? { ...prev, [machineId]: { kind: 'term', id: t0.id } } : prev;
        });
      }
    },
    [machines],
  );

  const toggleFolder = useCallback(
    (machineId: string, folderIdx: number) => {
      const targetMachine = machines.find((m) => m.id === machineId);
      const folder = targetMachine?.files[folderIdx];
      const shouldLazyLoad =
        folder && !folder.open && !folder.loaded && folder.path && machineTunnelHub.isConnected(machineId);

      setMachines((prev) =>
        prev.map((m) =>
          m.id !== machineId
            ? m
            : { ...m, files: m.files.map((g, i) => (i === folderIdx ? { ...g, open: !g.open } : g)) },
        ),
      );

      if (shouldLazyLoad && folder.path) {
        void machineTunnelHub.listDir(machineId, folder.path).then((entries) => {
          if (!entries) return;
          const items: WorkspaceFile[] = entries
            .filter((e) => e.type === 'file')
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((f) => ({
              path: f.path,
              name: f.name,
              lang: guessLang(f.name),
              size: formatSize(f.size),
              content: '',
              loaded: false,
            }));
          setMachines((prev) =>
            prev.map((m) =>
              m.id !== machineId
                ? m
                : { ...m, files: m.files.map((g, i) => (i === folderIdx ? { ...g, loaded: true, items } : g)) },
            ),
          );
        });
      }
    },
    [machines],
  );

  const openFileTab = useCallback(
    (machineId: string, path: string) => {
      setOpenFilesByMachine((prev) => {
        const cur = prev[machineId] ?? [];
        return cur.includes(path) ? prev : { ...prev, [machineId]: [...cur, path] };
      });
      setActiveTabByMachine((prev) => ({ ...prev, [machineId]: { kind: 'file', path } }));

      const m = machines.find((x) => x.id === machineId);
      const fObj = m ? getAllFilesOfMachine(m).find((f) => f.path === path) : undefined;
      if (fObj && fObj.loaded === false && machineTunnelHub.isConnected(machineId)) {
        void machineTunnelHub.readFile(machineId, path).then((res) => {
          if (!res) return;
          setMachines((prev) =>
            prev.map((node) =>
              node.id !== machineId
                ? node
                : {
                    ...node,
                    files: node.files.map((g) => ({
                      ...g,
                      items: g.items.map((item) =>
                        item.path === path
                          ? { ...item, content: res.content, size: formatSize(res.size) || item.size, loaded: true }
                          : item,
                      ),
                    })),
                  },
            ),
          );
        });
      }
    },
    [machines],
  );

  const closeFileTab = useCallback(
    (machineId: string, path: string) => {
      const curFiles = openFilesByMachine[machineId] ?? [];
      const idx = curFiles.indexOf(path);
      const nextFiles = curFiles.filter((p) => p !== path);
      setOpenFilesByMachine((prev) => ({ ...prev, [machineId]: nextFiles }));

      const curTab = activeTabByMachine[machineId];
      if (curTab?.kind === 'file' && curTab.path === path) {
        if (nextFiles.length > 0) {
          setActiveTabByMachine((prev) => ({
            ...prev,
            [machineId]: { kind: 'file', path: nextFiles[Math.max(0, idx - 1)] },
          }));
        } else {
          const m = machines.find((x) => x.id === machineId);
          if (m?.terminals[0]) {
            setActiveTabByMachine((prev) => ({ ...prev, [machineId]: { kind: 'term', id: m.terminals[0].id } }));
          }
        }
      }
    },
    [activeTabByMachine, machines, openFilesByMachine],
  );

  const selectTerminalTab = useCallback((machineId: string, termId: number) => {
    setActiveTabByMachine((prev) => ({ ...prev, [machineId]: { kind: 'term', id: termId } }));
  }, []);

  const createTerminal = useCallback(
    async (input: { name: string; cwd: string }) => {
      const mid = activeMachine.id;
      if (!machineTunnelHub.isConnected(mid)) {
        showToast('电脑尚未连接，无法新建终端');
        return;
      }
      const cwd = input.cwd.trim() || '/';
      const created = await machineTunnelHub.createTerminal(mid, cwd).catch(() => null);
      if (!created) {
        showToast('新建终端失败，请检查 ce 服务状态');
        return;
      }
      const nextId = /^\d+$/.test(created.name)
        ? Number(created.name)
        : activeMachine.terminals.reduce((max, t) => Math.max(max, t.id), 0) + 1;
      const newTerm: TerminalSession = {
        id: nextId,
        name: input.name.trim(),
        cwd,
        remoteSid: created.name,
        finger: created.finger,
        lines: [],
      };
      setMachines((prev) =>
        prev.map((m) => (m.id !== mid ? m : { ...m, terminals: [...m.terminals, newTerm] })),
      );
      setActiveTabByMachine((prev) => ({ ...prev, [mid]: { kind: 'term', id: nextId } }));
      setModal(null);
      showToast(`已新建终端 ${nextId}`);
    },
    [activeMachine, showToast],
  );

  const clearTerminal = useCallback(
    (machineId: string, termId: number) => {
      const m = machines.find((x) => x.id === machineId);
      const term = m?.terminals.find((t) => t.id === termId);
      if (term?.remoteSid) {
        terminalStreams.reset(machineId, term.remoteSid);
      }
    },
    [machines],
  );

  const sendLiveTerminalData = useCallback((machineId: string, remoteSid: string, data: string) => {
    machineTunnelHub.sendStdin(machineId, remoteSid, data);
  }, []);

  const resizeLiveTerminal = useCallback(
    (machineId: string, remoteSid: string, rows: number, cols: number, finger?: string) => {
      machineTunnelHub.resizeTerminal(machineId, remoteSid, rows, cols, finger);
    },
    [],
  );

  const connectMachineByCode = useCallback(
    (rawCode: string, pairPin: string): boolean => {
      const parsed = parseConnectionCode(rawCode);
      if (!parsed) {
        showToast('连接码格式无效（需粘贴 ce 连接 JSON）');
        return false;
      }
      const id = `remote-${parsed.sid.slice(0, 10)}`;
      const name = parsed.name || `远程主机-${parsed.sid.slice(0, 4)}`;
      const cleanPin = pairPin.replace(/\s+/g, '');

      const node: MachineNode = {
        id,
        name,
        kind: 'remote',
        shell: parsed.platform?.toLowerCase().includes('win') ? 'PowerShell' : 'zsh',
        conn: 'E2E 隧道连接中...',
        spec: parsed.platform || '远程电脑',
        defaultDir: '/',
        relay: parsed,
        pairPin: cleanPin || undefined,
        liveConnected: false,
        metrics: { cpu: 0, mem: 0, disk: 0 },
        terminals: [],
        files: [],
      };

      setMachines((prev) => {
        const exists = prev.some((m) => m.id === id);
        const next = exists ? prev.map((m) => (m.id === id ? { ...m, ...node } : m)) : [...prev, node];
        try {
          const remotesToSave = next
            .filter((m) => m.kind === 'remote' && m.relay)
            .map((m) => ({ id: m.id, name: m.name, relay: m.relay!, pairPin: m.pairPin }));
          localStorage.setItem(SAVED_REMOTES_KEY, JSON.stringify(remotesToSave));
        } catch {
          // ignore
        }
        return next;
      });

      hydratedMachinesRef.current.delete(id);
      attachMachineTunnel(id, name, parsed, cleanPin || undefined);
      setActiveMachineId(id);
      setModal(null);
      showToast(`正在 E2E 连接 ${name}`);
      return true;
    },
    [attachMachineTunnel, showToast],
  );

  const disconnectDevice = useCallback(
    async (deviceId: string) => {
      const target = pairedDevices.find((d) => d.id === deviceId);
      if (daemon?.running) await localCeBridge.unpairDevice(deviceId);
      setPairedDevices((prev) => prev.filter((d) => d.id !== deviceId));
      if (target) showToast(`已断开 ${target.name}`);
    },
    [daemon?.running, pairedDevices, showToast],
  );

  const openModal = useCallback((kind: ModalKind) => setModal(kind), []);
  const closeModal = useCallback(() => setModal(null), []);
  const openDocPreview = useCallback((doc: DeliverableDoc) => {
    setPreviewDoc(doc);
    setModal('doc');
  }, []);

  const totalUnread = useMemo(
    () => todos.filter((t) => t.status === 'pending').length + threads.reduce((s, t) => s + t.unread, 0),
    [threads, todos],
  );

  const value: DesktopContextValue = {
    locked,
    page,
    setPage,
    lockApp,
    unlockWithPin,
    unlockFromPairedPhone,
    daemon,
    serviceRunning,
    pin,
    refreshPin,
    restartService,
    toggleServiceRunning,
    logoutAll,
    messagingAccounts,
    threads,
    activeThreadId,
    setActiveThreadId,
    sendMessage,
    sendFileMessage,
    downloadMessageAttachment,
    revokeMessage,
    inviteBotToGroup,
    upgradeRoomStorage,
    enableSignedMessaging,
    todos,
    decideTodo,
    totalUnread,
    bots,
    activeBotId,
    setActiveBotId,
    getBot,
    swapBotAvatar,
    addMemoryRule,
    toggleBotCron,
    botPolicyMap,
    loadBotPolicy,
    saveBotPolicy,
    changeBotDirectory,
    unbindBotExecutor,
    createDigitalPerson,
    createGroupChat,
    openDmWithBot,
    openBotDossier,
    machines,
    activeMachineId,
    activeMachine,
    selectMachine,
    openFilesByMachine,
    activeTabByMachine,
    toggleFolder,
    openFileTab,
    closeFileTab,
    selectTerminalTab,
    createTerminal,
    clearTerminal,
    sendLiveTerminalData,
    resizeLiveTerminal,
    connectMachineByCode,
    pairedDevices,
    disconnectDevice,
    modal,
    openModal,
    closeModal,
    previewDoc,
    openDocPreview,
    toast,
    showToast,
    serviceNotice,
    retryServiceStart,
  };

  return <DesktopContext.Provider value={value}>{children}</DesktopContext.Provider>;
};

export function useDesktop(): DesktopContextValue {
  const ctx = useContext(DesktopContext);
  if (!ctx) throw new Error('useDesktop must be used inside DesktopProvider');
  return ctx;
}
