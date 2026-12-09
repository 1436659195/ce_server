/** Isolated real WebSocket + signed IM + ChatHub + Runtime check. Inference is scripted unless --live. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CodexAppServer, type CodexToolSpec } from '../src/cli/bot-runtime/codex'
import { ClaudeRuntime } from '../src/cli/bot-runtime/claude'
import type { RuntimeClient, RuntimeClientOptions } from '../src/cli/bot-runtime/service'
import { MESSAGING_TOOL_NAMES } from '../src/cli/bot-runtime/messaging-tools'
import { silentMemoryClient } from '../test/helpers/model-client'
import { createMessengerToolsFixture, type MessengerToolsFixture } from '../test/support/messenger-tools-fixture'

if (process.argv.includes('--help')) {
  console.log('bun run scripts/bot-messaging-integration.ts [--live --codex|--claude]\n默认：临时目录、真实本机 WebSocket Relay/ChatHub/Runtime、脚本化模型推理。\n--live：使用本机已登录模型，仅操作临时测试会话。输出 ready/tool/pass/fail JSON。')
  process.exit(0)
}
const live = process.argv.includes('--live'), platform = process.argv.includes('--claude') ? 'claude' : 'codex'
if (!live && (process.argv.includes('--codex') || process.argv.includes('--claude'))) throw new Error('真实模型需要显式 --live')
const mark = `IM-PACK-${randomUUID()}`, answer = `通信验收已核实 ${mark}`
const record = (stage: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ stage, mode: live ? platform : 'scripted', ...data }))
const roomId = (room: any): string => room.roomId ?? room.id ?? room.conversationId
const observed = new Set<string>(), registrations: string[][] = []
let fixture: MessengerToolsFixture | undefined, delivered = false, sentRef: string | undefined, liveFailure: unknown
let lastToolError: { tool: string; error: string; roomId?: string } | undefined
const diagnosticError = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  .replace(/\bBearer\s+\S+/gi, 'Bearer [hidden]')
  .replace(/(["']?(?:api[_-]?key|token|password|secret|pin)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1[hidden]')
  .replace(/[\r\n\x00-\x1f]+/g, ' ').slice(0, 1000)
function client(role: 'router' | 'worker' | 'memory', options: RuntimeClientOptions): RuntimeClient {
  if (role === 'memory') return silentMemoryClient()
  const delegated = { ...options, onToolCall: async (call: Parameters<RuntimeClientOptions['onToolCall']>[0]) => {
    const toolError = (error: unknown) => {
      const requestedRoom = call.arguments.conversationId ?? call.arguments.roomId
      const room = requestedRoom === fixture?.dmRoomId || requestedRoom === fixture?.groupRoomId ? requestedRoom as string : requestedRoom === undefined ? undefined : '[outside_fixture]'
      lastToolError = { tool: call.tool, error: diagnosticError(error), ...(room === undefined ? {} : { roomId: room }) }
      record('tool_error', lastToolError)
    }
    let result: unknown
    try { result = await options.onToolCall(call) }
    catch (error) { toolError(error); throw error } // The adapter returns this error to the model, which can correct its next call.
    const outcome = result as { state?: string; error?: string; isError?: boolean; superseded?: boolean } | undefined
    if (outcome?.state === 'failed' || outcome?.isError || outcome?.superseded) {
      toolError(outcome.error ?? (outcome.superseded ? 'tool_turn_superseded' : 'tool_failed'))
      return result
    }
    if (call.tool === 'msg_send' && outcome?.state === 'accepted') {
      try {
        sentRef = (result as any).messageRef
        const phone = await fixture!.humanRead(fixture!.dmRoomId)
        delivered = phone.messages.some(message => message.eventId === sentRef && message.text === answer)
        assert(delivered, '真人客户端没有解密到模型通过 msg_send 发出的正确正文')
      } catch (error) { liveFailure = error; throw error }
    }
    observed.add(call.tool); record('tool', { role, tool: call.tool })
    return result
  } }
  const model: RuntimeClient = platform === 'claude' ? new ClaudeRuntime(delegated) : new CodexAppServer(delegated)
  const register = (tools: CodexToolSpec[] = []) => {
    if (!tools.some(tool => tool.name === 'router_decide' || tool.name === 'work_finish')) return
    registrations.push(tools.map(tool => tool.name))
    for (const name of MESSAGING_TOOL_NAMES) assert(tools.some(tool => tool.name === name), `缺少自动注入工具 ${name}`)
  }
  return { initialize: () => model.initialize(), startThread: async options => { register(options.tools); return model.startThread(options) }, resumeThread: async (id, options) => { register(options.tools); return model.resumeThread(id, options) }, startTurn: (id, text, inputId) => model.startTurn(id, text, inputId), steer: (id, turnId, text, inputId) => model.steer(id, turnId, text, inputId), interrupt: (id, turnId) => model.interrupt(id, turnId), close: () => model.close() }
}
try {
  fixture = await createMessengerToolsFixture({ ...(live ? { createClient: client, platform } : {}) })
  const f = fixture
  record('ready', { relayUrl: f.url, accountId: f.botId, dmRoomId: f.dmRoomId, groupRoomId: f.groupRoomId, isolated: true })
  const source = await f.humanSend(f.groupRoomId, `项目核验资料 ${mark}`, { actor: 'colleague' })
  if (live) {
    await f.humanSend(f.dmRoomId, `这是临时会话中的通信工具验收，主人明确要求本次操作。只使用宿主通信工具，不派 Worker、不碰项目文件。依次调用 msg_rooms、msg_inbox、msg_members（项目讨论），再 msg_search 在 ${f.groupRoomId} 查“${mark}”，按返回的 messageRef 用 msg_read 读同条消息，用 msg_ack 确认这次实际读取的 messageRefs 和 coverageToken；调用一次 msg_watch。然后 msg_send 仅向当前私聊 ${f.dmRoomId} 发送精确正文“${answer}”，opKey=${mark}；拿到 accepted 后，用 msg_revoke 撤回你刚发出的真实 messageRef，opKey=${mark}-revoke。不能把当前私聊内容发送到群。最后 router_decide action=reply、feasibility=can、replies=[] 结束本轮，不重复发送正文。`)
    await f.waitUntil(async () => {
      if (liveFailure) throw liveFailure
      const runtimeError = f.store.settings(f.botId).error
        ?? f.store.messages(f.botId).find(input => input.state === 'failed' && input.error)?.error
      if (runtimeError) throw new Error(runtimeError)
      const diagnosticPath = join(f.directory, 'bot-runtime', 'router-diagnostics.jsonl')
      if (existsSync(diagnosticPath)) {
        for (const line of readFileSync(diagnosticPath, 'utf8').trim().split('\n').slice(-32).reverse()) {
          let diagnostic: { botId?: string; outcome?: string; reason?: string }
          try { diagnostic = JSON.parse(line) } catch { continue }
          if (diagnostic.botId === f.botId && diagnostic.outcome === 'failed' && diagnostic.reason) throw new Error(diagnostic.reason)
        }
      }
      if (!delivered || !sentRef || !MESSAGING_TOOL_NAMES.every(name => observed.has(name))) return false
      return (await f.humanRead(f.dmRoomId)).revocations.some(item => item.eventId === sentRef)
    }, 'live model IM tool roundtrip', 180000)
    assert(registrations.length > 0, '没有真实模型工具注册记录')
  } else {
    await f.humanSend(f.dmRoomId, `请核对项目讨论中的 ${mark}，仅在当前私聊回复。`)
    await f.waitUntil(() => f.turns.some(turn => turn.payload.conversation?.id === f.dmRoomId), 'owner model turn')
    const turn = f.turns.find(turn => turn.payload.conversation?.id === f.dmRoomId)!
    for (const name of MESSAGING_TOOL_NAMES) assert(turn.toolNames.includes(name), `新数字人没有自动获得 ${name}`)
    const rooms = await turn.call('msg_rooms'), project = rooms.items.find((item: any) => roomId(item) === f.groupRoomId)
    assert(project, '没有发现项目会话')
    await turn.call('msg_members', { conversationId: roomId(project) })
    const inbox = await turn.call('msg_inbox', { unread: true })
    assert(inbox.items.some((item: any) => roomId(item) === f.groupRoomId && item.unread > 0))
    const found = await turn.call('msg_search', { conversationId: f.groupRoomId, query: mark })
    assert.equal(found.items[0]?.messageRef, source.eventId)
    const page = await turn.call('msg_read', { conversationId: f.groupRoomId, messageRef: source.eventId })
    assert(page.items[0]?.text.includes(mark))
    await turn.call('msg_ack', { conversationId: f.groupRoomId, coverageToken: page.coverageToken, messageRefs: page.messageRefs })
    await turn.call('msg_watch', { limit: 5 })
    const message = { conversationId: f.dmRoomId, text: answer, opKey: mark }, receipt = await turn.call('msg_send', message)
    assert.equal(receipt.state, 'accepted')
    assert.equal((await turn.call('msg_send', message)).messageRef, receipt.messageRef)
    const phone = await f.humanRead(f.dmRoomId)
    assert.equal(phone.messages.filter(item => item.eventId === receipt.messageRef && item.text === answer).length, 1)
    await turn.call('msg_revoke', { conversationId: f.dmRoomId, messageRef: receipt.messageRef, opKey: `${mark}-revoke` })
    assert((await f.humanRead(f.dmRoomId)).revocations.some(item => item.eventId === receipt.messageRef))
    assert.equal((await f.detach()).ok, true)
    await assert.rejects(turn.call('msg_send', { text: '解绑后不得发送', opKey: `${mark}-detached` }))
    await f.humanSend(f.groupRoomId, `解绑后真人继续通信 ${mark}`)
    assert((await f.humanRead(f.groupRoomId, { actor: 'colleague' })).messages.some(item => item.text.includes(`解绑后真人继续通信 ${mark}`)))
  }
  record('pass', { tools: [...MESSAGING_TOOL_NAMES], signed: true, humanDecrypted: true, revoked: true, ...(live ? {} : { detachRejected: true, humanMessagingPreserved: true }) })
} catch (error) {
  record('fail', { error: diagnosticError(error), ...(live ? { missingTools: MESSAGING_TOOL_NAMES.filter(name => !observed.has(name)), ...(lastToolError ? { lastToolError } : {}) } : {}) })
  process.exitCode = 1
} finally { await fixture?.close() }
