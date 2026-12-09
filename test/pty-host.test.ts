import { describe, test, expect } from 'bun:test'
import { createConnection } from 'node:net'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readPtyHostState, startPtyHost } from '../src/cli/pty-host'
import { PtyHostClient } from '../src/cli/pty-client'
import { resolveShell } from '../src/cli/pty-driver'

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

  test('一手机一工作区严格隔离：各自独立 1,2,3 编号、互不可见/不可接管/不可误杀', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-pty-ws-'))
    const socketPath = join(dir, 'pty-host.sock')
    const statePath = join(dir, 'pty-host.json')
    const host = await startPtyHost({ socketPath, statePath })
    const client = new PtyHostClient({ socketPath, statePath, autoSpawn: false })

    try {
      const a1 = await client.createTerminal(dir, 80, 24, 'phone-A')
      const a2 = await client.createTerminal(dir, 80, 24, 'phone-A')
      const b1 = await client.createTerminal(dir, 80, 24, 'phone-B')
      const b2 = await client.createTerminal(dir, 80, 24, 'phone-B')

      // 两台手机各自独立从 1, 2 开始编号
      expect([a1.name, a2.name]).toEqual(['1', '2'])
      expect([b1.name, b2.name]).toEqual(['1', '2'])

      // listTerminals 按工作区严格过滤
      expect((await client.listTerminals('phone-A')).map((t) => t.name)).toEqual(['1', '2'])
      expect((await client.listTerminals('phone-B')).map((t) => t.name)).toEqual(['1', '2'])
      expect((await client.listTerminals('phone-C')).map((t) => t.name)).toEqual([])

      // 两边的 "1" 进程与输出完全独立
      let outA = ''
      let outB = ''
      client.onOutput((name, chunk, wsId) => {
        if (wsId === 'phone-A' && name === '1') outA += chunk.toString('utf8')
        if (wsId === 'phone-B' && name === '1') outB += chunk.toString('utf8')
      })
      outA += (await client.attach('1', 'phone-A')).toString('utf8')
      outB += (await client.attach('1', 'phone-B')).toString('utf8')

      await client.write('1', 'echo ONLY_FOR_PHONE_A\n', 'phone-A')
      await client.write('1', 'echo ONLY_FOR_PHONE_B\n', 'phone-B')
      await waitFor(() => outA.includes('ONLY_FOR_PHONE_A') && outB.includes('ONLY_FOR_PHONE_B'))

      expect(outA).not.toContain('ONLY_FOR_PHONE_B')
      expect(outB).not.toContain('ONLY_FOR_PHONE_A')

      // phone-C 无法 attach 任何人的 "1"
      await expect(client.attach('1', 'phone-C')).rejects.toThrow('终端不存在')

      // 删除 phone-A 的 "1" 不影响 phone-B 的 "1"
      await client.deleteTerminal('1', 'phone-A')
      expect((await client.listTerminals('phone-A')).map((t) => t.name)).toEqual(['2'])
      expect((await client.listTerminals('phone-B')).map((t) => t.name)).toEqual(['1', '2'])

      // killWorkspace 只清 phone-A，不影响 phone-B
      await client.killWorkspace('phone-A')
      expect((await client.listTerminals('phone-A')).length).toBe(0)
      expect((await client.listTerminals('phone-B')).map((t) => t.name)).toEqual(['1', '2'])
    } finally {
      client.disconnect()
      await host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('Windows TCP 回环 + Token 鉴权通道：拒绝未鉴权/错 token，合法客户端全链路可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-pty-tcp-'))
    const statePath = join(dir, 'pty-host.json')
    const host = await startPtyHost({ transport: 'tcp', statePath })
    const client = new PtyHostClient({ statePath, autoSpawn: false })

    try {
      const state = readPtyHostState(statePath)
      expect(state?.transport).toBe('tcp')
      expect(typeof state?.port).toBe('number')
      expect(typeof state?.token).toBe('string')

      // 未鉴权直接发 hello 必须被拒并断开
      const rejected = await new Promise<string>((resolve, reject) => {
        const raw = createConnection({ host: '127.0.0.1', port: state!.port! })
        let data = ''
        raw.setEncoding('utf8')
        raw.on('data', (c) => { data += c })
        raw.on('close', () => resolve(data))
        raw.on('error', reject)
        raw.write(JSON.stringify({ id: 1, op: 'hello' }) + '\n')
      })
      expect(rejected).toContain('鉴权失败')

      // 合法 PtyHostClient 自动走 TCP+Token 鉴权并正常操作终端
      const health = await client.health()
      expect(health.ok).toBe(true)
      const { name } = await client.createTerminal(dir, 80, 24, 'win-phone')
      expect(name).toBe('1')
      let out = ''
      client.onOutput((n, buf, ws) => { if (ws === 'win-phone' && n === '1') out += buf.toString('utf8') })
      out += (await client.attach('1', 'win-phone')).toString('utf8')
      await client.write('1', 'echo WIN_TCP_OK\n', 'win-phone')
      await waitFor(() => out.includes('WIN_TCP_OK'))

      await client.shutdownHost()
      await waitFor(() => !existsSync(statePath))
    } finally {
      client.disconnect()
      await host.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('resolveShell 在 win32 下优先 pwsh > powershell > COMSPEC', () => {
    expect(resolveShell(undefined, 'win32', {}, {
      exists: () => false,
      which: (name) => (name === 'pwsh.exe' ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' : null),
    })).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')

    expect(resolveShell(undefined, 'win32', { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' }, {
      exists: (p) => p === 'C:\\Windows\\System32\\cmd.exe',
      which: () => null,
    })).toBe('C:\\Windows\\System32\\cmd.exe')
  })
})
