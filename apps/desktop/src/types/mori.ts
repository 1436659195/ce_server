import type { RelayServerConfig } from '@/bridge/relay/qrParse';

export type PageId = 'messages' | 'contacts' | 'workbench' | 'devices';
export type ThreadFilter = 'all' | 'working' | 'group';
export type DossierTab = 'tasks' | 'memory' | 'schedule' | 'perms';
export type EngineKind = 'Claude Code' | 'Codex' | 'Gemini';
export type ModalKind = null | 'machine' | 'bot' | 'terminal' | 'group' | 'doc';

export interface DeliverableDoc {
  title: string;
  meta: string;
  bodyHtml: string;
}

export interface ChatMessage {
  id: string;
  eventId?: string;
  seq?: number;
  revoked?: boolean;
  type?: 'sep';
  text?: string;
  side?: 'self' | 'peer';
  botId?: string;
  fromName?: string;
  continuation?: boolean;
  time?: string;
  read?: boolean;
  doc?: DeliverableDoc;
  todoId?: string;
}

export interface ProgressTask {
  owner: string;
  title: string;
  pct: number;
}

export interface ChatThread {
  id: string;
  serverId?: string;
  type: 'group' | 'dm';
  name?: string;
  botId?: string;
  signedMessaging?: boolean;
  storageMode?: 'legacy' | 'custody';
  tag?: { text: string; cls: 'group' | 'indigo' | 'warn' | 'neutral' | 'pine' };
  time: string;
  previewText: string;
  previewPrefix?: { text: string; tone: 'pine' | 'warn' };
  unread: number;
  working?: boolean;
  memberIds?: string[];
  progress?: {
    summary: string;
    tasks: ProgressTask[];
  };
  messages: ChatMessage[];
}

export interface TodoItem {
  id: string;
  botId: string;
  botName?: string;
  machineId?: string;
  approvalId?: string;
  source: string;
  title: string;
  kv: Array<[string, string]>;
  status: 'pending' | 'approved' | 'rejected';
}

export interface DigitalPerson {
  id: string;
  accountId?: string;
  detached?: boolean;
  name: string;
  engine: EngineKind;
  avatar: string;
  machine: string;
  machineId?: string;
  working: boolean;
  role: string;
  kpis: { tokens: string; tasks: string; cost: string };
  deliverables: Array<{ title: string; meta: string; status: string; cls: 'pine' | 'indigo' | 'neutral' }>;
  memories: string[];
  crons: Array<{ title: string; schedule: string; on: boolean }>;
  perms: {
    cwd: string;
    access: string;
    autoRead: boolean;
    confirmWrite: boolean;
    hosts: Array<{ name: string; badge: string; cls: 'pine' | 'neutral' }>;
  };
}

export interface TerminalLine {
  cls?: '' | 't-dim' | 't-pine' | 't-blue' | 't-amber' | 't-cmd';
  text: string;
}

export interface TerminalSession {
  id: number;
  name: string;
  cwd: string;
  remoteSid?: string;
  finger?: string;
  lines: TerminalLine[];
}

export interface WorkspaceFile {
  path: string;
  name: string;
  lang: string;
  size: string;
  content: string;
  loaded?: boolean;
}

export interface FileFolderGroup {
  folder: string;
  path?: string;
  open: boolean;
  loaded?: boolean;
  items: WorkspaceFile[];
}

export interface MachineNode {
  id: string;
  name: string;
  kind: 'local' | 'remote';
  shell: string;
  conn: string;
  spec?: string;
  defaultDir: string;
  relay?: RelayServerConfig;
  pairPin?: string;
  liveConnected?: boolean;
  metrics: { cpu: number; mem: number; disk: number };
  terminals: TerminalSession[];
  files: FileFolderGroup[];
}

export type WorkbenchActiveTab =
  | { kind: 'term'; id: number }
  | { kind: 'file'; path: string };

export interface PairedDevice {
  id: string;
  name: string;
  role: string;
  roleCls: 'pine' | 'neutral';
  detail: string;
  removable: boolean;
}

export interface CeDaemonPairedEntry {
  id: string;
  name?: string;
  kind?: 'phone' | 'desktop';
  workspaceId?: string;
  authorizedBy?: string;
  pairedAt?: number;
}

export interface CeDaemonState {
  running: boolean;
  starting?: boolean;
  pid?: number;
  version?: string;
  relay?: string;
  workdir?: string;
  ptyHost?: {
    ok?: boolean;
    protocolVersion?: number;
    sessions?: number;
  };
  pin?: string;
  wsConnected?: boolean;
  connectionCode?: string | null;
  paired?: CeDaemonPairedEntry[];
  phones?: Array<{ id: string; name?: string; workspaceId?: string }>;
  localDesktop?: {
    unlocked?: boolean;
    desktopId?: string;
    desktopName?: string;
    workspaceId?: string;
    unlockedBy?: string;
    unlockedAt?: number;
  } | null;
  error?: string;
}
