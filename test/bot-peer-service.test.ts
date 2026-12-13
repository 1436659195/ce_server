import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BotRuntimeService, type RuntimeClientOptions } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot, RuntimeTask } from '../src/cli/bot-runtime/types'
import type { CodexToolSpec, CodexTurn } from '../src/cli/bot-runtime/codex'
import type { PeerWire } from '../src/cli/bot-runtime/peer-transport'
import { silentMemoryClient } from './helpers/model-client'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) { for (let i = 0; i < 300 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true) }
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: unknown) => void; const promise = new Promise<T>((r,j) => { resolve = r; reject = j }); return { promise, resolve, reject } }
interface Worker {
  options: RuntimeClientOptions; tools: CodexToolSpec[]; payload: any; threadId: string; turnId: string
  done: ReturnType<typeof deferred<CodexTurn>>; closed: boolean; closing: boolean; closeGate?: ReturnType<typeof deferred<void>>
  call(tool: string, args: Record<string, unknown>): Promise<unknown>
}
function setup(hostIds = ['a', 'b']) {
  const dir = mkdtempSync(resolve('.task-unified/peer-service-'))
  const bus: Array<{ from: string; target: string; groupId: string; event: PeerWire }> = []
  const roles = hostIds.map(botId => ({ botId, memberId: `member-${botId}`, machineId: `machine-${botId}`, name: botId, role: '评审', description: '公开说明评审', revision: 1 }))
  const makeHost = (botId: string) => {
    const rootDir = join(dir, botId), store = new BotRuntimeStore(join(rootDir, 'db.sqlite'))
    const bot: RuntimeBot = { botId, name: botId, groupId: `dm-${botId}`, ownerPhoneId: 'owner', sourceCwd: rootDir, directory: rootDir, platform: 'codex', workerAccessMode: 'full-access', policyRevision: 1, commandSandbox: false, permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'owner', allowedPhoneIds: [] } }
    const workers: Worker[] = []; let sequence = 0, openToolsCalls = 0, groupSourcesCurrent = true
    const service = new BotRuntimeService({ store, rootDir, tickMs: 100000, routerQuietMs: 0, getBot: id => { if (id !== botId) throw Error('Bot belongs to another host'); return bot }, sendReply: async () => {}, sendPeer: async (from, groupId, target, event) => { bus.push({ from, target, groupId, event }) }, checkAccess: async () => ({ directory: bot.directory, permissions: bot.permissions, revision: 1 }), openTools: () => { openToolsCalls++; return { call: async () => '', close() {} } }, createClient: (role, options) => {
      if (role !== 'worker') return silentMemoryClient()
      const n = ++sequence, worker: Worker = { options, tools: [], payload: undefined, threadId: `thread-${botId}-${n}`, turnId: `turn-${n}`, done: deferred<CodexTurn>(), closed: false, closing: false, call: async () => undefined }
      worker.call = (tool, args) => options.onToolCall({ threadId: worker.threadId, turnId: worker.turnId, callId: `${tool}-${Date.now()}`, tool, arguments: args })
      return { initialize: async () => {}, startThread: async definition => { worker.tools = definition.tools; return worker.threadId }, resumeThread: async id => { worker.threadId = id; return id }, startTurn: async (_thread, payload) => { worker.payload = JSON.parse(payload); workers.push(worker); return { threadId: worker.threadId, turnId: worker.turnId, done: worker.done.promise } }, steer: async () => '', interrupt: async () => { worker.done.resolve({ id: worker.turnId, status: 'interrupted' }) }, close: async () => { worker.closing = true; worker.done.resolve({ id: worker.turnId, status: 'interrupted' }); await worker.closeGate?.promise; worker.closed = true } }
    } })
    store.saveSettings({ ...store.settings(botId), mode: 'router-worker', revision: 1 })
    service.registerConversation(botId, { id: 'g', botId, kind: 'group', name: '产品群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 0, roles, recipientIds: ['owner-member', 'member-a', 'member-b'], rolesReady: true })
    service.configureGroupChat({ verifyGroupObservation: (id, message) => groupSourcesCurrent && id === botId && message.botId === botId && message.groupId === 'g' && message.conversationEpoch === 1 && message.author === 'human' && message.senderId === 'owner' && message.memberId === 'owner-member' && [10, 12].includes(message.seq) && message.sourceMessageRef === `im-source:${botId}:${message.seq}`, publishActivity: async () => {} })
    const source = store.receive({ botId, groupId: 'g', seq: 10, sourceMessageRef: `im-source:${botId}:10`, author: 'human', senderId: 'owner', memberId: 'owner-member', text: '请评审这份公开页面说明', createdAt: Date.now(), conversationEpoch: 1 })
    store.conversations.source({ id: source.id, botId, version: 1, audiences: ['owner', 'g@1'], dependencies: [], valid: true, conversationId: 'g', epoch: 1 })
    if (botId === 'b') store.markInput(source.id, 'routed', { action: 'observed' })
    return { store, service, bot, source, workers, openToolsCalls: () => openToolsCalls, setGroupSourcesCurrent: (current: boolean) => { groupSourcesCurrent = current } }
  }
  const root = makeHost('a'), helper = makeHost('b'), third = hostIds.includes('c') ? makeHost('c') : undefined
  const hosts = [root, helper, ...(third ? [third] : [])]
  const task = root.store.acceptWork({ inputId: root.source.id, newCase: { title: '页面评审', object: '页面', goal: '评审公开说明' }, goal: '评审公开说明', acceptance: [], mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: root.bot.directory, allowedOps: ['read'], exclusions: [], mode: 'assess' }, replies: [] })
  const rejected: Array<{ event: PeerWire; error: unknown }> = []
  const deliver = async () => {
    let count = 0
    while (bus.length) {
      if (++count > 100) throw Error('cooperation loop')
      const frame = bus.shift()!, target = hosts.find(host => host.bot.botId === frame.target)!
      try { await target.service.receivePeerFrame({ botId: frame.from, targetBotId: frame.target, machineId: `machine-${frame.from}`, groupId: frame.groupId, epoch: 1 }, frame.event) }
      catch (error) { rejected.push({ event: frame.event, error }) }
    }
  }
  cleanups.push(async () => {
    for (const host of hosts) for (const worker of host.workers) { worker.closeGate?.resolve(); worker.done.resolve({ id: worker.turnId, status: 'interrupted' }) }
    await Promise.all(hosts.map(host => host.service.close())); for (const host of hosts) host.store.close(); rmSync(dir, { recursive: true, force: true })
  })
  return { root, helper, third, task, bus, deliver, rejected }
}
async function requestAndWait(f: ReturnType<typeof setup>, delayExit = false) {
  await (f.root.service as any).pump('a')
  expect(f.root.store.task(f.task.id)?.state).toBe('running')
  await until(() => f.root.workers.length === 1)
  const worker = f.root.workers[0]
  if (delayExit) worker.closeGate = deferred<void>()
  await worker.call('work_peer_request', { requestId: 'request', helperBotId: 'b', text: '请分析所附公开说明：按钮名字应更清楚。只分析文本。' })
  await worker.call('work_await_peer', { requestId: 'request' })
  worker.done.resolve({ id: worker.turnId, status: 'completed' })
  await until(() => worker.closing)
  await f.deliver()
  const helperTask = f.helper.store.tasks('b').find(task => task.peer?.requestId === 'request')!
  expect(helperTask).toBeDefined()
  expect((f.helper.service as any).peerTransport.current(helperTask.id)).toBe(true)
  const helperOrigin = f.helper.store.inbox(helperTask.originInputId)!
  expect(helperOrigin).toMatchObject({ author: 'bot', peerRequestId: 'request', rootSourceId: f.helper.source.id })
  expect(helperOrigin.sourceMessageRef).toBeUndefined()
  expect(helperTask.state).toBe('running')
  await until(() => f.helper.workers.length === 1)
  return worker
}

for (const terminal of ['expired', 'cancelled'] as const) test(`queued peer wait reconciles an already ${terminal} request and resumes its original task exactly once`, async () => {
  let now=Date.now()
  const clock=spyOn(Date,'now').mockImplementation(()=>now)
  const f=setup();cleanups.push(async()=>{clock.mockRestore()})
  const worker=await requestAndWait(f)
  await until(()=>worker.closed&&f.root.store.runs().some(run=>run.id===f.root.store.task(f.task.id)?.peerWait?.runId&&run.state==='exited'))
  const request=f.root.store.peers.get('request')!
  if(terminal==='expired'){now=request.expiresAt+1;f.root.store.peers.recover()}
  else f.root.store.peers.cancelRoot(request.rootId,'a')
  expect(f.root.store.peers.get(request.id)?.state).toBe(terminal)
  expect(f.root.store.task(f.task.id)?.peerWait?.requestId).toBe(request.id)
  expect(f.root.store.inputs(f.task.id)).toEqual([])

  await (f.root.service as any).pump('a')
  await until(()=>f.root.workers.length===2)
  const resumed=f.root.workers[1],fact=f.root.store.inputs(f.task.id)[0]!
  expect(f.root.store.task(f.task.id)).toMatchObject({id:f.task.id,state:'running',revision:f.task.revision})
  expect(f.root.store.task(f.task.id)?.peerWait).toBeUndefined()
  expect(fact).toMatchObject({taskId:f.task.id,author:'bot',kind:'append',peerRequestId:request.id,revision:f.task.revision})
  expect(fact.text).toMatch(/协作/)
  expect(fact.text).toMatch(/过期|到期|取消|失效|失败/)
  expect(resumed.payload.pendingInputs).toEqual(expect.arrayContaining([expect.objectContaining({id:fact.id,text:fact.text})]))
  expect(resumed.payload.task.id).toBe(f.task.id)
  for(let i=0;i<3;i++)await (f.root.service as any).pump('a')
  expect(f.root.store.inputs(f.task.id)).toHaveLength(1)
  expect(f.root.store.tasks('a')).toHaveLength(1)
  expect(f.root.workers).toHaveLength(2)
})

for (const terminal of ['expired', 'cancelled'] as const) test(`a ${terminal} peer wait cannot resume before the old runtime actually exits`, async () => {
  let now=Date.now()
  const clock=spyOn(Date,'now').mockImplementation(()=>now)
  const f=setup();cleanups.push(async()=>{clock.mockRestore()})
  const worker=await requestAndWait(f,true),waiting=f.root.store.task(f.task.id)!.peerWait!
  const request=f.root.store.peers.get('request')!
  if(terminal==='expired'){now=request.expiresAt+1;f.root.store.peers.recover()}
  else f.root.store.peers.cancelRoot(request.rootId,'a')
  for(let i=0;i<3;i++)await (f.root.service as any).pump('a')
  expect(f.root.store.task(f.task.id)?.peerWait).toEqual(waiting)
  expect(f.root.store.inputs(f.task.id)).toEqual([])
  expect(f.root.store.runs().find(run=>run.id===waiting.runId)?.state).toBe('draining')
  expect(f.root.workers).toHaveLength(1)

  worker.closeGate!.resolve()
  await until(()=>worker.closed&&f.root.store.runs().some(run=>run.id===waiting.runId&&run.state==='exited'))
  await (f.root.service as any).pump('a')
  await until(()=>f.root.workers.length===2)
  expect(f.root.store.task(f.task.id)?.peerWait).toBeUndefined()
  expect(f.root.store.inputs(f.task.id)).toHaveLength(1)
})

test('an active peer request keeps its ordinary wait after the old runtime exits',async()=>{
  const f=setup(),worker=await requestAndWait(f)
  await until(()=>worker.closed&&f.root.store.runs().some(run=>run.taskId===f.task.id&&run.state==='exited'))
  const waiting=f.root.store.task(f.task.id)!.peerWait!
  expect(f.root.store.peers.get('request')?.state).toBe('accepted')
  for(let i=0;i<3;i++)await (f.root.service as any).pump('a')
  expect(f.root.store.task(f.task.id)).toMatchObject({state:'queued',peerWait:waiting})
  expect(f.root.store.inputs(f.task.id)).toEqual([])
  expect(f.root.workers).toHaveLength(1)
})

for(const state of ['queued','stopped','completed','unknown'] as const)test(`a persisted peer result reconciles its stale wait only for eligible queued work: ${state}`,async()=>{
  const f=setup(),worker=await requestAndWait(f)
  await until(()=>worker.closed&&f.root.store.runs().every(run=>run.state==='exited'))
  const waiting=f.root.store.task(f.task.id)!.peerWait!,request=f.root.store.peers.get('request')!
  f.root.store.peers.acceptExternalResult({botId:'b',targetBotId:'a',machineId:'machine-b',groupId:'g',epoch:1},
    {requestId:request.id,helperTaskId:request.helperTaskId!,resultId:'persisted-result',text:'已经保存的公开核对结果。',digest:request.digest},
    result=>{f.root.store.acceptExternalPeerResult(result)})
  const fact=f.root.store.inputs(f.task.id)[0]!
  expect(fact.text).toBe('已经保存的公开核对结果。')
  f.root.store.updateTask(f.task.id,{state:state==='unknown'?'queued':state,peerWait:waiting})
  if(state==='unknown'){
    const run=f.root.store.runs().find(run=>run.id===waiting.runId)!
    const {clientExited,...unconfirmed}=run
    f.root.store.saveRun({...unconfirmed,state:'unknown'})
  }
  for(let i=0;i<3;i++)await (f.root.service as any).pump('a')
  if(state==='queued'){
    await until(()=>f.root.workers.length===2)
    expect(f.root.store.task(f.task.id)?.peerWait).toBeUndefined()
    expect(f.root.workers[1].payload.pendingInputs).toEqual(expect.arrayContaining([expect.objectContaining({id:fact.id,text:fact.text})]))
  }else{
    expect(f.root.workers).toHaveLength(1)
    expect(f.root.store.task(f.task.id)).toMatchObject({state:state==='unknown'?'queued':state,peerWait:waiting})
  }
  expect(f.root.store.inputs(f.task.id)).toHaveLength(1)
  expect(f.root.store.tasks('a')).toHaveLength(1)
})

for (const invalidation of ['revoked', 'unverified']) test(`remote helper cannot continue when its real human source is ${invalidation} despite a valid lease`, async () => {
  const f = setup(); await requestAndWait(f)
  const worker = f.helper.workers[0], task = worker.payload.task as RuntimeTask
  expect((f.helper.service as any).taskExecutionCurrent(task)).toBe(true)
  if (invalidation === 'revoked') f.helper.store.revokeInbox(f.helper.source.id, Date.now())
  else f.helper.setGroupSourcesCurrent(false)
  expect((f.helper.service as any).peerTransport.current(task.id)).toBe(true)
  expect((f.helper.service as any).taskExecutionCurrent(task)).toBe(false)
  await expect(worker.call('work_report', { summary: '不应接受来源失效后的进展' })).rejects.toThrow(/来源|失效/)
  expect(f.helper.store.task(task.id)?.summary).not.toBe('不应接受来源失效后的进展')
})

test('two runtime hosts release await slot only after actual exit and resume one original task from readonly helper', async () => {
  const f = setup(), rootWorker = await requestAndWait(f, true)
  expect(f.root.store.runs().find(run => run.taskId === f.task.id)?.state).toBe('draining')
  expect((f.root.service as any).workerScheduling('a').occupied).toBe(1)
  const helperWorker = f.helper.workers[0], helperTask = helperWorker.payload.task as RuntimeTask
  expect(helperTask.peer).toMatchObject({ external: true, rootTaskId: f.task.id, rootBotId: 'a' })
  expect(helperTask.mandate.allowedOps).toEqual([])
  expect(helperWorker.options.accessMode).toBeUndefined()
  expect(helperWorker.options.cwd).not.toBe(f.helper.bot.directory)
  expect(helperWorker.tools.map(tool => tool.name)).not.toContain('run_command')
  await expect(helperWorker.call('project_read_file', { path: 'private.txt' })).rejects.toThrow(/授权|权限|操作/)
  expect(f.helper.openToolsCalls()).toBe(0)
  await helperWorker.call('work_finish', { noLessonReason: '本次仅评审公开说明，没有新增可复用方法。', revision: helperTask.revision, text: '公开按钮名称建议改为“提交订单”。', artifactIds: [], artifactSummaries: [], checks: ['核对公开说明'] })
  helperWorker.done.resolve({ id: helperWorker.turnId, status: 'completed' })
  await f.deliver()
  expect(f.root.store.inputs(f.task.id)).toHaveLength(0)
  expect((f.root.service as any).workerScheduling('a').occupied).toBe(1)
  expect(f.rejected).toHaveLength(1)
  const deferredResult = f.rejected[0].event
  expect(deferredResult.kind).toBe('result')
  rootWorker.closeGate!.resolve()
  await until(() => rootWorker.closed && f.root.store.runs().some(run => run.taskId === f.task.id && run.state === 'exited'))
  expect((f.root.service as any).workerScheduling('a').occupied).toBe(0)
  // Retry the same authenticated result after the actual old process exits.
  await f.root.service.receivePeerFrame({ botId: 'b', targetBotId: 'a', machineId: 'machine-b', groupId: 'g', epoch: 1 }, deferredResult)
  await f.deliver()
  await until(() => f.root.workers.length === 2)
  expect(f.root.store.tasks()).toHaveLength(1)
  expect(f.root.store.task(f.task.id)?.id).toBe(f.task.id)
  expect(f.root.workers[1].payload.pendingInputs[0]).toMatchObject({ author: 'bot', peerRequestId: 'request', taskId: f.task.id })
  expect(f.root.workers[1].payload.pendingInputs[0].text).toContain('提交订单')
  expect(f.helper.store.peers.list()).toHaveLength(0)
  expect(f.rejected).toHaveLength(1)
})
test('stopped original task rejects a late authenticated cross-host result without revival', async () => {
  const f = setup(), rootWorker = await requestAndWait(f)
  await until(() => rootWorker.closed)
  await f.root.service.control('a', 'owner', { action: 'stop', taskId: f.task.id, expectedRevision: f.root.store.task(f.task.id)!.revision, requestId: 'stop-root' })
  f.bus.length = 0 // Simulate cancellation still in transit to the helper.
  const helperWorker = f.helper.workers[0], helperTask = helperWorker.payload.task as RuntimeTask
  await helperWorker.call('work_finish', { noLessonReason: '本次仅评审公开说明，没有新增可复用方法。', revision: helperTask.revision, text: '迟到公开结论', artifactIds: [], artifactSummaries: [], checks: ['公开说明评审'] })
  helperWorker.done.resolve({ id: helperWorker.turnId, status: 'completed' })
  await f.deliver()
  expect(f.root.store.task(f.task.id)?.state).toBe('stopped')
  expect(f.root.store.inputs(f.task.id)).toHaveLength(0)
  expect(f.root.store.tasks()).toHaveLength(1)
  expect(f.root.workers).toHaveLength(1)
  expect(f.rejected.some(item => item.event.kind === 'result')).toBe(true)
})

test('two actual services read an owner-approved selected private file through worker tools and block revocation',async()=>{
 const f=setup(),bytes=Buffer.from('公开附件。'.repeat(1000)),hash=new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
 const u=f.root.service.upload('a','owner',{action:'begin',requestId:'group-file',name:'public.txt',mime:'text/plain',size:bytes.length}) as {id:string}
 f.root.service.upload('a','owner',{action:'chunk',uploadId:u.id,offset:0,data:bytes.toString('base64')})
 const ref=f.root.service.upload('a','owner',{action:'finish',uploadId:u.id,hash}) as any
 f.root.service.view('a','owner')
 const original=f.root.store.receive({botId:'a',groupId:'dm-a',seq:1,senderId:'owner',memberId:'owner-member',text:'private original',createdAt:Date.now(),attachments:[ref]})
 f.root.store.conversations.source({id:original.id,botId:'a',version:1,valid:true,audiences:['owner'],dependencies:[]})
 const proposal=f.root.store.sharing.propose({botId:'a',id:'selected-file',sourceId:original.id,sourceVersion:1,offset:0,length:0,attachmentIds:[ref.id],targetId:'g',targetEpoch:1,recipientIds:['owner-member','member-a','member-b']})
 f.root.service.sharingControl('a','owner',{id:proposal.id,expectedRevision:1,action:'approve'})
 const delivery=f.root.store.replies('a').find(r=>r.sharingFragmentId===proposal.fragmentId)!
 expect(f.root.service.replyAttachments(delivery).map(file=>file.id)).toEqual([ref.id])
 for(const h of [f.root,f.helper])h.service.observeConversationMessage(h.bot.botId,{id:'g:11',botId:h.bot.botId,conversationId:'g',epoch:1,seq:11,senderId:'a',author:'bot',text:'公开报告',createdAt:1,activity:'work',sourceReplyId:delivery.id,attachmentIds:[ref.id],attachments:[ref]})
 expect(f.root.store.conversations.canUse('a',original.id,'g@1')).toBe(false)
 const input=f.helper.store.receive({botId:'b',groupId:'g',seq:12,sourceMessageRef:'im-source:b:12',author:'human',senderId:'owner',memberId:'owner-member',text:'read the group file',createdAt:Date.now(),conversationEpoch:1})
 f.helper.store.conversations.source({id:input.id,botId:'b',version:1,valid:true,audiences:['owner','g@1'],dependencies:[],conversationId:'g',epoch:1})
 const helperTask=f.helper.store.acceptWork({inputId:input.id,newCase:{title:'read file',object:'public file',goal:'read'},goal:'read',acceptance:[],replies:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:f.helper.bot.directory,allowedOps:['read'],exclusions:[],mode:'assess'}})
 await (f.helper.service as any).pump('b');await until(()=>f.helper.workers.length===1)
 const worker=f.helper.workers[0]!
 expect(f.helper.store.task(helperTask.id)?.state).toBe('running')
 let finished=false,result:any,error:unknown
 const pending=worker.call('work_read_group_attachment',{sourceBotId:'a',messageId:'g:11',attachmentId:ref.id,length:12000}).then((r:any)=>{result=r},(e:unknown)=>{error=e}).finally(()=>{finished=true})
 for(let i=0;i<100&&!finished;i++){await f.deliver();await Bun.sleep(1)}
 await pending
 expect(error).toBeUndefined();expect(result.text).toBe(bytes.toString('utf8'));expect(f.rejected).toEqual([])
 f.root.store.sharing.control({botId:'a',id:proposal.id,actorPhoneId:'owner',expectedRevision:2,action:'revoke'})
 finished=false
 const denied=worker.call('work_read_group_attachment',{sourceBotId:'a',messageId:'g:11',attachmentId:ref.id}).catch((e:unknown)=>{error=e}).finally(()=>{finished=true})
 for(let i=0;i<100&&!finished;i++){await f.deliver();await Bun.sleep(1)}
 await denied;expect(error).toBeInstanceOf(Error)
})


test('three separate hosts run A to B to C under one root budget and return C facts to the same B task',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask
 const child=await b.call('work_peer_request',{requestId:'child',helperBotId:'c',text:'请检查公开按钮名称。'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'})
 await until(()=>b.closed);await f.deliver();await until(()=>f.third!.workers.length===1)
 const c=f.third!.workers[0]!,cTask=c.payload.task as RuntimeTask
 expect(cTask.peer).toMatchObject({rootBotId:'a',rootTaskId:f.task.id,parentRequestId:'request',external:true})
 expect(c.options.accessMode).toBeUndefined();expect(f.helper.store.peers.list()).toEqual([]);expect(f.third!.store.peers.list()).toEqual([])
 expect(f.root.store.peers.root(bTask.peer!.rootId)?.used).toBe(2)
 await c.call('work_finish',{noLessonReason:'本次仅评审公开说明，没有新增可复用方法。',revision:cTask.revision,text:'C已核对公开按钮名称。',artifactIds:[],artifactSummaries:[],checks:['公开材料']});c.done.resolve({id:c.turnId,status:'completed'})
 await f.deliver();await until(()=>f.helper.workers.length===2)
 const resumed=f.helper.workers[1]!
 expect(resumed.payload.task.id).toBe(bTask.id)
 expect(resumed.payload.pendingInputs).toEqual(expect.arrayContaining([expect.objectContaining({text:'C已核对公开按钮名称。',author:'bot',taskId:bTask.id})]))
 expect(f.root.store.inputs(f.task.id)).toHaveLength(0)
 for(const input of resumed.payload.pendingInputs){await resumed.call('work_consume_input',{inputId:input.id});await resumed.call('work_report',{summary:'已核对C公开结果',resolutions:[{inputId:input.id,resolution:'已采用公开检查结果'}]})}
 await resumed.call('work_finish',{noLessonReason:'本次仅评审公开说明，没有新增可复用方法。',revision:bTask.revision,text:'B整合C后完成。',artifactIds:[],artifactSummaries:[],checks:['协作结果']});resumed.done.resolve({id:resumed.turnId,status:'completed'})
 await f.deliver();await until(()=>f.root.workers.length===2)
 expect(f.root.workers[1]!.payload.task.id).toBe(f.task.id)
 expect(f.root.store.inputs(f.task.id)).toHaveLength(1)
 expect(f.root.store.peers.root(bTask.peer!.rootId)?.used).toBe(2)
 expect(f.rejected).toEqual([])
})

test('remote child remains pending offline, survives transport reconstruction and retries consume one root reservation',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask
 await expect(b.call('work_peer_request',{requestId:'loop',helperBotId:'a',text:'不允许返回祖先'})).rejects.toThrow(/循环|深度/)
 const input={requestId:'durable-child',helperBotId:'c',text:'核对公开标题'}
 const child=await b.call('work_peer_request',input) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closed)
 expect(f.third!.workers).toHaveLength(0);expect(f.root.store.peers.root(bTask.peer!.rootId)?.used).toBe(1)
 const old=(f.helper.service as any).peerTransport
 ;(f.helper.service as any).peerTransport=f.helper.store.createPeerTransport(old.options)
 await (f.helper.service as any).peerTransport.requestChild(bTask.id,{id:'durable-child',helperBotId:'c',text:'核对公开标题'})
 const oldRoot=(f.root.service as any).peerTransport
 ;(f.root.service as any).peerTransport=f.root.store.createPeerTransport(oldRoot.options)
 await f.deliver();await until(()=>f.third!.workers.length===1)
 const c=f.third!.workers[0]!
 await expect(c.call('work_peer_request',{requestId:'third-layer',helperBotId:'b',text:'再转请'})).rejects.toThrow(/循环|深度/)
 expect(f.root.store.peers.root(bTask.peer!.rootId)?.used).toBe(2)
 expect(f.third!.store.tasks()).toHaveLength(1)
 expect(f.helper.store.peers.root(bTask.peer!.rootId)).toBeUndefined()
 expect(f.third!.store.peers.root(bTask.peer!.rootId)).toBeUndefined()
 expect(f.rejected).toEqual([])
})

test('remote delegated result cannot refill B until the old process really exits; same ID retry appends once',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask;b.closeGate=deferred<void>()
 const child=await b.call('work_peer_request',{requestId:'slow-exit',helperBotId:'c',text:'核对公开标题'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closing)
 await f.deliver();await until(()=>f.third!.workers.length===1)
 const c=f.third!.workers[0]!,cTask=c.payload.task as RuntimeTask
 await c.call('work_finish',{noLessonReason:'本次仅评审公开说明，没有新增可复用方法。',revision:cTask.revision,text:'C公开结果',artifactIds:[],artifactSummaries:[],checks:['标题']});c.done.resolve({id:c.turnId,status:'completed'})
 await f.deliver()
 expect(f.helper.workers).toHaveLength(1);expect(f.helper.store.inputs(bTask.id)).toHaveLength(0)
 const late=f.rejected.find(item=>item.event.kind==='delegated_result')!.event
 expect(late).toBeDefined()
 b.closeGate.resolve();await until(()=>b.closed&&f.helper.store.runs().every(run=>run.state==='exited'))
 const auth={botId:'a',targetBotId:'b',machineId:'machine-a',groupId:'g',epoch:1}
 await f.helper.service.receivePeerFrame(auth,late);await f.helper.service.receivePeerFrame(auth,late)
 await until(()=>f.helper.workers.length===2)
 expect(f.helper.store.inputs(bTask.id)).toHaveLength(1);expect(f.helper.store.tasks()).toHaveLength(1)
 expect(f.helper.workers[1]!.payload.task.id).toBe(bTask.id)
})

test('root stop fences second-layer late results and cancels the actual C task',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask
 const child=await b.call('work_peer_request',{requestId:'cancel-child',helperBotId:'c',text:'公开评审'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closed)
 await f.deliver();await until(()=>f.third!.workers.length===1)
 const c=f.third!.workers[0]!,cTask=c.payload.task as RuntimeTask
 await f.root.service.control('a','owner',{action:'stop',taskId:f.task.id,expectedRevision:f.root.store.task(f.task.id)!.revision,requestId:'stop-depth-two'})
 const cancellations=f.bus.splice(0)
 await c.call('work_finish',{noLessonReason:'本次仅评审公开说明，没有新增可复用方法。',revision:cTask.revision,text:'迟到C结果',artifactIds:[],artifactSummaries:[],checks:['公开评审']});c.done.resolve({id:c.turnId,status:'completed'})
 await f.deliver()
 expect(f.root.store.task(f.task.id)?.state).toBe('stopped');expect(f.helper.store.inputs(bTask.id)).toHaveLength(0)
 expect(f.rejected.some(item=>item.event.kind==='result')).toBe(true)
 f.bus.push(...cancellations);await f.deliver();await until(()=>f.helper.store.task(bTask.id)?.state==='stopped')
 await until(()=>f.third!.store.task(cTask.id)?.state==='stopped')
 expect(f.root.store.peers.get(child.id)?.state).toBe('cancelled')
})

test('remote second-level requests share the six-request root cap and rejection wakes the original B task',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask,parent=f.root.store.peers.get('request')!
 const auth={botId:'b',targetBotId:'a',machineId:'machine-b',groupId:'g',epoch:1}
 for(let i=0;i<5;i++)f.root.store.peers.reserveExternalChild(auth,{id:`reserved-${i}`,parentRequestId:parent.id,helperTaskId:bTask.id,parentDigest:parent.digest,helperBotId:'c',text:`公开检查${i}`})
 expect(f.root.store.peers.root(parent.rootId)?.used).toBe(6)
 expect(()=>f.root.store.peers.reserveExternalChild(auth,{id:'seventh-direct',parentRequestId:parent.id,helperTaskId:bTask.id,parentDigest:parent.digest,helperBotId:'c',text:'第七个请求'})).toThrow(/额度/)
 const child=await b.call('work_peer_request',{requestId:'seventh',helperBotId:'c',text:'不能重置根预算'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closed)
 await f.deliver();await until(()=>f.helper.workers.length===2)
 expect(f.helper.workers[1]!.payload.task.id).toBe(bTask.id)
 expect(f.helper.workers[1]!.payload.pendingInputs[0].text).toContain('拒绝')
 expect(f.helper.store.task(bTask.id)?.peerWait).toBeUndefined()
 expect(f.root.store.peers.root(parent.rootId)?.used).toBe(6)
 expect(f.helper.store.peers.list()).toEqual([])
})

test('a rejected external delegation retains the wait until B exits, then resumes with one failure fact',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask,parent=f.root.store.peers.get('request')!
 const auth={botId:'b',targetBotId:'a',machineId:'machine-b',groupId:'g',epoch:1}
 for(let i=0;i<5;i++)f.root.store.peers.reserveExternalChild(auth,{id:`rejection-reserved-${i}`,parentRequestId:parent.id,helperTaskId:bTask.id,parentDigest:parent.digest,helperBotId:'c',text:`公开检查${i}`})
 b.closeGate=deferred<void>()
 const child=await b.call('work_peer_request',{requestId:'reject-before-exit',helperBotId:'c',text:'根预算用完后的公开检查'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'})
 await until(()=>b.closing)
 const waiting=f.helper.store.task(bTask.id)!.peerWait!
 await f.deliver()
 for(let i=0;i<3;i++)await (f.helper.service as any).pump('b')
 expect(f.helper.store.task(bTask.id)?.peerWait).toEqual(waiting)
 expect(f.helper.workers).toHaveLength(1)
 expect(f.helper.store.runs().find(run=>run.id===waiting.runId)?.state).toBe('draining')
 b.closeGate.resolve();await until(()=>b.closed&&f.helper.store.runs().some(run=>run.id===waiting.runId&&run.state==='exited'))
 await (f.helper.service as any).pump('b');await until(()=>f.helper.workers.length===2)
 const facts=f.helper.store.inputs(bTask.id)
 expect(facts).toHaveLength(1);expect(facts[0].text).toContain('拒绝')
 expect(f.helper.workers[1].payload.pendingInputs).toEqual(expect.arrayContaining([expect.objectContaining({id:facts[0].id})]))
 expect(f.helper.store.task(bTask.id)?.peerWait).toBeUndefined()
 for(let i=0;i<3;i++)await (f.helper.service as any).pump('b')
 expect(f.helper.store.inputs(bTask.id)).toHaveLength(1)
 expect(f.helper.workers).toHaveLength(2)
})

test('an external rejection during unknown exit is preserved without reopening until the owner reconciles',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask,parent=f.root.store.peers.get('request')!
 const auth={botId:'b',targetBotId:'a',machineId:'machine-b',groupId:'g',epoch:1}
 for(let i=0;i<5;i++)f.root.store.peers.reserveExternalChild(auth,{id:`unknown-reserved-${i}`,parentRequestId:parent.id,helperTaskId:bTask.id,parentDigest:parent.digest,helperBotId:'c',text:`公开检查${i}`})
 b.closeGate=deferred<void>()
 const child=await b.call('work_peer_request',{requestId:'reject-during-recovery',helperBotId:'c',text:'根预算用完后的公开检查'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'})
 await until(()=>b.closing)
 const waiting=f.helper.store.task(bTask.id)!.peerWait!
 b.closeGate.reject(new Error('client close failed before exit confirmation'))
 await until(()=>f.helper.store.task(bTask.id)?.state==='recovering'&&f.helper.store.runs().some(run=>run.id===waiting.runId&&run.state==='unknown'))
 await f.deliver()
 const facts=f.helper.store.inputs(bTask.id)
 expect(facts).toHaveLength(1);expect(facts[0].text).toContain('拒绝')
 expect(f.helper.store.task(bTask.id)).toMatchObject({state:'recovering',peerWait:waiting})
 for(let i=0;i<3;i++)await (f.helper.service as any).pump('b')
 expect(f.helper.workers).toHaveLength(1)
 expect(f.helper.store.runs().find(run=>run.id===waiting.runId)?.state).toBe('unknown')
 await f.helper.service.control('b','owner',{action:'reconcile',taskId:bTask.id,expectedRevision:bTask.revision,requestId:'confirm-unknown-peer-exit',confirmedStopped:true,text:'已核对旧Worker确实停止，继续原来的公开评审。'})
 await until(()=>f.helper.workers.length===2)
 expect(f.helper.store.runs().find(run=>run.id===waiting.runId)?.state).toBe('exited')
 expect(f.helper.store.task(bTask.id)?.peerWait).toBeUndefined()
 expect(f.helper.workers[1].payload.pendingInputs).toEqual(expect.arrayContaining([expect.objectContaining({id:facts[0].id,peerRequestId:child.id})]))
 for(let i=0;i<3;i++)await (f.helper.service as any).pump('b')
 expect(f.helper.store.inputs(bTask.id)).toHaveLength(1)
 expect(f.helper.workers).toHaveLength(2)
})

test('stopping B abandons its branch at the root and stops C without a new root or a fabricated owner message',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask
 const child=await b.call('work_peer_request',{requestId:'abandon-child',helperBotId:'c',text:'公开检查'}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closed)
 await f.deliver();await until(()=>f.third!.workers.length===1)
 const cTask=f.third!.workers[0]!.payload.task as RuntimeTask
 await f.helper.service.control('b','owner',{action:'stop',taskId:bTask.id,expectedRevision:bTask.revision,requestId:'stop-b'})
 await f.deliver();await until(()=>f.third!.store.task(cTask.id)?.state==='stopped')
 expect(f.root.store.peers.get(child.id)?.state).toBe('cancelled')
 expect(f.root.store.peers.get('request')?.state).toBe('cancelled')
 expect(f.root.store.peers.root(bTask.peer!.rootId)?.used).toBe(2)
 expect(f.helper.store.tasks()).toHaveLength(1);expect(f.helper.store.inputs(bTask.id)).toHaveLength(0)
})

test('transport forwarding stays within one envelope at its 8k request and result limits',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const b=f.helper.workers[0]!,bTask=b.payload.task as RuntimeTask
 const child=await b.call('work_peer_request',{requestId:'bounded-child',helperBotId:'c',text:'q'.repeat(7800)}) as {id:string}
 await b.call('work_await_peer',{requestId:child.id});b.done.resolve({id:b.turnId,status:'completed'});await until(()=>b.closed)
 await f.deliver();await until(()=>f.third!.workers.length===1)
 const cTask=f.third!.workers[0]!.payload.task as RuntimeTask
 // Transport accepts 8k facts; the normal worker finish tool separately caps its own report at 4k.
 await (f.third!.service as any).peerTransport.complete(cTask.id,'bounded-result','r'.repeat(7800))
 await f.deliver();await until(()=>f.helper.workers.length===2)
 expect(f.helper.store.inputs(bTask.id)[0]!.text).toHaveLength(7800)
 expect(f.rejected).toEqual([])
})

test('an approved tool refresh restarts only the helper process and preserves its original root lease',async()=>{
 const f=setup(['a','b','c']);await requestAndWait(f)
 const old=f.helper.workers[0]!,task=old.payload.task as RuntimeTask
 await f.helper.service.refreshComputers('b');await until(()=>f.helper.workers.length===2)
 expect(old.closed).toBe(true);expect(f.helper.workers[1]!.payload.task.id).toBe(task.id)
 expect(f.bus.some(frame=>frame.event.kind==='abandon')).toBe(false)
 const child=await f.helper.workers[1]!.call('work_peer_request',{requestId:'after-refresh',helperBotId:'c',text:'公开核对'}) as {id:string}
 await f.deliver();await until(()=>f.third!.workers.length===1)
 expect(f.root.store.peers.get(child.id)?.parentRequestId).toBe('request')
 expect(f.root.store.peers.root(task.peer!.rootId)?.used).toBe(2)
})
