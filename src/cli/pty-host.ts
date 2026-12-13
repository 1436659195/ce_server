/**
 * 独立常驻 PTY 宿主进程(`ce --pty-host`)。
 *
 * 职责极度聚焦(几乎无需随业务升级):
 * - 按 workspaceId(一手机一工作区)严格隔离本地原生 PTY 进程与原始 ANSI 环形缓冲;
 * - 每个 workspace 独立按 1, 2, 3, 4... 顺序编号,不同 workspace 互不可见、不可接管、不可旁观;
 * - 本地 IPC 跨平台传输:
 *     - Linux / macOS: Unix Domain Socket(~/.ce/pty-host.sock, 0600)
 *     - Windows: 127.0.0.1 随机端口 + 随机 24 字节 token 鉴权(落盘在 ~/.ce/pty-host.json, 0600)
 * - ce --daemon 重启或在线更新时,pty-host 继续存活,新 daemon 重连后无缝接管全部终端与历史;
 * - 收到 shutdown(控制台 [x] 停止)时杀掉全部终端进程并退出,不留孤儿。
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createDefaultPtyDriver, type PtyDriver, type PtyProcess } from './pty-driver'
import { DEFAULT_PTY_RING_BYTES, PtyRingBuffer } from './pty-ring-buffer'
import { connectionEvent, startConnectionDiagnostics } from '../shared/connection-diagnostics'

export const PTY_HOST_PROTOCOL_VERSION = 2
export const DEFAULT_WORKSPACE_ID = 'default'

export type PtyHostTransport = 'unix' | 'tcp'

export interface PtyHostState {
  pid: number
  transport: PtyHostTransport
  socketPath?: string
  port?: number
  token?: string
  protocolVersion: number
  startedAt: number
}

export interface PtyHostRequest {
  id: number
  op:
    | 'auth'
    | 'hello'
    | 'create'
    | 'list'
    | 'attach'
    | 'detach'
    | 'stdin'
    | 'resize'
    | 'snapshot'
    | 'kill'
    | 'killWorkspace'
    | 'shutdown'
  token?: string
  workspaceId?: string
  name?: string
  cwd?: string
  cols?: number
  rows?: number
  data?: string // base64
}

export interface PtyHostResponse {
  id: number
  ok: boolean
  data?: unknown
  error?: string
}

export type PtyHostPushEvent =
  | { event: 'output'; workspaceId: string; name: string; data: string } // base64
  | { event: 'exit'; workspaceId: string; name: string; code: number | null }

export interface PtyHostOptions {
  transport?: PtyHostTransport
  socketPath?: string
  port?: number
  token?: string
  statePath?: string
  driver?: PtyDriver
  maxBufferBytes?: number
  onShutdown?: () => void
}

interface Session {
  workspaceId: string
  name: string
  cwd: string
  lastActivityAt: string
  proc: PtyProcess
  ring: PtyRingBuffer
  subscribers: Set<Socket>
  exited: boolean
  exitWaiters: Array<() => void>
}

export function defaultPtyHostPaths(ceDir: string = join(homedir(), '.ce')): {
  socketPath: string
  statePath: string
} {
  return {
    socketPath: join(ceDir, 'pty-host.sock'),
    statePath: join(ceDir, 'pty-host.json'),
  }
}

export function readPtyHostState(statePath: string): PtyHostState | null {
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PtyHostState>
    if (typeof raw.pid !== 'number') return null
    try {
      process.kill(raw.pid, 0)
    } catch {
      return null
    }
    const transport: PtyHostTransport =
      raw.transport === 'tcp' || (raw.transport === undefined && typeof raw.port === 'number')
        ? 'tcp'
        : 'unix'
    if (transport === 'unix' && typeof raw.socketPath !== 'string') return null
    if (transport === 'tcp' && (typeof raw.port !== 'number' || typeof raw.token !== 'string')) return null
    return {
      pid: raw.pid,
      transport,
      ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
      ...(typeof raw.port === 'number' ? { port: raw.port } : {}),
      ...(typeof raw.token === 'string' ? { token: raw.token } : {}),
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : 1,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
    }
  } catch {
    return null
  }
}

function tokenEquals(expected: string, provided: string | undefined): boolean {
  if (!provided) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function sendJson(sock: Socket, payload: PtyHostResponse | PtyHostPushEvent): void {
  if (sock.destroyed || !sock.writable) return
  try {
    sock.write(JSON.stringify(payload) + '\n')
  } catch {
    /* 对端已断 */
  }
}

function normWorkspace(wsId?: string): string {
  return wsId && wsId.trim() ? wsId.trim() : DEFAULT_WORKSPACE_ID
}

export interface PtyHostServer {
  readonly transport: PtyHostTransport
  readonly socketPath?: string
  readonly port?: number
  readonly token?: string
  readonly statePath: string
  close(): Promise<void>
}

export async function startPtyHost(opts: PtyHostOptions = {}): Promise<PtyHostServer> {
  const defaults = defaultPtyHostPaths()
  const transport: PtyHostTransport = opts.transport ?? (process.platform === 'win32' ? 'tcp' : 'unix')
  const socketPath = transport === 'unix' ? (opts.socketPath ?? defaults.socketPath) : undefined
  const authToken = transport === 'tcp' ? (opts.token ?? randomBytes(24).toString('hex')) : undefined
  const statePath = opts.statePath ?? defaults.statePath
  const driver = opts.driver ?? createDefaultPtyDriver()
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_PTY_RING_BYTES

  if (socketPath) mkdirSync(dirname(socketPath), { recursive: true })
  mkdirSync(dirname(statePath), { recursive: true })

  // 单例守卫:若已有活着的 pty-host 占用同一 statePath,拒绝覆盖
  const existing = readPtyHostState(statePath)
  if (existing && existing.pid !== process.pid) {
    if (transport === 'tcp' || existing.socketPath === socketPath) {
      throw new Error(`pty-host 已在运行 (PID ${existing.pid})`)
    }
  }
  if (socketPath) {
    try { unlinkSync(socketPath) } catch { /* 无残留 socket */ }
  }

  /** workspaceId → (localName → Session) */
  const workspaces = new Map<string, Map<string, Session>>()
  /** 每个 workspace 独立单调递增序号(1, 2, 3, 4...) */
  const nextSeqByWorkspace = new Map<string, number>()
  const clients = new Set<Socket>()
  const authedClients = new Set<Socket>()
  let closing = false

  function totalSessionCount(): number {
    let total = 0
    for (const m of workspaces.values()) total += m.size
    return total
  }

  function getSession(workspaceId: string, name?: string): Session | undefined {
    if (!name) return undefined
    return workspaces.get(workspaceId)?.get(name)
  }

  function broadcastExit(workspaceId: string, name: string, code: number | null): void {
    const evt: PtyHostPushEvent = { event: 'exit', workspaceId, name, code }
    for (const client of authedClients) sendJson(client, evt)
  }

  function createSession(workspaceId: string, cwd: string, cols?: number, rows?: number): Session {
    let wsMap = workspaces.get(workspaceId)
    if (!wsMap) workspaces.set(workspaceId, (wsMap = new Map()))
    const seq = nextSeqByWorkspace.get(workspaceId) ?? 1
    nextSeqByWorkspace.set(workspaceId, seq + 1)
    const name = String(seq)

    const proc = driver.spawn({ cwd, cols, rows })
    const session: Session = {
      workspaceId,
      name,
      cwd,
      lastActivityAt: new Date().toISOString(),
      proc,
      ring: new PtyRingBuffer(maxBufferBytes),
      subscribers: new Set(),
      exited: false,
      exitWaiters: [],
    }
    wsMap.set(name, session)

    proc.onData((chunk) => {
      session.lastActivityAt = new Date().toISOString()
      session.ring.append(chunk)
      if (session.subscribers.size === 0) return
      const evt: PtyHostPushEvent = { event: 'output', workspaceId, name, data: chunk.toString('base64') }
      for (const sock of session.subscribers) sendJson(sock, evt)
    })

    proc.onExit((code) => {
      session.exited = true
      const map = workspaces.get(workspaceId)
      if (map) {
        map.delete(name)
        if (map.size === 0) workspaces.delete(workspaceId)
      }
      const waiters = session.exitWaiters.splice(0, session.exitWaiters.length)
      for (const resolve of waiters) resolve()
      if (!closing) broadcastExit(workspaceId, name, code)
    })

    return session
  }

  async function killSession(workspaceId: string, name: string): Promise<void> {
    const session = getSession(workspaceId, name)
    if (!session) return
    const remove = () => {
      const map = workspaces.get(workspaceId)
      if (map) {
        map.delete(name)
        if (map.size === 0) workspaces.delete(workspaceId)
      }
    }
    if (session.exited) {
      remove()
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        remove()
        resolve()
      }, 3000)
      session.exitWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
      session.proc.kill()
    })
  }

  async function killWorkspaceSessions(workspaceId: string): Promise<void> {
    const map = workspaces.get(workspaceId)
    if (!map) return
    const names = [...map.keys()]
    await Promise.all(names.map((name) => killSession(workspaceId, name)))
    nextSeqByWorkspace.delete(workspaceId)
  }

  async function killAllSessions(): Promise<void> {
    const wsIds = [...workspaces.keys()]
    await Promise.all(wsIds.map((wsId) => killWorkspaceSessions(wsId)))
  }

  let server: Server
  async function shutdownServer(): Promise<void> {
    if (closing) return
    closing = true
    await killAllSessions()
    for (const c of clients) {
      try { c.end() } catch { /* ignore */ }
    }
    clients.clear()
    authedClients.clear()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    if (socketPath) {
      try { unlinkSync(socketPath) } catch { /* ignore */ }
    }
    try { unlinkSync(statePath) } catch { /* ignore */ }
    opts.onShutdown?.()
  }

  async function handleRequest(sock: Socket, req: PtyHostRequest): Promise<void> {
    const reply = (res: Omit<PtyHostResponse, 'id'>) => sendJson(sock, { id: req.id, ...res })

    // TCP 回环模式强制先鉴权(防本机其他进程/浏览器 SSRF 访问)
    if (authToken && !authedClients.has(sock)) {
      if (req.op === 'auth' && tokenEquals(authToken, req.token)) {
        authedClients.add(sock)
        reply({ ok: true })
        return
      }
      reply({ ok: false, error: 'pty-host 鉴权失败' })
      try { sock.end() } catch { /* ignore */ }
      return
    }

    const wsId = normWorkspace(req.workspaceId)
    try {
      switch (req.op) {
        case 'auth':
          reply({ ok: true })
          return
        case 'hello':
          reply({
            ok: true,
            data: {
              protocolVersion: PTY_HOST_PROTOCOL_VERSION,
              pid: process.pid,
              platform: driver.platform,
              terminalCount: totalSessionCount(),
            },
          })
          return
        case 'create': {
          const cwd = req.cwd || homedir()
          const s = createSession(wsId, cwd, req.cols, req.rows)
          reply({
            ok: true,
            data: { name: s.name, workspaceId: s.workspaceId, cwd: s.cwd, last_activity: s.lastActivityAt },
          })
          return
        }
        case 'list': {
          const terminals: Array<{ name: string; workspaceId: string; cwd: string; last_activity: string }> = []
          if (req.workspaceId !== undefined) {
            for (const s of workspaces.get(wsId)?.values() ?? []) {
              terminals.push({ name: s.name, workspaceId: s.workspaceId, cwd: s.cwd, last_activity: s.lastActivityAt })
            }
          } else {
            for (const wsMap of workspaces.values()) {
              for (const s of wsMap.values()) {
                terminals.push({ name: s.name, workspaceId: s.workspaceId, cwd: s.cwd, last_activity: s.lastActivityAt })
              }
            }
          }
          reply({ ok: true, data: { terminals } })
          return
        }
        case 'attach': {
          const s = getSession(wsId, req.name)
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          s.subscribers.add(sock)
          reply({
            ok: true,
            data: {
              name: s.name,
              workspaceId: s.workspaceId,
              snapshot: s.ring.snapshot().toString('base64'),
              last_activity: s.lastActivityAt,
            },
          })
          return
        }
        case 'detach': {
          const s = getSession(wsId, req.name)
          if (s) s.subscribers.delete(sock)
          reply({ ok: true })
          return
        }
        case 'stdin': {
          const s = getSession(wsId, req.name)
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          s.lastActivityAt = new Date().toISOString()
          s.proc.write(Buffer.from(req.data ?? '', 'base64'))
          reply({ ok: true })
          return
        }
        case 'resize': {
          const s = getSession(wsId, req.name)
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          if (typeof req.cols === 'number' && typeof req.rows === 'number') {
            s.proc.resize(req.cols, req.rows)
          }
          reply({ ok: true })
          return
        }
        case 'snapshot': {
          const s = getSession(wsId, req.name)
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          reply({
            ok: true,
            data: { name: s.name, workspaceId: s.workspaceId, snapshot: s.ring.snapshot().toString('base64') },
          })
          return
        }
        case 'kill': {
          if (req.name) await killSession(wsId, req.name)
          reply({ ok: true })
          return
        }
        case 'killWorkspace': {
          await killWorkspaceSessions(wsId)
          reply({ ok: true })
          return
        }
        case 'shutdown': {
          reply({ ok: true })
          setTimeout(() => { void shutdownServer() }, 10)
          return
        }
        default:
          reply({ ok: false, error: `未知 pty-host 操作: ${String((req as { op?: unknown }).op)}` })
      }
    } catch (e) {
      reply({ ok: false, error: (e as Error).message })
    }
  }

  server = createServer((sock) => {
    clients.add(sock)
    if (!authToken) authedClients.add(sock)
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          try {
            const req = JSON.parse(line) as PtyHostRequest
            void handleRequest(sock, req)
          } catch {
            /* 忽略畸形行 */
          }
        }
        idx = buf.indexOf('\n')
      }
    })
    const cleanup = () => {
      clients.delete(sock)
      authedClients.delete(sock)
      for (const wsMap of workspaces.values()) {
        for (const s of wsMap.values()) s.subscribers.delete(sock)
      }
    }
    sock.on('close', cleanup)
    sock.on('error', cleanup)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    const onListen = () => {
      server.off('error', reject)
      resolve()
    }
    if (transport === 'tcp') server.listen(opts.port ?? 0, '127.0.0.1', onListen)
    else server.listen(socketPath!, onListen)
  })

  let boundPort: number | undefined
  if (transport === 'tcp') {
    const addr = server.address() as AddressInfo | null
    if (!addr || typeof addr.port !== 'number') throw new Error('pty-host 无法获取 TCP 监听端口')
    boundPort = addr.port
  } else if (socketPath) {
    try { chmodSync(socketPath, 0o600) } catch { /* 部分文件系统不支持 chmod socket */ }
  }

  const state: PtyHostState = {
    pid: process.pid,
    transport,
    ...(socketPath ? { socketPath } : {}),
    ...(boundPort !== undefined ? { port: boundPort } : {}),
    ...(authToken ? { token: authToken } : {}),
    protocolVersion: PTY_HOST_PROTOCOL_VERSION,
    startedAt: Date.now(),
  }
  writeFileSync(statePath, JSON.stringify(state))
  try { chmodSync(statePath, 0o600) } catch { /* ignore */ }

  return {
    transport,
    socketPath,
    port: boundPort,
    token: authToken,
    statePath,
    close: shutdownServer,
  }
}

/** CLI 入口(`ce --pty-host`)。 */
export async function runPtyHostCli(): Promise<void> {
  startConnectionDiagnostics({ component: 'pty-host' })
  const host = await startPtyHost({
    onShutdown: () => process.exit(0),
  })
  const endpoint = host.transport === 'tcp' ? `127.0.0.1:${host.port}` : host.socketPath
  connectionEvent('pty_host.ready', { transport: host.transport, protocolVersion: PTY_HOST_PROTOCOL_VERSION }, true)
  console.log(`[ce:pty-host] 就绪 pid=${process.pid} transport=${host.transport} endpoint=${endpoint}`)
  const onSignal = () => {
    connectionEvent('pty_host.stopping', {}, true)
    void host.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
}
