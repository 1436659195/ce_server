import { routerCall } from './helpers/router-decision'
import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService, type RuntimeClient, type RuntimeClientOptions } from '../src/cli/bot-runtime/service'
import { silentMemoryClient } from './helpers/model-client'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot, RuntimeInbox } from '../src/cli/bot-runtime/types'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await Bun.sleep(5)
  expect(predicate()).toBe(true)
}
function fixture(createClient?: (role: 'router' | 'worker' | 'memory', options: RuntimeClientOptions) => RuntimeClient, tickMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'ce-runtime-settings-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const probe = gate()
  const bot: RuntimeBot = {
    botId: 'bot', name: '助理', groupId: 'dm', ownerPhoneId: 'owner', sourceCwd: dir, directory: dir,
    platform: 'codex', commandSandbox: true, policyRevision: 1,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'ask', execute: 'ask', commanders: 'owner', allowedPhoneIds: [] },
  }
  let probeError: Error | undefined
  const service = new BotRuntimeService({ tickMs, routerQuietMs: 0,
    store, rootDir: dir, getBot: () => ({ ...bot }), sendReply: async () => {},
    checkAccess: async () => ({ directory: dir, permissions: bot.permissions, revision: bot.policyRevision }),
    openTools: () => { throw new Error('settings test does not execute project tools') },
    createClient: (role, options) => role === 'memory' ? silentMemoryClient() : (createClient ?? (() => ({
      initialize: async () => { await probe.promise; if (probeError) throw probeError },
      startThread: async () => { throw new Error('unexpected thread') }, resumeThread: async id => id,
      startTurn: async () => { throw new Error('unexpected turn') },
      steer: async () => '', interrupt: async () => {}, close: async () => {},
    })))(role, options),
  })
  cleanups.push(async () => { probe.release(); await service.close(); await Promise.resolve(); store.close(); rmSync(dir, { recursive: true, force: true }) })
  return { service, store, bot, probe, failProbe: () => { probeError = new Error('probe unavailable') } }
}

test('独立引擎配置只接受主人修改，探测失败不改变运行配置', async () => {
  const created: Array<[string, string | undefined, string | undefined]> = []
  let reject = false
  const f = fixture((role, options) => {
    created.push([role, options.platform, options.model])
    return {
      async initialize() { if (reject) throw new Error('engine unavailable') },
      async startThread() { throw new Error('unexpected thread') }, async resumeThread(id) { return id },
      async startTurn() { throw new Error('unexpected turn') }, async steer() { return '' },
      async interrupt() {}, async close() {},
    }
  })
  await expect(f.service.configure('bot','stranger',0,{ soul: '替换' })).rejects.toThrow()
  await expect(f.service.configure('bot','owner',0,{ workerEngine: 'other' } as any)).rejects.toThrow()
  await expect(f.service.configure('bot','owner',0,{ soul: 'a'.repeat(8001) })).rejects.toThrow()
  const first = await f.service.configure('bot', 'owner', 0, {
    mode: 'router-worker', routerEngine: 'claude', workerEngine: 'codex', model: 'router-model',
    workerModel: 'worker-model', soul: '据实判断', profile: '会计',
  })
  expect(first.settings).toMatchObject({ soul: '据实判断', profile: '会计', revision: 1 })
  expect(created).toEqual([['router','claude','router-model'],['worker','codex','worker-model']])
  reject = true
  await expect(f.service.configure('bot','owner',1,{ routerEngine: 'codex' })).rejects.toThrow('engine unavailable')
  expect(f.store.settings('bot')).toEqual(first.settings)
  reject = false
  const next = await f.service.configure('bot','owner',1,{ routerEngine: 'codex', workerEngine:'prefer-claude' })
  expect(next.settings).toMatchObject({ model:'', workerModel:'', soul:'据实判断', profile:'会计' })
})

const profiles: import('../src/cli/bot-runtime/types').WorkerProfile[] = [
  { id:'deep',engine:'claude',model:'opus',effort:'max',primary:false,description:'架构设计' },
  { id:'normal',engine:'claude',model:'sonnet',effort:'high',primary:true,description:'日常开发' },
  { id:'quick',engine:'claude',model:'sonnet',effort:'low',primary:false,description:'查阅目录' },
]

test('配置必须明确主力和分工，禁止重复组合及无效思考档位', async () => {
  const f=fixture()
  const save=(workerProfiles:typeof profiles)=>f.service.configure('bot','owner',0,{workerProfiles})
  const [a,b,c]=profiles
  await expect(save([a,c])).rejects.toThrow('主力')
  await expect(save([b,{...a,primary:true}])).rejects.toThrow('主力')
  await expect(save([b,{...a,description:'  '}])).rejects.toThrow('场景')
  await expect(save([b,{...a,id:b.id}])).rejects.toThrow('重复')
  await expect(save([b,{...b,id:a.id,primary:false}])).rejects.toThrow('重复')
  await expect(save([b,{...a,effort:'ultra'}])).rejects.toThrow('强度')
  await expect(f.service.configure('bot','owner',0,{routerEngine:'claude',routerEffort:'persistent'})).rejects.toThrow('强度')
  expect(f.store.settings('bot').revision).toBe(0)
  const saved=await save([{...b,description:''}])
  expect(saved.settings.workerProfiles?.[0].model).toBe('sonnet')
  const {selectProfile}=await import('../src/cli/bot-runtime/engines')
  expect(()=>selectProfile(saved.settings,{workerProfileId:'ghost'})).toThrow('配置')
})

test('Router 按场景选择同底座不同模型或思考档位，未指定则使用主力',async()=>{
  const starts:string[]=[]
  const contexts:unknown[]=[]
  const ended:Array<()=>void>=[]
  const f=fixture((role,options)=>({
    async initialize(){}, async startThread(){return crypto.randomUUID()}, async resumeThread(id){return id},
    async steer(){return ''},async close(){},async interrupt(){for(const end of ended)end()},
    async startTurn(threadId,text){
      const turnId=crypto.randomUUID()
      const ctx=JSON.parse(text)
      if(role==='worker'){
        starts.push([options.platform,options.model,options.effort].join(':'))
        const done=new Promise<CodexTurn>(resolve=>ended.push(()=>resolve({id:turnId,status:'completed'})))
        return {threadId,turnId,done}
      }
      contexts.push([ctx.engines,options.platform,options.model,options.effort])
      const done=Promise.resolve().then(async()=>{
        const goal=ctx.currentMessage.text
        const args=routerCall({action:'start',delivery:'chat',replyText:'收到',goal,newCase:{title:goal,object:goal,goal},
          allowedOps:['read'],acceptance:['给出结论'],exclusions:[]})
        const selected=profiles.find(p=>p.description===goal)
        if(selected)Object.assign(args.decision as object,{workerProfileId:selected.id})
        await options.onToolCall({threadId,turnId,callId:turnId,tool:'router_decide',arguments:args})
        return {id:turnId,status:'completed'}
      })
      return {threadId,turnId,done}
    },
  }),20)
  await f.service.configure('bot','owner',0,{mode:'router-worker',routerEngine:'codex',model:'router',routerEffort:'minimal',workerProfiles:profiles})
  for(const [i,text] of ['架构设计','查阅目录','杂务'].entries()){
    f.service.receive('bot',{groupId:'dm',seq:i+1,senderId:'owner',memberId:'owner',text,createdAt:Date.now()})
    await waitFor(()=>starts.length===i+1)
  }
  expect(contexts[0]).toEqual([{router:'codex',profiles},'codex','router','minimal'])
  expect(starts).toEqual(['claude:opus:max','claude:sonnet:low','claude:sonnet:high'])
  expect(f.store.tasks('bot').map(t=>t.workerProfileId).sort()).toEqual(['deep','normal','quick'])
  expect(f.store.runs('bot').map(r=>r.effort).sort()).toEqual(['high','low','max'])
  for(const end of ended)end()
})

test('Worker 按任务并行选择引擎，偏好只在启动失败时回退', async () => {
  const starts: string[] = []
  const stops: Array<() => void> = []
  const f = fixture((role, options) => {
    const threadId = crypto.randomUUID()
    return {
      async initialize() { if (options.platform === 'claude' && starts.length >= 2) throw new Error('unavailable') },
      async startThread() { return threadId }, async resumeThread(id) { return id },
      async startTurn(_id, body) {
        if (role !== 'worker') throw new Error('unexpected router')
        starts.push([JSON.parse(body).task.goal,options.platform,options.model].join(':'))
        const turnId = crypto.randomUUID()
        const done = new Promise<CodexTurn>(resolve => stops.push(() => resolve({ status: 'completed' } as CodexTurn)))
        return { threadId, turnId, done }
      },
      async steer() { return '' }, async interrupt() { for (const stop of stops) stop() }, async close() {},
    }
  }, 20)
  f.store.saveSettings({ ...f.store.settings('bot'),mode:'router-worker',revision:1,workerEngine:'prefer-claude',model:'codex-model',workerModel:'claude-model' })
  const start = (seq:number, workerEngine?:'claude'|'codex') => {
    const input = f.store.receive({ botId:'bot', groupId:'dm', seq, senderId:'owner', memberId:'owner-member', text:'任务'+seq, createdAt:seq })
    return f.store.acceptWork({ workerEngine, inputId:input.id, newCase:{title:input.text, object:input.text, goal:input.text},
      goal:input.text, acceptance:[], mandate:{ownerPhoneId:'owner',policyRevision:1,directory:f.bot.directory,allowedOps:['read'],exclusions:[],mode:'execute'},replyText:'收到' })
  }
  const a = start(1,'claude'), b = start(2,'codex')
  await waitFor(()=>starts.length===2)
  expect(starts.sort()).toEqual(['任务1:claude:claude-model','任务2:codex:codex-model'])
  expect(f.store.task(a.id)?.executionEngine).toBe('claude')
  expect(f.store.task(b.id)?.executionEngine).toBe('codex')
  const c = start(3)
  await waitFor(()=>starts.length===3)
  expect(starts[2]).toBe('任务3:codex:codex-model')
  expect(f.store.task(c.id)?.executionEngine).toBe('codex')
  for (const stop of stops) stop()
})

for (const installed of ['claude', 'codex'] as const) test('只有 ' + installed + ' 时自动推荐缺失引擎可回退，主人指定不回退', async () => {
  const missing = installed === 'claude' ? 'codex' : 'claude'
  const started: string[] = []
  const f = fixture((_role, options) => ({
    async initialize() {
      if (options.platform === missing) throw new Error('missing')
    },
    async startThread() {
      if (_role === 'worker') started.push([options.platform,options.model].join(':'))
      throw new Error('test stops before project access')
    },
    async resumeThread(id) { return id }, async startTurn() { throw new Error('unexpected') },
    async steer() { return '' }, async interrupt() {}, async close() {},
  }))
  const settings = { ...f.store.settings('bot'),mode:'router-worker' as const,revision:1,routerEngine:installed,workerEngine:'auto' as const,model:'local-model' }
  f.store.saveSettings(settings)
  const { workerChoices, workerModel } = await import('../src/cli/bot-runtime/engines')
  expect(workerChoices(f.bot, settings, missing)).toEqual([missing])
  expect(workerChoices(f.bot, { ...settings, workerEngine:installed }, missing)).toEqual([installed])
  expect(workerModel(f.bot, settings, missing)).toBeUndefined()
  const input = f.store.receive({ botId:'bot',groupId:'dm',seq:1,senderId:'owner',memberId:'owner',text:'read',createdAt:1 })
  const task = f.store.acceptWork({ suggestedWorkerEngine:missing, inputId:input.id,newCase:{title:'read',object:'x',goal:'read'},goal:'read',acceptance:[],
    mandate:{ownerPhoneId:'owner',policyRevision:1,directory:f.bot.directory,allowedOps:['read'],exclusions:[],mode:'execute'},replyText:'收到' })
  await f.service.configure('bot','owner',1,{soul:'独立判断'})
  await waitFor(()=>started.length>0)
  expect(started).toEqual([installed+':local-model'])
  expect(f.store.task(task.id)?.executionEngine).toBe(installed)
})

test('未启用的数字人保持 disabled，不能接收执行输入', () => {
  const f = fixture()
  expect(f.store.settings('bot')).toMatchObject({ mode: 'disabled', revision: 0 })
  expect(f.service.enabled('bot')).toBe(false)
  expect(() => f.service.receive('bot', { groupId: 'dm', seq: 1, senderId: 'owner', memberId: 'owner-member', text: '不能自动执行', createdAt: 1 })).toThrow(/未开启/)
  expect(f.store.messages('bot')).toHaveLength(0)
})

test('旧执行模式不再是有效配置，非法请求不能改变持久配置', async () => {
  const f = fixture()
  const before = f.store.settings('bot')
  await expect(f.service.configure('bot', 'owner', 0, { mode: 'legacy' } as any)).rejects.toThrow(/运行模式无效/)
  expect(f.store.settings('bot')).toEqual(before)
  expect(f.service.enabled('bot')).toBe(false)
})

test('注销持久停用 Runtime，重复注销不会产生新版本', async () => {
  const f = fixture()
  f.store.saveSettings({ ...f.store.settings('bot'), mode: 'router-worker', revision: 4 })
  await f.service.retireBot('bot')
  expect(f.store.settings('bot')).toMatchObject({ mode: 'disabled', revision: 5 })
  expect(f.service.enabled('bot')).toBe(false)
  await f.service.retireBot('bot')
  expect(f.store.settings('bot')).toMatchObject({ mode: 'disabled', revision: 5 })
})

test('同一 Bot 的探测在途时拒绝并发配置，后续重试使用新版本', async () => {
  const f = fixture()
  const enabling = f.service.configure('bot', 'owner', 0, { mode: 'router-worker' })
  await expect(f.service.configure('bot', 'owner', 0, { mode: 'disabled', profile: '新偏好' })).rejects.toThrow(/正在更新/)
  expect(f.store.settings('bot').revision).toBe(0)
  f.probe.release()
  expect((await enabling).settings).toMatchObject({ mode: 'router-worker', revision: 1 })
  const latest = await f.service.configure('bot', 'owner', 1, { mode: 'disabled', profile: '新偏好' })
  expect(latest.settings).toMatchObject({ mode: 'disabled', profile: '新偏好', revision: 2 })
})

test('异步探测后的提交不能覆盖已更新的持久配置', async () => {
  const f = fixture()
  const enabling = f.service.configure('bot', 'owner', 0, { mode: 'router-worker' })
  f.store.saveSettings({ ...f.store.settings('bot'), revision: 1, profile: '较新的持久配置' })
  f.probe.release()
  await expect(enabling).rejects.toThrow(/配置或权限已变化/)
  expect(f.store.settings('bot')).toMatchObject({ mode: 'disabled', revision: 1, profile: '较新的持久配置' })
})

test('宿主在异步探测期间解绑时，配置不能提交或开启执行', async () => {
  const f = fixture()
  let detached = false
  const enabling = f.service.configure('bot', 'owner', 0, { mode: 'router-worker' }, () => { if (detached) throw new Error('executor_detached') })
  detached = true
  f.probe.release()
  await expect(enabling).rejects.toThrow('executor_detached')
  expect(f.store.settings('bot')).toMatchObject({ mode: 'disabled', revision: 0 })
})

test('探测期间权限变化时不启用旧配置，失败后释放配置锁', async () => {
  const f = fixture()
  const enabling = f.service.configure('bot', 'owner', 0, { mode: 'router-worker' })
  f.bot.policyRevision++
  f.probe.release()
  await expect(enabling).rejects.toThrow(/配置或权限已变化/)
  expect(f.store.settings('bot').mode).toBe('disabled')
  expect((await f.service.configure('bot', 'owner', 0, { profile: '重新核对后的偏好' })).settings.revision).toBe(1)
})

test('探测失败不遗留配置锁，owner 可以继续编辑配置', async () => {
  const f = fixture()
  f.failProbe()
  const enabling = f.service.configure('bot', 'owner', 0, { mode: 'router-worker' })
  f.probe.release()
  await expect(enabling).rejects.toThrow('probe unavailable')
  expect((await f.service.configure('bot', 'owner', 0, { profile: '保持停用' })).settings).toMatchObject({ mode: 'disabled', revision: 1 })
})

test('切换期新消息显式失败，启用后只能由 owner 按原消息重试一次', async () => {
  const closing = gate()
  let workers = 0; let closeStarted = false
  const routedInputs: string[] = []
  const f = fixture((role, options) => {
    const workerNumber = role === 'worker' ? ++workers : 0
    let resolveTurn: ((turn: CodexTurn) => void) | undefined
    return {
      initialize: async () => {}, startThread: async () => `${role}-${workerNumber}`, resumeThread: async id => id,
      startTurn: async (threadId, text) => {
        if (role === 'router') {
          const context = JSON.parse(text)
          routedInputs.push(context.currentMessage.id)
          return { threadId, turnId: 'router-turn', done: Promise.resolve().then(async () => {
            await options.onToolCall({ threadId, turnId: 'router-turn', callId: 'decision', tool: 'router_decide', arguments: routerCall({
              action: 'start', delivery: 'chat', feasibility: 'can', policyRevision: 1, replyText: '可以，我先看看。',
              newCase: { title: context.currentMessage.text, object: '当前项目', goal: '调查功能' }, goal: '调查功能', allowedOps: ['read'],
            }) })
            return { id: 'router-turn', status: 'completed' }
          }) }
        }
        return { threadId, turnId: 'worker-turn', done: new Promise<CodexTurn>(resolve => { resolveTurn = resolve }) }
      },
      steer: async () => 'worker-turn', interrupt: async () => { resolveTurn?.({ id: 'worker-turn', status: 'interrupted' }) },
      close: async () => {
        resolveTurn?.({ id: 'worker-turn', status: 'interrupted' })
        if (workerNumber === 1) { closeStarted = true; await closing.promise }
      },
    }
  })
  f.store.saveSettings({ ...f.store.settings('bot'), mode: 'router-worker', revision: 1 })
  const send = (seq: number) => f.service.receive('bot', { groupId: 'dm', seq, senderId: 'owner', memberId: 'owner-member', text: `调查功能 ${seq}`, createdAt: Date.now() })
  send(1)
  await waitFor(() => f.store.runs().some(run => run.state === 'running'))
  const disabling = f.service.configure('bot', 'owner', 1, { mode: 'disabled' })
  let failed!: RuntimeInbox
  try {
    await waitFor(() => closeStarted)
    failed = send(2)
    expect(failed.state).toBe('failed')
    expect(f.service.view('bot', 'owner').failedInputs).toContainEqual({
      id: failed.id, text: '调查功能 2', error: failed.error, createdAt: failed.createdAt,
    })
    expect(failed.error).toMatch(/停止|切换/)
    await expect(f.service.control('bot', 'owner', { action: 'retry_input', inputId: failed.id, requestId: 'during-switch' })).rejects.toThrow(/等待切换/)
    await Bun.sleep(30)
  } finally { closing.release() }
  expect((await disabling).settings.mode).toBe('disabled')
  expect(workers).toBe(1)
  expect(f.store.runs().every(run => run.state === 'exited')).toBe(true)
  expect(f.store.tasks().some(task => task.state === 'running')).toBe(false)
  const retry = { action: 'retry_input' as const, inputId: failed.id, requestId: 'retry-original-input' }
  await expect(f.service.control('bot', 'owner', retry)).rejects.toThrow(/先启用/)
  await expect(f.service.control('bot', 'other', retry)).rejects.toThrow(/owner|创建者/)
  expect(f.store.inbox(failed.id)?.state).toBe('failed')

  await f.service.configure('bot', 'owner', 2, { mode: 'router-worker' })
  expect(workers).toBe(1)
  expect(f.service.view('bot', 'owner').failedInputs.map(input => input.id)).toContain(failed.id)
  await f.service.control('bot', 'owner', retry)
  await waitFor(() => workers === 2 && f.store.inbox(failed.id)?.state === 'routed')
  await f.service.control('bot', 'owner', retry)
  await expect(f.service.control('bot', 'owner', { ...retry, requestId: 'cannot-retry-routed' })).rejects.toThrow(/不重复派工/)
  expect(f.store.messages('bot')).toHaveLength(2)
  expect(f.store.tasks().filter(task => task.originInputId === failed.id)).toHaveLength(1)
  expect(routedInputs.filter(id => id === failed.id)).toHaveLength(1)
  expect(f.service.view('bot', 'owner').failedInputs).toEqual([])
  expect(workers).toBe(2)
})

test('失败消息视图限制条数和正文，但保留完整原文且不能跨 Bot 重试', async () => {
  const f = fixture()
  const ids: string[] = []
  for (let seq = 1; seq <= 12; seq++) {
    const input = f.store.receive({ botId: 'bot', groupId: 'dm', seq, senderId: 'owner', memberId: 'owner-member', text: `${seq}:${'原文'.repeat(800)}`, createdAt: seq })
    f.store.markInput(input.id, 'failed', undefined, '切换期间未派工')
    ids.push(input.id)
  }
  const foreign = f.store.receive({ botId: 'other-bot', groupId: 'other-dm', seq: 1, senderId: 'owner', memberId: 'owner-member', text: '另一个 Bot 的消息', createdAt: 20 })
  f.store.markInput(foreign.id, 'failed', undefined, '未派工')
  const visible = f.service.view('bot', 'owner').failedInputs
  expect(visible.map(input => input.id)).toEqual(ids.slice(-10))
  expect(visible.every(input => input.text.length <= 1000)).toBe(true)
  expect(f.store.inbox(ids[11])?.text).toBe(`12:${'原文'.repeat(800)}`)
  await expect(f.service.control('bot', 'owner', { action: 'retry_input', inputId: foreign.id, requestId: 'foreign-input' })).rejects.toThrow(/无权重试/)
  expect(f.store.inbox(foreign.id)?.state).toBe('failed')
})
