import { DesktopTunnel, type PairRejectReason } from './relay/tunnel';
import type { GroupEnvelope } from './relay/groupProtocol';
import { DesktopMessagingService } from './messaging/desktopMessagingService';
import { terminalStreams } from './relay/terminalStreams';
import type { RelayServerConfig } from './relay/qrParse';
import type { RawAutomationItem } from '@/state/botAutomations';
import type { BotPermissionsInfo, BotPolicyInfo } from '@/types/mori';

export interface LiveTerminalMeta {
  name: string;
  cwd?: string;
  finger?: string;
  managed?: boolean;
}

export interface LiveDirEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size?: number;
  mimetype?: string | null;
}

export interface LiveHostMetrics {
  cpuPct: number;
  memUsedGb: number;
  memTotalGb: number;
  diskUsedPct: number;
  hostname?: string;
  platform?: string;
}

export interface LiveRosterAgent {
  name: string;
  platform?: string;
  cwd?: string;
  groups?: string[];
}

export interface LiveBotRuntime {
  assistantDetached?: boolean;
  settings?: {
    botId?: string;
    mode?: string;
    model?: string;
    profile?: string;
    avatarId?: string;
    scope?: string;
    revision?: number;
  };
  onboarding?: {
    status?: string;
    guidance?: { role?: string; responsibilities?: string; scope?: string };
  };
  tasks?: Array<{
    id: string;
    title?: string;
    goal?: string;
    state?: string;
    summary?: string;
    updatedAt?: number;
    tokens?: { totalTokens?: number; estCostUsd?: number };
  }>;
  memory?: {
    active?: Array<{ id: string; text?: string; prompt?: string }>;
  };
  automations?: RawAutomationItem[];
}

export interface LiveBotApproval {
  id: string;
  tool?: string;
  summary?: string;
  operation?: string;
  createdAt?: number;
}

const DEVICE_ID_KEY = 'mori_desktop_device_id';

export function getOrCreateDesktopId(): string {
  try {
    const existing = localStorage.getItem(DEVICE_ID_KEY);
    if (existing && existing.trim()) return existing;
    const next = `desk_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
    localStorage.setItem(DEVICE_ID_KEY, next);
    return next;
  } catch {
    return 'desk_preview';
  }
}

interface ManagedTunnel {
  machineId: string;
  relay: RelayServerConfig;
  tunnel: DesktopTunnel;
  connected: boolean;
}

export class MachineTunnelHub {
  private readonly tunnels = new Map<string, ManagedTunnel>();
  private readonly deviceId = getOrCreateDesktopId();
  private readonly deviceName = 'Mori Desktop';
  readonly messaging = new DesktopMessagingService(this.deviceId, '我');

  getDeviceId(): string {
    return this.deviceId;
  }

  ensure(
    machineId: string,
    relay: RelayServerConfig,
    opts?: {
      pairPin?: string;
      onStatusChange?: (connected: boolean, reason?: string) => void;
      onPairRejected?: (reason: PairRejectReason) => void;
      onTermGone?: (sid: string) => void;
    },
  ): DesktopTunnel {
    const existing = this.tunnels.get(machineId);
    if (
      existing &&
      existing.relay.url === relay.url &&
      existing.relay.sid === relay.sid &&
      existing.relay.token === relay.token
    ) {
      if (opts?.pairPin) existing.tunnel.setPairPin(opts.pairPin);
      return existing.tunnel;
    }

    existing?.tunnel.close();

    const tunnel = new DesktopTunnel({
      relay,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      pairPin: opts?.pairPin,
      onStatusChange: (connected, reason) => {
        const entry = this.tunnels.get(machineId);
        if (entry) entry.connected = connected;
        if (connected) {
          this.messaging.attachServer(machineId, (env) => tunnel.sendGroupFrame(env as unknown as Record<string, unknown>));
        } else {
          this.messaging.detachServer(machineId);
        }
        opts?.onStatusChange?.(connected, reason);
      },
      onPairRejected: opts?.onPairRejected,
      onTermOutput: (sid, chunk) => {
        terminalStreams.write(machineId, sid, chunk);
      },
      onTermGone: opts?.onTermGone,
      onGroupFrame: (env) => {
        this.messaging.handleIncomingFrame(machineId, env as unknown as GroupEnvelope);
      },
    });

    this.tunnels.set(machineId, { machineId, relay, tunnel, connected: false });
    return tunnel;
  }

  get(machineId: string): DesktopTunnel | null {
    return this.tunnels.get(machineId)?.tunnel ?? null;
  }

  isConnected(machineId: string): boolean {
    return Boolean(this.tunnels.get(machineId)?.tunnel.isOpen);
  }

  close(machineId: string): void {
    const entry = this.tunnels.get(machineId);
    if (entry) {
      this.messaging.detachServer(machineId);
      entry.tunnel.close();
      this.tunnels.delete(machineId);
    }
  }

  closeAll(): void {
    for (const id of [...this.tunnels.keys()]) {
      this.close(id);
    }
  }

  async listTerminals(machineId: string): Promise<LiveTerminalMeta[] | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<{ terminals?: LiveTerminalMeta[] } | LiveTerminalMeta[]>({ op: 'listTerminals' });
    if (!r.ok || !r.data) return null;
    if (Array.isArray(r.data)) return r.data;
    return Array.isArray(r.data.terminals) ? r.data.terminals : [];
  }

  async createTerminal(machineId: string, cwd = '/'): Promise<{ name: string; finger?: string } | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<{ name: string; finger?: string }>({ op: 'createTerminal', cwd });
    return r.ok && r.data?.name ? r.data : null;
  }

  sendStdin(machineId: string, remoteSid: string, data: string): boolean {
    const t = this.get(machineId);
    if (!t || !t.isOpen) return false;
    t.sendStdin(remoteSid, data);
    return true;
  }

  resizeTerminal(machineId: string, remoteSid: string, rows: number, cols: number, finger?: string): void {
    const t = this.get(machineId);
    if (!t || !t.isOpen) return;
    t.resizeTerminal(remoteSid, rows, cols, finger);
  }

  async listDir(machineId: string, path = ''): Promise<LiveDirEntry[] | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<{ content?: LiveDirEntry[] }>({ op: 'listDir', path });
    if (!r.ok || !Array.isArray(r.data?.content)) return null;
    return r.data.content;
  }

  async readFile(machineId: string, path: string): Promise<{ content: string; size?: number; tooLarge?: boolean } | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<{ content?: string; size?: number; tooLarge?: boolean }>({ op: 'readFile', path });
    if (!r.ok || !r.data) return null;
    return {
      content: r.data.tooLarge ? '(文件超过 5 MB，暂不支持直接预览)' : String(r.data.content ?? ''),
      size: r.data.size,
      tooLarge: r.data.tooLarge,
    };
  }

  async sampleMetrics(machineId: string): Promise<LiveHostMetrics | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<LiveHostMetrics>({ op: 'host.metrics' }, 8000);
    if (!r.ok || !r.data) return null;
    return r.data;
  }

  async fetchRoster(machineId: string): Promise<LiveRosterAgent[]> {
    const t = this.get(machineId);
    if (!t) return [];
    const r = await t.rpc<{ agents?: LiveRosterAgent[] }>({ op: 'chat.roster' }, 8000);
    if (!r.ok || !Array.isArray(r.data?.agents)) return [];
    return r.data.agents;
  }

  async fetchBotRuntime(machineId: string, name: string): Promise<LiveBotRuntime | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<LiveBotRuntime>({ op: 'chat.botRuntime', name }, 8000);
    return r.ok && r.data ? r.data : null;
  }

  async fetchBotApprovals(machineId: string, name: string): Promise<LiveBotApproval[]> {
    const t = this.get(machineId);
    if (!t) return [];
    const r = await t.rpc<{ canManage?: boolean; approvals?: LiveBotApproval[] }>({ op: 'chat.botPolicy', name }, 6000);
    if (!r.ok || r.data?.canManage === false || !Array.isArray(r.data?.approvals)) return [];
    return r.data.approvals;
  }

  /** 读取数字人完整权限策略（BotPolicyInfo）：canManage/permissions/workerAccessMode/commandSandbox */
  async fetchBotPolicy(machineId: string, name: string): Promise<BotPolicyInfo | null> {
    const t = this.get(machineId);
    if (!t) return null;
    const r = await t.rpc<BotPolicyInfo>({ op: 'chat.botPolicy', name }, 8000);
    if (!r.ok || !r.data?.permissions) return null;
    return r.data;
  }

  /** 写入完整权限结构（不含目录；目录走 setBotDirectory）。返回服务端规范化后的最新策略。 */
  async saveBotPolicy(
    machineId: string,
    name: string,
    permissions: BotPermissionsInfo,
  ): Promise<{ ok: boolean; error?: string; policy?: BotPolicyInfo }> {
    const t = this.get(machineId);
    if (!t) return { ok: false, error: '目标电脑未连接' };
    const r = await t.rpc<BotPolicyInfo>({ op: 'chat.botPolicy', name, permissions }, 10000);
    if (!r.ok || !r.data?.permissions) return { ok: false, error: r.error || '权限保存失败' };
    return { ok: true, policy: r.data };
  }

  /** 修改独立数字人的工作目录（chat.botDirectory，带 expectedRevision；与权限写入分开） */
  async setBotDirectory(
    machineId: string,
    name: string,
    expectedRevision: number,
    directory: string,
  ): Promise<{ ok: boolean; error?: string; policy?: BotPolicyInfo }> {
    const t = this.get(machineId);
    if (!t) return { ok: false, error: '目标电脑未连接' };
    const r = await t.rpc<BotPolicyInfo>({ op: 'chat.botDirectory', name, expectedRevision, directory }, 10000);
    if (!r.ok || !r.data?.permissions) return { ok: false, error: r.error || '工作目录修改失败' };
    return { ok: true, policy: r.data };
  }

  /**
   * 定时开关（chat.botAutomationControl toggle）：必须带 id + expectedRevision；
   * 服务端以 requestId 幂等。冲突（事件版本已变化）由上层重取 revision 后重试。
   */
  async toggleBotAutomation(
    machineId: string,
    botId: string,
    item: { id: string; revision: number; enabled: boolean },
    requestId: string,
  ): Promise<{ ok: boolean; error?: string; automations?: RawAutomationItem[] }> {
    const t = this.get(machineId);
    if (!t) return { ok: false, error: '目标电脑未连接' };
    const r = await t.rpc<{ automations?: RawAutomationItem[] }>({
      op: 'chat.botAutomationControl',
      botId,
      control: { requestId, action: 'toggle', id: item.id, expectedRevision: item.revision, enabled: item.enabled },
    }, 8000);
    if (!r.ok) return { ok: false, error: r.error || '操作失败' };
    return { ok: true, automations: r.data?.automations };
  }

  async approveBotTool(machineId: string, name: string, approvalId: string, allow: boolean): Promise<boolean> {
    const t = this.get(machineId);
    if (!t) return false;
    const r = await t.rpc({ op: 'chat.botApprove', name, approvalId, allow }, 8000);
    return r.ok;
  }

  async addAgentToGroup(
    machineId: string,
    params: {
      code: string;
      groupId: string;
      name: string;
      cwd: string;
      platform: 'claude' | 'codex';
      role: string;
    },
  ): Promise<{ ok: boolean; error?: string }> {
    const t = this.get(machineId);
    if (!t) return { ok: false, error: '目标电脑未连接' };
    const r = await t.rpc(
      {
        op: 'chat.addAgent',
        botProtocol: 1,
        botPolicyProtocol: 1,
        code: params.code,
        groupId: params.groupId,
        name: params.name,
        cwd: params.cwd,
        platform: params.platform,
        permissions: {
          version: 1,
          directory: '.',
          read: 'allow',
          create: 'allow',
          edit: 'allow',
          delete: 'ask',
          execute: 'allow',
          commanders: 'owner',
          allowedPhoneIds: [],
        },
        onboarding: {
          version: 1,
          creationId: `desk_${Date.now().toString(36)}`,
          directory: params.cwd,
          identity: { gender: '未指定', age: 26 },
          guidance: {
            role: params.role,
            responsibilities: params.role,
            scope: params.role,
            exclusions: '',
          },
        },
      },
      120_000,
    );
    return { ok: r.ok, error: r.error };
  }

  async updateBotAvatar(machineId: string, name: string, avatarId: string): Promise<void> {
    const t = this.get(machineId);
    if (!t) return;
    await t.rpc({ op: 'chat.botRuntimeUpdate', name, expectedRevision: -1, patch: { avatarId } }, 6000).catch(() => undefined);
  }

  async addBotMemory(machineId: string, name: string, text: string, botId?: string): Promise<void> {
    const t = this.get(machineId);
    if (!t) return;
    const requestId = `madd_${Date.now().toString(36)}`;
    await t
      .rpc(
        {
          op: 'chat.botMemoryControl',
          ...(botId ? { botId } : {}),
          name,
          control: { requestId, action: 'add', text },
        },
        6000,
      )
      .catch(() => undefined);
  }
}

export const machineTunnelHub = new MachineTunnelHub();
