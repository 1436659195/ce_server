import { DesktopTunnel, type PairRejectReason } from './relay/tunnel';
import { terminalStreams } from './relay/terminalStreams';
import type { RelayServerConfig } from './relay/qrParse';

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

export interface LiveRosterBot {
  id: string;
  name: string;
  engine: 'Claude Code' | 'Codex' | 'Gemini';
  cwd?: string;
  online?: boolean;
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

  ensure(
    machineId: string,
    relay: RelayServerConfig,
    opts?: {
      pairPin?: string;
      onStatusChange?: (connected: boolean, reason?: string) => void;
      onPairRejected?: (reason: PairRejectReason) => void;
      onTermGone?: (sid: string) => void;
      onGroupFrame?: (env: Record<string, unknown>) => void;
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
        opts?.onStatusChange?.(connected, reason);
      },
      onPairRejected: opts?.onPairRejected,
      onTermOutput: (sid, chunk) => {
        terminalStreams.write(machineId, sid, chunk);
      },
      onTermGone: opts?.onTermGone,
      onGroupFrame: opts?.onGroupFrame,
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
    const r = await t.rpc<{ terminals?: LiveTerminalMeta[] }>({ op: 'listTerminals' });
    if (!r.ok || !Array.isArray(r.data?.terminals)) return null;
    return r.data.terminals;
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

  async fetchRoster(machineId: string): Promise<LiveRosterBot[]> {
    const t = this.get(machineId);
    if (!t) return [];
    const r = await t.rpc<{ registered?: Array<Record<string, unknown>>; candidates?: Array<Record<string, unknown>> }>({
      op: 'chat.roster',
    });
    if (!r.ok || !r.data) return [];
    const rawList = [...(r.data.registered ?? []), ...(r.data.candidates ?? [])];
    const seen = new Set<string>();
    const out: LiveRosterBot[] = [];
    for (const item of rawList) {
      const name = String(item.name ?? item.agent ?? item.id ?? '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const rawEng = String(item.engine ?? item.kind ?? '').toLowerCase();
      const engine: LiveRosterBot['engine'] = rawEng.includes('codex')
        ? 'Codex'
        : rawEng.includes('gemini')
          ? 'Gemini'
          : 'Claude Code';
      out.push({
        id: `live-${machineId}-${name}`,
        name,
        engine,
        cwd: item.cwd ? String(item.cwd) : undefined,
        online: item.online !== false,
      });
    }
    return out;
  }
}

export const machineTunnelHub = new MachineTunnelHub();
