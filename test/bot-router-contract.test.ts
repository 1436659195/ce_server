import { expect, test } from 'bun:test'
import { z } from 'zod/v4'
import * as router from '../src/cli/bot-runtime/router'
import type { RouterBindings } from '../src/cli/bot-runtime/router'
import type { RuntimeBot, RuntimeInbox, RuntimeTask } from '../src/cli/bot-runtime/types'

const bot: RuntimeBot = { botId: 'b', name: '示例同事', groupId: 'dm', ownerPhoneId: 'owner', platform: 'claude', sourceCwd: '/example', directory: '/example', policyRevision: 3, commandSandbox: false,
  permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] } }
const call = (decision: Record<string, unknown>) => ({ decision, feasibility: 'can', replies: ['我看一下。'] })
const schema = () => z.fromJSONSchema(router.ROUTER_TOOLS.find(t => t.name === 'router_decide')!.inputSchema)
const bindings = (): RouterBindings => ({ policyRevision: 3, tasks: new Map([['t1', { revision: 2, questionId: 'q1', caseId: 'case-a' }]]), cases: new Map([['case-a', { revision: 3 }]]), currentInputIds: ['m1'], workerReplyId: undefined })
const bind = (value: Record<string, unknown>, snapshot = bindings(), liveBot = bot) => router.bindRouterDecision(value, liveBot, snapshot)

test('Router 兼容无歧义的字段别名，冲突、未知动作和无效版本仍被拒绝', () => {
  expect(bind(call({ kind: 'reply' })).action).toBe('reply')
  const append = { kind: 'append', taskId: 't1', append: '核对日期', experienceRefs: [{ id: 'e', version: 1 }] }
  expect(bind(call(append))).toMatchObject({ action: 'append', expectedRevision: 2, executionGuidance: '核对日期', experienceRefs: [{ experienceId: 'e', version: 1 }] })
  for (const decision of [{ ...append, action: 'stop' }, { kind: 'unknown' }, { ...append, taskId: 'other' }, { ...append, executionGuidance: '不必核对' },
    { ...append, experienceRefs: [{ id: 'e', version: 0 }] }, { ...append, experienceRefs: [{ id: 'e', experienceId: 'other', version: 1 }] }])
    expect(() => bind(call(decision))).toThrow()
})

test('只读评估去掉多报的执行权限，不补权限或放过写入', () => {
  const request = (allowedOps: string[]) => ({ ...call({ kind: 'start', dossier: { kind: 'existing', caseId: 'case-a', relation: 'follow_up', reason: '核查' }, goal: '检查日志', delivery: 'chat', allowedOps }), feasibility: 'assess' })
  expect(bind(request(['read', 'execute']))).toMatchObject({ feasibility: 'assess', allowedOps: ['read'] })
  for (const ops of [['execute'], ['read','edit'], ['read','execute','delete'], ['read','other']]) expect(() => bind(request(ops))).toThrow()
  expect(() => bind({ ...request(['read','execute']), feasibility: 'can' })).toThrow(/权限/)
})

test('模型工具仅要求意图参数，不要求抄写权限版本和工单版本', () => {
  const valid = call({ action: 'ask_worker', taskId: 't1' })
  expect(schema().safeParse(valid).success).toBe(true)
  const sdkSchema = z.fromJSONSchema(router.ROUTER_TOOLS.find(t => t.name === 'router_decide')!.inputSchema) as z.ZodObject
  expect(z.object(sdkSchema.shape).safeParse(valid).success).toBe(true)
  expect(schema().safeParse({ ...valid, policyRevision: 3 }).success).toBe(false)
  expect(schema().safeParse(call({ action: 'ask_worker', taskId: 't1', expectedRevision: 2 })).success).toBe(false)
})

test('不同动作各有必填项，卷宗只能选新建或复用之一', () => {
  expect(schema().safeParse(call({ action: 'reply' })).success).toBe(true)
  expect(schema().safeParse(call({ action: 'ask_worker' })).success).toBe(false)
  const start = { action: 'start', goal: '解读材料', allowedOps: ['read'], delivery: 'chat', dossier: { kind: 'new', title: '示例材料', object: '材料A', goal: '理解材料A', reason: '新的独立材料，与已有卷宗对象不同' } }
  expect(schema().safeParse(call(start)).success).toBe(true)
  expect(schema().safeParse(call({ ...start, dossier: undefined })).success).toBe(false)
  expect(schema().safeParse(call({ ...start, dossier: { kind: 'existing', caseId: 'case-a', relation: 'follow_up', reason: '追问原材料' } })).success).toBe(true)
  expect(schema().safeParse(call({ ...start, dossier: { ...start.dossier, caseId: 'case-a' } })).success).toBe(false)
})

test('新卷宗必须说明独立边界；已有卷宗必须披露，改名绑定宿主元数据版本', () => {
  const start = { action: 'start', goal: '修改设计并另存', delivery: 'files', allowedOps: ['read', 'create'] }
  expect(() => bind(call({ ...start, dossier: { kind: 'new', title: '修订', object: '原文档', goal: '修改' } }))).toThrow()
  expect(() => bind(call({ ...start, dossier: { kind: 'existing', caseId: 'unknown', relation: 'revision', reason: '修改旧成果' } }))).toThrow(/披露|核对/)
  expect(bind(call({ ...start, dossier: { kind: 'existing', caseId: 'case-a', relation: 'revision', reason: '根据差异修订原设计', update: { title: '项目文档梳理与设计修订', goal: '整理总结、核对差异并修订设计' } } }))).toMatchObject({
    caseId: 'case-a', caseUpdate: { expectedRevision: 3, title: '项目文档梳理与设计修订', goal: '整理总结、核对差异并修订设计' }, caseDecision: { kind: 'existing', relation: 'revision', reason: '根据差异修订原设计' },
  })
})

test('活动任务的补充可以更新卷宗范围，但不能指定别的卷宗或伪造版本', () => {
  expect(bind(call({ action: 'append', taskId: 't1', caseUpdate: { title: '项目文档梳理', goal: '核对项目及其设计文档' } }))).toMatchObject({ caseId: 'case-a', caseUpdate: { expectedRevision: 3, title: '项目文档梳理' } })
  expect(() => bind(call({ action: 'append', taskId: 't1', caseUpdate: { title: '改名', expectedRevision: 999 } }))).toThrow()
  expect(() => bind(call({ action: 'append', taskId: 't1', caseUpdate: { title: '改名', caseId: 'foreign' } }))).toThrow()
})

test('仅披露截断范围时不能覆盖累计范围，需要先完整查询卷宗', () => {
  const snapshot = bindings(); snapshot.cases.set('case-a', { revision: 3, scopeComplete: false })
  expect(() => bind(call({ action: 'append', taskId: 't1', caseUpdate: { goal: '新的范围' } }), snapshot)).toThrow(/完整|case_search/)
  snapshot.cases.set('case-a', { revision: 3, scopeComplete: true })
  expect(bind(call({ action: 'append', taskId: 't1', caseUpdate: { goal: '已有工作并包含新的要求' } }), snapshot).caseUpdate?.goal).toBe('已有工作并包含新的要求')
})

test('摘要披露的已完成工单可以在原卷宗续接，不授予改动权限', () => {
  const snapshot = bindings()
  const cases = ['old', 'new'].map(id => ({ id, botId: 'b', title: id, object: id, goal: id, summary: '', createdAt: 1, updatedAt: 1 }))
  const tasks = Array.from({ length: 10 }, (_, i): RuntimeTask => ({
    id: 'job' + i, botId: 'b', caseId: i < 3 ? 'old' : 'new', originInputId: 'm' + i, groupId: 'dm', requesterMemberId: 'owner',
    goal: '核查材料', acceptance: [], state: 'completed', revision: 1, summary: '', createdAt: i, updatedAt: i,
    mandate: { ownerPhoneId: 'owner', directory: '/example', policyRevision: 3, allowedOps: ['read'], exclusions: [], mode: 'assess' },
  }))
  const context = JSON.parse(router.routerContext({ bot, cases, tasks, profile: '', messages: [], experienceSummaries: [] }, snapshot))
  expect(context.tasks.map((t: RuntimeTask) => t.id)).toEqual(['job9', 'job8', 'job7', 'job6', 'job5', 'job4'])
  expect(context.cases.find((c: { id: string }) => c.id === 'old').tasks.map((t: RuntimeTask) => t.id)).toEqual(['job2', 'job1'])
  const resume = (id: string, caseId: string) => bind(call({ action: 'start', goal: '核对数据', delivery: 'chat', allowedOps: ['read'], resumeSessionFrom: id,
    dossier: { kind: 'existing', caseId, relation: 'next_step', reason: '延续核查' } }), snapshot)
  expect(resume('job2', 'old')).toMatchObject({ resumeSessionFrom: 'job2', caseId: 'old' })
  expect(bind(call({ action: 'follow_up', taskId: 'job1', goal: '核查到哪了' }), snapshot)).toMatchObject({ resumeSessionFrom: 'job1', allowedOps: [], caseId: 'old' })
  expect(() => resume('job0', 'old')).toThrow(/核对/)
  expect(() => resume('job2', 'new')).toThrow(/核对/)
  expect(() => bind(call({ action: 'stop', taskId: 'job2' }), snapshot)).toThrow(/披露/)
})

test('模型仅可在原卷宗中指定续接会话，旧字段和新字段不得冲突', () => {
  const start = { action: 'start', goal: '复查', delivery: 'chat', allowedOps: ['read'] }
  const dossier = { kind: 'existing', caseId: 'case-a', relation: 'next_step', reason: '继续', resumeSessionFrom: 't1' }
  const independent = { kind: 'new', title: '项目检查', object: '报表', goal: '检查', reason: '独立事项' }
  expect(schema().safeParse(call({ ...start, dossier })).success).toBe(true)
  expect(bind(call({ ...start, dossier }))).toMatchObject({ caseId: 'case-a', resumeSessionFrom: 't1' })
  expect(() => bind(call({ ...start, dossier, resumeSessionFrom: 't2' }))).toThrow(/不一致/)
  expect(() => bind(call({ ...start, dossier: independent, resumeSessionFrom: 't1' }))).toThrow(/新卷宗.*resumeSessionFrom/)
  expect(() => bind(call({ ...start, dossier: { ...independent, resumeSessionFrom: 't1' } }))).toThrow()
})

test('工单与问题只绑定本轮已披露快照，不能凭空引用其他任务', () => {
  expect(bind(call({ action: 'ask_worker', taskId: 't1' }))).toMatchObject({ action: 'ask_worker', taskId: 't1', expectedRevision: 2, policyRevision: 3 })
  expect(bind(call({ action: 'answer', taskId: 't1' }))).toHaveProperty('questionId', 'q1')
  expect(() => bind(call({ action: 'ask_worker', taskId: 'unknown' }))).toThrow(/披露|读取|核对/)
  const snapshot = bindings(); snapshot.tasks.set('t1', { revision: 2, questionId: undefined })
  expect(() => bind(call({ action: 'answer', taskId: 't1' }), snapshot)).toThrow(/问题/)
})

test('聊天里说继续：resume 只需 taskId，工单版本由宿主绑定，不能凭空引用任务', () => {
  expect(bind(call({ action: 'resume', taskId: 't1' }))).toMatchObject({ action: 'resume', taskId: 't1', expectedRevision: 2, policyRevision: 3 })
  expect(schema().safeParse(call({ action: 'resume', taskId: 't1', expectedRevision: 2 })).success).toBe(false)
  expect(() => bind(call({ action: 'resume', taskId: 'unknown' }))).toThrow(/披露|读取|核对/)
})

test('权限变化不自动升级快照，Worker来源由宿主绑定且禁止模型伪造', () => {
  expect(() => bind(call({ action: 'reply' }), bindings(), { ...bot, policyRevision: 4 })).toThrow(/版本/)
  const snapshot = { ...bindings(), workerReplyId: 'source-1' }
  expect(bind(call({ action: 'reply' }), snapshot)).toHaveProperty('workerReplyId', 'source-1')
  expect(() => bind({ ...call({ action: 'reply' }), workerReplyId: 'forged' })).toThrow()
})

test('追加、追问和恢复统一用 message，兼容旧字段且拒绝歧义', () => {
  const model = schema()
  for (const [action, alias] of [['append','instruction'], ['ask_worker','question'], ['resume','executionGuidance']]) {
    const decision = { action, taskId: 't1', message: '核对今天的报表' }
    expect(model.safeParse(call(decision)).success).toBe(true)
    expect(model.safeParse(call({ ...decision, executionGuidance: '其他' })).success).toBe(false)
    expect(bind(call(decision))).toMatchObject({ action, taskId: 't1', expectedRevision: 2, executionGuidance: decision.message })
    expect(bind(call({ action, taskId: 't1', [alias]: decision.message })).executionGuidance).toBe(decision.message)
    expect(() => bind(call({ ...decision, [alias]: '其他' }))).toThrow(/不一致/)
    expect(() => bind(call({ ...decision, message: '字'.repeat(4001) }))).toThrow()
  }
  expect(() => bind(call({ action: 'resume', taskId: 't1', extra: true }))).toThrow(/可用字段.*message/)
  expect(() => bind(call({ action: 'approve_directory', taskId: 't1', message: '同意' }))).toThrow()
})

test('代答仅容忍匹配的冗余编号', () => {
  expect(bind(call({ action: 'answer', taskId: 't1', questionId: 'q1', answer: '第二份' })).questionId).toBe('q1')
  expect(() => bind(call({ action: 'answer', taskId: 't1', questionId: 'q2' }))).toThrow(/编号/)
})

test('只把本轮对应结果的验收回话归为回复', () => {
  const snapshot = { ...bindings(), resultTaskId: 't1', workerReplyId: 'wr1', currentInputIds: [] }
  for (const action of ['accept', 'approve']) {
    expect(bind(call({ action, taskId: 't1' }), snapshot).action).toBe('reply')
    expect(bind(call({ action }), snapshot)).toMatchObject({ action: 'reply', workerReplyId: 'wr1' })
    expect(() => bind(call({ action }), { ...snapshot, workerReplyId: undefined })).toThrow()
    expect(() => bind(call({ action }), { ...snapshot, currentInputIds: ['m2'] })).toThrow()
    expect(() => bind({ ...call({ action }), replies: [] }, snapshot)).toThrow()
    expect(() => bind(call({ action, taskId: 'other' }), snapshot)).toThrow()
    expect(() => bind(call({ action, taskId: 't1' }))).toThrow()
  }
})

test('当前批次的附件自动关联，重复选择当前输入是无副作用的冗余；历史选择保留原ID供账本验权', () => {
  const request = call({ action: 'append', taskId: 't1', priorAttachmentMessageIds: ['m1', 'older-upload'] })
  expect(bind(request)).toMatchObject({ sourceInputIds: ['older-upload'], expectedRevision: 2 })
})

test('回答必要问题或专业追问也能明确选择历史附件并要求文件交付', () => {
  for (const action of ['answer', 'ask_worker']) {
    const request = call({ action, taskId: 't1', delivery: 'files', priorAttachmentMessageIds: ['older-upload'] })
    expect(schema().safeParse(request).success).toBe(true)
    expect(bind(request)).toMatchObject({ action, delivery: 'files', sourceInputIds: ['older-upload'], expectedRevision: 2 })
  }
})


test('执行约束作为任务参数传递，返工意见与版本由宿主绑定', () => {
  const snapshot = {...bindings(), workerReplyId:'source', workerSource:{worker:true,files:false}}
  const revision = { action: 'revise', taskId: 't1', message: '核对空输入用例' }
  expect(bind(call(revision), snapshot)).toMatchObject({ feedback: revision.message, workerReplyId: 'source' })
  expect(() => bind(call({ ...revision, feedback: '无须核对' }), snapshot)).toThrow(/不一致/)
  expect(bind(call({action:'revise',taskId:'t1',feedback:'原需求缺少局限分析',executionGuidance:'保留原始引用'}),snapshot)).toMatchObject({action:'revise',taskId:'t1',expectedRevision:2,workerReplyId:'source',executionGuidance:'保留原始引用',feedback:'原需求缺少局限分析'})
  for (const action of ['append','ask_worker','answer']) expect(bind(call({action,taskId:'t1',executionGuidance:'本次结论保留原始引用'})).executionGuidance).toBe('本次结论保留原始引用')
  expect(()=>bind(call({action:'append',taskId:'t1',executionGuidance:'字'.repeat(4001)}))).toThrow()
})

test('Router验收文字结果时能看到Worker实际检查记录', () => {
  const context=JSON.parse(router.routerContext({bot,profile:'',messages:[],cases:[],tasks:[],experienceSummaries:[],workerMessage:{id:'source',key:'result',botId:'b',groupId:'dm',author:'worker',purpose:'result',text:'完成',checks:['实际执行了单元测试'],noLessonReason:'按既有流程完成，没有新增方法。',policyRevision:3,state:'pending',createdAt:1}}))
  expect(context.workerMessage.checks).toEqual(['实际执行了单元测试'])
  expect(context.workerMessage.noLessonReason).toBe('按既有流程完成，没有新增方法。')
  expect(context.workerMessage.caseExperiences).toBeUndefined()
})

test('Router仅在Worker提交lesson草稿且同卷宗存在经验时展示caseExperiences', () => {
  const existing = [{ id: 'exp_1', version: 2, title: '同卷宗已有经验' }]
  const withLesson = JSON.parse(router.routerContext({
    bot, profile: '', messages: [], cases: [], tasks: [], experienceSummaries: [],
    workerCaseExperiences: existing,
    workerMessage: {
      id: 'source', key: 'result', botId: 'b', groupId: 'dm', author: 'worker', purpose: 'result', text: '完成',
      checks: ['已验证'], policyRevision: 3, state: 'pending', createdAt: 1,
      lesson: { changeSummary: '新增', content: { title: '草稿', object: 'obj', goal: 'goal', applicability: 'app', pitfalls: [], steps: ['step'], verification: [] } },
    },
  }))
  expect(withLesson.workerMessage.caseExperiences).toEqual(existing)

  const withoutLesson = JSON.parse(router.routerContext({
    bot, profile: '', messages: [], cases: [], tasks: [], experienceSummaries: [],
    workerCaseExperiences: existing,
    workerMessage: {
      id: 'source', key: 'result', botId: 'b', groupId: 'dm', author: 'worker', purpose: 'result', text: '完成',
      checks: ['已验证'], noLessonReason: '常规调整，无新增经验。', policyRevision: 3, state: 'pending', createdAt: 1,
    },
  }))
  expect(withoutLesson.workerMessage.caseExperiences).toBeUndefined()
})


test('Router tasks have no additional group owner-answer harness', () => {
  const task: RuntimeTask = { id: 'task-group', botId: 'b', caseId: 'case-group', originInputId: 'message-group',
    groupId: 'g', requesterMemberId: 'owner-member', goal: '完成分工', acceptance: [], state: 'waiting_user', revision: 1, summary: '', createdAt: 1, updatedAt: 1,
    mandate: { ownerPhoneId: 'owner', directory: '/example', policyRevision: 3, allowedOps: ['read'], exclusions: [], mode: 'assess' },
    groupWork: { roomId: 'g', cardId: 'card', itemId: 'item', goalEpoch: 1, claimEpoch: 1,
      coordinatorBotId: 'b', coordinatorMemberId: 'bm', membershipEpoch: 1, readOnly: true } }
  const context = JSON.parse(router.routerContext({ bot, profile: '', messages: [], cases: [],
    tasks: [task, { ...task, id: 'task-private', groupId: 'dm', groupWork: undefined }], experienceSummaries: [] }))
  expect(context.tasks.find((item: { id: string }) => item.id === 'task-group').requiresOwnerAnswer).toBeUndefined()
  expect(context.tasks.find((item: { id: string }) => item.id === 'task-private').requiresOwnerAnswer).toBeUndefined()
})


test('mixed human and Bot history retains actual authors and group members in Router context', () => {
  const common = { botId: 'b', groupId: 'g', conversationEpoch: 2, state: 'routed' as const, createdAt: 1 }
  const messages: RuntimeInbox[] = [
    { ...common, id: 'human-owner', seq: 1, author: 'human', senderId: 'owner', memberId: 'owner-member', text: '我补充一个要求。' },
    { ...common, id: 'human-other', seq: 2, author: 'human', senderId: 'other-person', memberId: 'other-human-member', text: '这是我的意见。' },
    { ...common, id: 'bot-peer', seq: 3, author: 'bot', senderId: 'peer-bot', memberId: 'peer-bot-member', text: '我已经核对过。' },
  ]
  const context = JSON.parse(router.routerContext({ bot: { ...bot, groupId: 'g' }, profile: '', messages, cases: [], tasks: [], experienceSummaries: [] }))
  expect(context.recentMessages.map(({ id, author, senderId, memberId, text }: RuntimeInbox) => ({ id, author, senderId, memberId, text }))).toEqual(messages.map(({ id, author, senderId, memberId, text }) => ({ id, author, senderId, memberId, text })))
  expect(context.trusted.ownerPhoneId).toBe('owner')
  expect(context.recentMessages.find((message: RuntimeInbox) => message.id === 'bot-peer').senderId).not.toBe(context.trusted.ownerPhoneId)
})

test('routerTools and routerInstructions prune legacy chat, group-only, and disabled proactive surfaces cleanly', () => {
  expect(router.ROUTER_TOOLS.find(t => t.name === 'reply_now')?.inputSchema.required).toEqual(['text'])
  const soloTools = router.routerTools({ hasMessaging: true, hasGroups: false, proactiveEnabled: false, isProactiveTurn: false }).flatMap(t => (t.inputSchema.properties as any)?.action?.enum ?? [t.name])
  expect(soloTools).toContain('msg_read')
  expect(soloTools).not.toContain('chat_read')
  expect(soloTools).not.toContain('conversation_list')
  expect(soloTools).not.toContain('work_group_board')
  expect(soloTools).not.toContain('history_share_propose')

  const groupTools = router.routerTools({ hasMessaging: true, hasGroups: true, proactiveEnabled: false, isProactiveTurn: false }).flatMap(t => (t.inputSchema.properties as any)?.action?.enum ?? [t.name])
  expect(groupTools).toContain('work_group_board')
  expect(groupTools).toContain('history_share_propose')
  expect(groupTools).not.toContain('chat_read')

  const soloInst = router.routerInstructions({ hasMessaging: true, hasGroups: false, proactiveEnabled: false, isProactiveTurn: false })
  expect(soloInst).toContain('proactive.enabled=false NEVER affects automation')
  expect(soloInst).not.toContain('trigger=proactive_contact is an internal check')
  expect(soloInst).not.toContain('Group chat: Every digital person')
})

test('bindRouterDecision normalizes single-string acceptance/exclusions and auto-strips Markdown on file deliveries', () => {
  const bindings = { policyRevision: 3, tasks: new Map(), cases: new Map(), currentInputIds: ['m1'], workerReplyId: undefined, workerSource: { worker: false, files: false } }
  const started = router.bindRouterDecision({
    decision: {
      action: 'start',
      dossier: { kind: 'new', title: '核查镜像', object: 'Docker镜像', goal: '确认镜像是否存在', reason: '独立事项' },
      goal: '核查镜像',
      delivery: 'chat',
      allowedOps: ['read'],
      acceptance: '给出镜像名称与创建时间',
      exclusions: '不修改任何文件',
    },
    feasibility: 'can',
    replies: '我去核查一下。',
  }, bot, bindings)
  expect(started.acceptance).toEqual(['给出镜像名称与创建时间'])
  expect(started.exclusions).toEqual(['不修改任何文件'])
  expect(started.replies).toEqual(['我去核查一下。'])

  const fileBindings = { ...bindings, workerReplyId: 'wr1', workerSource: { worker: true, files: true } }
  const delivered = router.bindRouterDecision({
    decision: { action: 'reply' },
    feasibility: 'can',
    replies: ['**报告已生成**，详见 `report.md` 附件。'],
    workerReplyIndexes: [0],
  }, bot, fileBindings)
  expect(delivered.replies).toEqual(['报告已生成，详见 report.md 附件。'])

  const unwrapped = router.bindRouterDecision({
    decision: { action: 'reply' },
    feasibility: 'can',
    replies: [{ text: '挺好的，今天状态在线。' }],
  }, bot, bindings)
  expect(unwrapped.replies).toEqual(['挺好的，今天状态在线。'])

  const proactiveNorm = router.bindRouterDecision({
    decision: { action: 'reply' },
    feasibility: 'can',
    replies: [],
    proactive: {
      decision: 'schedule',
      at: '2026-12-09T10:15:00+08:00',
      expiresAt: '2026-12-09T13:00:00+08:00',
      topic: '关心恢复情况',
      approach: '简短问候',
      reason: '昨晚提到头疼后休息',
      refs: [{ kind: 'message', id: 'm1' }],
    },
  }, bot, bindings)
  expect(proactiveNorm.proactive).toMatchObject({ kind: 'schedule', topic: '关心恢复情况' })
})

test('routerContext compresses unrelated completed tasks and omits worker executionPolicy essay from capabilities', () => {
  const baseTask = (id: string, state: RuntimeTask['state']): RuntimeTask => ({
    id, botId: 'b', caseId: 'c1', originInputId: 'm1', groupId: 'dm', requesterMemberId: 'owner-member', goal: 'A'.repeat(400), acceptance: ['req1', 'req2'],
    state, revision: 1, summary: 'S'.repeat(400), executionGuidance: 'G'.repeat(500), createdAt: 1, updatedAt: 10,
    mandate: { ownerPhoneId: 'owner', directory: '/example', policyRevision: 3, allowedOps: ['read'], exclusions: ['ex1'], mode: 'execute' },
  })
  const fullBot: RuntimeBot = { ...bot, workerAccessMode: 'full-access' }
  const ctx = JSON.parse(router.routerContext({
    bot: fullBot, profile: '', messages: [], cases: [],
    tasks: [baseTask('done-old', 'completed'), baseTask('running-now', 'running')],
    experienceSummaries: [],
  }))
  expect(ctx.capabilities.executionPolicy).toBeUndefined()
  expect(ctx.capabilities.executionMode).toBe('full-access')
  const oldTask = ctx.tasks.find((t: any) => t.id === 'done-old')
  const activeTask = ctx.tasks.find((t: any) => t.id === 'running-now')
  expect(oldTask.executionGuidance).toBeUndefined()
  expect(oldTask.acceptance).toBeUndefined()
  expect(oldTask.goal.length).toBeLessThanOrEqual(160)
  expect(activeTask.executionGuidance).toBe('G'.repeat(500))
  expect(activeTask.acceptance).toEqual(['req1', 'req2'])
})
