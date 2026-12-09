import { describe, test, expect } from 'bun:test'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { startPtyHost } from '../src/cli/pty-host'
import { PtyHostClient } from '../src/cli/pty-client'

async function waitFor(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`waitFor 超时 (${timeoutMs}ms)`)
}

describe('PtyHost + PtyHostClient (真实原生 PTY 集成)', () => {
  test('新建终端、读写、resize，以及断开重连后无缝接管并回放全部历史', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-pty-test-'))
    const socketPath = join(dir, 'pty-host.sock')
    const statePath = join(dir, 'pty-host.json')
    const host = await startPtyHost({ socketPath, statePath })
    const client1 = new PtyHostClient({ socketPath, statePath, autoSpawn: false })
    const client2 = new PtyHostClient({ socketPath, statePath, autoSpawn: false })

    try {
      const health = await client1.health()
      expect(health.ok).toBe(true)
      expect(health.terminalCount).toBe(0)

      const { name } = await client1.createTerminal(dir, 100, 30)
      let live1 = ''
      client1.onOutput((n, chunk) => { if (n === name) live1 += chunk.toString('utf8') })
      const initSnap = await client1.attach(name)
      live1 += initSnap.toString('utf8')

      await client1.write(name, 'echo CE_HISTORY_MARKER_1 && stty size\n')
      await waitFor(() => live1.includes('CE_HISTORY_MARKER_1') && live1.includes('30 100'))

      // resize 到 90x25 并验证
      await client1.resize(name, 90, 25)
      await client1.write(name, 'stty size\n')
      await waitFor(() => live1.includes('25 90'))

      // 模拟 App 关闭 / ce daemon 重启：client1 断开（不关 pty-host）
      client1.disconnect()

      // client2 模拟新连接接入同一 pty-host：终端仍存活，且 attach 回放包含全部历史记录
      const list = await client2.listTerminals()
      expect(list.map((t) => t.name)).toContain(name)

      const replay = (await client2.attach(name)).toString('utf8')
      expect(replay).toContain('CE_HISTORY_MARKER_1')
      expect(replay).toContain('25 90')

      // 验证 detach 后终端继续后台运行并持续写入环形缓冲
      await client2.detach(name)
      await client2.write(name, 'echo CE_DETACHED_OUTPUT_2\n')
      await new Promise((r) => setTimeout(r, 250))
      const replayAfterDetach = (await client2.attach(name)).toString('utf8')
      expect(replayAfterDetach).toContain('CE_DETACHED_OUTPUT_2')

      // 自然退出时即时推送 exit 事件
      const exited: string[] = []
      client2.onExit((n) => exited.push(n))
      await client2.write(name, 'exit\n')
      await waitFor(() => exited.includes(name))
      expect((await client2.listTerminals()).map((t) => t.name)).not.toContain(name)
    } finally {
      client1.disconnect()
      client2.disconnect()
      await host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('shutdownHost([x] 停止语义)会杀掉全部终端并关闭 pty-host 清理状态文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-pty-stop-'))
    const socketPath = join(dir, 'pty-host.sock')
    const statePath = join(dir, 'pty-host.json')
    let hostStopped = false
    const host = await startPtyHost({
      socketPath,
      statePath,
      onShutdown: () => { hostStopped = true },
    })
    const client = new PtyHostClient({ socketPath, statePath, autoSpawn: false })

    try {
      const t1 = await client.createTerminal(dir)
      const t2 = await client.createTerminal(dir)
      expect((await client.listTerminals()).length).toBe(2)
      expect(t1.name).not.toBe(t2.name)

      await client.shutdownHost()
      await waitFor(() => hostStopped)
      expect(existsSync(socketPath)).toBe(false)
      expect(existsSync(statePath)).toBe(false)
    } finally {
      client.disconnect()
      await host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
