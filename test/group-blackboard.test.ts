import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { GroupBlackboardStore } from '../src/cli/bot-runtime/group-blackboard-store'
import { GroupBlackboardService } from '../src/cli/bot-runtime/group-blackboard-service'
import type { GroupCollaborationDelivery, GroupRoomContext } from '../src/shared/group-collaboration'
import type { GroupActivityEvent, GroupAnnouncementEvent } from '../src/shared/group-blackboard'
import { isGroupActivity } from '../src/shared/group-blackboard'

test('result delivery status is independent, bounded and rejects false read receipts',()=>{
 const event=activity()
 expect(isGroupActivity({...event,entry:{...event.entry,resultDelivery:{state:'blocked',reason:'来源无权读取',retryable:true},taskRevision:1}})).toBe(true)
 for(const resultDelivery of [{state:'read',retryable:false},{state:'blocked',retryable:'yes'},{state:'blocked',retryable:true,reason:'x'.repeat(1001)}])
  expect(isGroupActivity({...event,entry:{...event.entry,resultDelivery}})).toBe(false)
 expect(isGroupActivity({...event,entry:{...event.entry,taskRevision:0}})).toBe(false)
})

const owner = { memberId: 'human', ownerId: 'owner', human: true }
const actor = { memberId: 'bot-seat', ownerId: 'owner', human: false, botId: 'bot' }
const room: GroupRoomContext = { roomId: 'room', ownerId: 'owner', membershipEpoch: 2, active: true, members: [owner, actor] }
const delivery = (messageRef: string, human = false): GroupCollaborationDelivery => ({ roomId: 'room', messageRef, actor: human ? owner : actor, membershipEpoch: 2, createdAt: 10 })
const activity = (revision = 1, summary = 'working'): GroupActivityEvent => ({ type: 'activity', roomId: 'room', membershipEpoch: 2, entry: { taskId: 'task', botId: 'bot', memberId: 'bot-seat', revision, state: 'running', title: 'Public task', summary, sourceMessageRef: 'source', updatedAt: 5 } })
const notice = (revision: number, text: string, previousMessageRef?: string): GroupAnnouncementEvent => ({ type: 'announcement', roomId: 'room', membershipEpoch: 2, revision, text, ...(previousMessageRef ? { previousMessageRef } : {}) })
function fixture() {
  const db = new Database(':memory:'), store = new GroupBlackboardStore(db)
  let validSource = true, sent = 0
  const service = new GroupBlackboardService({ store, context: () => room, verifySource: () => validSource, send: async () => ({ messageRef: `posted-${++sent}`, createdAt: 10 }) })
  return { db, store, service, setSource(value: boolean) { validSource = value }, get sent() { return sent } }
}

test('blackboard accepts only the real bot author in the current membership epoch', () => {
  const f = fixture()
  try {
    expect(() => f.service.receive('bot', activity(), delivery('forged', true))).toThrow('group_activity_author_invalid')
    expect(() => f.service.receive('bot', { ...activity(), membershipEpoch: 1 }, delivery('stale'))).toThrow('group_membership_changed')
    f.setSource(false)
    expect(() => f.service.receive('bot', activity(), delivery('missing-source'))).toThrow('group_activity_source_invalid')
    expect(f.store.activities('room')).toEqual([])
    f.setSource(true)
    f.service.receive('bot', activity(), delivery('real'))
    expect(f.store.activities('room', 2)).toMatchObject([{ taskId: 'task', summary: 'working' }])
  } finally { f.db.close() }
})

test('activity revisions are idempotent and withdrawal hides their original source', () => {
  const f = fixture()
  try {
    f.service.receive('bot', activity(2, 'new'), delivery('second'))
    f.service.receive('bot', activity(1, 'old'), delivery('first'))
    f.service.receive('bot', activity(2, 'new'), delivery('second'))
    expect(f.store.activities('room', 2)[0]?.summary).toBe('new')
    expect(() => f.service.receive('bot', activity(2, 'conflict'), delivery('conflict'))).toThrow('group_activity_revision_conflict')
    f.store.revoke('room', 'source')
    expect(f.store.activities('room', 2)).toEqual([])
    f.service.receive('bot', activity(3, 'replayed'), delivery('late'))
    expect(f.store.activities('room', 2)).toEqual([])
  } finally { f.db.close() }
})

test('announcements require the real owner and remain ordered across replay and revocation', () => {
  const f = fixture()
  try {
    expect(() => f.service.receive('bot', notice(1, 'rules'), delivery('not-human'))).toThrow('group_announcement_author_invalid')
    f.service.receive('bot', notice(2, 'new rules', 'first'), delivery('second', true))
    expect(f.store.announcement('room', 2)).toBeUndefined()
    f.service.receive('bot', notice(1, 'old rules'), delivery('first', true))
    expect(f.store.announcement('room', 2)).toMatchObject({ text: 'new rules', messageRef: 'second' })
    f.store.revoke('room', 'second')
    expect(f.store.announcement('room', 2)).toMatchObject({ text: 'old rules', messageRef: 'first' })
    f.service.receive('bot', notice(2, 'new rules', 'first'), delivery('second', true))
    expect(f.store.announcement('room', 2)?.text).toBe('old rules')
  } finally { f.db.close() }
})

test('a new announcement can extend the revoked latest head without reusing its revision',()=>{
  const f=fixture()
  try{
    f.service.receive('bot',notice(1,'first rules'),delivery('a1',true))
    f.service.receive('bot',notice(2,'second rules','a1'),delivery('a2',true))
    f.store.revoke('room','a2')
    expect(f.store.announcement('room',2)).toMatchObject({messageRef:'a1',revision:1})
    expect(()=>f.service.receive('bot',notice(2,'reused revision','a1'),delivery('wrong-head',true))).toThrow('group_announcement_revision_conflict')
    f.service.receive('bot',notice(3,'third rules','a2'),delivery('a3',true))
    expect(f.store.announcement('room',2)).toMatchObject({messageRef:'a3',revision:3,previousMessageRef:'a2',text:'third rules'})
    f.service.receive('bot',notice(2,'second rules','a1'),delivery('a2',true))
    expect(f.store.announcement('room',2)?.messageRef).toBe('a3')
  }finally{f.db.close()}
})

test('withdrawing the latest activity result never revives an earlier running revision',()=>{
  const f=fixture()
  try{
    f.service.receive('bot',activity(1,'running'),delivery('running-activity'))
    const completed:GroupActivityEvent={...activity(2,'completed'),entry:{...activity(2,'completed').entry,state:'completed',resultMessageRef:'published-result'}}
    f.service.receive('bot',completed,delivery('completed-activity'))
    expect(f.store.activities('room',2)).toMatchObject([{revision:2,state:'completed'}])
    f.store.revoke('room','published-result')
    expect(f.store.activities('room',2)).toEqual([])
    f.service.receive('bot',activity(1,'running'),delivery('running-activity'))
    expect(f.store.activities('room',2)).toEqual([])
    expect(f.store.activityRevision('room',2,'bot','task')).toBe(2)
  }finally{f.db.close()}
})

test('public activity publishing persists an idempotent transport outbox and source fencing', async () => {
  const f = fixture()
  try {
    const { botId: _bot, memberId: _member, revision: _revision, ...draft } = activity().entry
    await f.service.publishActivity('bot', 'room', draft)
    await f.service.publishActivity('bot', 'room', draft)
    expect(f.sent).toBe(1)
    expect(f.store.activities('room', 2)).toMatchObject([{ revision: 1 }])
    f.setSource(false)
    await expect(f.service.publishActivity('bot', 'room', { ...draft, summary: 'no longer public' })).rejects.toThrow('group_activity_source_invalid')
    expect(f.sent).toBe(1)
  } finally { f.db.close() }
})

test('an interrupted publication resumes from the persisted outbox without a second revision',async()=>{
  const db=new Database(':memory:'),store=new GroupBlackboardStore(db)
  const {botId:_bot,memberId:_member,revision:_revision,...draft}=activity().entry
  let delivered=0
  try{
    const offline=new GroupBlackboardService({store,context:()=>room,verifySource:()=>true,send:async()=>{throw new Error('offline')}})
    await expect(offline.publishActivity('bot','room',draft)).rejects.toThrow('offline')
    expect(store.pending('bot')).toHaveLength(1)
    const restored=new GroupBlackboardService({store,context:()=>room,verifySource:()=>true,send:async()=>({messageRef:`restored-${++delivered}`,createdAt:10})})
    await restored.publishActivity('bot','room',draft)
    await restored.publishActivity('bot','room',draft)
    expect(delivered).toBe(1)
    expect(store.pending('bot')).toEqual([])
    expect(store.activities('room',2)).toMatchObject([{revision:1,summary:'working'}])
  }finally{db.close()}
})

test('deferred activity cannot appear until its original encrypted message becomes visible',async()=>{
  const f=fixture()
  try{
    f.setSource(false)
    f.store.defer('bot',activity(),delivery('out-of-order'))
    await f.service.flush('bot')
    expect(f.store.activities('room',2)).toEqual([])
    expect(f.store.deferred('bot')).toHaveLength(1)
    f.setSource(true)
    await f.service.flush('bot')
    expect(f.store.activities('room',2)).toMatchObject([{taskId:'task'}])
    expect(f.store.deferred('bot')).toEqual([])
  }finally{f.db.close()}
})
