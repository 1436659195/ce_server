/**
 * ce 端 AI 管家进程管理器 —— Agent SDK 版(Phase 1)。
 *
 * 管家大脑 = 一个 cc,经 @anthropic-ai/claude-agent-sdk 的 query() 长驻跑。终端操作(list/read/send)
 * 是 createSdkMcpServer 里的自定义工具(handler 在本进程,直读 ce 缓冲/直写 terminado stdin)。
 * 手机经 ButlerStdin/Output 隧道帧与管家收发:用户发言帧喂 InputQueue → query 消费;管家吐的每个
 * SDKMessage 事件经 onOutput 加密回手机(白盒)。写类工具(send_terminal)过 canUseTool → 问手机审批。
 *
 * 长驻机制:query 的 prompt 是一个【永不结束】的 InputQueue(推入式异步迭代器)→ cc 多轮常驻,
 * 跨手机瞬时重连存活(phoneLeft 不杀管家;butlerStart 用 sidForPhone 复用)。
 */
import { query, createSdkMcpServer, type SDKMessage, type SDKUserMessage, type Options } from '@anthropic-ai/claude-agent-sdk'
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeButlerTools, type ToolDeps } from './butler-tools'

/** 管家隔离工作目录(空、随机)→ cc 不加载任何项目 CLAUDE.md,身份只由 skill 决定。
 *  位置:os.tmpdir() 下 mkdtemp 随机子目录,本进程懒建一次 —— 不写死绝对路径(W2:固定常量目录
 *  既假设目录布局、又多实例同撞一份);mkdtemp 失败退 tmpdir() 本身。 */
let butlerCwd: string | undefined
function ensureButlerCwd(): string {
  if (butlerCwd === undefined) {
    try {
      butlerCwd = mkdtempSync(join(tmpdir(), 'ce-butler-'))
    } catch {
      butlerCwd = tmpdir()
    }
  }
  return butlerCwd
}
/** 写类工具(非 allowedTools)走手机审批;15s 不答 → 自动拒。 */
const APPROVAL_TIMEOUT_MS = 15000
/** 孤儿管家回收:phoneLeft 后该手机 6h 不回来 → 回收其管家(免「移除服务器」后 ce 端 cc 常驻泄漏)。
 *  6h 兼顾「杀 app 过夜后重开仍复用上下文」;6h 内重连由 markPhoneBack 取消计时。 */
const RECLAIM_MS = 6 * 60 * 60 * 1000
/**
 * 启动即喂的首条消息。★ 必要:SDK 的 query 在 prompt 为空队列时【不会 boot cc、不发 system/init】
 * (探针实测:空队列 70s 零事件;seed 一条后 init 1.1s 到)。所以 start 时必须 seed 一条触发 cc 启动。
 * cc 处理它时先吐 system/init(手机据其就绪),再回「就绪」(顺带确认 cc 活着)。
 */
const BOOTSTRAP: SDKUserMessage = {
  type: 'user',
  message: { role: 'user', content: [{ type: 'text', text: '[系统] 管家已连接。请只回复「就绪」二字,不要调用工具。' }] },
} as SDKUserMessage

/** 推入式异步队列:writeStdin push,query 当 AsyncIterable<SDKUserMessage> 消费。永不 end → cc 长驻。 */
class InputQueue {
  private buf: SDKUserMessage[] = []
  private waiters: Array<() => void> = []
  private done = false
  push(msg: SDKUserMessage): void {
    this.buf.push(msg)
    this.waiters.shift()?.()
  }
  /** 结束迭代器:让 query 的 prompt 流完结 → 对话循环收尾(stop 用)。 */
  close(): void {
    this.done = true
    for (const w of this.waiters.splice(0)) w()
  }
  async *[Symbol.asyncIterator](): AsyncIterableIterator<SDKUserMessage> {
    while (true) {
      while (this.buf.length) yield this.buf.shift()!
      if (this.done) return
      await new Promise<void>((r) => this.waiters.push(r))
    }
  }
}

export interface ButlerOpts {
  onOutput: (sid: string, owner: string, chunk: Uint8Array) => void
  onExit: (sid: string, owner: string, code: number | null) => void
  /** 终端工具依赖(buffers + send),全 ce 共享默认;若提供 depsForOwner 则按手机工作区严格隔离。 */
  deps: ToolDeps
  depsForOwner?: (owner: string) => ToolDeps
  /** resolveClaudeBin() 结果;SDK 经 pathToClaudeCodeExecutable 复用系统 claude(连带 auth)。
   *  null = 探测全失败(显式无 claude,生产红线 C2)—— start() 不 spawn、异步 finish(-2) →
   *  main.ts onExit 映射 butler_nocc(手机显式提示「无 claude」),绝不裸 spawn 'claude'。 */
  claudeBin: string | null
  /** 注入点(测试用):喂假 query 避免真 spawn cc。默认用 SDK 的 query。签名同 SDK query(单 params 对象)。 */
  query?: (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>
}

interface Approval {
  input: Record<string, unknown> // allow 时回灌 updatedInput(否则 ZodError)
  resolve: (v: { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }) => void
  timer: ReturnType<typeof setTimeout>
}
interface ButlerProc {
  sid: string
  owner: string
  queue: InputQueue
  approvals: Map<string, Approval>
  stopping: boolean
}

/** 只转发管家 UI 关心的事件:assistant(人话+工具调用)/ user(tool_result)/ result(一轮完)/ system.init(就绪)。
 *  hook_*(SessionStart 注入的 superpowers 等巨量 skill 文本)/ status / api_retry 等噪声一律丢——
 *  它们对管家无用,且单条可达数 MB,转发会让手机解析超时、把 init 挤到 40s 窗口外。 */
function isButlerRelevant(msg: SDKMessage): boolean {
  const t = (msg as { type?: string }).type
  if (t === 'assistant' || t === 'user' || t === 'result') return true
  if (t === 'system') return (msg as { subtype?: string }).subtype === 'init'
  return false
}

/** 读类工具:canUseTool 直接放行(不问手机)。其余(send_terminal 等)走手机审批。 */
const READ_TOOLS = new Set(['mcp__ce-butler__list_terminals', 'mcp__ce-butler__read_terminal', 'Read', 'Grep', 'Glob'])

export class ButlerManager {
  private procs = new Map<string, ButlerProc>()
  /** 孤儿回收计时:phoneId → 计时器。phoneLeft 起计时、重连(markPhoneBack)清。 */
  private reclaimTimers = new Map<string, ReturnType<typeof setTimeout>>()
  constructor(private readonly opts: ButlerOpts) {}

  /** 启动/复用一个管家(按 owner 一机一管家)。返回 butlerSid。 */
  start(skill: string, owner: string): string {
    const existing = this.sidForPhone(owner)
    if (existing) return existing
    const sid = `butler-${randomBytes(4).toString('hex')}`
    const proc: ButlerProc = { sid, owner, queue: new InputQueue(), approvals: new Map(), stopping: false }
    this.procs.set(sid, proc)
    if (this.opts.claudeBin == null) {
      // claude 探测全失败(resolveClaudeBin 显式 null):不 spawn。收尾延到下个 macrotask —— 手机在
      // butlerStart 的 RPCResp resolve 之后才注册 onButlerOutput(同 system/init 的时序约束),同步发
      // 会被丢、手机干等 40s。code -2 → main 的 onExit 映射 butler_nocc,手机显式提示「无 claude」。
      console.warn('[ce:butler] claude 不可用(探测全候选失败),管家不启动')
      setTimeout(() => this.finish(proc, -2), 0)
      return sid
    }
    proc.queue.push(BOOTSTRAP) // ★ seed 首条:触发 cc boot + 吐 system/init(空队列 cc 不启动)
    // 后台跑对话循环;query 自身 spawn cc,异常 → finish(-2)(ce 不崩)。
    this.runConversation(proc, skill).catch((e) => {
      console.warn('[ce:butler] 对话循环异常(不崩 ce):', (e as Error).message)
      this.finish(proc, -2)
    })
    return sid
  }

  /** 跑一轮长驻对话:createSdkMcpServer(工具) + query(流式输入) → 逐事件 onOutput。 */
  private async runConversation(proc: ButlerProc, skill: string): Promise<void> {
    const deps = this.opts.depsForOwner ? this.opts.depsForOwner(proc.owner) : this.opts.deps
    const server = createSdkMcpServer({ name: 'ce-butler', tools: makeButlerTools(deps), instructions: skill })
    const run = this.opts.query ?? query
    const conversation = run({
      prompt: proc.queue,
      options: {
        mcpServers: { 'ce-butler': server },
        cwd: ensureButlerCwd(),
        pathToClaudeCodeExecutable: this.opts.claudeBin ?? undefined, // start() 已拦 null,此处仅类型收窄
        settingSources: [], // 跳过用户/项目/本地设置 → 不加载 superpowers 等用户级插件/hook(否则 SessionStart hook 吐巨量 skill 文本 + 拖慢 init → 唤醒 40s 超时)。auth 走 credentials,不受影响。
        plugins: [], // 显式不载任何插件(双保险)
        tools: ['Read', 'Grep', 'Glob'], // 内置只留只读三件
        includeHookEvents: false, // 不发 PreToolUse/Stop 类 hook 事件(SessionStart 仍始终发,靠下方 filter 丢)
        // 不用 allowedTools:它会让条目绕过 canUseTool 直接 auto-approve,SDK 报 CLAUDE_SDK_CAN_USE_TOOL_SHADOWED 警告。
        // 所有工具都走 canUseTool 单门:读类直接放行、send_terminal 问手机审批。
        canUseTool: async (toolName, input) => this.canUseTool(proc, toolName, input),
      },
    })
    // 只转发管家 UI 关心的事件;hook_*(SessionStart 在装 superpowers 的机器上吐巨量 skill 文本,
    //   几 MB 一坨,转发会把手机撑爆、system/init 排其后导致 40s 超时)/ status / api_retry 等噪声全丢。
    for await (const msg of conversation) {
      if (proc.stopping) break
      if (!isButlerRelevant(msg)) continue
      this.opts.onOutput(proc.sid, proc.owner, Buffer.from(JSON.stringify(msg) + '\n', 'utf8'))
    }
    this.finish(proc, 0)
  }

  /** canUseTool 单门:读类(READ_TOOLS)直接放行;其余(send_terminal)→ 问手机审批。
   *  ★ allow 必须回灌 updatedInput——否则 SDK 以 undefined 调工具,z.object(...).parse(undefined) → ZodError(所有工具都中招)。 */
  private async canUseTool(proc: ButlerProc, toolName: string, input: Record<string, unknown>): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> {
    if (READ_TOOLS.has(toolName)) return { behavior: 'allow', updatedInput: input }
    return this.requestApproval(proc, toolName, input)
  }

  /** 发审批事件问手机,等 butler_approval_response 或 15s 超时。 */
  private requestApproval(
    proc: ButlerProc,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> {
    const reqId = randomBytes(4).toString('hex')
    this.opts.onOutput(
      proc.sid, proc.owner,
      Buffer.from(JSON.stringify({ type: 'system', subtype: 'butler_approval', reqId, tool: toolName, input }) + '\n', 'utf8'),
    )
    return new Promise((resolve) => {
      // 超时拒时【同步通知手机】:否则手机侧审批卡不知、变僵尸卡(用户后点「允许」显示「已发送」
      //   但 ce 早已 delete、cc 实际拿到的是拒绝)。resolved=denied 让手机卡置「已拒绝」。
      const timer = setTimeout(() => {
        if (proc.approvals.delete(reqId)) {
          this.sendApprovalResolved(proc, reqId, 'denied')
          resolve({ behavior: 'deny', message: '审批超时(15s 未答)' })
        }
      }, APPROVAL_TIMEOUT_MS)
      proc.approvals.set(reqId, { input, resolve, timer })
    })
  }

  /** 回灌审批结果给手机(超时 / 管家退出时 ce 单方面结掉 pending → 手机卡须同步,免僵尸卡)。
   *  显式 approve/deny 不走这——那是手机发起、本地卡已先标好。 */
  private sendApprovalResolved(proc: ButlerProc, reqId: string, resolved: 'approved' | 'denied'): void {
    this.opts.onOutput(
      proc.sid, proc.owner,
      Buffer.from(JSON.stringify({ type: 'system', subtype: 'butler_approval_resolved', reqId, resolved }) + '\n', 'utf8'),
    )
  }

  /** 手机审批响应(ButlerStdin 来)→ 解对应 pending。 */
  resolveApproval(sid: string, reqId: string, allow: boolean): void {
    const proc = this.procs.get(sid)
    const a = proc?.approvals.get(reqId)
    if (!proc || !a) return
    clearTimeout(a.timer)
    proc.approvals.delete(reqId)
    a.resolve(allow ? { behavior: 'allow', updatedInput: a.input } : { behavior: 'deny', message: '用户拒绝' })
  }

  /** 喂用户发言帧(手机 ButlerStdin 来的 SDKUserMessage JSON 字节)→ 入队,cc 下一轮消费。 */
  writeStdin(sid: string, bytes: Uint8Array): void {
    const proc = this.procs.get(sid)
    if (!proc) return
    try {
      proc.queue.push(JSON.parse(new TextDecoder().decode(bytes)) as SDKUserMessage)
    } catch { /* 非法 JSON 丢弃 */ }
  }

  /** 收尾:去重,删表,关队列,拒所有未决审批,onExit。 */
  private finish(proc: ButlerProc, code: number | null): void {
    if (!this.procs.has(proc.sid)) return
    this.procs.delete(proc.sid)
    proc.stopping = true
    proc.queue.close()
    // pending 审批随管家退出一并结掉 + 同步通知手机(否则手机卡变僵尸)。
    for (const [rid, a] of proc.approvals) {
      clearTimeout(a.timer)
      this.sendApprovalResolved(proc, rid, 'denied')
      a.resolve({ behavior: 'deny', message: '管家退出' })
    }
    proc.approvals.clear()
    this.opts.onExit(proc.sid, proc.owner, code)
  }

  stop(sid: string): void {
    const proc = this.procs.get(sid)
    if (!proc) return
    this.finish(proc, null)
  }
  stopAllForPhone(phoneId: string): void {
    for (const p of [...this.procs.values()]) if (p.owner === phoneId) this.stop(p.sid)
  }
  stopAll(): void {
    for (const sid of [...this.procs.keys()]) this.stop(sid)
  }
  sidForPhone(phoneId: string): string | null {
    for (const p of this.procs.values()) if (p.owner === phoneId) return p.sid
    return null
  }
  hasForPhone(phoneId: string): boolean { return this.sidForPhone(phoneId) !== null }
  get size(): number { return this.procs.size }

  /** phoneLeft:手机断连 → 给其管家挂 6h 回收计时(防「移除服务器」后孤儿 cc 常驻泄漏)。
   *  手机瞬时断连(后台/切应用致 WS 冻结)极常见,故不立即杀;6h 内重连(markPhoneBack)取消。
   *  手机重连后会 butlerStart 复用同一 cc(保留上下文),前提是计时未到期。 */
  markPhoneLeft(phoneId: string): void {
    if (!this.hasForPhone(phoneId)) return
    if (this.reclaimTimers.has(phoneId)) return
    const t = setTimeout(() => {
      this.reclaimTimers.delete(phoneId)
      if (this.hasForPhone(phoneId)) {
        this.stopAllForPhone(phoneId)
        console.log(`[ce:butler] phone ${phoneId} ${Math.round(RECLAIM_MS / 60000)}min 未归,回收其管家(免孤儿常驻)`)
      }
    }, RECLAIM_MS)
    this.reclaimTimers.set(phoneId, t)
  }
  /** 手机重连(握手)→ 取消该 phone 的回收计时(管家续用、保留上下文)。 */
  markPhoneBack(phoneId: string): void {
    const t = this.reclaimTimers.get(phoneId)
    if (t) {
      clearTimeout(t)
      this.reclaimTimers.delete(phoneId)
    }
  }
}

// 仅测用导出(单测验 InputQueue 的有序 + close 收尾)。
export { InputQueue }
