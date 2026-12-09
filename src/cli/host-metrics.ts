import { cpus, freemem, hostname, totalmem, uptime } from 'node:os'
import { readFile, statfs } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { setTimeout as pause } from 'node:timers/promises'

export interface HostGpuMetrics {
  utilPct: number
  tempC?: number
  vramUsedGb?: number
  vramTotalGb?: number
}

export interface HostProcessMetric {
  pid: number
  name: string
  cpu: string
  mem: string
}

export interface HostMetricsSnapshot {
  platform: 'macOS' | 'Linux' | 'Windows'
  hostname: string
  uptimeSec: number
  cpuPct: number
  cpuHistory: number[]
  memUsedGb: number
  memTotalGb: number
  diskUsedPct: number
  gpu?: HostGpuMetrics
  topProcesses: HostProcessMetric[]
  sampledAt: number
}

export interface HostMetricsDeps {
  platform: NodeJS.Platform
  hostname(): string
  uptime(): number
  cpuTimes(): { idle: number; total: number }
  wait(ms: number): Promise<void>
  memInfo(): Promise<{ usedBytes: number; totalBytes: number }>
  disk(rootDir: string): Promise<{ blocks: number; bavail: number }>
  nvidiaSmi(): Promise<string>
  listProcesses(): Promise<HostProcessMetric[]>
  now(): number
}

function mapPlatform(p: NodeJS.Platform): HostMetricsSnapshot['platform'] {
  if (p === 'darwin') return 'macOS'
  if (p === 'win32') return 'Windows'
  return 'Linux'
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function formatRssKb(kb: number): string {
  if (!Number.isFinite(kb) || kb <= 0) return '0 MB'
  if (kb >= 1024 * 1024) return `${round1(kb / (1024 * 1024))} GB`
  return `${Math.max(1, Math.round(kb / 1024))} MB`
}

async function readDefaultMemInfo(): Promise<{ usedBytes: number; totalBytes: number }> {
  const total = totalmem()
  if (process.platform === 'linux') {
    try {
      const text = await readFile('/proc/meminfo', 'utf8')
      const totalMatch = text.match(/^MemTotal:\s+(\d+)\s+kB/m)
      const availMatch = text.match(/^MemAvailable:\s+(\d+)\s+kB/m)
      if (totalMatch && availMatch) {
        const tBytes = Number(totalMatch[1]) * 1024
        const aBytes = Number(availMatch[1]) * 1024
        if (Number.isFinite(tBytes) && tBytes > 0 && Number.isFinite(aBytes) && aBytes >= 0) {
          return { usedBytes: Math.max(0, tBytes - aBytes), totalBytes: tBytes }
        }
      }
    } catch {
      // fall back to os.freemem()
    }
  }
  return { usedBytes: Math.max(0, total - freemem()), totalBytes: total }
}

function readDefaultNvidiaSmi(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'nvidia-smi',
      [
        '--query-gpu=utilization.gpu,temperature.gpu,memory.used,memory.total',
        '--format=csv,noheader,nounits',
      ],
      { timeout: 3000, maxBuffer: 16384, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    )
  })
}

function parseNvidiaSmi(output: string): HostGpuMetrics | undefined {
  const rows = output
    .trim()
    .split(/\r?\n/)
    .map((line) => line.split(',').map((cell) => Number(cell.trim())))
    .filter((cols) => cols.length >= 1 && Number.isFinite(cols[0]))
  if (!rows.length) return undefined
  // Pick the GPU with highest utilization for headline summary; sum VRAM across GPUs when multiple exist.
  const utilPct = round1(Math.max(...rows.map((r) => r[0])))
  const temps = rows.map((r) => r[1]).filter((v) => Number.isFinite(v))
  const vramUsedMb = rows.reduce((sum, r) => sum + (Number.isFinite(r[2]) ? r[2] : 0), 0)
  const vramTotalMb = rows.reduce((sum, r) => sum + (Number.isFinite(r[3]) ? r[3] : 0), 0)
  return {
    utilPct: Math.min(100, Math.max(0, utilPct)),
    ...(temps.length ? { tempC: Math.round(Math.max(...temps)) } : {}),
    ...(vramTotalMb > 0
      ? {
          vramUsedGb: round1(vramUsedMb / 1024),
          vramTotalGb: round1(vramTotalMb / 1024),
        }
      : {}),
  }
}

function readDefaultTopProcesses(): Promise<HostProcessMetric[]> {
  if (process.platform === 'win32') return Promise.resolve([])
  return new Promise((resolve) => {
    execFile(
      'ps',
      ['-eo', 'pid=,pcpu=,rss=,comm='],
      { timeout: 3000, maxBuffer: 256 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([])
          return
        }
        const parsed: Array<{ pid: number; cpuNum: number; rssKb: number; name: string }> = []
        for (const rawLine of stdout.split(/\r?\n/)) {
          const line = rawLine.trim()
          if (!line) continue
          const m = line.match(/^(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/)
          if (!m) continue
          const pid = Number(m[1])
          const cpuNum = Number(m[2])
          const rssKb = Number(m[3])
          const name = m[4].trim()
          if (!Number.isFinite(pid) || !name) continue
          parsed.push({ pid, cpuNum: Number.isFinite(cpuNum) ? cpuNum : 0, rssKb: Number.isFinite(rssKb) ? rssKb : 0, name })
        }
        parsed.sort((a, b) => (b.cpuNum !== a.cpuNum ? b.cpuNum - a.cpuNum : b.rssKb - a.rssKb))
        resolve(
          parsed.slice(0, 5).map((p) => ({
            pid: p.pid,
            name: p.name,
            cpu: `${round1(p.cpuNum)}%`,
            mem: formatRssKb(p.rssKb),
          })),
        )
      },
    )
  })
}

const defaultDeps: HostMetricsDeps = {
  platform: process.platform,
  hostname,
  uptime,
  cpuTimes: () =>
    cpus().reduce(
      (sum, c) => ({
        idle: sum.idle + c.times.idle,
        total: sum.total + Object.values(c.times).reduce((a, b) => a + b, 0),
      }),
      { idle: 0, total: 0 },
    ),
  wait: async (ms) => {
    await pause(ms)
  },
  memInfo: readDefaultMemInfo,
  disk: (rootDir) => statfs(rootDir),
  nvidiaSmi: readDefaultNvidiaSmi,
  listProcesses: readDefaultTopProcesses,
  now: Date.now,
}

export class HostMetricsSampler {
  private readonly deps: HostMetricsDeps
  private readonly rootDir: string
  private readonly history: number[] = []
  private readonly maxHistory = 12

  constructor(rootDir = process.cwd(), overrides: Partial<HostMetricsDeps> = {}) {
    this.rootDir = rootDir
    this.deps = { ...defaultDeps, ...overrides }
  }

  async sample(): Promise<HostMetricsSnapshot> {
    const before = this.deps.cpuTimes()
    const [mem, disk, gpuRaw, topProcesses] = await Promise.all([
      this.deps.memInfo().catch(() => ({ usedBytes: 0, totalBytes: totalmem() })),
      this.deps.disk(this.rootDir).catch(() => null),
      this.deps.nvidiaSmi().catch(() => ''),
      this.deps.listProcesses().catch(() => [] as HostProcessMetric[]),
      this.deps.wait(100),
    ])
    const after = this.deps.cpuTimes()
    const deltaTotal = after.total - before.total
    const deltaIdle = after.idle - before.idle
    const cpuPct =
      Number.isFinite(deltaTotal) && deltaTotal > 0 && Number.isFinite(deltaIdle) && deltaIdle >= 0
        ? round1(Math.min(100, Math.max(0, (1 - deltaIdle / deltaTotal) * 100)))
        : 0

    this.history.push(cpuPct)
    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory)
    }

    const diskUsedPct =
      disk && Number.isFinite(disk.blocks) && disk.blocks > 0 && Number.isFinite(disk.bavail) && disk.bavail >= 0
        ? Math.round(Math.min(100, Math.max(0, (1 - disk.bavail / disk.blocks) * 100)))
        : 0

    const gb = 1024 * 1024 * 1024
    const gpu = gpuRaw ? parseNvidiaSmi(gpuRaw) : undefined

    return {
      platform: mapPlatform(this.deps.platform),
      hostname: this.deps.hostname(),
      uptimeSec: Math.max(0, Math.floor(this.deps.uptime())),
      cpuPct,
      cpuHistory: [...this.history],
      memUsedGb: round1(mem.usedBytes / gb),
      memTotalGb: round1(mem.totalBytes / gb),
      diskUsedPct,
      ...(gpu ? { gpu } : {}),
      topProcesses,
      sampledAt: this.deps.now(),
    }
  }
}

export function createHostMetricsSampler(rootDir?: string, overrides?: Partial<HostMetricsDeps>): HostMetricsSampler {
  return new HostMetricsSampler(rootDir, overrides)
}
