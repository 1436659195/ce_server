import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'

const MINUTE = 60_000
const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })
function fixture(start = '2026-11-28T02:00:00Z') {
  const dir = mkdtempSync(join(tmpdir(), 'ce-proactive-')); const store = new BotRuntimeStore(join(dir, 'db'))
  const bot: RuntimeBot = { botId: 'b', name: '小林', ownerPhoneId: 'o', groupId: 'dm', platform: 'codex', directory: dir, sourceCwd: dir, policyRevision: 1, commandSandbox: false,
    permissions: { version: 1, directory: '.', read: 'allow', create: 'allow', edit: 'allow', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] } }
  let now = Date.parse(start)
  const input = store.receive({ botId: 'b', groupId: 'dm', seq: 1, senderId: 'o', memberId: 'm', text: '日志发给你了', createdAt: now })
  const p = store.proactive
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const enable = () => p.configure(bot, { enabled: true, timezone: 'Asia/Shanghai', expectedRevision: p.get(bot).revision }, now)
  const observe = () => p.observe(bot, 'owner', now)
  return { store, bot, p, input, enable, observe, now: () => now, advance: (ms: number) => { now += ms }, refs: [{ kind: 'message' as const, id: input.id }] }
}
test('legacy bots stay disabled and an ordinary message cannot enable autonomous contact', () => {
  const f = fixture(); f.observe(); f.advance(60 * MINUTE)
  expect(f.p.get(f.bot).decision.kind).toBe('disabled')
  expect(f.p.claim(f.bot, false, f.now())).toBeUndefined()
})
test('only ten minutes of visible silence with no work can claim a planning run once', () => {
  const f = fixture(); f.enable(); f.observe(); f.p.observe(f.bot, 'visible', f.now() + MINUTE)
  f.advance(10 * MINUTE); expect(f.p.claim(f.bot, false, f.now())).toBeUndefined()
  f.advance(MINUTE); expect(f.p.claim(f.bot, true, f.now())).toBeUndefined()
  f.advance(30_000); const run = f.p.claim(f.bot, false, f.now())!
  expect(run.kind).toBe('plan'); expect(f.p.claim(f.bot, false, f.now())).toBeUndefined()
})
test('a saved plan is reviewed at its due time and sends once before waiting for owner', () => {
  const f = fixture(); f.enable(); f.observe(); f.advance(10 * MINUTE)
  const run = f.p.claim(f.bot, false, f.now())!
  f.p.commit(f.bot, run, { kind: 'schedule', at: new Date(f.now() + 30 * MINUTE).toISOString(), expiresAt: new Date(f.now() + 90 * MINUTE).toISOString(), topic: '日志排查', approach: '询问是否解决', reason: '日志后续', refs: f.refs }, [], f.now())
  f.advance(29 * MINUTE); expect(f.p.claim(f.bot, false, f.now())).toBeUndefined()
  f.advance(MINUTE); const review = f.p.claim(f.bot, false, f.now())!
  expect(review.kind).toBe('review')
  const reply = f.p.commit(f.bot, review, { kind: 'send' }, ['日志里的问题后来解决了吗？'], f.now())!
  expect(reply.proactiveRunId).toBe(review.id)
  expect(f.p.currentReply(f.bot, reply, f.now())).toBe(true)
  f.p.attempt(reply, f.now()); f.p.sent(f.bot, reply, f.now())
  expect(f.p.get(f.bot).decision.kind).toBe('waiting_reply')
  f.advance(24 * 60 * MINUTE); expect(f.p.claim(f.bot, false, f.now())?.kind).toBe('plan')
  expect(f.store.automations.jobs('b')).toHaveLength(0)
})
test('new owner input invalidates both model claims and unsent contact drafts', () => {
  const f = fixture(); f.enable(); f.observe(); f.advance(10 * MINUTE)
  const run = f.p.claim(f.bot, false, f.now())!; f.observe()
  expect(() => f.p.commit(f.bot, run, { kind: 'wait_user', reason: '已解决' }, [], f.now())).toThrow()
  f.advance(10 * MINUTE); const plan = f.p.claim(f.bot, false, f.now())!
  f.p.commit(f.bot, plan, { kind: 'schedule', at: new Date(f.now()+5*MINUTE).toISOString(), expiresAt: new Date(f.now()+60*MINUTE).toISOString(), topic:'跟进', approach:'问结果', reason:'日志',refs:f.refs }, [], f.now())
  f.advance(5*MINUTE); const due=f.p.claim(f.bot,false,f.now())!
  const reply=f.p.commit(f.bot,due,{kind:'send'},['排查结果怎么样？'],f.now())!
  f.observe(); expect(f.p.currentReply(f.bot,reply,f.now())).toBe(false)
  expect(f.store.pendingReplies('b')).toHaveLength(0)
})
test('disabled persists across restart, ordinary messages, and configuration changes', () => {
  const f=fixture(); f.enable(); f.observe()
  f.p.configure(f.bot,{enabled:false,expectedRevision:f.p.get(f.bot).revision},f.now())
  f.observe(); expect(f.p.get({...f.bot,policyRevision:2,directory:'/other'}).decision.kind).toBe('disabled')
  const reopened = new BotRuntimeStore(f.store.path)
  try { expect(reopened.proactive.get(f.bot).decision.kind).toBe('disabled') } finally { reopened.close() }
  expect(() => f.p.configure(f.bot,{enabled:true,timezone:'invalid/zone',expectedRevision:f.p.get(f.bot).revision},f.now())).toThrow()
})
test('unknown delivery is retained and never retried as a new contact after new input', () => {
  const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
  const run=f.p.claim(f.bot,false,f.now())!
  f.p.commit(f.bot,run,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'结果',approach:'问结果',reason:'日志',refs:f.refs},[],f.now())
  f.advance(5*MINUTE);const due=f.p.claim(f.bot,false,f.now())!
  const reply=f.p.commit(f.bot,due,{kind:'send'},['有结果了吗？'],f.now())!
  f.p.attempt(reply,f.now());f.observe()
  expect(f.p.get(f.bot).decision.kind).toBe('delivery_unknown')
  expect(f.store.pendingReplies('b')).toHaveLength(0)
  f.advance(24*60*MINUTE);expect(f.p.claim(f.bot,false,f.now())).toBeUndefined()
})
test('revoked evidence and stale settings cannot create autonomous messages', () => {
  const f=fixture();f.enable();f.observe()
  expect(() => f.p.configure(f.bot,{enabled:false,expectedRevision:0},f.now())).toThrow()
  f.advance(10*MINUTE); const run=f.p.claim(f.bot,false,f.now())!
  f.store.revokeInbox(f.input.id,f.now())
  expect(() => f.p.commit(f.bot,run,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'跟进',approach:'询问',reason:'旧日志',refs:f.refs},[],f.now())).toThrow()
})

for (const start of ['2026-11-28T16:00:00Z', '2026-11-28T00:00:00Z', '2026-11-28T13:50:00Z']) test(`contact planning, due review and delivery work without a time-of-day restriction (${start})`, () => {
  const f=fixture(start);f.enable();f.observe();f.advance(10*MINUTE)
  const plan=f.p.claim(f.bot,false,f.now())
  expect(plan?.kind).toBe('plan')
  f.p.commit(f.bot,plan!,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'日志',approach:'问结果',reason:'排查待跟进',refs:f.refs},[],f.now())
  f.advance(5*MINUTE)
  const review=f.p.claim(f.bot,false,f.now())
  expect(review?.kind).toBe('review')
  const reply=f.p.commit(f.bot,review!,{kind:'send'},['日志的问题解决了吗？'],f.now())!
  expect(f.p.currentReply(f.bot,reply,f.now())).toBe(true)
  f.p.attempt(reply,f.now());f.p.sent(f.bot,reply,f.now())
  expect(f.p.get(f.bot).decision.kind).toBe('waiting_reply')
})

test('owner contact hours persist, survive unrelated settings updates, and clear to all day', () => {
  const f=fixture(),hours={start:'09:15',end:'22:05'}
  const configured=f.p.configure(f.bot,{enabled:true,timezone:'Asia/Shanghai',hours,expectedRevision:0},f.now())
  expect(configured.hours).toEqual(hours)
  const reopened=new BotRuntimeStore(f.store.path)
  try {expect(reopened.proactive.view(f.bot).hours).toEqual(hours)} finally {reopened.close()}
  f.p.configure(f.bot,{enabled:true,expectedRevision:configured.revision},f.now())
  expect(f.p.view(f.bot).hours).toEqual(hours)
  f.p.configure(f.bot,{enabled:true,hours:null,expectedRevision:f.p.get(f.bot).revision},f.now())
  expect(f.p.view(f.bot).hours).toBeUndefined()
})

test('invalid or empty contact windows are rejected without changing owner settings', () => {
  const f=fixture();f.enable()
  const previous=f.p.view(f.bot)
  for(const hours of [{start:'9:00',end:'22:00'},{start:'24:00',end:'09:00'},{start:'09:60',end:'22:00'},{start:'09:00',end:'09:00'},{start:'09:00'},{start:9,end:'22:00'}]) {
    expect(()=>f.p.configure(f.bot,{enabled:true,hours:hours as any,expectedRevision:previous.revision},f.now())).toThrow()
    expect(f.p.view(f.bot)).toEqual(previous)
  }
})

for(const [at,hours,timezone,allowed] of [
  ['2026-11-29T01:14:00Z',{start:'09:15',end:'22:05'},'Asia/Shanghai',false],
  ['2026-11-29T01:15:00Z',{start:'09:15',end:'22:05'},'Asia/Shanghai',true],
  ['2026-11-29T14:04:00Z',{start:'09:15',end:'22:05'},'Asia/Shanghai',true],
  ['2026-11-29T14:05:00Z',{start:'09:15',end:'22:05'},'Asia/Shanghai',false],
  ['2026-11-29T13:59:00Z',{start:'22:00',end:'06:00'},'Asia/Shanghai',false],
  ['2026-11-29T14:00:00Z',{start:'22:00',end:'06:00'},'Asia/Shanghai',true],
  ['2026-11-29T17:00:00Z',{start:'22:00',end:'06:00'},'Asia/Shanghai',true],
  ['2026-11-29T21:59:00Z',{start:'22:00',end:'06:00'},'Asia/Shanghai',true],
  ['2026-11-29T22:00:00Z',{start:'22:00',end:'06:00'},'Asia/Shanghai',false],
  ['2026-11-29T14:00:00Z',{start:'09:00',end:'10:00'},'America/New_York',true],
] as const) test(`owner contact window follows its timezone at minute boundaries: ${at} ${timezone} ${hours.start}-${hours.end}`,()=>{
  const f=fixture(new Date(Date.parse(at)-10*MINUTE).toISOString())
  f.p.configure(f.bot,{enabled:true,timezone,hours,expectedRevision:0},f.now());f.observe();f.advance(10*MINUTE)
  expect(!!f.p.claim(f.bot,false,f.now())).toBe(allowed)
})

test('a window closing during inference blocks send commit and queued delivery',()=>{
  for(const queued of [false,true]) {
    const f=fixture('2026-11-29T13:44:00Z')
    f.p.configure(f.bot,{enabled:true,timezone:'Asia/Shanghai',hours:{start:'09:00',end:'22:00'},expectedRevision:0},f.now())
    f.observe();f.advance(10*MINUTE)
    const plan=f.p.claim(f.bot,false,f.now())!
    f.p.commit(f.bot,plan,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'日志',approach:'问结果',reason:'待跟进',refs:f.refs},[],f.now())
    f.advance(5*MINUTE);const review=f.p.claim(f.bot,false,f.now())!
    if(queued) {
      const reply=f.p.commit(f.bot,review,{kind:'send'},['问题解决了吗？'],f.now())!
      f.advance(MINUTE);expect(f.p.currentReply(f.bot,reply,f.now())).toBe(false)
    } else {
      f.advance(MINUTE)
      expect(()=>f.p.commit(f.bot,review,{kind:'send'},['问题解决了吗？'],f.now())).toThrow('当前不能发送主动消息')
      expect(f.store.pendingReplies('b')).toHaveLength(0)
    }
  }
})
test('three failed evaluations enter a cooldown instead of looping model calls', () => {
  const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
  for(let i=0;i<3;i++) {const run=f.p.claim(f.bot,false,f.now())!;expect(run).toBeDefined();f.p.fail(f.bot,run,'模型不可用',f.now());f.advance(60*MINUTE)}
  expect(f.p.get(f.bot).nextCheckAt).toBeGreaterThan(f.now())
  expect(f.p.claim(f.bot,false,f.now())).toBeUndefined()
})

function dueReply(f: ReturnType<typeof fixture>) {
  f.enable(); f.observe(); f.advance(10*MINUTE)
  const plan = f.p.claim(f.bot,false,f.now())!
  f.p.commit(f.bot,plan,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'日志',approach:'问结果',reason:'日志后续',refs:f.refs},[],f.now())
  f.advance(5*MINUTE); const run=f.p.claim(f.bot,false,f.now())!
  const reply=f.p.commit(f.bot,run,{kind:'send'},['问题解决了吗？'],f.now())!
  return {run,reply}
}
test('a repeated send commit cannot reserve quota twice',()=>{
  const f=fixture(),{run}=dueReply(f)
  expect(()=>f.p.commit(f.bot,run,{kind:'send'},['问题解决了吗？'],f.now())).toThrow()
  expect(f.p.get(f.bot).daily?.sent).toBe(1)
  expect(f.store.pendingReplies('b')).toHaveLength(1)
})
test('a late receipt settles its run without replacing a newer owner decision',()=>{
  const f=fixture(),{reply}=dueReply(f)
  f.p.attempt(reply,f.now());f.advance(MINUTE);f.observe()
  f.p.plan(f.bot,{kind:'wait_user',reason:'用户已解决'},f.now())
  f.p.sent(f.bot,reply,f.now())
  expect(f.p.get(f.bot).decision).toMatchObject({kind:'review_at',reason:'用户已解决'})
  expect(f.p.get(f.bot).unanswered).toBe(0)
})
test('expired leases cannot submit a plan and ordinary-turn history stays bounded',()=>{
  const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
  const run=f.p.claim(f.bot,false,f.now())!;f.advance(3*MINUTE)
  expect(()=>f.p.commit(f.bot,run,{kind:'wait_user',reason:'等待'},[],f.now())).toThrow()
  for(let i=0;i<140;i++) f.p.plan(f.bot,{kind:'wait_user',reason:'等待'},f.now())
  expect(f.p.get(f.bot).daily?.evaluations ?? 0).toBe(0)
  const db = new (require('bun:sqlite').Database)(f.store.path)
  try { expect(db.query('SELECT count(*) n FROM proactive_runs').get().n).toBeLessThanOrEqual(100) } finally {db.close()}
})
test('a memory reference must be current, scoped and backed by this owner evidence',()=>{
  const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
  const run=f.p.claim(f.bot,false,f.now())!
  f.store.saveMemory({id:'wrong',botId:'b',channel:'other',senderId:'stranger',version:1,tier:'long',prompt:'跟进用户',status:'active',startsAt:f.now()+MINUTE,scope:{project:'/other'},source:{inboxId:f.input.id,quote:f.input.text,context:'',sentAt:f.now()},triggers:{count:0},createdAt:f.now(),updatedAt:f.now()})
  expect(()=>f.p.commit(f.bot,run,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'跟进',approach:'询问',reason:'记忆',refs:[{kind:'memory',id:'wrong',version:1}]},[],f.now())).toThrow()
})

test('unknown delivery is isolated on restart without a second model call or send',()=>{
  const f=fixture(),{reply}=dueReply(f)
  f.p.attempt(reply,f.now());f.p.recover()
  expect(f.p.get(f.bot).decision.kind).toBe('delivery_unknown')
  expect(f.store.pendingReplies('b')).toHaveLength(0)
  expect(f.p.currentReply(f.bot,reply,f.now())).toBe(false)
  f.observe();f.advance(24*60*MINUTE)
  expect(f.p.claim(f.bot,false,f.now())).toBeUndefined()
})
test('a receipt after midnight counts against its actual delivery date',()=>{
  const f=fixture(),{reply}=dueReply(f)
  f.p.attempt(reply,f.now());f.advance(24*60*MINUTE);f.p.sent(f.bot,reply,f.now())
  expect(f.p.get(f.bot).daily).toMatchObject({date:'2026-11-29',sent:1})
})

test('explicit opt-in initializes existing owner conversation without inventing a new inbox message',()=>{
  const f=fixture();f.advance(24*60*MINUTE);f.enable()
  expect(f.p.claim(f.bot,false,f.now())).toBeUndefined()
  f.advance(10*MINUTE)
  expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
  expect(f.store.messages('b')).toHaveLength(1)
  const empty={...f.bot,botId:'empty',groupId:'empty-dm'}
  f.p.configure(empty,{enabled:true,timezone:'Asia/Shanghai',expectedRevision:0},f.now())
  f.advance(10*MINUTE);expect(f.p.claim(empty,false,f.now())).toBeUndefined()
})

test('a role context can support distinct topics and expires with its settings version',()=>{
 const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
 const refs=[{kind:'context' as const,id:'b',version:0}]
 const schedule=(topic:string)=>({kind:'schedule' as const,at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic,approach:'分享自己的观点',reason:'符合陪伴角色',refs,cadence:'high' as const})
 const plan=f.p.claim(f.bot,false,f.now())!
 f.p.commit(f.bot,plan,schedule('聊聊雨天适合听的音乐'),[],f.now())
 f.advance(5*MINUTE);const review=f.p.claim(f.bot,false,f.now())!
 const reply=f.p.commit(f.bot,review,{kind:'send'},['突然想到，雨天听爵士会很舒服。'],f.now())!
 f.p.sent(f.bot,reply,f.now());f.observe();f.advance(2*60*MINUTE)
 expect(()=>f.p.plan(f.bot,schedule('周末想尝试的电影'),f.now())).not.toThrow()
 f.store.saveSettings({...f.store.settings('b'),revision:1,profile:'改为严肃办公'})
 f.advance(5*MINUTE)
 expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})
test('a temporary lack of topics keeps a future review and records the actual outcome',()=>{
 const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
 const run=f.p.claim(f.bot,false,f.now())!
 f.p.commit(f.bot,run,{kind:'wait_user',reason:'眼下没合适话题'},[],f.now())
 expect(f.p.get(f.bot).decision.kind).toBe('review_at')
 const db=new (require('bun:sqlite').Database)(f.store.path)
 try {const saved=JSON.parse(db.query('SELECT body FROM proactive_runs WHERE id=?').get(run.id).body);expect(saved.outcome).toMatchObject({kind:'review_at',reason:'眼下没合适话题'});expect(saved.evaluatedAt).toBe(f.now())}finally{db.close()}
 f.advance(6*60*MINUTE);expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})
test('failed calls do not spend successful evaluation allowance and recover after bounded cooldown',()=>{
 const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
 for(let i=0;i<3;i++){const run=f.p.claim(f.bot,false,f.now())!;f.p.fail(f.bot,run,'provider offline',f.now());f.advance(60*MINUTE)}
 expect(f.p.get(f.bot).daily?.evaluations).toBe(0)
 expect(f.p.claim(f.bot,false,f.now())).toBeUndefined()
 f.advance(6*60*MINUTE);expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})
test('unanswered outreach backs off and ordinary visible results cannot shorten it',()=>{
 const f=fixture();const {reply}=dueReply(f);f.p.sent(f.bot,reply,f.now())
 const first=f.p.get(f.bot).nextCheckAt!
 expect(first).toBeGreaterThan(f.now())
 f.advance(MINUTE);f.p.observe(f.bot,'visible',f.now())
 expect(f.p.get(f.bot).nextCheckAt).toBeGreaterThanOrEqual(first)
 f.advance(first-f.now());expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})
test('frequency preferences survive restart and reject unknown values',()=>{
 const f=fixture();f.p.configure(f.bot,{enabled:true,timezone:'Asia/Shanghai',frequency:'high',expectedRevision:0},f.now())
 const reopened=new BotRuntimeStore(f.store.path)
 try {expect(reopened.proactive.view(f.bot).frequency).toBe('high')}finally{reopened.close()}
 expect(()=>f.p.configure(f.bot,{enabled:true,frequency:'unlimited' as any,expectedRevision:f.p.get(f.bot).revision},f.now())).toThrow()
})

test('restart migrates old parked states once while preserving explicit disable',()=>{
 const f=fixture();f.enable();f.observe()
 const db=new (require('bun:sqlite').Database)(f.store.path)
 try { db.query("UPDATE proactive_contacts SET body=json_set(json_remove(body,'$.nextCheckAt'),'$.decision.kind','wait_user') WHERE bot_id='b'").run() }finally{db.close()}
 f.p.recover(f.now())
 expect(f.p.get(f.bot).decision.kind).toBe('review_at')
 const at=f.p.get(f.bot).nextCheckAt;f.p.recover(f.now()+MINUTE)
 expect(f.p.get(f.bot).nextCheckAt).toBe(at)
 f.p.configure(f.bot,{enabled:false,expectedRevision:f.p.get(f.bot).revision},f.now());f.p.recover(f.now())
 expect(f.p.get(f.bot).decision.kind).toBe('disabled')
})
test('an explicit owner frequency overrides model cadence and exact recent topics stay deduplicated',()=>{
 const f=fixture();f.p.configure(f.bot,{enabled:true,timezone:'Asia/Shanghai',frequency:'low',expectedRevision:0},f.now());f.observe();f.advance(10*MINUTE)
 const plan=f.p.claim(f.bot,false,f.now())!
 const decision={kind:'schedule' as const,at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'雨天的音乐',approach:'随意聊',reason:'兴趣',cadence:'high' as const,refs:f.refs}
 f.p.commit(f.bot,plan,decision,[],f.now());f.advance(5*MINUTE)
 const run=f.p.claim(f.bot,false,f.now())!,reply=f.p.commit(f.bot,run,{kind:'send'},['听点爵士吧。'],f.now())!
 f.p.sent(f.bot,reply,f.now())
 expect(f.p.get(f.bot).nextCheckAt).toBe(f.now()+12*60*MINUTE)
 f.observe();f.advance(10*MINUTE)
 expect(()=>f.p.plan(f.bot,{...decision,at:new Date(f.now()+5*MINUTE).toISOString()},f.now())).toThrow('重复话题')
})

test('cancelling a queued outreach keeps a future planning opportunity without restarting',()=>{
 const f=fixture(),{reply}=dueReply(f)
 f.p.discard(f.bot,reply,f.now())
 expect(f.p.get(f.bot).decision.kind).toBe('review_at')
 f.advance(60*MINUTE);expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})
test('sending limits do not prevent planning after an owner reply',()=>{
 const f=fixture(),{reply}=dueReply(f);f.p.sent(f.bot,reply,f.now());f.observe();f.advance(10*MINUTE)
 expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('plan')
})

test('an accepted schedule can still be reviewed when planning allowance is exhausted',()=>{
 const f=fixture();f.enable();f.observe();f.advance(10*MINUTE)
 const db=new (require('bun:sqlite').Database)(f.store.path)
 try{db.query("UPDATE proactive_contacts SET body=json_set(body,'$.daily',json(?)) WHERE bot_id='b'").run(JSON.stringify({date:'2026-11-28',evaluations:15,sent:0}))}finally{db.close()}
 const run=f.p.claim(f.bot,false,f.now())!
 f.p.commit(f.bot,run,{kind:'schedule',at:new Date(f.now()+5*MINUTE).toISOString(),expiresAt:new Date(f.now()+60*MINUTE).toISOString(),topic:'音乐',approach:'分享',reason:'兴趣',refs:f.refs},[],f.now())
 f.advance(5*MINUTE);expect(f.p.claim(f.bot,false,f.now())?.kind).toBe('review')
})
