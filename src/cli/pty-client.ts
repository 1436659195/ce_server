/**
 * ce --daemon 连接独立 pty-host 的客户端。
 *
 * 职责:
 * - 自动连 ~/.ce/pty-host.sock;若宿主未启动且允许 autoSpawn,则 detached 拉起 `ce --pty-host` 并等待就绪;
 * - 按 workspaceId(一手机一工作区)透传终端操作与推送事件;
 * - disconnect() 只断开本客户端连接(供 [r] 重启 / [u] 更新:终端继续存活);
 * - shutdownHost() 通知 pty-host 杀掉全部终端并退出(供 [x] 彻底停止)。
 */
import { createConnection, type Socket } from 'node:net'
import { openSync, mkdirSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import {
  DEFAULT_WORKSPACE_ID,
  defaultPtyHostPaths,
  readPtyHostState,
  type PtyHostPushEvent,
  type PtyHostRequest,
  type PtyHostResponse,
} from './pty-host'
import { rotateLogIfBig } from './log'

export interface PtyTerminalInfo {
  name: string
  workspaceId?: string
  cwd?: string
  last_activity?: string
}

export interface PtyHostHealth {
  ok: boolean
  pid?: number
  platform?: string
  terminalCount?: number
  protocolVersion?: number
}

export interface PtyHostClientOptions {
  socketPath?: string
  statePath?: string
  /** 默认 true:连不上时自动 detached 拉起 `ce --pty-host`。测试时可传 false 或自定义 spawnHost。 */
  autoSpawn?: boolean
  spawnHost?: () => void
  connectTimeoutMs?: number
  requestTimeoutMs?: number
}

interface PendingReq {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function defaultSpawnPtyHost(): void {
  const isDev = process.argv[1]?.endsWith('.ts') ?? false
  const cmd = isDev ? process.argv[0]! : process.execPath
  const args = isDev ? [process.argv[1]!, '--pty-host'] : ['--pty-host']
  let stdio: Array<'ignore' | number> = ['ignore', 'ignore', 'ignore']
  try {
    const logPath = join(homedir(), '.ce', 'pty-host.log')
    mkdirSync(dirname(logPath), { recursive: true })
    rotateLogIfBig(logPath)
    const fd = openSync(logPath, 'a')
    stdio = ['ignore', fd, fd]
  } catch {
    /* 回退 ignore */
  }
  spawn(cmd, args, { detached: true, stdio, cwd: process.cwd() }).unref()
}

export class PtyHostClient {
  private readonly socketPath: string
  private readonly statePath: string
  private readonly autoSpawn: boolean
  private readonly spawnHost: () => void
  private readonly connectTimeoutMs: number
  private readonly requestTimeoutMs: number

  private sock: Socket | null = null
  private connecting: Promise<void> | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingReq>()
  private readonly outputListeners = new Set<(name: string, chunk: Buffer, workspaceId: string) => void>()
  private readonly exitListeners = new Set<(name: string, code: number | null, workspaceId: string) => void>()
  private readonly disconnectListeners = new Set<() => void>()

  constructor(opts: PtyHostClientOptions = {}) {
    const defaults = defaultPtyHostPaths()
    this.socketPath = opts.socketPath ?? defaults.socketPath
    this.statePath = opts.statePath ?? defaults.statePath
    this.autoSpawn = opts.autoSpawn ?? true
    this.spawnHost = opts.spawnHost ?? defaultSpawnPtyHost
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 5000
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 10000
  }

  onOutput(cb: (name: string, chunk: Buffer, workspaceId: string) => void): () => void {
    this.outputListeners.add(cb)
    return () => this.outputListeners.delete(cb)
  }

  onExit(cb: (name: string, code: number | null, workspaceId: string) => void): () => void {
    this.exitListeners.add(cb)
    return () => this.exitListeners.delete(cb)
  }

  onDisconnect(cb: () => void): () => void {
    this.disconnectListeners.add(cb)
    return () => this.disconnectListeners.delete(cb)
  }

  async ensureConnected(): Promise<void> {
    if (this.sock && !this.sock.destroyed) return
    if (this.connecting) return this.connecting

    this.connecting = (async () => {
      try {
        await this.tryConnectOnce()
        return
      } catch (firstErr) {
        if (!this.autoSpawn) throw firstErr
      }

      // 若没有活着的 pty-host,拉起一个
      if (!readPtyHostState(this.statePath)) {
        this.spawnHost()
      }

      const deadline = Date.now() + this.connectTimeoutMs
      let lastErr: unknown
      while (Date.now() < deadline) {
        try {
          await this.tryConnectOnce()
          return
        } catch (e) {
          lastErr = e
          await new Promise((r) => setTimeout(r, 100))
        }
      }
      throw new Error(`无法连接 pty-host (${this.socketPath}): ${(lastErr as Error)?.message ?? '超时'}`)
    })().finally(() => {
      this.connecting = null
    })

    return this.connecting
  }

  private tryConnectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = createConnection(this.socketPath)
      let settled = false
      const onError = (err: Error) => {
        if (!settled) {
          settled = true
          sock.destroy()
          reject(err)
        }
      }
      sock.once('error', onError)
      sock.once('connect', () => {
        settled = true
        sock.off('error', onError)
        this.attachSocket(sock)
        resolve()
      })
    })
  }

  private attachSocket(sock: Socket): void {
    this.sock = sock
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) this.handleLine(line)
        idx = buf.indexOf('\n')
      }
    })
    const onClose = () => {
      if (this.sock === sock) this.sock = null
      for (const [id, req] of this.pending) {
        clearTimeout(req.timer)
        req.reject(new Error('pty-host 连接已断开'))
        this.pending.delete(id)
      }
      for (const cb of this.disconnectListeners) cb()
    }
    sock.on('close', onClose)
    sock.on('error', () => {
      /* close 会紧随触发 */
    })
  }

  private handleLine(line: string): void {
    let msg: PtyHostResponse | PtyHostPushEvent
    try {
      msg = JSON.parse(line) as PtyHostResponse | PtyHostPushEvent
    } catch {
      return
    }
    if ('id' in msg && typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      clearTimeout(pending.timer)
      if (msg.ok) pending.resolve(msg.data)
      else pending.reject(new Error(msg.error || 'pty-host 请求失败'))
      return
    }
    if ('event' in msg) {
      const wsId = msg.workspaceId || DEFAULT_WORKSPACE_ID
      if (msg.event === 'output') {
        const buf = Buffer.from(msg.data, 'base64')
        for (const cb of this.outputListeners) cb(msg.name, buf, wsId)
      } else if (msg.event === 'exit') {
        for (const cb of this.exitListeners) cb(msg.name, msg.code, wsId)
      }
    }
  }

  private async request<T>(payload: Omit<PtyHostRequest, 'id'>): Promise<T> {
    await this.ensureConnected()
    const sock = this.sock
    if (!sock || sock.destroyed) throw new Error('pty-host 未连接')
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`pty-host 请求超时: ${payload.op}`))
      }, this.requestTimeoutMs)
      this.pending.set(id, {
        resolve: (data) => resolve(data as T),
        reject,
        timer,
      })
      try {
        sock.write(JSON.stringify({ id, ...payload }) + '\n')
      } catch (e) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(e as Error)
      }
    })
  }

  async health(): Promise<PtyHostHealth> {
    try {
      const res = await this.request<{
        protocolVersion: number
        pid: number
        platform: string
        terminalCount: number
      }>({ op: 'hello' })
      return { ok: true, ...res }
    } catch {
      return { ok: false }
    }
  }

  async createTerminal(cwd: string, cols?: number, rows?: number, workspaceId?: string): Promise<{ name: string }> {
    const res = await this.request<{ name: string }>({ op: 'create', cwd, cols, rows, workspaceId })
    return { name: res.name }
  }

  /** 传 workspaceId 只返回该工作区终端;不传则返回所有工作区终端(对账/汇总用)。 */
  async listTerminals(workspaceId?: string): Promise<PtyTerminalInfo[]> {
    const res = await this.request<{ terminals: PtyTerminalInfo[] }>({ op: 'list', workspaceId })
    return res.terminals ?? []
  }

  /** 订阅终端实时输出,并原子返回该终端已缓存的原始 ANSI 历史快照。 */
  async attach(name: string, workspaceId?: string): Promise<Buffer> {
    const res = await this.request<{ snapshot: string }>({ op: 'attach', name, workspaceId })
    return Buffer.from(res.snapshot ?? '', 'base64')
  }

  async detach(name: string, workspaceId?: string): Promise<void> {
    await this.request({ op: 'detach', name, workspaceId })
  }

  async write(name: string, data: string | Uint8Array, workspaceId?: string): Promise<void> {
    const b64 = typeof data === 'string' ? Buffer.from(data, 'utf8').toString('base64') : Buffer.from(data).toString('base64')
    await this.request({ op: 'stdin', name, data: b64, workspaceId })
  }

  async resize(name: string, cols: number, rows: number, workspaceId?: string): Promise<void> {
    await this.request({ op: 'resize', name, cols, rows, workspaceId })
  }

  async snapshot(name: string, workspaceId?: string): Promise<Buffer> {
    const res = await this.request<{ snapshot: string }>({ op: 'snapshot', name, workspaceId })
    return Buffer.from(res.snapshot ?? '', 'base64')
  }

  async deleteTerminal(name: string, workspaceId?: string): Promise<void> {
    await this.request({ op: 'kill', name, workspaceId })
  }

  async killWorkspace(workspaceId: string): Promise<void> {
    await this.request({ op: 'killWorkspace', workspaceId })
  }

  /** 彻底停止 pty-host(杀掉全部终端进程并退出)。用于控制台 [x] 停止。 */
  async shutdownHost(): Promise<void> {
    const state = readPtyHostState(this.statePath)
    if (!this.sock && !state) return
    try {
      await this.request({ op: 'shutdown' })
    } catch {
      // 若 socket 不可达但进程仍在,兜底 SIGTERM
      if (state?.pid) {
        try { process.kill(state.pid, 'SIGTERM') } catch { /* 已死 */ }
      }
    } finally {
      this.disconnect()
    }
  }

  /** 仅断开本地 socket(不杀 pty-host 和终端)。用于 [r] 重启 / [u] 更新。 */
  disconnect(): void {
    const sock = this.sock
    this.sock = null
    if (sock && !sock.destroyed) {
      try { sock.destroy() } catch { /* ignore */ }
    }
  }
}
