/**
 * 独立常驻 PTY 宿主进程(`ce --pty-host`)。
 *
 * 职责极度聚焦(几乎无需随业务升级):
 * - 托管所有本地原生 PTY 进程及其原始 ANSI 环形缓冲;
 * - 经 Unix Domain Socket(~/.ce/pty-host.sock, 0600) 向 ce --daemon 提供极简 NDJSON 协议;
 * - ce --daemon 重启或在线更新时,pty-host 继续存活,新 daemon 重连后无缝接管全部终端与历史;
 * - 收到 shutdown(控制台 [x] 停止)时杀掉全部终端进程并退出,不留孤儿。
 */
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createDefaultPtyDriver, type PtyDriver, type PtyProcess } from './pty-driver'
import { DEFAULT_PTY_RING_BYTES, PtyRingBuffer } from './pty-ring-buffer'

export const PTY_HOST_PROTOCOL_VERSION = 1

export interface PtyHostState {
  pid: number
  socketPath: string
  protocolVersion: number
  startedAt: number
}

export interface PtyHostRequest {
  id: number
  op:
    | 'hello'
    | 'create'
    | 'list'
    | 'attach'
    | 'detach'
    | 'stdin'
    | 'resize'
    | 'snapshot'
    | 'kill'
    | 'shutdown'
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
  | { event: 'output'; name: string; data: string } // base64
  | { event: 'exit'; name: string; code: number | null }

export interface PtyHostOptions {
  socketPath?: string
  statePath?: string
  driver?: PtyDriver
  maxBufferBytes?: number
  onShutdown?: () => void
}

interface Session {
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
    if (typeof raw.pid !== 'number' || typeof raw.socketPath !== 'string') return null
    try {
      process.kill(raw.pid, 0)
    } catch {
      return null
    }
    return {
      pid: raw.pid,
      socketPath: raw.socketPath,
      protocolVersion: typeof raw.protocolVersion === 'number' ? raw.protocolVersion : 1,
      startedAt: typeof raw.startedAt === 'number' ? raw.startedAt : 0,
    }
  } catch {
    return null
  }
}

function sendJson(sock: Socket, payload: PtyHostResponse | PtyHostPushEvent): void {
  if (sock.destroyed || !sock.writable) return
  try {
    sock.write(JSON.stringify(payload) + '\n')
  } catch {
    /* 对端已断 */
  }
}

export interface PtyHostServer {
  readonly socketPath: string
  readonly statePath: string
  close(): Promise<void>
}

export async function startPtyHost(opts: PtyHostOptions = {}): Promise<PtyHostServer> {
  const defaults = defaultPtyHostPaths()
  const socketPath = opts.socketPath ?? defaults.socketPath
  const statePath = opts.statePath ?? defaults.statePath
  const driver = opts.driver ?? createDefaultPtyDriver()
  const maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_PTY_RING_BYTES

  mkdirSync(dirname(socketPath), { recursive: true })
  mkdirSync(dirname(statePath), { recursive: true })

  // 单例守卫:若已有活着的 pty-host 占用同一 statePath,拒绝覆盖
  const existing = readPtyHostState(statePath)
  if (existing && existing.pid !== process.pid && existing.socketPath === socketPath) {
    throw new Error(`pty-host 已在运行 (PID ${existing.pid})`)
  }
  try { unlinkSync(socketPath) } catch { /* 无残留 socket */ }

  const sessions = new Map<string, Session>()
  const clients = new Set<Socket>()
  let nextSeq = 1
  let closing = false

  function broadcastExit(name: string, code: number | null): void {
    const evt: PtyHostPushEvent = { event: 'exit', name, code }
    for (const client of clients) sendJson(client, evt)
  }

  function createSession(cwd: string, cols?: number, rows?: number): Session {
    const name = String(nextSeq++)
    const proc = driver.spawn({ cwd, cols, rows })
    const session: Session = {
      name,
      cwd,
      lastActivityAt: new Date().toISOString(),
      proc,
      ring: new PtyRingBuffer(maxBufferBytes),
      subscribers: new Set(),
      exited: false,
      exitWaiters: [],
    }
    sessions.set(name, session)

    proc.onData((chunk) => {
      session.lastActivityAt = new Date().toISOString()
      session.ring.append(chunk)
      if (session.subscribers.size === 0) return
      const evt: PtyHostPushEvent = { event: 'output', name, data: chunk.toString('base64') }
      for (const sock of session.subscribers) sendJson(sock, evt)
    })

    proc.onExit((code) => {
      session.exited = true
      sessions.delete(name)
      const waiters = session.exitWaiters.splice(0, session.exitWaiters.length)
      for (const resolve of waiters) resolve()
      if (!closing) broadcastExit(name, code)
    })

    return session
  }

  async function killSession(name: string): Promise<void> {
    const session = sessions.get(name)
    if (!session) return // 幂等:已不存在视为已删
    if (session.exited) {
      sessions.delete(name)
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        sessions.delete(name)
        resolve()
      }, 3000)
      session.exitWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
      session.proc.kill()
    })
  }

  async function killAllSessions(): Promise<void> {
    const names = [...sessions.keys()]
    await Promise.all(names.map((name) => killSession(name)))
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
    await new Promise<void>((resolve) => server.close(() => resolve()))
    try { unlinkSync(socketPath) } catch { /* ignore */ }
    try { unlinkSync(statePath) } catch { /* ignore */ }
    opts.onShutdown?.()
  }

  async function handleRequest(sock: Socket, req: PtyHostRequest): Promise<void> {
    const reply = (res: Omit<PtyHostResponse, 'id'>) => sendJson(sock, { id: req.id, ...res })
    try {
      switch (req.op) {
        case 'hello':
          reply({
            ok: true,
            data: {
              protocolVersion: PTY_HOST_PROTOCOL_VERSION,
              pid: process.pid,
              platform: driver.platform,
              terminalCount: sessions.size,
            },
          })
          return
        case 'create': {
          const cwd = req.cwd || homedir()
          const s = createSession(cwd, req.cols, req.rows)
          reply({
            ok: true,
            data: { name: s.name, cwd: s.cwd, last_activity: s.lastActivityAt },
          })
          return
        }
        case 'list':
          reply({
            ok: true,
            data: {
              terminals: [...sessions.values()].map((s) => ({
                name: s.name,
                cwd: s.cwd,
                last_activity: s.lastActivityAt,
              })),
            },
          })
          return
        case 'attach': {
          const s = req.name ? sessions.get(req.name) : undefined
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          s.subscribers.add(sock)
          reply({
            ok: true,
            data: {
              name: s.name,
              snapshot: s.ring.snapshot().toString('base64'),
              last_activity: s.lastActivityAt,
            },
          })
          return
        }
        case 'detach': {
          const s = req.name ? sessions.get(req.name) : undefined
          if (s) s.subscribers.delete(sock)
          reply({ ok: true })
          return
        }
        case 'stdin': {
          const s = req.name ? sessions.get(req.name) : undefined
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
          const s = req.name ? sessions.get(req.name) : undefined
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
          const s = req.name ? sessions.get(req.name) : undefined
          if (!s) {
            reply({ ok: false, error: `终端不存在: ${req.name ?? ''}` })
            return
          }
          reply({
            ok: true,
            data: { name: s.name, snapshot: s.ring.snapshot().toString('base64') },
          })
          return
        }
        case 'kill': {
          if (req.name) await killSession(req.name)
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
      for (const s of sessions.values()) s.subscribers.delete(sock)
    }
    sock.on('close', cleanup)
    sock.on('error', cleanup)
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })

  try { chmodSync(socketPath, 0o600) } catch { /* 部分文件系统不支持 chmod socket */ }

  const state: PtyHostState = {
    pid: process.pid,
    socketPath,
    protocolVersion: PTY_HOST_PROTOCOL_VERSION,
    startedAt: Date.now(),
  }
  writeFileSync(statePath, JSON.stringify(state))
  try { chmodSync(statePath, 0o600) } catch { /* ignore */ }

  return {
    socketPath,
    statePath,
    close: shutdownServer,
  }
}

/** CLI 入口(`ce --pty-host`)。 */
export async function runPtyHostCli(): Promise<void> {
  const host = await startPtyHost({
    onShutdown: () => process.exit(0),
  })
  console.log(`[ce:pty-host] 就绪 pid=${process.pid} sock=${host.socketPath}`)
  const onSignal = () => {
    void host.close().finally(() => process.exit(0))
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)
}
