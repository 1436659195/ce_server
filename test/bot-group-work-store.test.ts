import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { GroupWorkBinding } from '../src/shared/group-collaboration'

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ce-group-work-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const source = store.receive({ botId: 'b', groupId: 'g', seq: 1, senderId: 'owner', memberId: 'human', text: '完成修改', createdAt: 1, sourceMessageRef: 'source' })
  const confirmation = store.receive({ botId: 'b', groupId: 'g', seq: 2, senderId: 'owner', memberId: 'human', text: '确认分工', createdAt: 2, sourceMessageRef: 'confirmation' })
  const binding: GroupWorkBinding = { roomId: 'g', cardId: 'card', itemId: 'item', goalEpoch: 1, claimEpoch: 1, coordinatorBotId: 'b', coordinatorMemberId: 'bm', membershipEpoch: 1, readOnly: false }
  const input = { botId: 'b', sourceInputId: source.id, confirmationInputId: confirmation.id, binding, title: '修改', goal: '完成修改', acceptance: ['验证修改'], mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory, allowedOps: ['read', 'edit'], exclusions: [], mode: 'execute' } }
  return { store, input }
}
test('confirmed group work is idempotent by immutable assignment and records both real owner inputs', () => {
  const { store, input } = fixture()
  expect(typeof (store as any).acceptGroupWork).toBe('function')
  const task = (store as any).acceptGroupWork(input)
  const retried = (store as any).acceptGroupWork(input)
  expect(retried.id).toBe(task.id)
  expect(store.tasks('b')).toHaveLength(1)
  expect(task.groupWork).toEqual(input.binding)
  expect(task.originInputIds).toEqual([input.sourceInputId, input.confirmationInputId])
  expect(store.inbox(input.sourceInputId)?.state).toBe('routed')
})
test('separate group items may reuse an already received human root without duplicating assignments', () => {
  const { store, input } = fixture()
  expect(typeof (store as any).acceptGroupWork).toBe('function')
  const first = (store as any).acceptGroupWork(input)
  const second = (store as any).acceptGroupWork({ ...input, binding: { ...input.binding, itemId: 'item-2' } })
  expect(second.id).not.toBe(first.id)
  expect(store.tasks('b')).toHaveLength(2)
})
test('group assignment cannot substitute a different owner or rewrite an existing assignment', () => {
  const { store, input } = fixture()
  expect(typeof (store as any).acceptGroupWork).toBe('function')
  expect(() => (store as any).acceptGroupWork({ ...input, mandate: { ...input.mandate, ownerPhoneId: 'other' } })).toThrow()
  ;(store as any).acceptGroupWork(input)
  expect(() => (store as any).acceptGroupWork({ ...input, goal: '偷偷扩大范围' })).toThrow()
})
test('an independent review has a separate immutable assignment and cannot acquire write authority', () => {
  const {store,input}=fixture()
  const primary=(store as any).acceptGroupWork(input)
  expect(()=>(store as any).acceptGroupWork({...input,binding:{...input.binding,phase:'review'}})).toThrow('只读')
  const review={...input,binding:{...input.binding,phase:'review',readOnly:true},mandate:{...input.mandate,allowedOps:['read'],mode:'assess'}}
  const task=(store as any).acceptGroupWork(review)
  expect(task.id).not.toBe(primary.id)
  expect((store as any).acceptGroupWork(review).id).toBe(task.id)
  expect(task.mandate.allowedOps).toEqual(['read'])
})
test('a delayed group append can bind an already discussed owner message exactly once', () => {
  const { store, input } = fixture()
  const task = (store as any).acceptGroupWork(input)
  const source = store.receive({ botId:'b',groupId:'g',seq:3,senderId:'owner',memberId:'human',text:'增加核查项',sourceMessageRef:'append-source',createdAt:3 })
  store.markInput(source.id,'routed',{action:'reply'})
  expect(typeof (store as any).acceptGroupAppend).toBe('function')
  const command = { taskId:task.id,inputId:source.id,opId:'append-op',expectedRevision:1 }
  const addition = (store as any).acceptGroupAppend(command)
  expect((store as any).acceptGroupAppend(command).id).toBe(addition.id)
  expect(store.inputs(task.id)).toHaveLength(1)
  expect(store.task(task.id)?.revision).toBe(2)
  expect(addition.text).toBe('增加核查项')
})


test.each(['execution', 'probe', 'review'] as const)('group %s questions cannot be answered by a Router without a real owner message', phase => {
  const { store, input } = fixture()
  const readOnly = phase !== 'execution'
  const task = (store as any).acceptGroupWork({ ...input,
    binding: { ...input.binding, readOnly, ...(phase === 'review' ? { phase: 'review' } : {}) },
    mandate: { ...input.mandate, allowedOps: readOnly ? ['read'] : input.mandate.allowedOps, mode: readOnly ? 'assess' : 'execute' },
  })
  const question = { id: 'question-owner', text: '是否批准创建正式报告？', options: [], createdAt: 3 }
  store.updateTask(task.id, { state: 'waiting_user', question })
  const reply = store.reply({ botId: 'b', groupId: 'g', taskId: task.id, taskRevision: 1,
    inputId: input.sourceInputId, author: 'worker', purpose: 'question', questionId: question.id,
    text: question.text, key: 'owner-question', policyRevision: 1 })
  const before = store.task(task.id)
  expect(() => store.answerWorkerQuestion('b', reply.id, task.id, 1, question.id, '主人已经同意创建。'))
    .toThrow(/群任务.*主人.*自动代答/)
  expect(store.task(task.id)).toEqual(before)
  expect(store.inputs(task.id)).toHaveLength(0)
  expect(store.replies('b').find(item => item.id === reply.id)?.state).toBe('pending')

  // A real message in the original group can answer the same question; the
  // answer retains its IM source and never changes the assignment authority.
  const owner = store.receive({ botId: 'b', groupId: 'g', seq: 3, senderId: 'owner', memberId: 'human',
    author: 'human', text: '不批准写入，先完成已有的只读核实。', sourceMessageRef: 'owner-answer', createdAt: 4 })
  const answer = store.acceptInput({ inputId: owner.id, taskId: task.id, expectedRevision: 1, kind: 'answer', replies: [] })
  expect(answer).toMatchObject({ inboxId: owner.id, inboxIds: [owner.id], kind: 'answer', text: owner.text })
  expect(store.inbox(answer.inboxId)).toMatchObject({ groupId: 'g', author: 'human', sourceMessageRef: 'owner-answer' })
  expect(store.task(task.id)).toMatchObject({ state: 'queued', revision: 2, mandate: before!.mandate, groupWork: before!.groupWork })
  expect(store.task(task.id)?.question).toBeUndefined()
})
