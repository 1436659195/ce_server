import { base64ToBytes, bytesToBase64 } from './base64';
import { generateKeyPair, open, seal, sharedSecret, type KeyPair } from './crypto';
import { decodeFrame, encodeFrame, FrameType } from './frame';
import type { RelayServerConfig } from './qrParse';

const enc = new TextEncoder();
const dec = new TextDecoder();

export type PairRejectReason = 'not_paired' | 'pin_mismatch';

export interface RpcResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface TunnelOptions {
  relay: RelayServerConfig;
  deviceId: string;
  deviceName: string;
  pairPin?: string;
  onStatusChange?: (connected: boolean, reason?: string) => void;
  onPairRejected?: (reason: PairRejectReason) => void;
  onTermOutput?: (sid: string, chunk: string) => void;
  onTermGone?: (sid: string) => void;
  onAgentEvent?: (event: Record<string, unknown>, sid?: string) => void;
  onGroupFrame?: (env: Record<string, unknown>) => void;
}

export class DesktopTunnel {
  private readonly relay: RelayServerConfig;
  private readonly deviceId: string;
  private readonly deviceName: string;
  private pairPin?: string;
  private readonly myKp: KeyPair;
  private readonly sharedKey: Uint8Array;

  private ws: WebSocket | null = null;
  private gen = 0;
  private closed = false;
  private connected = false;
  private pairRejected: PairRejectReason | null = null;
  private relayRejected = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openWaiters: Array<{ resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private pendingRpc = new Map<
    string,
    { resolve: (r: RpcResponse) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly opts: TunnelOptions;

  constructor(opts: TunnelOptions) {
    this.opts = opts;
    this.relay = opts.relay;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.pairPin = opts.pairPin;
    this.myKp = generateKeyPair();
    this.sharedKey = sharedSecret(this.myKp.privateKey, base64ToBytes(opts.relay.cliPub));
    this.connect();
  }

  get isOpen(): boolean {
    return this.connected && !this.closed && this.ws?.readyState === WebSocket.OPEN;
  }

  setPairPin(pin: string): void {
    this.pairPin = pin.trim();
    this.pairRejected = null;
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendHandshake();
    } else if (!this.closed) {
      this.connect();
    }
  }

  waitForOpen(timeoutMs = 12_000): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    if (this.pairRejected) return Promise.reject(new Error(this.pairRejected === 'pin_mismatch' ? 'PIN 不正确' : '尚未授权配对'));
    if (this.relayRejected) return Promise.reject(new Error('中继拒绝连接'));
    if (this.closed) return Promise.reject(new Error('隧道已关闭'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.openWaiters = this.openWaiters.filter((w) => w.timer !== timer);
        reject(new Error('连接中继超时'));
      }, timeoutMs);
      this.openWaiters.push({ resolve, reject, timer });
    });
  }

  async rpc<T = unknown>(req: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcResponse<T>> {
    await this.waitForOpen(Math.min(timeoutMs, 10_000));
    const reqId = `d_${Math.random().toString(36).slice(2, 10)}`;
    const payload = seal(this.sharedKey, enc.encode(JSON.stringify(req)));
    return new Promise<RpcResponse<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(reqId);
        reject(new Error(`RPC 超时 (${String(req.op ?? 'unknown')})`));
      }, timeoutMs);
      this.pendingRpc.set(reqId, { resolve: resolve as (r: RpcResponse) => void, reject, timer });
      try {
        this.ws!.send(encodeFrame({ type: FrameType.RPCReq, reqId, payload }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendStdin(sid: string, data: string): void {
    if (!this.isOpen) return;
    const payload = seal(this.sharedKey, enc.encode(data));
    this.ws!.send(encodeFrame({ type: FrameType.TermStdin, sid, payload }));
  }

  resizeTerminal(sid: string, rows: number, cols: number, finger?: string): void {
    if (!this.isOpen) return;
    const body = { op: 'resize', rows, cols, ...(finger ? { finger } : {}) };
    const payload = seal(this.sharedKey, enc.encode(JSON.stringify(body)));
    this.ws!.send(encodeFrame({ type: FrameType.Control, sid, payload }));
  }

  sendGroupFrame(env: Record<string, unknown>): void {
    if (!this.isOpen) throw new Error('中继隧道尚未就绪');
    const payload = enc.encode(JSON.stringify(env));
    this.ws!.send(encodeFrame({ type: FrameType.GroupFrame, payload }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.gen += 1;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    const err = new Error('隧道已关闭');
    this.rejectOpenWaiters(err);
    this.rejectAllRpcs(err);
    this.opts.onStatusChange?.(false, 'closed');
  }

  private connect(): void {
    if (this.closed || typeof WebSocket === 'undefined') return;
    const myGen = ++this.gen;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    const base = this.relay.url.replace(/\/$/, '');
    const url = `${base}/${encodeURIComponent(this.relay.sid)}?token=${encodeURIComponent(this.relay.token)}&phoneId=${encodeURIComponent(this.deviceId)}`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      if (myGen !== this.gen || this.closed) return;
      this.connected = true;
      this.sendHandshake();
      this.resolveOpenWaiters();
      this.opts.onStatusChange?.(true);
    };

    ws.onmessage = (ev) => {
      if (myGen !== this.gen || this.closed || typeof ev.data !== 'string') return;
      this.handleRaw(ev.data);
    };

    ws.onclose = (ev) => {
      if (myGen !== this.gen || this.closed) return;
      this.connected = false;
      this.ws = null;
      this.rejectAllRpcs(new Error('中继连接已断开'));
      this.opts.onStatusChange?.(false, ev.reason || 'disconnected');
      if (!this.relayRejected && !this.pairRejected) {
        this.scheduleReconnect();
      }
    };
  }

  private sendHandshake(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const hs: Record<string, string> = {
      k: bytesToBase64(this.myKp.publicKey),
      id: this.deviceId,
      n: this.deviceName,
    };
    if (this.pairPin) hs.pin = this.pairPin;
    this.ws.send(encodeFrame({ type: FrameType.Control, payload: enc.encode(JSON.stringify(hs)) }));
  }

  private handleRaw(raw: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.type === 'string') {
      if (parsed.type === 'cliLeft') {
        this.rejectAllRpcs(new Error('目标电脑离线'));
        this.opts.onStatusChange?.(false, 'cliLeft');
      } else if (parsed.type === 'error') {
        this.relayRejected = true;
        const err = new Error(String(parsed.message ?? '中继拒绝连接'));
        this.rejectOpenWaiters(err);
        this.rejectAllRpcs(err);
      }
      return;
    }

    if (typeof parsed.payload !== 'string') return;
    let frame;
    try {
      frame = decodeFrame(raw);
    } catch {
      return;
    }

    if (frame.type === FrameType.PairReject) {
      try {
        const body = JSON.parse(dec.decode(frame.payload)) as { reason?: PairRejectReason };
        const reason: PairRejectReason = body.reason === 'pin_mismatch' ? 'pin_mismatch' : 'not_paired';
        this.pairRejected = reason;
        const err = new Error(reason === 'pin_mismatch' ? 'PIN 不正确' : '尚未授权配对');
        this.rejectOpenWaiters(err);
        this.rejectAllRpcs(err);
        this.opts.onPairRejected?.(reason);
      } catch {
        // ignore
      }
      return;
    }

    if (frame.type === FrameType.GroupFrame) {
      try {
        this.opts.onGroupFrame?.(JSON.parse(dec.decode(frame.payload)) as Record<string, unknown>);
      } catch {
        // ignore
      }
      return;
    }

    let plainBytes: Uint8Array;
    try {
      plainBytes = open(this.sharedKey, frame.payload);
    } catch {
      return;
    }
    const text = dec.decode(plainBytes);

    if (frame.type === FrameType.RPCResp && frame.reqId) {
      const pending = this.pendingRpc.get(frame.reqId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpc.delete(frame.reqId);
        try {
          pending.resolve(JSON.parse(text) as RpcResponse);
        } catch {
          pending.reject(new Error('RPC JSON 解析失败'));
        }
      }
      return;
    }

    if (frame.type === FrameType.TermOutput && frame.sid) {
      let chunk = text;
      try {
        const arr = JSON.parse(text);
        if (Array.isArray(arr) && arr[0] === 'stdout' && typeof arr[1] === 'string') {
          chunk = arr[1];
        }
      } catch {
        // raw stdout
      }
      this.opts.onTermOutput?.(frame.sid, chunk);
      return;
    }

    if (frame.type === FrameType.AgentEvent) {
      try {
        this.opts.onAgentEvent?.(JSON.parse(text) as Record<string, unknown>, frame.sid);
      } catch {
        // ignore
      }
      return;
    }

    if (frame.type === FrameType.Control) {
      try {
        const ctrl = JSON.parse(text) as { op?: string; name?: string };
        if (ctrl.op === 'termGone' && ctrl.name) {
          this.opts.onTermGone?.(ctrl.name);
        }
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.closed) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, 2500);
  }

  private resolveOpenWaiters(): void {
    for (const w of this.openWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  private rejectOpenWaiters(err: Error): void {
    for (const w of this.openWaiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(err);
    }
  }

  private rejectAllRpcs(err: Error): void {
    for (const [id, p] of this.pendingRpc.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pendingRpc.delete(id);
    }
  }
}
