import { describe, expect, test } from 'bun:test'
import { createHostMetricsSampler } from '../src/cli/host-metrics'
import { createDomainRpcRouter } from '../src/cli/rpc-router'
import type { ChatHub } from '../src/cli/chat'

describe('HostMetricsSampler', () => {
  test('computes cpu/mem/disk/gpu/topProcesses and retains rolling 12-sample cpuHistory', async () => {
    let tick = 0
    const sampler = createHostMetricsSampler('/tmp', {
      platform: 'linux',
      hostname: () => 'lab-gpu-01',
      uptime: () => 86405,
      cpuTimes: () => {
        tick += 1
        // Every sample reads before (odd tick) and after (even tick):
        // delta total = 100, delta idle = 60 -> 40% CPU
        return tick % 2 === 1 ? { idle: 1000, total: 2000 } : { idle: 1060, total: 2100 }
      },
      wait: async () => {},
      memInfo: async () => ({
        usedBytes: 18 * 1024 ** 3,
        totalBytes: 64 * 1024 ** 3,
      }),
      disk: async () => ({ blocks: 1000, bavail: 390 }),
      nvidiaSmi: async () => '68, 63, 14336, 24576\n',
      listProcesses: async () => [
        { pid: 4821, name: 'codex-worker', cpu: '14.2%', mem: '1.8 GB' },
      ],
      now: () => 1733200000000,
    })

    let last = await sampler.sample()
    expect(last.platform).toBe('Linux')
    expect(last.hostname).toBe('lab-gpu-01')
    expect(last.uptimeSec).toBe(86405)
    expect(last.cpuPct).toBe(40)
    expect(last.cpuHistory).toEqual([40])
    expect(last.memUsedGb).toBe(18)
    expect(last.memTotalGb).toBe(64)
    expect(last.diskUsedPct).toBe(61)
    expect(last.gpu).toEqual({
      utilPct: 68,
      tempC: 63,
      vramUsedGb: 14,
      vramTotalGb: 24,
    })
    expect(last.topProcesses).toHaveLength(1)

    for (let i = 0; i < 15; i += 1) {
      last = await sampler.sample()
    }
    expect(last.cpuHistory).toHaveLength(12)
  })

  test('degrades gracefully when nvidia-smi or disk fails', async () => {
    const sampler = createHostMetricsSampler('/tmp', {
      platform: 'darwin',
      hostname: () => 'MacBook-Pro',
      uptime: () => 3600,
      cpuTimes: () => ({ idle: 100, total: 200 }),
      wait: async () => {},
      memInfo: async () => ({ usedBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3 }),
      disk: async () => {
        throw new Error('EACCES')
      },
      nvidiaSmi: async () => {
        throw new Error('ENOENT')
      },
      listProcesses: async () => [],
      now: () => 1733200000000,
    })

    const snap = await sampler.sample()
    expect(snap.platform).toBe('macOS')
    expect(snap.gpu).toBeUndefined()
    expect(snap.diskUsedPct).toBe(0)
    expect(snap.memUsedGb).toBe(8)
    expect(snap.memTotalGb).toBe(32)
  })
})

describe('createDomainRpcRouter', () => {
  test('routes host.metrics and returns null for unknown ops to preserve fallback contract', async () => {
    const sampler = createHostMetricsSampler('/tmp', {
      platform: 'linux',
      hostname: () => 'test-host',
      uptime: () => 120,
      cpuTimes: () => ({ idle: 50, total: 100 }),
      wait: async () => {},
      memInfo: async () => ({ usedBytes: 2 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 }),
      disk: async () => ({ blocks: 100, bavail: 50 }),
      nvidiaSmi: async () => '',
      listProcesses: async () => [],
      now: () => 1733200000000,
    })
    const fakeChatHub = {
      roster: async () => ({ hostMetricsProtocol: 1 }),
    } as unknown as ChatHub

    const dispatch = createDomainRpcRouter({ chatHub: fakeChatHub, hostMetrics: sampler })

    const metricsResp = await dispatch({ op: 'host.metrics' }, { srcPhone: 'p1' })
    expect(metricsResp?.ok).toBe(true)
    expect((metricsResp?.data as { hostname: string }).hostname).toBe('test-host')

    const rosterResp = await dispatch({ op: 'chat.roster' }, { srcPhone: 'p1' })
    expect(rosterResp).toEqual({ ok: true, data: { hostMetricsProtocol: 1 } })

    const unknownResp = await dispatch({ op: 'listDir', path: '/' }, { srcPhone: 'p1' })
    expect(unknownResp).toBeNull()
  })
})
