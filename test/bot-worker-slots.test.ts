import { afterEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRuntimeService, type RuntimeClientOptions } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot, RuntimeInbox, RuntimeTask } from '../src/cli/bot-runtime/types'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'
import { routerCall } from './helpers/router-decision'
import { silentMemoryClient } from './helpers/model-client'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const clean of cleanups.splice(0)) await clean() })
const until = async (f: () => boolean) => { for (let i = 0; i < 150 && !f(); i++) await Bun.sleep(5); expect(f()).toBe(true) }
function gate() { let release!: () => void; const promise = new Promise<void>(r => { release = r }); return { release, promise } }
function fixture(options: { closeFailure?: boolean; closeFailureBeforeDone?: boolean; closeHangs?: boolean; interrupted?: number; routerDecision?: Record<string, unknown>; workerRunBudgetMs?: number; workerBudgetGraceMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ce-three-slots-'))
  let store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bot: RuntimeBot = { botId: 'b', name: 'test', groupId: 'g', ownerPhoneId: 'owner', sourceCwd: dir, directory: dir, platform: 'codex', workerAccessMode: 'full-access', commandSandbox: false, policyRevision: 1, computers: [{id:'remote',label:'test remote',directory:'/work',directoryAbs:'/work'}], permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'allow', execute: 'allow', commanders: 'members', allowedPhoneIds: [] } }
  store.saveSettings({ botId: 'b', mode: 'router-worker', revision: 1, profile: '', model: '' })
  if (options.interrupted) {
    for (let n=0;n<=options.interrupted;n++) {
      const input=store.receive({botId:'b',groupId:'g',seq:-n-1,senderId:'owner',memberId:'owner-member',text:'persisted task',createdAt:Date.now()})
      const task=store.acceptWork({inputId:input.id,newCase:{title:`persisted-${n}`,object:'test',goal:'test'},goal:'test',replies:[],acceptance:['verify'],mandate:{mode:'execute',ownerPhoneId:'owner',directory:dir,policyRevision:1,allowedOps:['read','edit'],exclusions:[],executionMode:'full-access'}})
      if(n<options.interrupted){store.updateTask(task.id,{state:'running',latestRunId:`persisted-run-${n}`});store.saveRun({id:`persisted-run-${n}`,botId:'b',taskId:task.id,state:'running',threadId:`persisted-thread-${n}`,createdAt:1,updatedAt:1})}
    }
    store.close();store=new BotRuntimeStore(join(dir,'runtime.sqlite'))
  }
  const closeGate = gate()
  const bots = new Map([[bot.botId, bot]])
  const workers = new Map<string, { call: RuntimeClientOptions['onToolCall']; done: (t: CodexTurn) => void; thread: string; method: string; closes: number; closeGate?: ReturnType<typeof gate> }>()
  let next = 0, seq = 0
  const routerPayloads: any[] = []
  const sent: Array<{ text: string; purpose: string; groupId: string }> = []
  const service = new BotRuntimeService({ store, rootDir: dir, getBot: id => { const found = bots.get(id); if(!found) throw new Error('missing bot'); return found }, tickMs: 100000, routerQuietMs: 0, stopWaitMs: 200, turnGraceMs: 200, ...(options.workerRunBudgetMs !== undefined ? { workerRunBudgetMs: options.workerRunBudgetMs } : {}), ...(options.workerBudgetGraceMs !== undefined ? { workerBudgetGraceMs: options.workerBudgetGraceMs } : {}), sendReply: async r => { sent.push({ text: r.text, purpose: r.purpose, groupId: r.groupId }) }, checkAccess: async () => ({ directory: bot.directory, permissions: bot.permissions, revision: bot.policyRevision }), openTools: () => ({ call: async () => '', close() {} }),
    remoteTicket: () => ({grantId:'remote',key:'test-only',peerId:'peer',relayUrl:'ws://test',sid:'sid',cliPub:'pub',token:'token'}),
    createClient: (role, opts) => {
      if (role === 'router' && options.routerDecision) return { ...silentMemoryClient(), startTurn: async (threadId, text) => {
        const context=JSON.parse(text);routerPayloads.push(context)
        const done=Promise.resolve().then(async()=>{
          if(context.currentMessages?.length) await opts.onToolCall({threadId,turnId:'router-turn',callId:'accept',tool:'router_decide',arguments:routerCall(options.routerDecision!)})
          return {id:'router-turn',status:'completed'}
        })
        return {threadId,turnId:'router-turn',done}
      } }
      if (role !== 'worker') return silentMemoryClient()
      const n = ++next; let taskId = '', method = '', thread = ''
      return { initialize: async () => {}, startThread: async () => { method = 'new'; return thread = `thread-${n}` }, resumeThread: async id => { method = 'inherited'; return thread = id },
        startTurn: async (_id, payload) => { const parsed=JSON.parse(payload); const task=parsed.task as RuntimeTask; taskId = task.id; payloads.set(taskId,parsed); let done!: (t: CodexTurn) => void; const promise = new Promise<CodexTurn>(r => { done = r }); workers.set(taskId, { call: opts.onToolCall, done, thread, method, closes: 0 }); return { threadId: thread, turnId: `turn-${n}`, done: promise } },
        steer: async (_thread, _turn, text) => { deliveries.push({ taskId, text }); return `turn-${n}` }, interrupt: async () => { if (options.closeFailureBeforeDone) return; workers.get(taskId)?.done({ id: '', status: 'interrupted' }) },
        close: async () => { if (options.closeHangs) await closeGate.promise; if(options.closeFailure && options.closeFailureBeforeDone) throw new Error('exit unconfirmed'); const w = workers.get(taskId); if (w) { w.closes++; w.done({ id: '', status: 'interrupted' }); await w.closeGate?.promise }; if (options.closeFailure) throw new Error('exit unconfirmed') },
      }
    },
  })
  const deliveries: Array<{ taskId: string; text: string }> = []; const payloads = new Map<string, any>()
  const enqueueFor = (selected: RuntimeBot, caseId?: string, resumeSessionFrom?: string) => { const i = store.receive({ botId: selected.botId, groupId: selected.groupId, seq: ++seq, senderId: 'owner', memberId: 'owner-member', text: 'work', createdAt: Date.now() }); return store.acceptWork({ inputId: i.id, resumeSessionFrom, ...(caseId ? { caseId } : { newCase: { title: `case-${seq}`, object: 'test', goal: 'test' } }), goal: 'test', replies: [], acceptance: ['verify'], mandate: { mode: 'execute', ownerPhoneId: 'owner', directory: selected.directory, policyRevision: 1, allowedOps: ['read','edit','execute'], exclusions: [], executionMode: 'full-access' } }) }
  const enqueue = (caseId?: string, from?: string) => enqueueFor(bot,caseId,from)
  const addBot = (id: string, child = false) => { const directory=child?join(dir,id):dir;mkdirSync(directory,{recursive:true});const other={...bot,botId:id,groupId:`g-${id}`,directory,sourceCwd:directory};bots.set(id,other);store.saveSettings({botId:id,mode:'router-worker',revision:1,profile:'',model:''});return ()=>enqueueFor(other) }
  const pump = () => (service as any).pump('b') as Promise<void>
  const finish = async (task: RuntimeTask) => { const w = workers.get(task.id)!; await w.call({ threadId: w.thread, turnId: '', callId: 'finish', tool: 'work_finish', arguments: { noLessonReason: '本次仅验证任务结果，没有新增可复用方法。', revision: task.revision, text: 'done', artifactIds: [], checks: ['verified'] } }); w.done({ id: '', status: 'completed' }) }
  cleanups.push(async () => { closeGate.release(); for (const w of workers.values()) { w.closeGate?.release(); w.done({id:'cleanup',status:'interrupted'}) }; options.closeFailure = false; await service.close(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { store, service, workers, enqueue, pump, finish, deliveries, bot, addBot, payloads, routerPayloads, sent, setCloseFailure: (value:boolean)=>{options.closeFailure=value} }
}

test('three slots, fourth persists queued, exit confirmation precedes FIFO replacement', async () => {
  const f = fixture({  }); const tasks = Array.from({ length: 5 }, () => f.enqueue())
  await Promise.all([f.pump(), f.pump()]); await until(() => f.workers.size === 3)
  expect(f.store.task(tasks[3].id)?.state).toBe('queued')
  const w = f.workers.get(tasks[0].id)!; w.closeGate = gate(); await f.finish(tasks[0]); await until(() => w.closes > 0)
  await f.pump(); expect(f.workers.size).toBe(3)
  w.closeGate.release(); await until(() => f.workers.has(tasks[3].id))
  expect(f.store.task(tasks[4].id)?.state).toBe('queued')
})

test('a follow-up task queues when all three slots are occupied and starts after release', async () => {
  const f = fixture({  }); const first = f.enqueue(); await f.pump(); await until(() => f.workers.has(first.id))
  await f.finish(first); await until(() => f.store.runs().every(r => r.state === 'exited'))
  const busy = Array.from({ length: 3 }, () => f.enqueue()); const continuation = f.enqueue(first.caseId)
  await f.pump(); await until(() => busy.every(t => f.workers.has(t.id))); expect(f.workers.has(continuation.id)).toBe(false)
  await f.finish(busy[0]); await until(() => f.workers.has(continuation.id))
  expect(f.workers.get(continuation.id)!.method).toBe('new')
})

test('同会话串行交接，独立任务不受阻', async () => {
  const f = fixture(), first = f.enqueue()
  await f.pump(); await until(() => f.workers.has(first.id))
  await f.finish(first); await until(() => f.store.lastThread(first.id)?.state === 'exited')
  const a = f.enqueue(first.caseId, first.id), b = f.enqueue(first.caseId, first.id), other = f.enqueue(first.caseId)
  await f.pump(); await until(() => f.workers.has(a.id) && f.workers.has(other.id))
  expect(f.store.task(b.id)?.state).toBe('queued')
  expect(f.workers.get(other.id)?.thread).not.toBe(f.workers.get(first.id)?.thread)
  await f.finish(a); await until(() => f.workers.has(b.id))
  expect(f.workers.get(b.id)?.thread).toBe(f.workers.get(first.id)?.thread)
  expect(f.store.lastThread(a.id)?.state).toBe('exited')
})

test('independent work in the same case can run concurrently', async () => {
  const f = fixture({  }); const a = f.enqueue(), b = f.enqueue(a.caseId), c = f.enqueue(); await f.pump()
  await until(() => f.workers.has(a.id) && f.workers.has(b.id) && f.workers.has(c.id))
  expect(f.workers.get(b.id)!.method).toBe('new')
  expect(f.workers.get(b.id)!.thread).not.toBe(f.workers.get(a.id)!.thread)
})

test('same Bot same directory can run separate tasks concurrently', async () => {
  const f = fixture(); const a = f.enqueue(), b = f.enqueue(); await f.pump(); await until(() => f.workers.has(a.id) && f.workers.has(b.id)); expect(f.store.runs().filter(r=>r.state!=='exited')).toHaveLength(2)
})

test('targeted append and stop affect only the selected task; stopped slot refills', async () => {
  const f = fixture({  }); const [a,b,c,d] = Array.from({ length: 4 }, () => f.enqueue()); await f.pump(); await until(() => f.workers.size === 3)
  const input = f.store.receive({ botId: 'b', groupId: 'g', seq: 99, senderId: 'owner', memberId: 'owner-member', text: 'extra', createdAt: Date.now() }); const addition = f.store.acceptInput({ inputId: input.id, taskId: b.id, expectedRevision: b.revision, kind: 'append', replies: [] })
  await (f.service as any).deliver(addition); expect(f.deliveries.filter(x=>JSON.parse(x.text).input).map(x => x.taskId)).toEqual([b.id])
  await f.service.control('b','owner',{action:'stop',taskId:b.id,expectedRevision:f.store.task(b.id)!.revision,requestId:'stop-b'})
  await until(() => f.workers.has(d.id)); expect(f.workers.get(a.id)?.closes).toBe(0); expect(f.workers.get(c.id)?.closes).toBe(0)
})

test('unconfirmed runtime exit retains unknown occupancy and does not refill a fourth slot', async () => {
  const f = fixture({ closeFailure: true }); const [a,,,d] = Array.from({ length: 4 }, () => f.enqueue()); await f.pump(); await until(() => f.workers.size === 3)
  await f.finish(a); await until(() => f.store.runs().some(r => r.taskId === a.id && r.state === 'unknown'))
  await f.pump(); expect(f.workers.has(d.id)).toBe(false)
})

test('three unresolved runs after restart consume capacity and are never replayed automatically', async () => {
  const f = fixture({  }); const old = Array.from({length:3},()=>f.enqueue());
  for(const t of old) { f.store.updateTask(t.id,{state:'recovering'});f.store.saveRun({id:`unknown-${t.id}`,botId:'b',taskId:t.id,state:'unknown',createdAt:1,updatedAt:1}) }
  const pending=f.enqueue(); await f.pump(); expect(f.workers.has(pending.id)).toBe(false);expect(f.workers.size).toBe(0)
})

test('each task owns its session, so tasks in one Case run in parallel', async () => {
  // 会话属于工单,不属于卷宗:同一卷宗的多个工单各开各的会话,因此不再互相排斥。
  const f = fixture({  }); const a = f.enqueue(), b = f.enqueue(a.caseId)
  await f.pump(); await until(() => f.workers.has(a.id) && f.workers.has(b.id))
  expect(f.workers.get(a.id)!.thread).not.toBe(f.workers.get(b.id)!.thread)
})

test('requeued old work joins behind already waiting eligible tasks', async () => {
  const frozen = spyOn(Date, 'now').mockReturnValue(Date.now()); cleanups.push(async()=>{frozen.mockRestore()});
  const f = fixture({  }); const old = f.enqueue(); await f.pump(); await until(()=>f.workers.has(old.id)); await f.finish(old); await until(()=>f.store.runs().every(r=>r.state==='exited'))
  const [a,b,c,d]=Array.from({length:4},()=>f.enqueue()); await f.pump(); await until(()=>f.workers.has(c.id));
  f.store.updateTask(old.id,{state:'queued'}); await f.pump(); await f.finish(a); await until(()=>f.workers.has(d.id))
  expect(f.store.task(old.id)?.state).toBe('queued'); expect(f.workers.get(b.id)?.closes).toBe(0)
})

test('a failed runtime turn releases its slot after cleanup and starts the next task', async () => {
  const f=fixture({}); const [a,,,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
  f.workers.get(a.id)!.done({id:'failed',status:'failed',error:{message:'model unavailable'}})
  await until(()=>f.workers.has(d.id));expect(f.store.task(a.id)?.state).toBe('failed');expect(f.store.runs().find(r=>r.taskId===a.id)?.state).toBe('exited')
})

test('blocking question releases its slot on turn exit, retains Session and does not create an extra slot', async () => {
  const f=fixture({}); const [a,,,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
  const w=f.workers.get(a.id)!;await w.call({threadId:w.thread,turnId:'',callId:'ask',tool:'work_ask_user',arguments:{text:'Which result?',blocks:true}})
  expect(f.workers.has(d.id)).toBe(false);w.done({id:'done',status:'completed'});await until(()=>f.workers.has(d.id))
  expect(f.store.task(a.id)?.state).toBe('waiting_user');expect(f.store.runs('b').find(r=>r.taskId===a.id)?.threadId).toBe(w.thread)
})

test('stop waits for actual close before allowing replacement',async()=>{
 const f=fixture({});const [a,,,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
 const w=f.workers.get(a.id)!;w.closeGate=gate();const stopping=f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:a.revision,requestId:'gated-stop'})
 await until(()=>w.closes>0);await f.pump();expect(f.workers.has(d.id)).toBe(false);expect(f.store.task(a.id)?.state).toBe('stopping')
 w.closeGate.release();await stopping;await until(()=>f.workers.has(d.id));expect(f.store.task(a.id)?.state).toBe('stopped')
})


test('concurrent task cannot open the same remote grant and delete its peers terminal', async () => {
 const f=fixture({});const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const pool=(f.service as any).remoteShell
 const opened=spyOn(pool,'open').mockResolvedValue({run:async()=>({state:'done',exitCode:0,output:'ok',totalChars:2})})
 const invoke=(t:RuntimeTask)=>{const w=f.workers.get(t.id)!;return w.call({threadId:w.thread,turnId:'',callId:'remote',tool:'remote_run',arguments:{computerId:'remote',command:'pwd'}})}
 await invoke(a);await expect(invoke(b)).rejects.toThrow(/其他任务|占用/);expect(opened).toHaveBeenCalledTimes(1)
 const w=f.workers.get(a.id)!;await w.call({threadId:w.thread,turnId:'',callId:'close-remote',tool:'remote_close',arguments:{computerId:'remote'}})
 await invoke(b);expect(opened).toHaveBeenCalledTimes(2)
})


test('unknown occupancy uses the whole ledger, not a 30-row UI page',async()=>{
 const f=fixture({});const [a,b,c,d]=Array.from({length:4},()=>f.enqueue())
 for (const t of [a,b,c]) f.store.updateTask(t.id,{state:'recovering'})
 for(const [i,t] of [b,c,...Array.from({length:31},()=>a)].entries())f.store.saveOperation({id:`old-${i}`,botId:'b',taskId:t.id,runId:'old',callId:`old-${i}`,tool:'edit_file',arguments:{},operation:'edit',policyRevision:1,state:'unknown',createdAt:i})
 await f.pump();expect(f.workers.has(d.id)).toBe(false)
})


test('answering a waiting old task joins the queue tail even in the same millisecond', async()=>{
 const frozen=spyOn(Date,'now').mockReturnValue(Date.now());cleanups.push(async()=>{frozen.mockRestore()})
 const f=fixture({});const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id));await f.finish(a);await until(()=>f.store.runs().every(r=>r.state==='exited'))
 f.store.updateTask(a.id,{state:'waiting_user'});const [b,c,d,e]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.has(d.id))
 const i=f.store.receive({botId:'b',groupId:'g',senderId:'owner',memberId:'owner-member',seq:199,text:'answer',createdAt:Date.now()})
 f.store.acceptInput({inputId:i.id,taskId:a.id,expectedRevision:a.revision,kind:'answer',replies:[]});await f.finish(b);await until(()=>f.workers.has(e.id));expect(f.store.task(a.id)?.state).toBe('queued');expect(f.workers.get(c.id)?.closes).toBe(0)
})

test('a rejected close returns recovering instead of waiting forever for an uncompleted turn',async()=>{
 const f=fixture({closeFailure:true,closeFailureBeforeDone:true});const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id))
 const stop=f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:a.revision,requestId:'failed-close'})
 const result=await Promise.race([stop.then(()=>true),Bun.sleep(100).then(()=>false)]);expect(result).toBe(true);expect(f.store.task(a.id)?.state).toBe('recovering')
})

test('persisted unknown remote grant cannot be reopened after in-memory ownership is lost',async()=>{
 const f=fixture({});const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id));const old=f.enqueue();f.store.updateTask(old.id,{state:'recovering'})
 f.store.saveRun({id:'old-run',botId:'b',taskId:old.id,state:'unknown',createdAt:1,updatedAt:1,remoteClaims:[{key:JSON.stringify(['ws://test','peer','remote']),computerId:'remote'}]} as any)
 const opened=spyOn((f.service as any).remoteShell,'open').mockResolvedValue({run:async()=>({state:'done'})});const w=f.workers.get(a.id)!
 await expect(w.call({threadId:w.thread,turnId:'',callId:'remote-after-restart',tool:'remote_run',arguments:{computerId:'remote',command:'pwd'}})).rejects.toThrow(/占用|未知/);expect(opened).not.toHaveBeenCalled()
})

test('closing an absent local channel cannot clear an unknown remote claim',async()=>{
 const f=fixture();const a=f.enqueue();f.store.updateTask(a.id,{state:'recovering'})
 f.store.saveRun({id:'lost',botId:'b',taskId:a.id,state:'unknown',createdAt:1,updatedAt:1,remoteClaims:[{key:'grant-key',computerId:'remote'}]} as any)
 await expect((f.service as any).closeRemoteRun('lost')).rejects.toThrow(/未知|核对/)
 expect(f.store.run('lost')?.remoteClaims).toHaveLength(1)
})


for(const child of [false,true])test(`cross-Bot ${child?'parent-child':'same'} directory no longer blocks concurrent work`,async()=>{
 // 目录不参与互斥:多 Worker 同改一个目录交给 agent 自己发现冲突,锁目录会把无辜工单一起冻住。
 const f=fixture();const enqueueOther=f.addBot('other',child);const a=f.enqueue(),b=enqueueOther();await f.pump();await until(()=>f.workers.has(a.id));await(f.service as any).pump('other')
 await until(()=>f.workers.has(b.id))
 expect(f.store.task(b.id)?.state).toBe('running');expect(f.store.task(b.id)?.error).toBeUndefined()
})

test('dynamic edits are registered only when discovered; simultaneous overlapping claims have one winner',async()=>{
 const f=fixture();const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const call=(task:RuntimeTask,args:Record<string,unknown>)=>{const w=f.workers.get(task.id)!;return w.call({threadId:w.thread,turnId:'',callId:JSON.stringify(args),tool:'work_changes',arguments:args}) as Promise<any>}
 expect(f.payloads.get(b.id).collaboration.peers.some((p:any)=>p.taskId===a.id)).toBe(true)
 const [one,two]=await Promise.all([call(a,{action:'claim',paths:['src/a.ts']}),call(b,{action:'claim',paths:['src/a.ts']})]);expect(one.granted).toBe(true);expect(two.granted).toBe(false)
 expect((await call(b,{action:'claim',paths:['src/b.ts']})).granted).toBe(true)
 expect((await call(b,{action:'claim',paths:['src/a.ts']})).granted).toBe(false)
 await call(a,{action:'release',paths:['src/a.ts']});expect((await call(b,{action:'claim',paths:['src/a.ts']})).granted).toBe(true)
 expect(f.deliveries.some(d=>d.taskId===a.id&&JSON.parse(d.text).collaboration)).toBe(true)
})

test('project-wide changes coordinate with every file claim and exit releases claims',async()=>{
 const f=fixture();const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const call=(t:RuntimeTask,args:Record<string,unknown>)=>{const w=f.workers.get(t.id)!;return w.call({threadId:w.thread,turnId:'',callId:'change',tool:'work_changes',arguments:args}) as Promise<any>}
 await call(a,{action:'claim',paths:['src/a.ts']});expect((await call(b,{action:'claim',projectWide:true})).granted).toBe(false)
 await f.finish(a);await until(()=>f.store.runs().find(r=>r.taskId===a.id)?.state==='exited');expect((await call(b,{action:'claim',projectWide:true})).granted).toBe(true)
 await expect(call(b,{action:'claim',paths:['../escape.ts']})).rejects.toThrow(/目录|路径/)
})


test('owner can reconcile a sealed failed client while peers run; late old turn cannot damage resumed task',async()=>{
 const f=fixture({closeFailure:true,closeFailureBeforeDone:true});const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const old=f.workers.get(a.id)!;await f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:a.revision,requestId:'seal-client'});expect(f.store.task(a.id)?.state).toBe('recovering')
 f.setCloseFailure(false);await f.service.control('b','owner',{action:'reconcile',taskId:a.id,expectedRevision:a.revision,requestId:'owner-confirm-exit',confirmedStopped:true,text:'Confirmed process exited and files reviewed'})
 await until(()=>f.store.runs().filter(r=>r.taskId===a.id).length===2);const latest=f.store.task(a.id)!.latestRunId;old.done({id:'late',status:'completed'});await Bun.sleep(10)
 expect(f.store.task(a.id)).toMatchObject({state:'running',latestRunId:latest});expect(f.workers.get(b.id)?.closes).toBe(0)
})


test('SQLite restart preserves queue, marks interrupted runs unknown, and only resumes after owner reconciliation',async()=>{
 const f=fixture({interrupted:3});expect(f.store.runs().map(r=>r.state)).toEqual(['unknown','unknown','unknown'])
 const pending=f.store.tasks().find(t=>t.state==='queued')!;await f.pump();expect(f.workers.size).toBe(0)
 for(const task of f.store.tasks().filter(t=>t.state==='recovering'))await f.service.control('b','owner',{action:'reconcile',taskId:task.id,expectedRevision:task.revision,requestId:`confirm-${task.id}`,confirmedStopped:true,text:'Processes exited and files checked'})
 await until(()=>f.workers.size===3);expect([...f.workers.keys()][0]).toBe(pending.id);expect(f.store.tasks().filter(t=>t.state==='queued')).toHaveLength(1)
})


test('path aliases collide, and new files through an escaping symlink cannot be registered',async()=>{
 const f=fixture();const root=f.bot.directory;f.bot.directory=join(root,'project');mkdirSync(f.bot.directory);mkdirSync(join(f.bot.directory,'src'));writeFileSync(join(f.bot.directory,'src','a.ts'),'before');symlinkSync('src',join(f.bot.directory,'alias'));symlinkSync('..',join(f.bot.directory,'outside'))
 const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const call=(t:RuntimeTask,paths:string[])=>{const w=f.workers.get(t.id)!;return w.call({threadId:w.thread,turnId:'',callId:paths.join(),tool:'work_changes',arguments:{action:'claim',paths}}) as Promise<any>}
 expect((await call(a,['src/a.ts'])).granted).toBe(true);expect((await call(b,['alias/a.ts'])).granted).toBe(false)
 await expect(call(b,['outside/new-file.ts'])).rejects.toThrow(/超出|目录/)
})

test('one task cannot release a peer claim, and failed expansion grants no partial files',async()=>{
 const f=fixture();const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const call=(t:RuntimeTask,args:Record<string,unknown>)=>{const w=f.workers.get(t.id)!;return w.call({threadId:w.thread,turnId:'',callId:JSON.stringify(args),tool:'work_changes',arguments:args}) as Promise<any>}
 await call(a,{action:'claim',paths:['shared.ts']});await call(b,{action:'release',paths:['shared.ts']})
 expect((await call(b,{action:'claim',paths:['free.ts','shared.ts']})).granted).toBe(false)
 expect((await call(b,{action:'inspect'})).held).toEqual([])
 expect((await call(a,{action:'claim',paths:['free.ts']})).granted).toBe(true)
})

test('unknown cleanup preserves registered edits until owner confirms exit',async()=>{
 const f=fixture({closeFailure:true});const [a,b]=[f.enqueue(),f.enqueue()];await f.pump();await until(()=>f.workers.size===2)
 const call=(t:RuntimeTask)=>{const w=f.workers.get(t.id)!;return w.call({threadId:w.thread,turnId:'',callId:'claim-unknown',tool:'work_changes',arguments:{action:'claim',paths:['shared.ts']}}) as Promise<any>}
 await call(a);await f.finish(a);await until(()=>f.store.runs().some(r=>r.taskId===a.id&&r.state==='unknown'));expect((await call(b)).granted).toBe(false)
})

test('each unresolved execution counts even if legacy records share one task',async()=>{
 const f=fixture();const a=f.enqueue();f.store.updateTask(a.id,{state:'recovering'})
 for(let n=0;n<3;n++)f.store.saveRun({id:`legacy-${n}`,botId:'b',taskId:a.id,state:'unknown',createdAt:n,updatedAt:n})
 expect((f.service as any).occupied('b')).toBe(3)
})


test('Router scheduling snapshot counts actual slots, not running task states or stored Sessions',async()=>{
 const f=fixture();const history=f.enqueue();f.store.updateTask(history.id,{state:'completed'})
 const waiting=f.enqueue();f.store.updateTask(waiting.id,{state:'waiting_user'})
 const queued=f.enqueue();const facts=(f.service as any).workerScheduling('b')
 expect(facts).toMatchObject({limit:3,occupied:0,available:3,queuedCount:1,queuedTaskIds:[queued.id],queuedOverflow:0})
 await f.pump();await until(()=>f.workers.has(queued.id));expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:1,available:2,queuedCount:0})
})

test('Router snapshot retains a completed task slot until close and refreshes after replacement',async()=>{
 const f=fixture();const [a,b,c,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
 const close=gate();f.workers.get(a.id)!.closeGate=close;await f.finish(a);await until(()=>f.workers.get(a.id)!.closes>0)
 expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:3,available:0,queuedCount:1,queuedTaskIds:[d.id]})
 close.release();await until(()=>f.workers.has(d.id));expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:3,available:0,queuedCount:0})
 expect(f.workers.get(b.id)?.closes).toBe(0);expect(f.workers.get(c.id)?.closes).toBe(0)
})

test('Router snapshot includes unresolved executions and bounds the queue list without undercounting',async()=>{
 const f=fixture();const old=f.enqueue();f.store.updateTask(old.id,{state:'recovering'})
 for(let n=0;n<4;n++)f.store.saveRun({id:`old-slot-${n}`,botId:'b',taskId:old.id,state:'unknown',createdAt:n,updatedAt:n})
 const queue=Array.from({length:20},()=>f.enqueue());const facts=(f.service as any).workerScheduling('b')
 expect(facts).toMatchObject({limit:3,occupied:4,available:0,queuedCount:20,queuedTaskIds:queue.slice(0,12).map(t=>t.id),queuedOverflow:8})
})

test('Router receives real full-capacity facts and can still accept independent work into the durable queue',async()=>{
 const f=fixture({routerDecision:{action:'start',delivery:'chat',replies:[],feasibility:'can',newCase:{title:'Independent',object:'Independent',goal:'another matter'},goal:'another matter',acceptance:['verify'],allowedOps:['read'],exclusions:[]}})
 Array.from({length:3},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
 f.service.receive('b',{groupId:'g',seq:9001,senderId:'owner',memberId:'owner-member',text:'Handle a separate matter',createdAt:Date.now()})
 await until(()=>f.store.tasks().length===4)
 expect(f.routerPayloads.find(p=>p.currentMessages?.length)?.workerScheduling).toMatchObject({limit:3,occupied:3,available:0,queuedCount:0})
 expect(f.store.tasks().at(-1)?.state).toBe('queued');expect(f.workers.size).toBe(3)
})

test('two tasks in one Case occupy two slots at once',async()=>{
 const f=fixture();const a=f.enqueue(),b=f.enqueue(a.caseId);await f.pump();await until(()=>f.workers.has(a.id)&&f.workers.has(b.id))
 expect((f.service as any).workerScheduling('b')).toMatchObject({limit:3,occupied:2,available:1,queuedCount:0})
})

test('full-capacity Router appends to an already queued task instead of creating duplicate work',async()=>{
 const decision:Record<string,unknown>={action:'reply',replies:[]};const f=fixture({routerDecision:decision})
 const [a,,,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
 Object.assign(decision,{action:'append',taskId:d.id})
 f.service.receive('b',{groupId:'g',seq:9002,senderId:'owner',memberId:'owner-member',text:'Add this condition to the queued fourth task',createdAt:Date.now()})
 await until(()=>f.store.inputs(d.id).length===1);expect(f.store.tasks()).toHaveLength(4);expect(f.workers.size).toBe(3)
 expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:3,queuedCount:1})
 await f.finish(a);await until(()=>f.workers.has(d.id));expect(f.payloads.get(d.id).pendingInputs[0].text).toContain('queued fourth task')
})

test('DM and two group conversations overlap in the same three slots and refill automatically',async()=>{
 const f=fixture()
 const observed=new Map<string,RuntimeInbox>()
 f.service.configureGroupChat({verifyGroupObservation:(botId,input)=>{
  const source=input.sourceMessageRef&&observed.get(input.sourceMessageRef)
  return !!source&&botId===source.botId&&input.botId===source.botId&&input.id===source.id&&input.groupId===source.groupId&&input.memberId===source.memberId&&input.senderId===source.senderId&&input.author===source.author&&input.conversationEpoch===source.conversationEpoch&&input.createdAt===source.createdAt&&input.text===source.text
 },publishActivity:async()=>{}})
 for(const id of ['group-one','group-two'])f.service.registerConversation('b',{id,botId:'b',ownerPhoneId:'owner',kind:'group',name:id,epoch:1,revision:1,active:true,fromSeq:0,roles:[],recipientIds:['owner-member']})
 const tasks=['g','group-one','group-two','g'].map((id,i)=>{
  const source=f.store.receive({botId:'b',groupId:id,seq:i+1,senderId:'owner',memberId:'owner-member',author:'human',text:'work',createdAt:Date.now(),conversationEpoch:1,sourceMessageRef:`slots:${id}:${i+1}`})
  observed.set(source.sourceMessageRef!,structuredClone(source))
  f.store.conversations.source({id:source.id,botId:'b',version:1,valid:true,audiences:['owner',...(id==='g'?[]:[`${id}@1`])],dependencies:[],...(id==='g'?{}:{conversationId:id,epoch:1})})
  return f.store.acceptWork({inputId:source.id,newCase:{title:`case-${i}`,object:'test',goal:'test'},goal:'test',replies:[],acceptance:[],mandate:{mode:'execute',ownerPhoneId:'owner',directory:f.bot.directory,policyRevision:1,allowedOps:['read'],exclusions:[],executionMode:'full-access'}})
 })
 await f.pump()
 expect(tasks.slice(0,3).map(task=>f.store.task(task.id)?.state)).toEqual(['running','running','running'])
 expect(f.store.task(tasks[3]!.id)?.state).toBe('queued')
 await until(()=>f.workers.size===3)
 expect(new Set(f.store.runs('b').filter(run=>run.state!=='exited').map(run=>run.conversationId))).toEqual(new Set(['g','group-one','group-two']))
 expect(f.store.task(tasks[3]!.id)?.state).toBe('queued')
 await f.finish(tasks[0]!);await until(()=>f.workers.has(tasks[3]!.id))
 expect(f.store.runs('b').filter(run=>run.state!=='exited')).toHaveLength(3)
})

for(const missing of ['verifier','source-ref'] as const)test(`group work without ${missing} is rejected before reserving a Worker slot`,async()=>{
 const f=fixture();let verificationCalls=0
 f.service.registerConversation('b',{id:'group-one',botId:'b',ownerPhoneId:'owner',kind:'group',name:'group-one',epoch:1,revision:1,active:true,fromSeq:0,roles:[],recipientIds:['owner-member']})
 if(missing!=='verifier')f.service.configureGroupChat({verifyGroupObservation:(botId,input)=>{
  verificationCalls++
  return botId==='b'&&input.botId==='b'&&input.groupId==='group-one'&&input.memberId==='owner-member'&&input.senderId==='owner'&&input.author==='human'&&input.conversationEpoch===1&&input.sourceMessageRef==='slots:group-one:1'
 },publishActivity:async()=>{}})
 const source=f.store.receive({botId:'b',groupId:'group-one',seq:1,senderId:'owner',memberId:'owner-member',author:'human',text:'work',createdAt:Date.now(),conversationEpoch:1,...(missing==='source-ref'?{}:{sourceMessageRef:'slots:group-one:1'})})
 f.store.conversations.source({id:source.id,botId:'b',version:1,valid:true,audiences:['owner','group-one@1'],dependencies:[],conversationId:'group-one',epoch:1})
 const task=f.store.acceptWork({inputId:source.id,newCase:{title:'unverified',object:'test',goal:'test'},goal:'test',replies:[],acceptance:[],mandate:{mode:'execute',ownerPhoneId:'owner',directory:f.bot.directory,policyRevision:1,allowedOps:['read'],exclusions:[],executionMode:'full-access'}})
 await f.pump()
 expect(f.store.task(task.id)).toMatchObject({state:'stopped',error:'会话来源或成员版本已改变，未启动旧任务'})
 expect(f.workers.size).toBe(0);expect(f.store.runs('b')).toHaveLength(0)
 expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:0,available:3})
 expect(verificationCalls).toBe(0)
})

test('another Bot\'s unconfirmed execution in a subdirectory no longer freezes this Bot',async()=>{
 // 线上原症状:另一个数字人在子目录留下未确认执行,本 Bot 在父目录的工单永远排队中。
 // 目录锁已删除 —— 未确认执行只影响它自己的工单,不再跨目录连坐。
 const f=fixture();const enqueueOther=f.addBot('other',true);const stuck=enqueueOther()
 f.store.updateTask(stuck.id,{state:'recovering',latestRunId:'stuck-run'})
 f.store.saveRun({id:'stuck-run',botId:'other',taskId:stuck.id,state:'unknown',createdAt:1,updatedAt:1})
 const queued=f.enqueue();await f.pump()
 await until(()=>f.workers.has(queued.id))
 expect(f.store.task(queued.id)?.state).toBe('running');expect(f.store.task(queued.id)?.error).toBeUndefined()
 expect(f.store.task(stuck.id)?.state).toBe('recovering')
 expect((f.service as any).workerScheduling('b')).toMatchObject({occupied:1,available:2,queuedCount:0})
})

test('resuming another task\'s session by name is rejected while that task is still running',async()=>{
 const decision:Record<string,unknown>={action:'reply',replies:[]}
 const f=fixture({routerDecision:decision});const running=f.enqueue();await f.pump();await until(()=>f.workers.has(running.id))
 Object.assign(decision,{action:'start',delivery:'chat',replies:[],feasibility:'can',goal:'续接会话',acceptance:[],allowedOps:['read'],exclusions:[],newCase:{title:'续接',object:'续接',goal:'续接'},resumeSessionFrom:running.id})
 f.service.receive('b',{groupId:'g',seq:9101,senderId:'owner',memberId:'owner-member',text:'接着刚才那个会话继续',createdAt:Date.now()})
 await until(()=>f.routerPayloads.some(p=>p.currentMessages?.length));await Bun.sleep(60)
 // 撞车当场报错,不排成一条谁也看不懂的队。
 expect(f.store.tasks().some(t=>t.resumeSessionFrom)).toBe(false)
 expect(f.workers.size).toBe(1)
})

test('a failure while stopping a Bot never leaves it permanently silent',async()=>{
 // 线上真实故障:stopBot 里取消巡检/事件在 try 之前抛错,quiescing 计数永不释放,
 // 该 Bot 的 replyCurrent 从此恒为 false —— 回复全部静默丢弃,日志和工单状态都正常。
 const f=fixture()
 const jobs=f.store.automations.jobs('b')
 const saveSpy=spyOn(f.store.automations,'jobs').mockImplementation((botId?:string,status?:string)=>{
   if(status===undefined&&botId==='b') throw new Error('事件存储读取失败')
   return jobs.filter(j=>!botId||j.botId===botId)
 })
 await f.service.stopBot('b').catch(()=>undefined)
 saveSpy.mockRestore()
 expect((f.service as any).quiescing.has('b')).toBe(false)
 const decision:Record<string,unknown>={action:'reply',replyText:'还在吗'}
 const f2=fixture({routerDecision:decision})
 f2.service.receive('b',{groupId:'g',seq:9102,senderId:'owner',memberId:'owner-member',text:'在吗',createdAt:Date.now()})
 // 关键断言:数字人还能把话说出去,没有因为停止失败而永久失声。
 await until(()=>f2.store.replies('b').some(r=>r.author==='router'&&r.state==='sent'))
 expect(f2.store.replies('b').filter(r=>r.author==='router').every(r=>r.state==='sent')).toBe(true)
})

test('a blocking question frees the slot even when the Worker ignores the instruction to end its turn',async()=>{
 // 线上真实故障:work_ask_user 只回一句 instruction 让模型自己停。模型不停(例如卡在已断的
 // 远程通道上),轮次永不结束,槽位被占 5.5 小时,直到进程重启。
 const f=fixture({}); const [a,,,d]=Array.from({length:4},()=>f.enqueue());await f.pump();await until(()=>f.workers.size===3)
 const w=f.workers.get(a.id)!
 await w.call({threadId:w.thread,turnId:'',callId:'ask',tool:'work_ask_user',arguments:{text:'Which result?',blocks:true}})
 // 不调 w.done():模拟模型不理会"请立即结束本轮"。
 await until(()=>f.store.task(a.id)?.state==='waiting_user')
 await until(()=>f.workers.has(d.id))
 expect(f.workers.has(d.id)).toBe(true)
})

test('stop always returns and frees the slot even when the runtime client never finishes closing',async()=>{
 // 线上真实故障:Worker 卡在已断的远程通道上,30 分钟预算触发 stopTask,但它在
 // await workerJobs 处无限等待 —— 任务停在 stopping、槽位被占 5.5 小时直到进程重启,
 // 且 settings.error 没有留下任何痕迹(因为 stopTask 根本没返回)。
 const f=fixture({closeHangs:true}); const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id))
 expect((f.service as any).workerScheduling('b').occupied).toBe(1)
 const stopping=(f.service as any).stopTask('b',a.id,'活动时间预算已用尽')
 const settled=await Promise.race([stopping.then(()=>'settled'),Bun.sleep(1500).then(()=>'hung')])
 expect(settled).toBe('settled')
 // 槽位按设计仍被 unknown 执行占用(它可能真的还在跑),但现在是一个可见、可核对的状态,
 // 而不是无声地卡在 stopping 直到进程重启。
 expect(f.store.task(a.id)?.state).toBe('recovering')
 expect(f.store.task(a.id)?.error).toContain('已停止等待')
 expect(f.store.runs('b').find(r=>r.taskId===a.id)?.state).toBe('unknown')
})

test('stop with a stop-confirmation ends the task instead of re-queuing it',async()=>{
 // 核对有两种意图:"我核对过了,接着干" 和 "我核对过了,这活不用干了"。
 // 后者必须直接 stopped —— queued 会被 pump 立刻重新调度,而重跑可能真的去连生产环境。
 const f=fixture({closeFailure:true,closeFailureBeforeDone:true});const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id))
 await f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:a.revision,requestId:'stop-a'})
 expect(f.store.task(a.id)?.state).toBe('recovering')
 f.setCloseFailure(false)
 await f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:f.store.task(a.id)!.revision,requestId:'confirm-and-end',confirmedStopped:true,text:'工作已由上一轮交付,无需重跑'})
 expect(f.store.task(a.id)?.state).toBe('stopped')
 expect(f.store.task(a.id)?.question).toBeUndefined()
 expect(f.store.runs('b').find(r=>r.taskId===a.id)?.state).toBe('exited')
 // 关键:不得重新启动 Worker。
 await Bun.sleep(150)
 expect(f.workers.size).toBe(1)   // 只有 cleanup 前那一个,没有新增
})

test('stop without a stop-confirmation still refuses to release an unconfirmed execution',async()=>{
 // 不确认就放行,等于让"停止"绕过未确认执行的保护 —— 那个执行可能还在写文件。
 const f=fixture({closeFailure:true,closeFailureBeforeDone:true});const a=f.enqueue();await f.pump();await until(()=>f.workers.has(a.id))
 await f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:a.revision,requestId:'stop-a'})
 expect(f.store.task(a.id)?.state).toBe('recovering')
 f.setCloseFailure(false)
 await f.service.control('b','owner',{action:'stop',taskId:a.id,expectedRevision:f.store.task(a.id)!.revision,requestId:'stop-again'})
 expect(f.store.task(a.id)?.state).toBe('recovering')
 expect(f.store.task(a.id)?.error).toContain('核对')
 expect(f.store.runs('b').find(r=>r.taskId===a.id)?.state).toBe('unknown')
})

test('interactive budget slides on new owner input, warns before hard stop, and notifies chat on pause', async () => {
  const f = fixture({ workerRunBudgetMs: 90, workerBudgetGraceMs: 40 })
  const task = f.enqueue(); await f.pump(); await until(() => f.workers.has(task.id))
  // 55ms 时主人追问一次：预算窗口顺延，原 90ms 到点时不该被掐断。
  await Bun.sleep(55)
  const msg = f.store.receive({ botId: 'b', groupId: 'g', seq: 9991, senderId: 'owner', memberId: 'owner-member', text: '顺便测一下 scp', createdAt: Date.now() })
  const added = f.store.acceptInput({ inputId: msg.id, taskId: task.id, expectedRevision: task.revision, kind: 'ask_worker', replies: [] })
  await (f.service as any).deliver(added)
  await Bun.sleep(55)
  expect(f.store.task(task.id)?.state).toBe('running')
  expect(f.deliveries.some(d => d.text.includes('budget_expiring'))).toBe(false)
  // 无人继续交互后，先收到优雅收尾 steer，再自动暂停并往聊天窗发一条清晰播报。
  await until(() => f.deliveries.some(d => d.text.includes('budget_expiring')))
  await until(() => f.store.task(task.id)?.state === 'stopped')
  await until(() => f.sent.some(r => r.text.includes('活动预算') && r.text.includes('继续')))
  expect(f.sent.filter(r => r.text.includes('活动预算'))).toHaveLength(1)
})

test('entering recovering emits a single chat notice instead of silently stalling', async () => {
  const f = fixture({ closeHangs: true })
  const task = f.enqueue(); await f.pump(); await until(() => f.workers.has(task.id))
  await (f.service as any).stopTask('b', task.id, '活动时间预算已用尽')
  expect(f.store.task(task.id)?.state).toBe('recovering')
  await until(() => f.sent.some(r => r.text.includes('需要核对')))
  expect(f.sent.filter(r => r.text.includes('需要核对'))).toHaveLength(1)
})
