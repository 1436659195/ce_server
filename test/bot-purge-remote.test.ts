import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemoteShellPool, type RemoteChannel } from '../src/cli/bot-runtime/remote-shell'
import { BotRuntimeService, type RuntimeClient } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { CodexToolCall, CodexTurn } from '../src/cli/bot-runtime/codex'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { routerCall } from './helpers/router-decision'
import { silentMemoryClient } from './helpers/model-client'

const COMPUTER = { id: 'remote', label: '测试电脑', directory: '/project', directoryAbs: '/srv/project' }
const TICKET = { grantId: 'grant_test', key: 'fake', peerId: 'fake', relayUrl: 'ws://fake.invalid', sid: 'fake', cliPub: 'fake', token: 'fake' }
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(yes => { resolve = yes })
  return { promise, resolve }
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5)
  expect(check()).toBe(true)
}
function channelFixture(options: { create?: Promise<void>; remove?: Promise<void>; deleteResponse?: () => { ok: boolean; error?: string } } = {}) {
  const calls: Array<{ op: string; text?: string }> = []
  const channel: RemoteChannel = {
    isOpen: true, onOutput: () => {}, onControl: () => {}, onState: () => {},
    async rpc<T = unknown>(req: Record<string, unknown>): Promise<T> {
      if (!channel.isOpen) throw new Error('connection closed')
      calls.push({ op: String(req.op) })
      if (req.op === 'listTerminals') return { ok: true, data: { terminals: [] } } as T
      if (req.op === 'createTerminal') { await options.create; return { ok: true, data: { name: 'terminal', finger: 'fake' } } as T }
      if (req.op === 'deleteTerminal') { await options.remove; return (options.deleteResponse?.() ?? { ok: true }) as T }
      return { ok: true } as T
    },
    attach: () => { calls.push({ op: 'attach' }) },
    stdin: (_name, text) => {
      calls.push({ op: 'stdin', text })
      if (text.includes('pwd')) queueMicrotask(() => channel.onOutput('terminal', '/srv/project\r\n'))
      const sentinel = /__CE_RDY_(op\d+)__/.exec(text)
      if (sentinel) queueMicrotask(() => channel.onOutput('terminal', `__CE_RDY_${sentinel[1]}__0\r\n`))
    },
    close: () => { ;(channel as { isOpen: boolean }).isOpen = false; calls.push({ op: 'close' }) },
  }
  return { channel, calls }
}

test('关闭数字人时取消尚未连接的远程会话，迟到连接不能建终端且可重新打开', async () => {
  const connected = deferred<RemoteChannel>()
  const f = channelFixture()
  const fresh = channelFixture()
  let connections = 0
  const pool = new RemoteShellPool({ connect: () => ++connections === 1 ? connected.promise : Promise.resolve(fresh.channel), settleMs: 0 })
  const opening = pool.open('bot', COMPUTER, TICKET).then(() => 'opened', () => 'cancelled')
  const closing = pool.close('bot')
  connected.resolve(f.channel)
  await closing
  expect(await opening).toBe('cancelled')
  expect(f.calls).toEqual([{ op: 'close' }])
  expect(pool.get('bot', COMPUTER.id)).toBeUndefined()
  const reopened = await pool.open('bot', COMPUTER, TICKET)
  expect(pool.get('bot', COMPUTER.id)).toBe(reopened)
  await pool.close('bot')
})

test('关闭一台电脑只取消它的在途连接，其他电脑和其他数字人仍正常打开', async () => {
  const first = deferred<RemoteChannel>(), second = deferred<RemoteChannel>(), third = deferred<RemoteChannel>()
  const connections = [first, second, third]
  const channels = [channelFixture(), channelFixture(), channelFixture()]
  const pool = new RemoteShellPool({ connect: () => connections.shift()!.promise, settleMs: 0 })
  const cancelled = pool.open('bot', COMPUTER, TICKET).then(() => 'opened', () => 'cancelled')
  const otherComputer = pool.open('bot', { ...COMPUTER, id: 'second' }, TICKET)
  const otherBot = pool.open('other', COMPUTER, TICKET)
  const closing = pool.close('bot', COMPUTER.id)
  first.resolve(channels[0].channel); second.resolve(channels[1].channel); third.resolve(channels[2].channel)
  await closing
  expect(await cancelled).toBe('cancelled')
  const secondSession = await otherComputer, thirdSession = await otherBot
  expect(pool.get('bot', 'second')).toBe(secondSession)
  expect(pool.get('other', COMPUTER.id)).toBe(thirdSession)
  expect(channels[0].calls).toEqual([{ op: 'close' }])
  await pool.close('bot'); await pool.close('other')
})

test('关闭时建终端请求已在途，迟到的新终端会被删除且不附着、不发送命令', async () => {
  const created = deferred<void>()
  const f = channelFixture({ create: created.promise })
  const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
  const opening = pool.open('bot', COMPUTER, TICKET).then(() => 'opened', () => 'cancelled')
  await until(() => f.calls.some(c => c.op === 'createTerminal'))
  const closing = pool.close('bot', COMPUTER.id)
  created.resolve()
  await closing
  expect(await opening).toBe('cancelled')
  expect(f.calls.map(c => c.op)).toEqual(['listTerminals', 'createTerminal', 'deleteTerminal', 'close'])
  expect(pool.get('bot', COMPUTER.id)).toBeUndefined()
})

test('会话关闭正在等远端删终端时，旧引用也不能发送新命令', async () => {
  const removed = deferred<void>()
  const f = channelFixture({ remove: removed.promise })
  const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
  const session = await pool.open('bot', COMPUTER, TICKET)
  const closing = pool.close('bot')
  const before = f.calls.filter(c => c.op === 'stdin').length
  let runError: unknown, inputError: unknown
  try { await session.run('MUST_NOT_RUN', 0) } catch (error) { runError = error }
  try { session.input('MUST_NOT_SEND') } catch (error) { inputError = error }
  removed.resolve()
  await closing
  expect(runError).toBeInstanceOf(Error)
  expect(inputError).toBeInstanceOf(Error)
  expect(f.calls.filter(c => c.op === 'stdin')).toHaveLength(before)
})

for (const failure of ['reject', 'business'] as const) test(`删远端终端失败（${failure}）保留重试句柄，旧引用立即失效`, async () => {
  let failing = true
  const f = channelFixture({ deleteResponse: () => {
    if (!failing) return { ok: true }
    if (failure === 'reject') throw new Error('RPC unavailable')
    return { ok: false, error: '远程授权只能关闭自己创建的终端' }
  } })
  const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
  const session = await pool.open('bot', COMPUTER, TICKET)
  let error: unknown
  try { await pool.close('bot') } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(Error)
  expect(pool.get('bot', COMPUTER.id)).toBe(session)
  await expect(session.run('MUST_NOT_RUN', 0)).rejects.toThrow()
  expect(() => session.input('MUST_NOT_SEND')).toThrow()
  expect(f.channel.isOpen).toBe(true)
  failing = false
  await pool.close('bot')
  expect(f.calls.filter(c => c.op === 'deleteTerminal')).toHaveLength(2)
  expect(pool.get('bot', COMPUTER.id)).toBeUndefined()
  expect(f.channel.isOpen).toBe(false)
})

test('在途开终端取消后的清理失败不会被吞掉，后续关闭能重试同一终端', async () => {
  const created = deferred<void>()
  let failing = true
  const f = channelFixture({ create: created.promise, deleteResponse: () => ({ ok: !failing, ...(failing ? { error: 'remote busy' } : {}) }) })
  const pool = new RemoteShellPool({ connect: async () => f.channel, settleMs: 0 })
  const opening = pool.open('bot', COMPUTER, TICKET).then(() => undefined, error => error)
  await until(() => f.calls.some(c => c.op === 'createTerminal'))
  const closing = pool.close('bot').then(() => undefined, error => error)
  created.resolve()
  expect(await closing).toBeInstanceOf(Error)
  expect(await opening).toBeInstanceOf(Error)
  expect(pool.get('bot', COMPUTER.id)).toBeDefined()
  expect(f.calls.some(c => c.op === 'stdin')).toBe(false)
  failing = false
  await pool.close('bot')
  expect(f.calls.filter(c => c.op === 'deleteTerminal')).toHaveLength(2)
  expect(pool.get('bot', COMPUTER.id)).toBeUndefined()
})

test('清理失败时连接中断，重试使用保留票据重连后删除终端', async () => {
  const retry = channelFixture()
  const first = channelFixture({ deleteResponse: () => { first.channel.close(); throw new Error('connection lost') } })
  let connections = 0
  const pool = new RemoteShellPool({ connect: async () => ++connections === 1 ? first.channel : retry.channel, settleMs: 0 })
  const session = await pool.open('bot', COMPUTER, TICKET)
  let error: unknown
  try { await pool.close('bot') } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(Error)
  expect(pool.get('bot', COMPUTER.id)).toBe(session)
  await pool.close('bot')
  expect(connections).toBe(2)
  expect(retry.calls).toEqual([{ op: 'deleteTerminal' }, { op: 'close' }])
  expect(pool.get('bot', COMPUTER.id)).toBeUndefined()
})

for (const connectedBeforePurge of [false, true]) test(connectedBeforePurge
  ? '永久注销无法确认远端终端停止时不清空业务数据，保留句柄重试'
  : '永久注销等待在途远程工具退出，迟到连接不会在注销后执行命令', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'ce-purge-remote-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  const connected = deferred<RemoteChannel>()
  let cleanupFails = connectedBeforePurge
  const f = channelFixture({ deleteResponse: () => ({ ok: !cleanupFails, ...(cleanupFails ? { error: 'remote busy' } : {}) }) })
  let requested = false
  let workerTool: ((call: CodexToolCall) => Promise<unknown>) | undefined
  const bot: RuntimeBot = { botId: 'bot', name: '测试', platform: 'codex', ownerPhoneId: 'owner', groupId: 'dm', sourceCwd: directory, directory,
    policyRevision: 1, commandSandbox: false, workerAccessMode: 'full-access', computers: [COMPUTER],
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] } }
  const service = new BotRuntimeService({ store, rootDir: directory, getBot: () => bot, routerQuietMs: 0, bubbleGapMs: 0, purgeSessions: () => {},
    sendReply: async () => {}, checkAccess: async () => { throw new Error('unused') }, openTools: () => { throw new Error('unused') },
    remoteTicket: () => TICKET, createRemoteChannel: () => { requested = true; return connected.promise },
    createClient: (role, options): RuntimeClient => {
      if (role === 'memory') return silentMemoryClient()
      const finished = deferred<CodexTurn>()
      if (role === 'worker') workerTool = options.onToolCall
      return { initialize: async () => {}, startThread: async () => role, resumeThread: async id => id,
        startTurn: async threadId => {
          if (role === 'router') queueMicrotask(async () => {
            try { await options.onToolCall({ threadId, turnId: role, callId: role, tool: 'router_decide', arguments: routerCall({ action: 'start', feasibility: 'can', newCase: { title: '远程', object: '电脑', goal: '检查' }, goal: '检查远程电脑', delivery: 'chat', allowedOps: ['read'] }) }) }
            finally { finished.resolve({ id: role, status: 'completed' }) }
          })
          return { threadId, turnId: role, done: finished.promise }
        }, steer: async () => role, interrupt: async () => { finished.resolve({ id: role, status: 'interrupted' }) },
        close: async () => { finished.resolve({ id: role, status: 'interrupted' }) } }
    } })
  cleanups.push(async () => { connected.resolve(f.channel); await service.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  store.saveSettings({ ...store.settings('bot'), mode: 'router-worker', revision: 1 })
  service.receive('bot', { groupId: 'dm', seq: 1, text: '检查远程电脑', senderId: 'owner', memberId: 'owner-member', createdAt: Date.now() })
  await until(() => workerTool !== undefined)
  const remote = workerTool!({ threadId: 'worker', turnId: 'worker', callId: 'remote', tool: 'remote_run', arguments: { computerId: COMPUTER.id, command: 'MUST_NOT_RUN', waitMs: 0 } }).then(() => 'ran', () => 'cancelled')
  await until(() => requested)
  if (connectedBeforePurge) {
    connected.resolve(f.channel)
    expect(await remote).toBe('ran')
    await expect(service.purgeBot('bot')).rejects.toThrow(/停止未确认|remote busy/)
    expect(store.isPurged('bot')).toBe(false)
    expect(store.messages('bot')).toHaveLength(1)
    cleanupFails = false
    await service.purgeBot('bot')
    expect(store.isPurged('bot')).toBe(true)
    expect(f.calls.filter(call => call.op === 'createTerminal')).toHaveLength(1)
    return
  }
  const purging = service.purgeBot('bot')
  await until(() => !service.enabled('bot'))
  // Let stopBot reach the pool close while the connection remains in flight.
  await Bun.sleep(20)
  connected.resolve(f.channel)
  await purging
  expect(await remote).toBe('cancelled')
  expect(store.isPurged('bot')).toBe(true)
  expect(f.calls.some(c => c.op === 'createTerminal' || c.op === 'stdin')).toBe(false)
  expect(f.channel.isOpen).toBe(false)
})
