/**
 * 跨平台原生 PTY 驱动抽象。
 *
 * - Linux / macOS: PosixPtyDriver(基于 Bun 1.3+ 原生 Bun.spawn({ terminal }),零原生依赖)
 * - Windows: WindowsPtyDriver 占位实现(预留统一接口,后续接入 ConPTY)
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

function resolvePosixShell(override?: string): string {
  const candidates = [override, process.env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh']
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return '/bin/sh'
}

function buildTerminalEnv(extra?: Record<string, string | undefined>): Record<string, string> {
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
  if (!out.LANG && !out.LC_ALL) out.LANG = 'C.UTF-8'
  return out
}

export class PosixPtyDriver implements PtyDriver {
  readonly platform: string = process.platform

  spawn(opts: PtySpawnOptions): PtyProcess {
    if (typeof Bun === 'undefined' || typeof Bun.spawn !== 'function') {
      throw new Error('PosixPtyDriver 需要 Bun 运行时(>= 1.3)')
    }
    const shell = resolvePosixShell(opts.shell)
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
      env: buildTerminalEnv(opts.env),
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
      throw new Error('当前 Bun 版本不支持原生 terminal PTY,请升级 Bun(>= 1.3.5)')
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

export class WindowsPtyDriver implements PtyDriver {
  readonly platform = 'win32'

  spawn(_opts: PtySpawnOptions): PtyProcess {
    throw new Error('Windows 原生 ConPTY 驱动尚未实现（已预留 PtyDriver 接口）')
  }
}

export function createDefaultPtyDriver(platform: NodeJS.Platform = process.platform): PtyDriver {
  if (platform === 'win32') return new WindowsPtyDriver()
  return new PosixPtyDriver()
}
