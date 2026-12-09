import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { localCeBridge } from '@/bridge/localCeBridge';
import { machineTunnelHub, type LiveDirEntry } from '@/bridge/machineSync';
import { parseConnectionCode } from '@/bridge/relay/qrParse';
import { terminalStreams } from '@/bridge/relay/terminalStreams';
import { ALL_FELT_SRCS } from '@/data/avatars';
import {
  createInitialBots,
  createInitialLocalMachine,
  createInitialPairedDevices,
  createInitialThreads,
  createInitialTodos,
  REMOTE_MACHINE_CATALOG,
} from '@/data/seedData';
import type {
  CeDaemonState,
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

const SAVED_REMOTES_KEY = 'mori_desktop_saved_remotes';

function nowHHMM(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function randomPin(): string {
  const n = Math.floor(100000 + Math.random() * 900000);
  const s = String(n);
  return `${s.slice(0, 3)} ${s.slice(3)}`;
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
  for (const d of dirs.slice(0, 24)) {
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

export function getAllFilesOfMachine(machine: MachineNode): WorkspaceFile[] {
  return machine.files.flatMap((g) => g.items);
}

interface DesktopContextValue {
  locked: boolean;
  page: PageId;
  setPage: (p: PageId) => void;
  lockApp: () => void;
  unlockApp: (toastText?: string) => void;

  daemon: CeDaemonState | null;
  serviceRunning: boolean;
  pin: string;
  refreshPin: () => Promise<void>;
  restartService: () => Promise<void>;
  toggleServiceRunning: () => Promise<void>;
  logoutAll: () => void;

  threads: ChatThread[];
  activeThreadId: string;
  setActiveThreadId: (id: string) => void;
  sendMessage: (threadId: string, text: string) => void;
  inviteBotToGroup: (threadId: string, botId: string) => void;

  todos: TodoItem[];
  decideTodo: (id: string, decision: 'approved' | 'rejected') => void;
  totalUnread: number;

  bots: DigitalPerson[];
  activeBotId: string;
  setActiveBotId: (id: string) => void;
  getBot: (id: string) => DigitalPerson;
  swapBotAvatar: (botId: string, avatarSrc: string) => void;
  addMemoryRule: (botId: string, rule: string) => void;
  toggleBotCron: (botId: string, idx: number) => void;
  createDigitalPerson: (input: { name: string; role: string; engine: EngineKind; machine: string; avatar: string }) => void;
  createGroupChat: (input: { name: string; memberIds: string[] }) => void;
  openDmWithBot: (botId: string) => void;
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
  runTerminalCommand: (machineId: string, termId: number, command: string) => void;
  sendLiveTerminalData: (machineId: string, remoteSid: string, data: string) => void;
  resizeLiveTerminal: (machineId: string, remoteSid: string, rows: number, cols: number, finger?: string) => void;
  importRemoteMachines: (remoteIds: string[]) => void;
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
}

const DesktopContext = createContext<DesktopContextValue | null>(null);

export const DesktopProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [locked, setLocked] = useState(false);
  const [page, setPageState] = useState<PageId>('messages');
  const [daemon, setDaemon] = useState<CeDaemonState | null>(null);
  const [serviceRunning, setServiceRunning] = useState(true);
  const [pin, setPin] = useState('482 915');

  const [bots, setBots] = useState<DigitalPerson[]>(createInitialBots);
  const [todos, setTodos] = useState<TodoItem[]>(createInitialTodos);
  const [threads, setThreads] = useState<ChatThread[]>(createInitialThreads);
  const [activeThreadId, setActiveThreadIdState] = useState<string>('group-release');
  const [activeBotId, setActiveBotId] = useState<string>('xiaowei');

  const [machines, setMachines] = useState<MachineNode[]>(() => {
    const local = createInitialLocalMachine();
    try {
      const raw = localStorage.getItem(SAVED_REMOTES_KEY);
      if (raw) {
        const saved = JSON.parse(raw) as Array<{ id: string; name: string; relay: NonNullable<MachineNode['relay']>; pairPin?: string }>;
        if (Array.isArray(saved)) {
          const extras: MachineNode[] = saved.map((s) => ({
            id: s.id,
            name: s.name,
            kind: 'remote',
            shell: s.relay.platform?.toLowerCase().includes('win') ? 'PowerShell' : 'zsh',
            conn: 'E2E 隧道',
            spec: s.relay.platform || '远程主机',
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
      // ignore storage errors
    }
    return [local];
  });
  const [activeMachineId, setActiveMachineId] = useState<string>('win-studio');
  const [openFilesByMachine, setOpenFilesByMachine] = useState<Record<string, string[]>>({
    'win-studio': ['src/main.tsx'],
  });
  const [activeTabByMachine, setActiveTabByMachine] = useState<Record<string, WorkbenchActiveTab>>({
    'win-studio': { kind: 'term', id: 1 },
  });

  const [pairedDevices, setPairedDevices] = useState<PairedDevice[]>(createInitialPairedDevices);
  const [modal, setModal] = useState<ModalKind>(null);
  const [previewDoc, setPreviewDoc] = useState<DeliverableDoc | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const hydratedMachinesRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  /** Sync live terminals, root files, host metrics, and digital person roster over an open E2E tunnel. */
  const hydrateLiveMachine = useCallback(async (machineId: string, machineName: string) => {
    const [terms, rootEntries, metrics, roster] = await Promise.all([
      machineTunnelHub.listTerminals(machineId).catch(() => null),
      machineTunnelHub.listDir(machineId, '').catch(() => null),
      machineTunnelHub.sampleMetrics(machineId).catch(() => null),
      machineTunnelHub.fetchRoster(machineId).catch(() => []),
    ]);

    setMachines((prev) =>
      prev.map((m) => {
        if (m.id !== machineId) return m;
        let nextTerms = m.terminals;
        if (terms && terms.length > 0) {
          nextTerms = terms.map((t, idx) => {
            const numeric = /^\d+$/.test(t.name) ? Number(t.name) : idx + 1;
            return {
              id: numeric,
              name: /^\d+$/.test(t.name) ? '' : t.name,
              cwd: t.cwd || m.defaultDir,
              remoteSid: t.name,
              finger: t.finger,
              lines: [],
            };
          });
        }
        const nextFiles = rootEntries ? mapRootListingToGroups(rootEntries) : m.files;
        const nextMetrics = metrics
          ? {
              cpu: Math.round(metrics.cpuPct),
              mem: metrics.memTotalGb > 0 ? Math.round((metrics.memUsedGb / metrics.memTotalGb) * 100) : m.metrics.mem,
              disk: Math.round(metrics.diskUsedPct),
            }
          : m.metrics;

        return {
          ...m,
          name: metrics?.hostname || m.name,
          liveConnected: true,
          conn: m.kind === 'local' ? '127.0.0.1 · E2E 已连接' : 'E2E 隧道已连接',
          metrics: nextMetrics,
          terminals: nextTerms,
          files: nextFiles,
        };
      }),
    );

    if (terms && terms.length > 0) {
      const firstId = /^\d+$/.test(terms[0].name) ? Number(terms[0].name) : 1;
      setActiveTabByMachine((prev) => ({
        ...prev,
        [machineId]: prev[machineId] ?? { kind: 'term', id: firstId },
      }));
    }

    if (rootEntries) {
      const firstFile = rootEntries.find((e) => e.type === 'file');
      setOpenFilesByMachine((prev) => {
        if (prev[machineId]?.some((p) => rootEntries.some((e) => e.path === p))) return prev;
        return { ...prev, [machineId]: firstFile ? [firstFile.path] : [] };
      });
    }

    if (roster.length > 0) {
      setBots((prev) => {
        const existingNames = new Set(prev.map((b) => b.name));
        const added: DigitalPerson[] = [];
        roster.forEach((rb, idx) => {
          if (existingNames.has(rb.name)) return;
          added.push({
            id: rb.id,
            name: rb.name,
            engine: rb.engine,
            avatar: ALL_FELT_SRCS[(prev.length + idx) % ALL_FELT_SRCS.length],
            machine: machineName,
            working: Boolean(rb.online),
            role: `已接入 ${machineName} 的实时数字人`,
            kpis: { tokens: '—', tasks: '—', cost: '—' },
            deliverables: [],
            memories: [],
            crons: [],
            perms: {
              cwd: rb.cwd || '/',
              access: '读写 + 终端',
              autoRead: true,
              confirmWrite: true,
              hosts: [{ name: machineName, badge: '主工作机', cls: 'pine' }],
            },
          });
        });
        return added.length > 0 ? [...prev, ...added] : prev;
      });
    }
  }, []);

  /** Open/maintain E2E tunnel for a machine that has relay credentials. */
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

  // Poll live local ce daemon (if present) and auto-connect local E2E tunnel
  useEffect(() => {
    let active = true;
    const syncDaemon = async () => {
      const state = await localCeBridge.getState();
      if (!active) return;
      if (state && typeof state.running === 'boolean') {
        setDaemon(state);
        if (state.running) {
          setServiceRunning(true);
          if (state.pin && /^\d{6}$/.test(state.pin)) {
            setPin(`${state.pin.slice(0, 3)} ${state.pin.slice(3)}`);
          }
          if (state.localDesktop?.unlocked) {
            setLocked(false);
          }
          if (state.connectionCode) {
            const parsed = parseConnectionCode(state.connectionCode);
            if (parsed) {
              setMachines((prev) =>
                prev.map((m) =>
                  m.id === 'win-studio'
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
              attachMachineTunnel('win-studio', parsed.name || 'Win-Studio', parsed, state.pin);
            }
          }
          if (Array.isArray(state.paired) && state.paired.length > 0) {
            const liveDevices: PairedDevice[] = state.paired.map((d) => ({
              id: d.id,
              name: d.name || (d.kind === 'desktop' ? 'Win-Studio' : d.id),
              role: d.kind === 'desktop' ? '当前电脑' : d.authorizedBy ? '副设备' : '主手机',
              roleCls: d.kind === 'desktop' || d.authorizedBy ? 'neutral' : 'pine',
              detail: d.workspaceId ? `工作区 ${d.workspaceId.slice(0, 8)} · 已配对` : '已配对',
              removable: d.kind !== 'desktop' && Boolean(d.authorizedBy),
            }));
            setPairedDevices(liveDevices);
          }
        }
      }
    };
    void syncDaemon();
    const timer = window.setInterval(() => void syncDaemon(), 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [attachMachineTunnel]);

  // Connect any saved remote machines on startup
  useEffect(() => {
    for (const m of machines) {
      if (m.kind === 'remote' && m.relay) {
        attachMachineTunnel(m.id, m.name, m.relay, m.pairPin);
      }
    }
    return () => {
      machineTunnelHub.closeAll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll live host metrics for the active machine when connected over E2E tunnel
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
                  mem: metrics.memTotalGb > 0 ? Math.round((metrics.memUsedGb / metrics.memTotalGb) * 100) : m.metrics.mem,
                  disk: Math.round(metrics.diskUsedPct),
                },
              },
        ),
      );
    }, 5000);
    return () => window.clearInterval(timer);
  }, [activeMachineId]);

  // Subscribe to native Tauri tray events
  useEffect(() => {
    let unlisten = () => {};
    void localCeBridge
      .subscribeTrayEvents({
        onLock: () => setLocked(true),
        onRestarted: () => showToast('本机服务已重启，终端保持在线'),
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => unlisten();
  }, [showToast]);

  const setPage = useCallback((p: PageId) => {
    setLocked(false);
    setPageState(p);
  }, []);

  const lockApp = useCallback(() => setLocked(true), []);
  const unlockApp = useCallback(
    (toastText = '已解锁本机工作区') => {
      setLocked(false);
      setPageState('messages');
      showToast(toastText);
    },
    [showToast],
  );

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
    if (daemon?.running) {
      await localCeBridge.restart();
    }
    setServiceRunning(true);
    showToast('本机服务已重启，终端保持在线');
  }, [daemon?.running, showToast]);

  const toggleServiceRunning = useCallback(async () => {
    if (serviceRunning) {
      if (daemon?.running) {
        await localCeBridge.stop();
      }
      machineTunnelHub.close('win-studio');
      hydratedMachinesRef.current.delete('win-studio');
      setServiceRunning(false);
      showToast('本机服务已停止');
    } else {
      await localCeBridge.start();
      setServiceRunning(true);
      showToast('本机服务已启动');
    }
  }, [daemon?.running, serviceRunning, showToast]);

  const logoutAll = useCallback(() => {
    machineTunnelHub.closeAll();
    hydratedMachinesRef.current.clear();
    try {
      localStorage.removeItem(SAVED_REMOTES_KEY);
    } catch {
      // ignore
    }
    setMachines([createInitialLocalMachine()]);
    setActiveMachineId('win-studio');
    setOpenFilesByMachine({ 'win-studio': ['src/main.tsx'] });
    setActiveTabByMachine({ 'win-studio': { kind: 'term', id: 1 } });
    setServiceRunning(true);
    setLocked(true);
    showToast('已退出登录');
  }, [showToast]);

  const getBot = useCallback((id: string) => bots.find((b) => b.id === id) ?? bots[0], [bots]);

  const setActiveThreadId = useCallback((id: string) => {
    setActiveThreadIdState(id);
    setThreads((prev) => prev.map((t) => (t.id === id ? { ...t, unread: 0 } : t)));
  }, []);

  const sendMessage = useCallback(
    (threadId: string, rawText: string) => {
      const text = rawText.trim();
      if (!text) return;
      const tStr = nowHHMM();
      const targetThread = threads.find((t) => t.id === threadId);
      if (!targetThread) return;

      setThreads((prev) =>
        prev.map((t) =>
          t.id !== threadId
            ? t
            : {
                ...t,
                time: tStr,
                previewPrefix: undefined,
                previewText: text,
                messages: [...t.messages, { id: `u-${Date.now()}`, side: 'self', time: tStr, text, read: true }],
              },
        ),
      );

      const replyBotId =
        targetThread.type === 'dm'
          ? targetThread.botId ?? bots[0].id
          : targetThread.memberIds?.[0] ?? bots[0].id;
      const replyBot = getBot(replyBotId);
      window.setTimeout(() => {
        const replyText =
          targetThread.type === 'group'
            ? '收到，我这边立刻跟进并在群里同步最新进展。'
            : `好的，我已收到，正在 ${replyBot.machine} 上处理中。`;
        const rt = nowHHMM();
        setThreads((prev) =>
          prev.map((t) =>
            t.id !== threadId
              ? t
              : {
                  ...t,
                  time: rt,
                  previewPrefix: undefined,
                  previewText: targetThread.type === 'group' ? `${replyBot.name}：${replyText}` : replyText,
                  messages: [...t.messages, { id: `p-${Date.now()}`, side: 'peer', botId: replyBot.id, time: rt, text: replyText }],
                },
          ),
        );
      }, 600);
    },
    [bots, getBot, threads],
  );

  const inviteBotToGroup = useCallback(
    (threadId: string, botId: string) => {
      const bot = getBot(botId);
      setThreads((prev) =>
        prev.map((t) => {
          if (t.id !== threadId || t.type !== 'group') return t;
          const existing = t.memberIds ?? [];
          if (existing.includes(botId)) return t;
          return {
            ...t,
            memberIds: [...existing, botId],
            messages: [
              ...t.messages,
              { id: `join-${Date.now()}`, side: 'peer', botId, time: nowHHMM(), text: `已加入「${t.name}」，需要协助时直接 @${bot.name}。` },
            ],
          };
        }),
      );
      showToast(`已邀请 ${bot.name} 加入群聊`);
    },
    [getBot, showToast],
  );

  const decideTodo = useCallback(
    (id: string, decision: 'approved' | 'rejected') => {
      setTodos((prev) => prev.map((t) => (t.id === id ? { ...t, status: decision } : t)));
      showToast(decision === 'approved' ? '已同意执行' : '已拒绝申请');
    },
    [showToast],
  );

  const swapBotAvatar = useCallback(
    (botId: string, avatarSrc: string) => {
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, avatar: avatarSrc } : b)));
      showToast('已更新数字人形象');
    },
    [showToast],
  );

  const addMemoryRule = useCallback(
    (botId: string, rule: string) => {
      const trimmed = rule.trim();
      if (!trimmed) return;
      setBots((prev) => prev.map((b) => (b.id === botId ? { ...b, memories: [trimmed, ...b.memories] } : b)));
      showToast('已添加记忆规则');
    },
    [showToast],
  );

  const toggleBotCron = useCallback((botId: string, idx: number) => {
    setBots((prev) =>
      prev.map((b) => (b.id !== botId ? b : { ...b, crons: b.crons.map((c, i) => (i === idx ? { ...c, on: !c.on } : c)) })),
    );
  }, []);

  const createDigitalPerson = useCallback(
    (input: { name: string; role: string; engine: EngineKind; machine: string; avatar: string }) => {
      const id = `bot-${Date.now()}`;
      const role = input.role || '协助处理日常开发与自动化任务';
      const bot: DigitalPerson = {
        id,
        name: input.name,
        engine: input.engine,
        avatar: input.avatar,
        machine: input.machine,
        working: true,
        role,
        kpis: { tokens: '0', tasks: '0', cost: '¥0.0' },
        deliverables: [{ title: '数字人初始化与工作区绑定', meta: `刚刚 · ${input.machine}`, status: '已完成', cls: 'pine' }],
        memories: [`当前职责：${role}`],
        crons: [],
        perms: {
          cwd: input.machine === 'Win-Studio' ? 'D:\\workspace\\mori-desktop' : '/workspace',
          access: '读写',
          autoRead: true,
          confirmWrite: true,
          hosts: [{ name: input.machine, badge: '主工作机', cls: 'pine' }],
        },
      };
      const dmId = `dm-${id}`;
      setBots((prev) => [...prev, bot]);
      setThreads((prev) => [
        prev[0],
        {
          id: dmId,
          type: 'dm',
          botId: id,
          time: nowHHMM(),
          previewText: role,
          unread: 0,
          messages: [
            { id: `sep-${id}`, type: 'sep', text: `今天 ${nowHHMM()}` },
            { id: `hello-${id}`, side: 'peer', botId: id, time: nowHHMM(), text: `你好，我是 ${input.name}，已连接 ${input.machine}，随时可以开始工作。` },
          ],
        },
        ...prev.slice(1),
      ]);
      setActiveBotId(id);
      setActiveThreadIdState(dmId);
      setModal(null);
      showToast(`已创建数字人 ${input.name}`);
    },
    [showToast],
  );

  const createGroupChat = useCallback(
    (input: { name: string; memberIds: string[] }) => {
      const gid = `group-${Date.now()}`;
      const first = getBot(input.memberIds[0]);
      setThreads((prev) => [
        {
          id: gid,
          type: 'group',
          name: input.name,
          tag: { text: '协作群', cls: 'group' },
          time: nowHHMM(),
          previewText: `${first.name}：协作群已就绪，随时布置任务`,
          unread: 0,
          working: true,
          memberIds: input.memberIds,
          messages: [
            { id: `sep-${gid}`, type: 'sep', text: `今天 ${nowHHMM()}` },
            { id: `gm-${gid}`, side: 'peer', botId: first.id, time: nowHHMM(), text: `「${input.name}」已建好，需要分工时直接在群里 @ 我们。` },
          ],
        },
        ...prev,
      ]);
      setActiveThreadIdState(gid);
      setModal(null);
      setLocked(false);
      setPageState('messages');
      showToast(`已发起协作群「${input.name}」`);
    },
    [getBot, showToast],
  );

  const openDmWithBot = useCallback(
    (botId: string) => {
      const existing = threads.find((t) => t.type === 'dm' && t.botId === botId);
      if (existing) {
        setActiveThreadId(existing.id);
      } else {
        const bot = getBot(botId);
        const dmId = `dm-${botId}`;
        setThreads((prev) => [
          ...prev,
          { id: dmId, type: 'dm', botId, time: nowHHMM(), previewText: bot.role, unread: 0, messages: [{ id: `sep-${dmId}`, type: 'sep', text: `今天 ${nowHHMM()}` }] },
        ]);
        setActiveThreadIdState(dmId);
      }
      setLocked(false);
      setPageState('messages');
    },
    [getBot, setActiveThreadId, threads],
  );

  const openBotDossier = useCallback((botId: string) => {
    setActiveBotId(botId);
    setLocked(false);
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

      // Fetch real file content over E2E tunnel if not yet loaded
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
      const cwd = input.cwd.trim() || activeMachine.defaultDir;
      let remoteSid: string | undefined;
      let finger: string | undefined;
      let nextId = activeMachine.terminals.reduce((max, t) => Math.max(max, t.id), 0) + 1;

      if (machineTunnelHub.isConnected(mid)) {
        const created = await machineTunnelHub.createTerminal(mid, cwd).catch(() => null);
        if (created) {
          remoteSid = created.name;
          finger = created.finger;
          if (/^\d+$/.test(created.name)) nextId = Number(created.name);
        }
      }

      const newTerm: TerminalSession = {
        id: nextId,
        name: input.name.trim(),
        cwd,
        remoteSid,
        finger,
        lines: remoteSid ? [] : [{ cls: 't-dim', text: `${activeMachine.shell} · session #${nextId} ready (${cwd})` }],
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

  const clearTerminal = useCallback((machineId: string, termId: number) => {
    const m = machines.find((x) => x.id === machineId);
    const term = m?.terminals.find((t) => t.id === termId);
    if (term?.remoteSid) {
      terminalStreams.reset(machineId, term.remoteSid);
    }
    setMachines((prev) =>
      prev.map((node) =>
        node.id !== machineId
          ? node
          : { ...node, terminals: node.terminals.map((t) => (t.id === termId ? { ...t, lines: [] } : t)) },
      ),
    );
  }, [machines]);

  const runTerminalCommand = useCallback(
    (machineId: string, termId: number, rawCmd: string) => {
      const cmd = rawCmd.trim();
      if (!cmd) return;
      if (cmd === 'clear' || cmd === 'cls') {
        clearTerminal(machineId, termId);
        return;
      }
      setMachines((prev) =>
        prev.map((m) => {
          if (m.id !== machineId) return m;
          const allFilePaths = getAllFilesOfMachine(m).map((f) => f.path).join('   ');
          return {
            ...m,
            terminals: m.terminals.map((t) => {
              if (t.id !== termId) return t;
              const prompt = m.kind === 'local' ? `PS ${t.cwd}>` : `${m.id}:${t.cwd}$`;
              const extra =
                cmd === 'ls' || cmd === 'dir'
                  ? [{ cls: 't-blue' as const, text: allFilePaths || 'README.md   package.json' }]
                  : cmd === 'git status'
                    ? [
                        { cls: 't-pine' as const, text: 'On branch main · Your branch is up to date with origin/main.' },
                        { cls: 't-dim' as const, text: 'nothing to commit, working tree clean' },
                      ]
                    : cmd === 'pwd'
                      ? [{ cls: 't-dim' as const, text: t.cwd }]
                      : cmd === 'whoami'
                        ? [{ cls: 't-pine' as const, text: `${m.name.toLowerCase()}\\mori` }]
                        : [{ cls: 't-pine' as const, text: `[ok] executed "${cmd}" on ${m.name} (0ms)` }];
              return { ...t, lines: [...t.lines, { cls: 't-cmd', text: `${prompt} ${cmd}` }, ...extra] };
            }),
          };
        }),
      );
    },
    [clearTerminal],
  );

  const sendLiveTerminalData = useCallback((machineId: string, remoteSid: string, data: string) => {
    machineTunnelHub.sendStdin(machineId, remoteSid, data);
  }, []);

  const resizeLiveTerminal = useCallback((machineId: string, remoteSid: string, rows: number, cols: number, finger?: string) => {
    machineTunnelHub.resizeTerminal(machineId, remoteSid, rows, cols, finger);
  }, []);

  const importRemoteMachines = useCallback(
    (remoteIds: string[]) => {
      const existing = new Set(machines.map((m) => m.id));
      const added: MachineNode[] = [];
      for (const tpl of REMOTE_MACHINE_CATALOG) {
        if (remoteIds.includes(tpl.id) && !existing.has(tpl.id)) {
          added.push(JSON.parse(JSON.stringify(tpl)) as MachineNode);
        }
      }
      if (added.length > 0) {
        setMachines((prev) => [...prev, ...added]);
        setOpenFilesByMachine((prev) => {
          const next = { ...prev };
          for (const m of added) {
            const f0 = getAllFilesOfMachine(m)[0];
            next[m.id] = f0 ? [f0.path] : [];
          }
          return next;
        });
        setActiveTabByMachine((prev) => {
          const next = { ...prev };
          for (const m of added) {
            if (m.terminals[0]) next[m.id] = { kind: 'term', id: m.terminals[0].id };
          }
          return next;
        });
        showToast(`已添加 ${added.map((m) => m.name).join('、')}`);
      } else {
        showToast('已同步电脑列表');
      }
      setModal(null);
    },
    [machines, showToast],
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
      if (daemon?.running) {
        await localCeBridge.unpairDevice(deviceId);
      }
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
    unlockApp,
    daemon,
    serviceRunning,
    pin,
    refreshPin,
    restartService,
    toggleServiceRunning,
    logoutAll,
    threads,
    activeThreadId,
    setActiveThreadId,
    sendMessage,
    inviteBotToGroup,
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
    runTerminalCommand,
    sendLiveTerminalData,
    resizeLiveTerminal,
    importRemoteMachines,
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
  };

  return <DesktopContext.Provider value={value}>{children}</DesktopContext.Provider>;
};

export function useDesktop(): DesktopContextValue {
  const ctx = useContext(DesktopContext);
  if (!ctx) throw new Error('useDesktop must be used inside DesktopProvider');
  return ctx;
}
