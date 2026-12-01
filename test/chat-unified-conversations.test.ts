import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { generateKeyPair, seal } from '../src/shared/crypto'

function fixture() {
  const dir = mkdtempSync(join(process.cwd(), '.chat-unified-'))
  const kp = generateKeyPair(), key = new Uint8Array(32).fill(5)
  const hub = new ChatHub({ cid: 'machine', privKey: kp.privateKey, pubKey: kp.publicKey, statePath: join(dir, 'state.json'), sendEnvelope: () => {} }) as any
  const seen: any[] = [], registered: any[] = [], history: any[] = []
  hub.runtime = { enabled: () => true, registerConversation: (_bot: string, c: any) => registered.push(c), receive: (_bot: string, m: any) => seen.push(m), observeConversationMessage: (_bot: string, m: any) => history.push(m) }
  hub.state.agents.A = { cwd: dir, joinedAt: 1, bot: { id: 'bot-a', sourceSessionId: 'source', dmGroupId: 'dm', policy: { ownerPhoneId: 'owner', revision: 1 } }, groups: { group: { memberId: 'a', groupName: 'work', lastReadSeq: 0 } } }
  hub.setKey('group', Buffer.from(key).toString('base64'))
  const members = [{ memberId: 'owner-seat', name: 'owner', human: true, phoneId: 'owner' }, { memberId: 'a', name: 'A', botId: 'bot-a', machineId: 'machine', ownerPhoneId: 'owner', protocol: 2, historyFromSeq: 10, roleRevision: 1, roleCt: Buffer.from(seal(key, new TextEncoder().encode(JSON.stringify({ role: '设计师', description: '设计页面' })))).toString('base64') }]
  const snapshot = { members, meta: { protocol: 2, name: 'work', createdBy: 'owner', membershipEpoch: 3, keyEpoch: 2, roleRevision: 1, keyRotationRequired: false }, historyIncomplete: false }
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  return { hub, seen, registered, history, snapshot, cleanup }
}
test('relay snapshot registers trusted group roles and history window', () => {
  const f = fixture()
  try {
    f.hub.captureBotMembers(f.hub.state.agents.A, 'group', f.snapshot)
    expect(f.registered[0]).toMatchObject({ id: 'group', kind: 'group', epoch: 3, fromSeq: 10, ownerPhoneId: 'owner', active: true })
    expect(f.registered[0].roles[0]).toMatchObject({ botId: 'bot-a', role: '设计师', description: '设计页面', revision: 1 })
    expect(f.registered[0].members).toEqual([{ memberId: 'owner-seat', name: 'owner', human: true }, { memberId: 'a', name: 'A', human: false, botId: 'bot-a', machineId: 'machine' }])
    expect(JSON.stringify(f.registered[0].members)).not.toContain('phoneId')
  } finally { f.cleanup() }
})
test('new runtime group message is durably handed off and not silently dropped', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    rec.groups.group.botQueue = [{ seq: 10, text: '检查页面', fromName: 'owner', fromHuman: true, fromMemberId: 'owner-seat', mentioned: true, createdAt: 100 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(f.seen).toHaveLength(1)
    expect(f.seen[0]).toMatchObject({ groupId: 'group', conversationEpoch: 3, mentioned: true, senderId: 'owner', createdAt: 100 })
    expect(rec.groups.group.botQueue).toHaveLength(0)
  } finally { f.cleanup() }
})

test('ordinary Bot history is indexed without entering the human work queue', () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.observeBotMessage(rec, 'group', { seq: 12, ts: 500, membershipEpoch: 3, from: { memberId: 'a' } }, '普通Bot发言')
    expect(f.history[0]).toMatchObject({ id: 'group:12', epoch: 3, activity: 'autonomous', author: 'bot' })
    expect(f.seen).toHaveLength(0)
  } finally { f.cleanup() }
})
test('runtime handoff failure keeps the group message queued for retry', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    f.hub.runtime.receive = () => { throw new Error('database unavailable') }
    rec.groups.group.botQueue = [{ seq: 10, text: '检查页面', fromHuman: true, fromMemberId: 'owner-seat', conversationEpoch: 3 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(rec.groups.group.botQueue).toHaveLength(1)
  } finally { f.cleanup() }
})

test('membership epoch change retains stale input for explicit recovery instead of executing it', async () => {
  const f = fixture()
  try {
    const rec = f.hub.state.agents.A
    f.hub.captureBotMembers(rec, 'group', f.snapshot)
    f.hub.refreshBotMembers = async () => {}
    rec.groups.group.botQueue = [{ seq: 10, text: '旧群指令', fromHuman: true, fromMemberId: 'owner-seat', conversationEpoch: 2 }]
    await f.hub.drainBotQueue('A', 'group')
    expect(f.seen).toHaveLength(0)
    expect(rec.groups.group.botQueue).toHaveLength(1)
  } finally { f.cleanup() }
})

test('入群身份验证异常返回明确失败，不拒绝Promise导致手机RPC超时', async () => {
  const f = fixture()
  try {
    f.hub.addAgentInner = async () => { throw new Error('新版群身份或主人不匹配') }
    expect(await f.hub.addAgent({ code: 'invite', name: 'A' }, 'owner')).toEqual({ ok: false, error: '新版群身份或主人不匹配' })
  } finally { f.cleanup() }
})

test('旧群明确提示需要新版群，不将协议缺失混报为身份错误', () => {
  const f = fixture()
  try {
    expect(() => f.hub.captureBotMembers(f.hub.state.agents.A, 'group', { ...f.snapshot, meta: { name: '旧测试群', createdBy: 'owner' } })).toThrow('旧协议群不支持数字人群聊，请使用新版 APP 新建群；成员显示已加入不代表数字人已启用')
    expect(f.registered).toHaveLength(0)
  } finally { f.cleanup() }
})

test('mixed role decryption records per-member readiness without private guidance fallback', () => {
 const f = fixture()
 try {
  const rec = f.hub.state.agents.A
  rec.bot.onboarding = { guidance: { role: 'PRIVATE ROLE', responsibilities: 'PRIVATE DUTIES' } }
  f.snapshot.members.push({ ...f.snapshot.members[1], memberId: 'bad', botId: 'bad-bot', name: 'Bad', roleCt: 'corrupt' } as any)
  f.hub.captureBotMembers(rec, 'group', f.snapshot)
  expect(f.registered[0].rolesReady).toBe(false)
  expect(f.registered[0].roles[0]).toMatchObject({ role: '设计师', description: '设计页面', publicReady: true })
  expect(f.registered[0].roles[1]).toMatchObject({ role: '', description: '', publicReady: false })
  expect(JSON.stringify(f.registered)).not.toContain('PRIVATE')
 } finally { f.cleanup() }
})
test('no public slot stays unset despite configured private onboarding', () => {
 const f = fixture()
 try {
  const rec = f.hub.state.agents.A
  rec.bot.onboarding = { guidance: { role: 'PRIVATE ROLE', responsibilities: 'PRIVATE DUTIES' } }
  Object.assign(f.snapshot.members[1], { roleCt: undefined, roleRevision: 0 })
  f.hub.captureBotMembers(rec, 'group', f.snapshot)
  expect(f.registered[0].roles[0]).toMatchObject({ role: '', description: '', publicReady: true })
  expect(JSON.stringify(f.registered)).not.toContain('PRIVATE')
 } finally { f.cleanup() }
})

test('public encrypted role survives registration, SQLite reload and member query with mixed slots', () => {
 const f=fixture(), rec=f.hub.state.agents.A
 const path=join(rec.cwd, 'runtime.sqlite')
 let store=new BotRuntimeStore(path)
 try {
  f.snapshot.members.push({ ...f.snapshot.members[1], memberId:'pending', botId:'pending', roleCt:undefined, roleRevision:1 } as any)
  f.hub.runtime.registerConversation=(_bot:string,c:any)=>store.conversations.save(c)
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  store.close(); store=new BotRuntimeStore(path)
  const result=store.conversations.publicMembers('bot-a','owner','group')
  expect(result).toMatchObject({completeness:'partial',members:[
   {human:true}, {role:'设计师',description:'设计页面',roleStatus:'set',descriptionStatus:'set'},
   {roleStatus:'unavailable',descriptionStatus:'unavailable'}]})
  expect(()=>store.conversations.publicMembers('bot-a','other-owner','group')).toThrow('无权访问')
  Object.assign(f.snapshot.members[1],{roleCt:undefined,roleRevision:0})
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(store.conversations.publicMembers('bot-a','owner','group',{memberId:'a'}).members[0]).toMatchObject({role:'',description:'',roleStatus:'unset',descriptionStatus:'unset'})
 } finally { store.close(); f.cleanup() }
})

function publishableSetup(role = '平台负责人', responsibilities = '开发与维护平台') {
 return { status:'ready', guidance:{role,responsibilities,scope:'PRIVATE SCOPE',exclusions:'PRIVATE EXCLUSIONS'}, identity:{gender:'PRIVATE IDENTITY'}, directory:'PRIVATE DIRECTORY', permissions:{execute:'PRIVATE PERMISSION'} }
}
function withoutGroupRole(f:ReturnType<typeof fixture>) {
 Object.assign(f.snapshot.members[1],{roleCt:undefined,roleRevision:0})
 f.hub.state.agents.A.bot.onboarding=publishableSetup()
}
test('public onboarding whitelist registers duties and survives SQLite reload',()=>{
 const f=fixture(),rec=f.hub.state.agents.A,path=join(rec.cwd,'public.sqlite')
 let store=new BotRuntimeStore(path)
 try {
  withoutGroupRole(f)
  f.hub.runtime.registerConversation=(_bot:string,c:any)=>store.conversations.save(c)
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  store.close();store=new BotRuntimeStore(path)
  const result=store.conversations.publicMembers('bot-a','owner','group')
  expect(result.members[1]).toMatchObject({role:'平台负责人',description:'开发与维护平台',roleStatus:'set',descriptionStatus:'set',roleSource:'onboarding_public'})
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
  expect(JSON.stringify(store.conversations.get('bot-a','group'))).not.toContain('PRIVATE')
 } finally {store.close();f.cleanup()}
})
test('public onboarding resolves peers by bot id and group seat, never display name',()=>{
 const f=fixture()
 try {
  withoutGroupRole(f)
  f.hub.state.agents.Peer={...f.hub.state.agents.A,bot:{...f.hub.state.agents.A.bot,id:'peer',onboarding:publishableSetup('运维','维护服务')},groups:{group:{memberId:'peer-seat',groupName:'work',lastReadSeq:0}}}
  f.snapshot.members.push({...f.snapshot.members[1],memberId:'peer-seat',botId:'peer',name:'A'} as any)
  f.hub.captureBotMembers(f.hub.state.agents.A,'group',f.snapshot)
  expect(f.registered[0].roles.map((r:any)=>[r.role,r.description])).toEqual([['平台负责人','开发与维护平台'],['运维','维护服务']])
 }finally{f.cleanup()}
})
test('public onboarding does not cross owner, machine, seat, readiness or retired boundaries',()=>{
 for(const change of [
  (f:any)=>{f.hub.state.agents.Peer.bot.onboarding={...publishableSetup(),status:'failed'}},
  (f:any)=>{f.hub.state.agents.Peer.bot.retirement={requestedAt:1}},
  (f:any)=>{f.hub.state.agents.Peer.bot.policy={ownerPhoneId:'other'}},
  (f:any)=>{f.snapshot.members[2].machineId='other-machine'},
  (f:any)=>{f.snapshot.members[2].ownerPhoneId='other-owner'},
  (f:any)=>{f.hub.state.agents.Peer.groups.group.memberId='other-seat'},
  (f:any)=>{f.hub.state.agents.Peer.bot.id='other-bot'},
 ]) {
  const f=fixture()
  try {
   withoutGroupRole(f)
   f.hub.state.agents.Peer={...f.hub.state.agents.A,bot:{...f.hub.state.agents.A.bot,id:'peer'},groups:{group:{memberId:'peer-seat',groupName:'work',lastReadSeq:0}}}
   f.snapshot.members.push({...f.snapshot.members[1],memberId:'peer-seat',botId:'peer',name:'A'} as any)
   change(f)
   f.hub.captureBotMembers(f.hub.state.agents.A,'group',f.snapshot)
   expect(f.registered[0].roles[1]).toMatchObject({role:'',description:''})
  } finally{f.cleanup()}
 }
})
test('explicit group role overrides onboarding; clear and damaged slots never fall back',()=>{
 const f=fixture()
 try{
  f.hub.state.agents.A.bot.onboarding=publishableSetup()
  const rec=f.hub.state.agents.A
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(f.registered.at(-1).roles[0]).toMatchObject({role:'设计师',description:'设计页面'})
  const key=new Uint8Array(32).fill(5)
  Object.assign(f.snapshot.members[1],{roleRevision:2,roleCt:Buffer.from(seal(key,new TextEncoder().encode(JSON.stringify({role:'',description:''})))).toString('base64')})
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(f.registered.at(-1).roles[0]).toMatchObject({role:'',description:'',publicReady:true})
  Object.assign(f.snapshot.members[1],{roleRevision:3,roleCt:'broken'})
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(f.registered.at(-1).roles[0]).toMatchObject({role:'',description:'',publicReady:false})
 }finally{f.cleanup()}
})
test('public onboarding preserves full configured lengths and independent missing fields',()=>{
 const f=fixture(),rec=f.hub.state.agents.A,store=new BotRuntimeStore(join(rec.cwd,'long.sqlite'))
 try{
  withoutGroupRole(f)
  rec.bot.onboarding=publishableSetup('岗'.repeat(200),'责'.repeat(700))
  f.hub.runtime.registerConversation=(_bot:string,c:any)=>store.conversations.save(c)
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(store.conversations.publicMembers('bot-a','owner','group').members[1]).toMatchObject({role:'岗'.repeat(200),description:'责'.repeat(700)})
  rec.bot.onboarding.guidance={role:'平台负责人',responsibilities:'',scope:'PRIVATE'}
  f.hub.captureBotMembers(rec,'group',f.snapshot)
  expect(store.conversations.publicMembers('bot-a','owner','group').members[1]).toMatchObject({roleStatus:'set',descriptionStatus:'unset'})
 }finally{store.close();f.cleanup()}
})

test('malformed or excessive public job fields are not truncated, inferred or replaced with private profile',()=>{
 for(const guidance of [null, {role:23,responsibilities:'x'}, {role:'x',responsibilities:[]}, {role:'x'.repeat(201),responsibilities:'y'}, {role:'x',responsibilities:'y'.repeat(701)}, {role:'x\0y',responsibilities:'y'}]) {
  const f=fixture()
  try {
   withoutGroupRole(f)
   f.hub.state.agents.A.bot.onboarding.guidance=guidance
   f.hub.captureBotMembers(f.hub.state.agents.A,'group',f.snapshot)
   expect(f.registered[0].roles[0]).toMatchObject({role:'',description:'',roleSource:'group_role'})
   expect(JSON.stringify(f.registered)).not.toContain('PRIVATE')
  }finally{f.cleanup()}
 }
})
