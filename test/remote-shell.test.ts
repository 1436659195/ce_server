import { test, expect, describe } from 'bun:test'
import { RemoteShellPool, cleanOutput, findSentinel, shellQuote, type RemoteChannel, type RemoteRunResult } from '../src/cli/bot-runtime/remote-shell'

// 远程命令执行:一台电脑一个终端,命令后面跟一行「哨兵」(回显退出码的标记)。
// 这里用一个假的通道扮演对端:回显输入、按哨兵回退出码,可以扣住哨兵不回来(模拟长命令)。

const COMPUTER = { id: 'c1', label: '运维@机器B', directory: '/proj', directoryAbs: '/srv/proj' }
const TICKET = { grantId: 'grant_abc', key: 'k', peerId: 'grant-abc', relayUrl: 'ws://relay.test', sid: 's', cliPub: 'p', token: 't' }

function fake(opts: { pwd?: string; shell?: 'powershell' | 'cmd' } = {}) {
  const calls: Array<Record<string, unknown>> = []
  const replies = new Map<string, string[]>()
  const held = new Set<string>()
  const waiting: Array<() => void> = []
  const state = { nextExit: 0 }
  const api: { emit: (text: string) => void } = { emit: (text) => channel.onOutput('3', text) }
  const channel = {
    isOpen: true,
    onOutput: (() => {}) as (sid: string, text: string) => void,
    onControl: (() => {}) as (msg: Record<string, unknown>) => void,
    onState: (() => {}) as (state: string) => void,
    async rpc<T = unknown>(req: Record<string, unknown>): Promise<T> {
      calls.push({ kind: 'rpc', ...req })
      if (req.op === 'listTerminals') return { ok: true, data: { terminals: [{ name: '7', ownedByMe: true }] } } as T
      if (req.op === 'createTerminal') return { ok: true, data: { name: '3', finger: 'f3' } } as T
      return { ok: true } as T
    },
    attach: (name: string, finger: string | undefined, rows: number, cols: number) => {
      calls.push({ kind: 'attach', name, finger, rows, cols })
    },
    stdin: (name: string, text: string) => {
      calls.push({ kind: 'stdin', name, text })
      if (text.startsWith('echo "__CE_SHELL_')) {
        queueMicrotask(() => {
          api.emit(`PS> ${text}\r\n`)
          const value = opts.shell === 'powershell' ? 'True' : '$?'
          const output = text.slice(5).trim().replace('$?', value) + (opts.shell === 'cmd' ? '\x1b[13;1HD:\\>' : '\r\n')
          api.emit(output.slice(0, 8))
          api.emit(output.slice(8))
        })
        return
      }
      const sentinel = /__CE_RDY_(op\d+)__/.exec(text)
      if (sentinel) {
        const finish = () => api.emit(`__CE_RDY_${sentinel[1]}__${state.nextExit}\r\n`)
        if (held.size) waiting.push(finish)
        else queueMicrotask(finish)
        return
      }
      const command = text.slice(0, -1)
      queueMicrotask(() => {
        api.emit(`\x1b[?2004h${text}\r\n`) // 回显,顺带一个终端转义
        if (command.includes('pwd') || command.includes('Get-Location') || command.includes('&& cd')) api.emit(`${opts.pwd ?? '/srv/proj'}\r\n`)
        for (const line of replies.get(command) ?? []) api.emit(`${line}\r\n`)
      })
    },
    close() {
      ;(channel as { isOpen: boolean }).isOpen = false // 测试要模拟断开:关掉 isOpen
      calls.push({ kind: 'close' })
    },
  } satisfies RemoteChannel
  return {
    channel, calls, state,
    respond: (command: string, ...lines: string[]) => { replies.set(command, lines) },
    hold: (command: string) => { held.add(command) },
    release: () => { held.clear(); for (const w of waiting.splice(0)) w() },
    /** 假装对端吐了一段终端输出。 */
    emit: (text: string) => api.emit(text),
  }
}

async function open(opts: { pwd?: string } = {}) {
  const f = fake(opts)
  const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
  const session = await pool.open('bot-1', COMPUTER, TICKET)
  return { f, pool, session }
}

describe('打开和关闭会话', () => {
  for (const shell of ['powershell', 'cmd'] as const) {
    test(`Windows 根据实际 ${shell} 初始化目录和完成标记`, async () => {
      const f = fake({ shell, pwd: 'D:\\' })
      const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
      const session = await pool.open('bot-1', { ...COMPUTER, platform: 'win32', directoryAbs: 'D:\\' }, TICKET)
      const inputs = f.calls.filter(c => c.kind === 'stdin').map(c => String(c.text))
      expect(inputs[0]).toStartWith('echo "__CE_SHELL_')
      expect(inputs[1]).toContain(shell === 'powershell' ? "Set-Location -LiteralPath 'D:\\'" : 'cd /d "D:\\" && cd')
      expect(inputs[2]).toContain(shell === 'powershell' ? '$LASTEXITCODE' : '%ERRORLEVEL%')
      f.state.nextExit = 7
      expect(await session.run('native-failure')).toMatchObject({ state: 'done', exitCode: 7 })
      await pool.close('bot-1')
    }, 1000)
  }

  test('先清掉自己上回留下的终端,再在授权目录里新建、接上,并核对当前目录', async () => {
    const { f, pool, session } = await open()
    expect(f.calls.slice(0, 5)).toEqual([
      { kind: 'rpc', op: 'listTerminals' },
      { kind: 'rpc', op: 'deleteTerminal', name: '7' },
      { kind: 'rpc', op: 'createTerminal', cwd: '/proj' },
      { kind: 'attach', name: '3', finger: 'f3', rows: 24, cols: 200 },
      { kind: 'stdin', name: '3', text: "cd '/srv/proj' && pwd\r" },
    ])
    expect(pool.get('bot-1', 'c1')).toBe(session)
    expect(await pool.open('bot-1', COMPUTER, TICKET)).toBe(session) // 同一台电脑复用同一个会话
    await pool.close('bot-1')
    expect(f.calls.filter(c => c.kind === 'rpc').at(-1)).toMatchObject({ op: 'deleteTerminal', name: '3' })
    expect(f.calls.at(-1)).toEqual({ kind: 'close' })
    expect(pool.get('bot-1', 'c1')).toBeUndefined()
  })

  test('当前目录和票据对不上:会话不开,终端顺手关掉', async () => {
    const { f, pool } = await (async () => {
      const f = fake({ pwd: '/elsewhere' })
      const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
      await expect(pool.open('bot-1', COMPUTER, TICKET)).rejects.toThrow(/目录/)
      return { f, pool }
    })()
    expect(pool.get('bot-1', 'c1')).toBeUndefined()
    expect(f.calls.filter(c => c.kind === 'rpc').at(-1)).toMatchObject({ op: 'deleteTerminal', name: '3' })
    expect(f.calls.at(-1)).toEqual({ kind: 'close' })
  })
})

describe('执行命令', () => {
  test('拿到退出码和去掉回显、转义、哨兵之后的输出;多行命令也可以', async () => {
    const { f, session } = await open()
    f.respond('echo hi', 'hi')
    const r = await session.run('echo hi')
    expect(r).toMatchObject({ state: 'done', exitCode: 0 })
    expect(r.output).toBe('hi\n')
    expect(r.totalChars).toBe(3)
    f.respond("cat <<'EOF'\nline1\nline2\nEOF", 'line1', 'line2')
    const m = await session.run("cat <<'EOF'\nline1\nline2\nEOF")
    expect(m).toMatchObject({ state: 'done', exitCode: 0 })
    expect(m.output).toBe('line1\nline2\n')
    f.state.nextExit = 3
    expect(await session.run('false')).toMatchObject({ state: 'done', exitCode: 3 })
    f.state.nextExit = 0
  })

  test('等不到结束:先返回 running;它没结束前发不出第二条;之后用 poll 接着取', async () => {
    const { f, session } = await open()
    f.hold('sleep 2')
    const first = (await session.run('sleep 2', 80)) as RemoteRunResult
    expect(first.state).toBe('running')
    await expect(session.run('echo again')).rejects.toThrow(/还没结束/)
    expect(await session.poll(first.opId, { waitMs: 50 })).toMatchObject({ state: 'running' })
    f.release()
    expect(await session.poll(first.opId, { waitMs: 1000 })).toMatchObject({ state: 'done', exitCode: 0 })
    f.respond('echo again', 'again')
    expect(await session.run('echo again')).toMatchObject({ state: 'done', exitCode: 0, output: 'again\n' })
  })

  test('输出太长:一页一页取,带下一次的起点', async () => {
    const { f, session } = await open()
    f.respond('yes', ...Array.from({ length: 300 }, (_, i) => `line-${i}-${'x'.repeat(60)}`))
    const first = await session.run('yes')
    expect(first.state).toBe('done')
    expect(first.output.length).toBe(8000)
    expect(first.nextOffset).toBe(8000)
    expect(first.totalChars).toBeGreaterThan(8000)
    const second = await session.poll(first.opId, { offset: first.nextOffset })
    expect(second.output.length).toBe(8000)
    expect(second.output.startsWith(first.output.slice(-20).slice(0, 0))).toBe(true)
    const tail = await session.poll(first.opId, { offset: second.nextOffset })
    expect(tail.output.length).toBeLessThan(8000)
    expect(first.totalChars).toBe(8000 + 8000 + tail.output.length)
  })

  test('直接输入原样发给终端(应答提示、Ctrl-C 中断)', async () => {
    const { f, session } = await open()
    session.input('\u0003')
    expect(f.calls.at(-1)).toEqual({ kind: 'stdin', name: '3', text: '\u0003' })
  })

  test('命令本身有问题:太长或带回车,不发出去', async () => {
    const { session } = await open()
    await expect(session.run('x'.repeat(4001))).rejects.toThrow(/太长/)
    await expect(session.run('echo a\recho b')).rejects.toThrow(/回车/)
  })
})

describe('连接出状况', () => {
  test('远端重启后中继仍连着：并发重试重建一个会话，不重放结果未知的命令', async () => {
    const channels = [fake(), fake(), fake()]
    let connections = 0
    const pool = new RemoteShellPool({ connect: async () => channels[connections++].channel, settleMs: 0 })
    const previous = await pool.open('bot-1', COMPUTER, TICKET)
    channels[0].hold('deploy')
    const pending = await previous.run('deploy', 0)
    // cliLeft 不会关闭到中继的 WebSocket，但旧 E2E 密钥已不能继续使用。
    channels[0].channel.onState('offline')
    expect(await previous.poll(pending.opId)).toMatchObject({ state: 'failed', error: expect.stringContaining('结果未知') })
    const [session, concurrent] = await Promise.all([pool.open('bot-1', COMPUTER, TICKET), pool.open('bot-1', COMPUTER, TICKET)])
    expect(session).not.toBe(previous)
    expect(concurrent).toBe(session)
    channels[2].respond('echo recovered', 'recovered')
    const recovered = await session.run('echo recovered')
    expect(recovered).toMatchObject({ state: 'done', exitCode: 0, output: 'recovered\n' })
    expect(recovered.opId).not.toBe(pending.opId)
    await expect(session.poll(pending.opId)).rejects.toThrow(/没有这条命令/)
    expect(channels.flatMap(f => f.calls).filter(c => c.kind === 'stdin' && c.text === 'deploy\r')).toHaveLength(1)
    expect(channels[1].calls).toEqual([{ kind: 'rpc', op: 'deleteTerminal', name: '3' }, { kind: 'close' }])
    await pool.close('bot-1')
  })

  test('关闭失败后重新打开先重试清理，清理未确认时不建新终端', async () => {
    const first = fake(), fresh = fake()
    const rpc = first.channel.rpc.bind(first.channel)
    let unavailable = false
    first.channel.rpc = async req => {
      if (req.op === 'deleteTerminal' && unavailable) throw new Error('请求超时:deleteTerminal')
      return rpc(req)
    }
    let connections = 0
    const pool = new RemoteShellPool({ connect: async () => ++connections === 1 ? first.channel : fresh.channel, settleMs: 0 })
    const previous = await pool.open('bot-1', COMPUTER, TICKET)
    unavailable = true
    await expect(pool.close('bot-1')).rejects.toThrow(/超时/)
    await expect(pool.open('bot-1', COMPUTER, TICKET)).rejects.toThrow(/超时/)
    expect(fresh.calls).toHaveLength(0)
    expect(pool.get('bot-1', COMPUTER.id)).toBe(previous)
    unavailable = false
    const session = await pool.open('bot-1', COMPUTER, TICKET)
    expect(session).not.toBe(previous)
    fresh.respond('echo recovered', 'recovered')
    expect(await session.run('echo recovered')).toMatchObject({ state: 'done', output: 'recovered\n' })
    await pool.close('bot-1')
  })

  test('重连清理期间远端再次掉线，恢复后下次重试使用新连接', async () => {
    const channels = [fake(), fake(), fake(), fake()]
    let connections = 0
    const cleanup = channels[1].channel
    cleanup.rpc = async () => {
      cleanup.onState('offline')
      throw new Error('请求超时:deleteTerminal')
    }
    const pool = new RemoteShellPool({ connect: async () => channels[connections++].channel, settleMs: 0 })
    await pool.open('bot-1', COMPUTER, TICKET)
    channels[0].channel.onState('offline')
    await expect(pool.open('bot-1', COMPUTER, TICKET)).rejects.toThrow(/超时/)
    const session = await pool.open('bot-1', COMPUTER, TICKET)
    channels[3].respond('echo recovered', 'recovered')
    expect(await session.run('echo recovered')).toMatchObject({ state: 'done', output: 'recovered\n' })
    await pool.close('bot-1')
  })

  test('连接断了:进行中的命令结果未知,之后的命令发不出去', async () => {
    const { f, session } = await open()
    f.hold('sleep 9')
    const r = (await session.run('sleep 9', 50)) as RemoteRunResult
    expect(r.state).toBe('running')
    f.channel.onState('closed')
    expect(await session.poll(r.opId)).toMatchObject({ state: 'failed', error: expect.stringContaining('结果未知') })
    await expect(session.run('echo hi')).rejects.toThrow(/断开|中断/)
  })

  test('授权被撤销:同样结束', async () => {
    const { f, session } = await open()
    f.channel.onControl({ op: 'grantRevoked', grantId: 'grant_abc' })
    await expect(session.run('echo hi')).rejects.toThrow(/撤销/)
  })

  test('对端通知 termGone 后视为终端已删除，关闭不再重试 deleteTerminal', async () => {
    const { f, pool, session } = await open()
    const rpcBefore = f.calls.filter(c => c.kind === 'rpc' && c.op === 'deleteTerminal').length
    f.channel.onControl({ op: 'termGone', name: '3' })
    await expect(session.run('echo hi')).rejects.toThrow(/不在/)
    await pool.close('bot-1')
    expect(f.calls.filter(c => c.kind === 'rpc' && c.op === 'deleteTerminal')).toHaveLength(rpcBefore)
    expect(f.calls.at(-1)).toEqual({ kind: 'close' })
    expect(pool.get('bot-1', COMPUTER.id)).toBeUndefined()
  })
})

describe('纯函数', () => {
  test('哨兵:只认带数字退出码的结束标记;回显里的 $? 不算;紧贴输出也能认', () => {
    const plain = findSentinel('ok\r\n__CE_RDY_op1__0\r\n', 'op1')
    expect(plain?.exitCode).toBe(0)
    expect('ok\r\n__CE_RDY_op1__0\r\n'.slice(plain!.start, plain!.end)).toBe('__CE_RDY_op1__0\r\n')
    expect(findSentinel('done__CE_RDY_op1__127', 'op1')).toMatchObject({ exitCode: 127, start: 4, end: 21 })
    expect(findSentinel('echo "__CE_RDY_op1__$?"\r\n', 'op1')).toBeUndefined()
    expect(findSentinel('__CE_RDY_op2__0\n', 'op1')).toBeUndefined()
    expect(findSentinel('__CE_RDY_op1__0', 'op1')).toMatchObject({ exitCode: 0 }) // 换行还没到也算结束
    expect(findSentinel('__CE_RDY_op1__-1073741510\n', 'op1')?.exitCode).toBe(-1073741510)
  })

  test('清理输出:去回显行、去哨兵行、去回车;回显被折行时不动输出', () => {
    const raw = 'user@b:/srv/proj$ echo hi\r\nhi\r\nuser@b:/srv/proj$ echo "__CE_RDY_op1__$?"\r\n__CE_RDY_op1__0\r\n'
    expect(cleanOutput(raw, 'echo hi')).toBe('hi\n')
    expect(cleanOutput('$ echo hi\r\nfirst\r\nsecond\r\n', 'echo "wrapped')).toBe('$ echo hi\nfirst\nsecond\n') // 回显被折行对不上:整段保留,一个字不删
    // 多行命令:回显的每一行都删,输出里和命令同文的行不删
    expect(cleanOutput("$ cat <<'EOF'\r\n> line1\r\n> line2\r\n> EOF\r\nline1\r\nline2\r\n$ echo \"__CE_RDY_op1__$?\"\r\n__CE_RDY_op1__0\r\n", "cat <<'EOF'\nline1\nline2\nEOF")).toBe('line1\nline2\n')
    expect(cleanOutput('D:\\>cd\r\nD:\\\x1b[13;1HD:\\>echo __CE_RDY_op1__%ERRORLEVEL%\r\n', 'cd')).toBe('D:\\\n')
  })

  test('路径加引号:非 Windows 用单引号,Windows 用双引号', () => {
    expect(shellQuote("/srv/it's here", 'linux')).toBe("'/srv/it'\\''s here'")
    expect(shellQuote('/srv/plain', 'linux')).toBe("'/srv/plain'")
    expect(shellQuote('C:\\work dir', 'win32')).toBe('"C:\\work dir"')
    expect(shellQuote("D:\\it's $here`[1]", 'powershell')).toBe("'D:\\it''s $here`[1]'")
  })
})
