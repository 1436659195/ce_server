/**
 * 跨平台原生 PTY 驱动(Linux / macOS / Windows)。
 *
 * 基于 Bun >= 1.3.14 内置的 `Bun.spawn({ terminal })`:
 * - Linux / macOS: 底层走系统 openpty()
 * - Windows: 底层走系统原生 ConPTY (CreatePseudoConsole),零第三方原生扩展,完全支持单文件 --compile
 */
import { existsSync } from 'node:fs'

export interface PtySpawnOptions {
  cwd: string
  cols?: number
  rows?: number
  shell?: string
  env?: Record<string, string | undefined>
}

export interface PtyProcess {
  readonly pid: number
  write(data: Uint8Array | string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(cb: (chunk: Buffer) => void): void
  onExit(cb: (code: number | null) => void): void
}

export interface PtyDriver {
  readonly platform: string
  spawn(opts: PtySpawnOptions): PtyProcess
}

interface BunTerminalHandle {
  write(data: Uint8Array | string): void
  resize(cols: number, rows: number): void
  close(): void
  readonly closed?: boolean
}

export function resolveShell(
  override?: string,
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  deps: { exists?: (p: string) => boolean; which?: (name: string) => string | null } = {},
): string {
  const exists = deps.exists ?? existsSync
  const which = deps.which ?? ((name: string) => (typeof Bun !== 'undefined' && typeof Bun.which === 'function' ? Bun.which(name) : null))

  if (override && (exists(override) || which(override))) return override

  if (platform === 'win32') {
    const byWhich = [which('pwsh.exe'), which('powershell.exe'), which('cmd.exe')]
    for (const hit of byWhich) {
      if (hit) return hit
    }
    const candidates = [
      env.COMSPEC,
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      'C:\\Windows\\System32\\cmd.exe',
    ]
    for (const candidate of candidates) {
      if (candidate && exists(candidate)) return candidate
    }
    return 'powershell.exe'
  }

  const candidates = [override, env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh']
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate
  }
  return '/bin/sh'
}

function buildTerminalEnv(
  platform: NodeJS.Platform,
  extra?: Record<string, string | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') out[k] = v
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === 'string') out[k] = v
      else delete out[k]
    }
  }
  if (!out.TERM || out.TERM === 'dumb') out.TERM = 'xterm-256color'
  if (!out.COLORTERM) out.COLORTERM = 'truecolor'
  if (platform !== 'win32' && !out.LANG && !out.LC_ALL) out.LANG = 'C.UTF-8'
  return out
}

export class BunPtyDriver implements PtyDriver {
  readonly platform: NodeJS.Platform

  constructor(platform: NodeJS.Platform = process.platform) {
    this.platform = platform
  }

  spawn(opts: PtySpawnOptions): PtyProcess {
    if (typeof Bun === 'undefined' || typeof Bun.spawn !== 'function') {
      throw new Error('BunPtyDriver 需要 Bun 运行时(>= 1.3.14)')
    }
    const isWin = this.platform === 'win32'
    const shell = resolveShell(opts.shell, this.platform)
    const cols = Math.max(2, Math.floor(opts.cols ?? 80))
    const rows = Math.max(2, Math.floor(opts.rows ?? 24))
    const dataListeners = new Set<(chunk: Buffer) => void>()
    const exitListeners = new Set<(code: number | null) => void>()
    const bufferedBeforeAttach: Buffer[] = []
    let exited = false
    let exitCode: number | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const spawnOpts = {
      cwd: opts.cwd,
      env: buildTerminalEnv(this.platform, opts.env),
      terminal: {
        cols,
        rows,
        data(_term: unknown, chunk: Uint8Array) {
          const buf = Buffer.from(chunk)
          if (dataListeners.size === 0) {
            bufferedBeforeAttach.push(buf)
            return
          }
          for (const cb of dataListeners) cb(buf)
        },
      },
    } as Parameters<typeof Bun.spawn>[1]

    const proc = Bun.spawn([shell], spawnOpts)
    const terminal = (proc as unknown as { terminal?: BunTerminalHandle }).terminal
    if (!terminal) {
      try { proc.kill() } catch { /* ignore */ }
      throw new Error('当前 Bun 版本不支持原生 terminal PTY,请升级 Bun(>= 1.3.14)')
    }

    const closeTerminal = () => {
      try {
        if (!terminal.closed) terminal.close()
      } catch {
        /* 已关闭 */
      }
    }

    void proc.exited.then((code) => {
      exited = true
      exitCode = typeof code === 'number' ? code : null
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
      closeTerminal()
      for (const cb of exitListeners) cb(exitCode)
    })

    return {
      pid: proc.pid,
      write(data) {
        if (exited) return
        try {
          terminal.write(data)
        } catch {
          /* PTY 已关闭 */
        }
      },
      resize(nextCols, nextRows) {
        if (exited) return
        const c = Math.max(2, Math.floor(nextCols))
        const r = Math.max(2, Math.floor(nextRows))
        try {
          terminal.resize(c, r)
        } catch {
          /* PTY 已关闭 */
        }
      },
      kill() {
        if (exited) {
          closeTerminal()
          return
        }
        if (isWin) {
          // Windows ConPTY(尤其 Win11 24H2 之前):先终止子进程再关伪终端,
          // 避免 ClosePseudoConsole 阻塞等待 conhost 刷新输出管道。
          try { proc.kill() } catch { /* ignore */ }
          if (!killTimer) {
            killTimer = setTimeout(() => {
              killTimer = null
              closeTerminal()
            }, 250)
          }
          return
        }
        try { proc.kill('SIGTERM') } catch { /* ignore */ }
        closeTerminal()
        if (!killTimer) {
          killTimer = setTimeout(() => {
            killTimer = null
            if (!exited) {
              try { proc.kill('SIGKILL') } catch { /* ignore */ }
            }
          }, 1500)
        }
      },
      onData(cb) {
        dataListeners.add(cb)
        if (bufferedBeforeAttach.length > 0) {
          const pending = bufferedBeforeAttach.splice(0, bufferedBeforeAttach.length)
          for (const chunk of pending) cb(chunk)
        }
      },
      onExit(cb) {
        if (exited) {
          cb(exitCode)
          return
        }
        exitListeners.add(cb)
      },
    }
  }
}

export { BunPtyDriver as PosixPtyDriver }

export function createDefaultPtyDriver(platform: NodeJS.Platform = process.platform): PtyDriver {
  return new BunPtyDriver(platform)
}
