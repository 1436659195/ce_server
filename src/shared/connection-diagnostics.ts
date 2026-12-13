import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, hostname } from 'node:os'
import { randomUUID } from 'node:crypto'

interface Options {
  directory?: string
  component: 'ce' | 'relay' | 'pty-host'
  machineId?: string
  version?: string
  maxBytes?: number
  archives?: number
}

export function relayAddress(value: string): string {
  try { const u = new URL(value); return `${u.protocol}//${u.host}` } catch { return 'invalid-url' }
}

function scrub(value: string): string {
  return value
    .replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, relayAddress)
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1[redacted]')
    .replace(/(["']?(?:token|password|secret|pin|key|mac)["']?\s*[:=]\s*["']?)[^\s,"';&}]+/gi, '$1[redacted]')
    .slice(0, 1024)
}

export function connectionError(error: unknown): Record<string, unknown> {
  const e = error as { name?: string; message?: string; code?: string }
  return { errorName: e?.name, errorCode: e?.code, errorMessage: scrub(e?.message ?? String(error)) }
}

export class ConnectionDiagnostics {
  readonly runId = randomUUID()
  readonly startedAt = new Date().toISOString()
  private readonly path: string
  private readonly maxBytes: number
  private readonly archives: number
  private seq = 0
  private lastWarning = 0

  constructor(private readonly options: Options) {
    const directory = options.directory ?? join(homedir(), '.ce', 'diagnostics')
    this.path = join(directory, `connections-${options.component}.jsonl`)
    this.maxBytes = Math.max(1024, options.maxBytes ?? 5 * 1024 * 1024)
    this.archives = Math.max(1, Math.min(10, options.archives ?? 4))
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const statePath = join(directory, `.connections-${options.component}-run.json`)
      let previous: { runId?: string; startedAt?: string } = {}
      try {
        const value = JSON.parse(readFileSync(statePath, 'utf8'))
        if (typeof value?.runId === 'string') previous = { runId: value.runId, startedAt: value.startedAt }
      } catch {}
      this.record('run.started', {
        previousRunId: previous.runId, previousStartedAt: previous.startedAt,
        version: options.version, platform: process.platform, hostname: hostname(), parentPid: process.ppid,
        supervisor: process.env.INVOCATION_ID ? 'systemd' : process.env.CE_SUPERVISED === '1' ? 'external' : 'unconfirmed',
        systemdWatchdogConfigured: !!process.env.WATCHDOG_USEC,
      }, true)
      const temporary = `${statePath}.tmp`
      try {
        writeFileSync(temporary, JSON.stringify({ runId: this.runId, startedAt: this.startedAt }), { mode: 0o600 })
        renameSync(temporary, statePath)
      } finally { try { unlinkSync(temporary) } catch {} }
    } catch (error) { this.warn(error) }
  }

  record(event: string, fields: Record<string, unknown> = {}, durable = false): void {
    try {
      const record = {
        ...fields, at: new Date().toISOString(), event, seq: ++this.seq,
        component: this.options.component, machineId: this.options.machineId ?? hostname(),
        pid: process.pid, runId: this.runId, startedAt: this.startedAt,
      }
      let line = JSON.stringify(record, (key, value) => {
        if (/^(token|key|pin|password|secret|authorization|payload|mac|privateKey|cliPub)$/i.test(key)) return '[redacted]'
        return typeof value === 'string' ? scrub(value) : value
      }) + '\n'
      if (Buffer.byteLength(line) > this.maxBytes) {
        line = JSON.stringify({ at: record.at, event: scrub(event).slice(0, 128), seq: record.seq, machineId: scrub(record.machineId).slice(0, 128), pid: process.pid, runId: this.runId, startedAt: this.startedAt, component: this.options.component, connectionId: typeof fields.connectionId === 'string' ? scrub(fields.connectionId).slice(0, 128) : undefined, truncated: true, originalBytes: Buffer.byteLength(line) }) + '\n'
      }
      let size = 0
      try { size = statSync(this.path).size } catch {}
      if (size + Buffer.byteLength(line) > this.maxBytes) {
        for (let i = this.archives; i >= 1; i--) {
          const source = i === 1 ? this.path : `${this.path}.${i - 1}`
          const destination = `${this.path}.${i}`
          try { unlinkSync(destination) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          try { renameSync(source, destination) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
      }
      const fd = openSync(this.path, 'a', 0o600)
      try {
        appendFileSync(fd, line)
        if (durable) fsyncSync(fd)
      } finally { closeSync(fd) }
    } catch (error) { this.warn(error) }
  }

  private warn(error: unknown): void {
    if (Date.now() - this.lastWarning < 30_000) return
    this.lastWarning = Date.now()
    console.error('[ce:diagnostics] write failed:', connectionError(error).errorCode ?? 'io_error')
  }
}

let diagnostics: ConnectionDiagnostics | undefined

export function startConnectionDiagnostics(options: Options): ConnectionDiagnostics {
  const log = new ConnectionDiagnostics(options)
  diagnostics = log
  process.once('exit', code => log.record('run.exited', { exitCode: code }, true))
  return log
}

export function connectionEvent(event: string, fields: Record<string, unknown> = {}, durable = false): void {
  diagnostics?.record(event, fields, durable)
}
