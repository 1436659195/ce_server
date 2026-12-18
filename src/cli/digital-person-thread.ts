import { MessageChannel, type MessagePort, Worker, parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Controllers } from './controllers'
import { loadPaired } from './pairing'
import { createMemoryEmbedding } from './bot-runtime/memory-retrieval'
import { ChatHub, type ChatHubOpts, type GroupAgentRunner } from './chat'
import { BotToolService } from './bot-tools'
import { startDigitalPersonRuntime } from './digital-person-runtime'
import { DigitalPersonMessagingBridge } from './bot-runtime/messaging-bridge'
import { MessagingHost } from './messaging/host'
import { commandSandboxAvailable } from './bot-command-sandbox'
import { createDomainRpcRouter } from './rpc-router'
import { MessagingLocalApi } from './messaging/local-api'
import type { RpcRequest, RpcResponse } from './bridge'

interface Launch {
  entry?: string
  cid: string
  identity: { privateKey: Uint8Array; publicKey: Uint8Array }
  root: string
  directory?: string
  relayUrl: string
  claudeBin?: string | null
  enabled: boolean
}
type Host = Required<NonNullable<ChatHubOpts['localCollaborationProvider']>> & GroupAgentRunner & Required<Pick<ChatHubOpts, 'sendEnvelope' | 'rosterSessions'>>
type LocalRequest = { url: string; method: string; headers: [string,string][]; body?: ArrayBuffer }
type Consumer = {
  recover: ChatHub['recover']
  authorize(owner: string): void
  endpoint(value: string): void
  envelope(env: Parameters<ChatHub['onEnvelope']>[0]): void
  boot(): void
  rpc(req: RpcRequest, srcPhone: string): Promise<RpcResponse | null>
  local(body: Parameters<ChatHub['localOp']>[0]): ReturnType<ChatHub['localOp']>
  http(id: number, request: LocalRequest): Promise<{ status: number; headers: [string,string][]; body?: ArrayBuffer }>
  read(id: number): Promise<Uint8Array | undefined>
  cancel(id: number): void
  close(): Promise<void>
}
type HostRequest = { op: keyof Host; args: unknown[]; port?: MessagePort; signal?: Int32Array }
type Call = { op: keyof Consumer; args: unknown[]; id?: number }
type Result = { id: number; value?: unknown; error?: string }

function host<K extends keyof Host>(op: K, ...args: Parameters<Host[K]>): ReturnType<Host[K]> {
  const { port1, port2 } = new MessageChannel()
  const signal = new Int32Array(new SharedArrayBuffer(4))
  try {
    parentPort!.postMessage({ op, args, port: port2, signal }, [port2])
    if (Atomics.wait(signal, 0, 0, 5000) === 'timed-out') throw new Error('CE 主线程响应超时')
    const response = receiveMessageOnPort(port1)?.message
    if (!response || response.error) throw new Error(response?.error ?? 'CE 主线程不可用')
    return response.value
  } finally { port1.close() }
}

async function handleHostRequest(request: HostRequest, handlers: Host) {
  const { op, args, port, signal } = request
  const send = (response: object) => {
    port?.postMessage(response)
    if (signal) { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0) }
    port?.close()
  }
  if (!Object.hasOwn(handlers, op)) return send({ error: '无效的主线程请求' })
  try {
    send({ value: await Reflect.apply(handlers[op], handlers, args) })
  } catch (error) { send({ error:(error as Error).message }) }
}

async function createConsumer({cid, identity, root, relayUrl, claudeBin, enabled, directory = join(homedir(), '.ce')}: Launch): Promise<Consumer> {
  const sendEnvelope: Host['sendEnvelope'] = env => parentPort!.postMessage({ op:'sendEnvelope', args:[env] })
  const commandSandbox = await commandSandboxAvailable()
  let botToolEndpoint = ''
  const botTools: BotToolService = new BotToolService({
    endpoint: () => botToolEndpoint,
    authorize: (context, operation, summary) => chatHub.authorizeBotTool(context, operation, summary),
  })
  const messagingHost = new MessagingHost({
    directory: join(directory, 'messaging'), cid, privateKey: identity.privateKey, publicKey: identity.publicKey,
    primaryRelayUrl: relayUrl, sendEnvelope,
  })
  const chatHub: ChatHub = new ChatHub({
    messagingHost,
    allowRecovery: (old, next) => new Controllers(join(directory, 'mori-controllers.json'), '').sources(next).includes(old),
    primaryRelayUrl: relayUrl,
    cid,
    privKey: identity.privateKey,
    pubKey: identity.publicKey,
    statePath: join(directory, 'chat-state.json'),
    rootDir: root,
    localCollaborationProvider: {
      sid: () => host('sid'),
      issue: (actor, proposal) => host('issue', actor, proposal),
      ticket: id => host('ticket', id),
      verify: ticket => host('verify', ticket),
      revoke: ticket => host('revoke', ticket),
    },
    botCliPaths: { claude: claudeBin ?? undefined },
    people: () => loadPaired(join(directory, 'authorized-phones.json')).map(person => ({ phoneId: person.id, name: person.name })),
    commandSandbox: () => commandSandbox,
    openBotTools: context => botTools.open(context),
    onBotPolicyChanged: name => botTools.revoke(name),
    sendEnvelope,
    rosterSessions: () => new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel()
      port1.once('message', ({value, error}) => { port1.close(); if (error) reject(new Error(error)); else resolve(value) })
      parentPort!.postMessage({ op:'rosterSessions', args:[], port:port2 }, [port2])
    }),
    agentRunner: {
      sessions: () => host('sessions'),
      writeStdin: (sid, text) => host('writeStdin', sid, text),
    },
  })
  const messagingBridge = new DigitalPersonMessagingBridge({
    host: messagingHost,
    getBot: id => chatHub.runtimeBot(id),
    active: id => chatHub.digitalPersonActive(id),
    publicRole: id => chatHub.publicDigitalPersonRole(id),
    onError: error => console.warn('[ce:messaging] Runtime intake waiting for recovery:', (error as Error).message),
  })
  let digitalPeople = await startDigitalPersonRuntime({
    enabled,
    directory,
    configure: () => ({
      blobService: messagingHost.blobs,
      im: messagingHost.engine,
      contextAccepted: (botId, roomId, seqs) => messagingBridge.ackModelContext(botId, roomId, seqs),
      communicationTool: (botId, roomId, tool, args) => messagingBridge.executeTool(botId, roomId, tool, args),
      communicationHistory: (botId, roomId, tool, args) => messagingBridge.history(botId, roomId, tool, args),
      memoryEmbedding: createMemoryEmbedding(),
      claudeExecutable: claudeBin ?? undefined,
      getBot: nameOrId => chatHub.runtimeBot(nameOrId),
      resolveDirectory: directory => chatHub.resolveRuntimeDirectory(directory),
      changeDirectory: (botId, actor, revision, directory) => chatHub.commitRuntimeDirectory(botId, actor, revision, directory),
      sendReply: reply => messagingBridge.sendReply(reply),
      revokeGroupMessage: (botId, groupId, seq) => messagingBridge.revokeMessage(botId, groupId, seq),
      checkAccess: (bot, memberId, operation, conversationId) => chatHub.checkRuntimeAccess(bot.botId, memberId, operation, conversationId ?? bot.groupId),
      revokeCollaboration: receipt => chatHub.revokeCollaborationReceipt(receipt),
      sendPeer: (fromBotId, groupId, targetBotId, event) => chatHub.sendPeer(fromBotId, groupId, targetBotId, event),
      handlePeerControl: (auth, event) => chatHub.handlePeerControl(auth, event),
      collaborationPermit: (helperBotId, rootTaskId, grantId) => chatHub.collaborationPermit(helperBotId, rootTaskId, grantId),
      remoteTicket: (botId, computerId) => chatHub.remoteTicket(botId, computerId),
      openTools: (bot, memberId, authorize) => {
        const grant = botTools.open({ name: bot.name, groupId: bot.groupId, memberId, requesterName: bot.name }, (_context, operation, summary) => authorize(operation, summary))
        return { call: (tool, args) => botTools.call(grant.connection.token, tool, args), close: () => grant.close() }
      },
    }),
  }).catch(error => { console.error('[ce:bot] 数字人启动失败，通讯继续运行：', (error as Error).message); return undefined })
  if (digitalPeople) {
    try { await chatHub.attachBotRuntime(digitalPeople.runtime, messagingBridge) }
    catch (error) { await chatHub.detachBotRuntime(); await messagingBridge.close(); await digitalPeople.close(); digitalPeople = undefined; console.error('[ce:bot] 数字人接入失败，通讯继续运行：', (error as Error).message) }
  }
  const messagingLocalApi = new MessagingLocalApi(messagingHost.engine, { tokenPath: join(directory, 'messaging', 'api.token') })
  const streams = new Map<number, Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>>()
  const dispatchDomainRpc = createDomainRpcRouter({ chatHub, claudeExecutable: claudeBin ?? undefined })
  return {
    recover: (owner, sources, req) => chatHub.recover(owner, sources, req),
    authorize(owner) { messagingHost.vaultApi.authorizeOwner(owner); messagingHost.custody.authorizeOwner(owner) },
    endpoint(value) { botToolEndpoint = value },
    boot() { chatHub.bootSync() },
    envelope(env) { chatHub.onEnvelope(env) },
    rpc(req, srcPhone) { return dispatchDomainRpc(req, { srcPhone }) },
    local(body) { return chatHub.localOp(body) },
    async http(id,{url,...init}) {
      const service = new URL(url).pathname === '/bot/tool' ? botTools : messagingLocalApi
      const res = await service.handle(new Request(url,init))
      const meta = { status:res.status, headers:[...res.headers] }
      if (!res.body || !res.headers.get('content-type')?.startsWith('application/x-ndjson')) return {...meta, body:await res.arrayBuffer()}
      streams.set(id, res.body.getReader())
      return meta
    },
    async read(id) {
      const reader = streams.get(id)
      if (!reader) return
      try {
        const next = await reader.read()
        if (!next.done) return next.value
      } catch (error) { streams.delete(id); throw error }
      streams.delete(id)
    },
    cancel(id) {
      void streams.get(id)?.cancel()
      streams.delete(id)
    },
    async close() {
      for (const reader of streams.values()) void reader.cancel()
      streams.clear()
      await messagingBridge.close()
      await digitalPeople?.close()
      await chatHub.close()
      await messagingHost.close()
    },
  }
}

export function runDigitalPersonThread() {
  const port = parentPort!
  const service = createConsumer(workerData)
  service.then(() => port.postMessage({ ready:true }), error => { console.error('[ce:bot] 消息服务初始化失败', error.message); process.exit(1) })
  port.on('message', async ({ op, args, id }: Call) => {
    try {
      const handlers = await service
      if (!Object.hasOwn(handlers, op)) throw new Error('无效的数字人请求')
      const value = await Reflect.apply(handlers[op], handlers, args)
      if (id) port.postMessage({ id, value })
    } catch (error) {
      if (id) port.postMessage({ id, error:(error as Error).message })
      else console.error('[ce:bot]', op, (error as Error).message)
    }
  })
}

export function digitalPersonThread(options: Launch, handlers: Host, owners: Set<string>) {
  const pending = new Map<number, (message: Result) => void>()
  let thread: Worker | undefined, restart: ReturnType<typeof setTimeout> | undefined
  let next = 0, ready = false, stopped = false, delay = 1000, registered = false, endpoint = ''
  const send = <K extends keyof Consumer>(op: K, ...args: Parameters<Consumer[K]>) => { thread?.postMessage({ op, args }) }
  function launch() {
    if (stopped) return
    const current = new Worker(options.entry ?? Bun.main, {workerData:options})
    thread = current
    current.on('message', message => {
      if (message.ready) { ready = true; delay = 1000 }
      else if (message.id) { pending.get(message.id)?.(message); pending.delete(message.id) }
      else void handleHostRequest(message, handlers)
    })
    current.on('error', error => console.error('[ce:bot] 数字人线程异常', (error as Error).message))
    current.once('exit', code => {
      ready = false
      thread = undefined
      for (const [id, reject] of pending) reject({ id, error:'数字人线程已退出' })
      pending.clear()
      if (!stopped) {
        console.error('[ce:bot] 数字人线程退出，正在重启', code)
        restart = setTimeout(launch, delay)
        delay = Math.min(30000, delay * 2)
      }
    })
    for (const owner of owners) send('authorize', owner)
    if (endpoint) send('endpoint', endpoint)
    if (registered) send('boot')
  }
  function call<K extends keyof Consumer>(op: K, ...args: Parameters<Consumer[K]>) {
    return new Promise<Awaited<ReturnType<Consumer[K]>>>((resolve, reject) => {
      if (!thread) throw new Error('数字人服务正在恢复')
      const id = ++next
      thread.postMessage({ id, op, args })
      pending.set(id, ({value,error}) => error ? reject(new Error(error)) : resolve(value as Awaited<ReturnType<Consumer[K]>>))
    })
  }
  launch()
  return {
    get ready() { return ready },
    recover: (...args: Parameters<ChatHub['recover']>) => call('recover', ...args).catch(error => ({ ok: false, error: error.message })),
    authorize(owner: string) { send('authorize', owner) },
    endpoint(value: string) { send('endpoint', endpoint = value) },
    boot() { registered = true; send('boot') },
    envelope(env: Parameters<ChatHub['onEnvelope']>[0]) { send('envelope', env) },
    local: (body: Parameters<Consumer['local']>[0]) => call('local', body),
    rpc: (req: RpcRequest, srcPhone: string) => call('rpc', req, srcPhone).catch(error => ({ ok:false, error:error.message } as RpcResponse)),
    async http(req: Request) {
      const {url,method,signal} = req
      const data = req.body ? await req.arrayBuffer() : undefined
      if (signal.aborted) return new Response(null, {status:499})
      const id = ++next
      const {body,...init} = await call('http', id, { url, method, headers:[...req.headers], body:data })
      if (body) return new Response(body,init)
      const release = () => signal.removeEventListener('abort', abort)
      const abort = () => { release(); send('cancel',id) }
      if (signal.aborted) { abort(); return new Response(null, {status:499}) }
      signal.addEventListener('abort', abort, {once:true})
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await call('read', id)
            if (chunk) controller.enqueue(chunk)
            else { release(); controller.close() }
          } catch (error) { release(); controller.error(error) }
        },
        cancel: abort,
      })
      return new Response(stream,init)
    },
    async close() {
      stopped = true
      clearTimeout(restart)
      const current = thread
      if (!current) return
      let guard: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([call('close'), new Promise(resolve => { guard = setTimeout(resolve, 10000) })])
      } finally { clearTimeout(guard); await current.terminate() }
    }
  }
}
