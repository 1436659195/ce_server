import { test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { PeerStore, type PeerTask, type PeerAuth } from '../src/cli/bot-runtime/peer'
import { CollaborationStore } from '../src/cli/bot-runtime/collaboration'

function fixture() {
  const db=new Database(':memory:')
  db.exec('CREATE TABLE tasks(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE inputs(id TEXT PRIMARY KEY,task_id TEXT,text TEXT)')
  const saveTask=(t:PeerTask)=>db.query('INSERT OR REPLACE INTO tasks VALUES(?,?)').run(t.id,JSON.stringify(t))
  const task=(id:string):PeerTask|undefined=>{const r=db.query('SELECT body FROM tasks WHERE id=?').get(id) as {body:string}|null;return r?JSON.parse(r.body):undefined}
  saveTask({id:'task-a',botId:'a',ownerPhoneId:'owner',groupId:'g',revision:1,active:true})
  let now=1000,exited=false,share=true
  const bindings={task,member:(gid:string,bot:string)=>gid==='g'?{machineId:`machine-${bot}`,epoch:1,active:true}:undefined,humanRoot:(source:string,id:string)=>source==='human-source'&&id==='task-a',canShare:()=>share,runExited:()=>exited,now:()=>now}
  const peer=new PeerStore(db,bindings)
  const root=()=>peer.start({id:'root',taskId:'task-a',sourceId:'human-source',actorBotId:'a'})
  const request=(id='request')=>peer.request({id,rootId:root().id,actorBotId:'a',helperBotId:'b',text:'请评审群内公开页面说明，不操作目录'})
  const auth=(botId:string,targetBotId:string):PeerAuth=>({botId,targetBotId,machineId:`machine-${botId}`,groupId:'g',epoch:1})
  const accept=(id='request')=>peer.acceptRequest(auth('a','b'),id,p=>{saveTask({id:'helper-'+id,botId:p.helperBotId,ownerPhoneId:p.ownerPhoneId,groupId:p.groupId,revision:1,active:true});return 'helper-'+id})
  return {db,peer,bindings,task,saveTask,root,request,auth,accept,setNow:(n:number)=>{now=n},exit:()=>{exited=true},private:()=>{share=false}}
}
test('public request creates a real Bot helper task and returns result to the original task once',()=>{
  const f=fixture();f.request();expect(f.peer.pendingDeliveries()[0]).toMatchObject({kind:'peer_request',targetBotId:'b',state:'pending'})
  const accepted=f.accept();expect(accepted.request.helperTaskId).toBe('helper-request');expect(f.accept().duplicate).toBe(true)
  f.peer.result({requestId:'request',resultId:'result',actorBotId:'b',helperTaskId:'helper-request',text:'布局中有两个需要修正的问题'})
  let calls=0
  const apply=(p:any)=>{calls++;f.db.query('INSERT INTO inputs VALUES(?,?,?)').run(p.result.id,p.taskId,p.result.text)}
  expect(f.peer.acceptResult(f.auth('b','a'),'request','result',apply)).toMatchObject({duplicate:false,deferred:false})
  expect(f.peer.acceptResult(f.auth('b','a'),'request','result',apply).duplicate).toBe(true)
  expect(calls).toBe(1);expect(f.db.query('SELECT task_id FROM inputs').get()).toEqual({task_id:'task-a'})
  expect(f.peer.pendingDeliveries()).toHaveLength(0)
})
test('authenticated sender, target and machine are checked before creating a helper',()=>{
  const f=fixture();f.request();let calls=0
  for(const auth of [{...f.auth('a','b'),botId:'owner'},{...f.auth('a','b'),machineId:'evil'},{...f.auth('a','b'),targetBotId:'c'},{...f.auth('a','b'),epoch:2}])expect(()=>f.peer.acceptRequest(auth,'request',()=>{calls++;return 'bad'})).toThrow()
  expect(calls).toBe(0)
})
test('public and directory collaboration share the existing human root budget',()=>{
  const f=fixture()
  const remote=new CollaborationStore(f.db,{task:id=>f.task(id),humanRoot:(source,actor,id)=>source==='human-source'&&actor==='owner'&&id==='task-a',now:()=>1000})
  remote.start({id:'canonical-remote-root',taskId:'task-a',sourceId:'human-source',actorPhoneId:'owner'})
  remote.propose({rootId:'canonical-remote-root',requestId:'remote-one',actorBotId:'a',taskId:'task-a',taskRevision:1,helperBotId:'z',beneficiaryBotId:'a',providerId:'provider',directory:'/work',operations:['read'],expiresAt:2000})
  expect(f.root().id).toBe('canonical-remote-root')
  for(let i=0;i<5;i++)f.request('p'+i)
  expect(()=>f.request('overflow')).toThrow(/额度/)
  expect(f.peer.root('canonical-remote-root')?.used).toBe(6)
  expect(f.request('p0').id).toBe('p0')
  expect(()=>f.peer.request({id:'p0',rootId:'canonical-remote-root',actorBotId:'a',helperBotId:'b',text:'改变原请求'})).toThrow(/范围/)
})
test('descendants require accepted parent and cannot return to a Bot already on the path',()=>{
  const f=fixture();f.request()
  expect(()=>f.peer.request({id:'child',rootId:'root',parentRequestId:'request',actorBotId:'b',helperBotId:'c',text:'检查公开说明'})).toThrow(/父协作/)
  f.accept()
  expect(()=>f.peer.request({id:'loop',rootId:'root',parentRequestId:'request',actorBotId:'b',helperBotId:'a',text:'请接力'})).toThrow(/循环/)
  const child=f.peer.request({id:'child',rootId:'root',parentRequestId:'request',actorBotId:'b',helperBotId:'c',text:'检查公开说明'})
  expect(child.depth).toBe(2)
  f.peer.acceptRequest(f.auth('b','c'),'child',()=>{f.saveTask({id:'helper-c',botId:'c',ownerPhoneId:'owner',groupId:'g',revision:1,active:true});return 'helper-c'})
  expect(()=>f.peer.request({id:'deep',rootId:'root',parentRequestId:'child',actorBotId:'c',helperBotId:'d',text:'继续检查'})).toThrow(/深度/)
})
test('await keeps slot until real run exit, then result can resume the same task',()=>{
  const f=fixture();f.request();f.accept();f.peer.beginWait('request','a','task-a','run-a')
  expect(()=>f.peer.confirmExit('request')).toThrow(/退出/)
  f.peer.result({requestId:'request',resultId:'result',actorBotId:'b',helperTaskId:'helper-request',text:'完成'})
  let resumed=0
  expect(f.peer.acceptResult(f.auth('b','a'),'request','result',()=>{resumed++}).deferred).toBe(true)
  expect(resumed).toBe(0);f.exit();f.peer.confirmExit('request')
  f.peer.acceptResult(f.auth('b','a'),'request','result',p=>{expect(p.taskId).toBe('task-a');resumed++})
  expect(resumed).toBe(1)
})
test('cancel is persistent, invalidates late results and emits explicit helper cancellation',()=>{
  const f=fixture();f.request();f.accept();f.peer.cancelRoot('root','a')
  const recovered=new PeerStore(f.db,f.bindings)
  expect(recovered.get('request')?.state).toBe('cancelled')
  expect(()=>recovered.result({requestId:'request',resultId:'late',actorBotId:'b',helperTaskId:'helper-request',text:'迟到'})).toThrow(/失效|不可用/)
  let stopped=0;recovered.acceptCancel(f.auth('a','b'),'request',()=>{stopped++});recovered.acceptCancel(f.auth('a','b'),'request',()=>{stopped++})
  expect(stopped).toBe(1)
})
test('appends preserve collaboration but stopping work and deadlines expire it after restart',()=>{
  const f=fixture();f.request();f.saveTask({...f.task('task-a')!,revision:2})
  expect(f.peer.recover()).toEqual([])
  f.saveTask({...f.task('task-a')!,active:false})
  expect(f.peer.recover()[0]?.state).toBe('cancelled')
  const g=fixture();g.request();g.setNow(601001);expect(g.peer.recover()[0]?.state).toBe('expired')
  expect(()=>g.root()).toThrow(/期限|改变/)
})
test('callback writes roll back with peer receipt and retries can create exactly one helper',()=>{
  const f=fixture();f.request()
  expect(()=>f.peer.acceptRequest(f.auth('a','b'),'request',()=>{f.db.query('INSERT INTO inputs VALUES(?,?,?)').run('temp','task-a','temporary');throw new Error('failure')})).toThrow('failure')
  expect(f.db.query('SELECT COUNT(*) AS n FROM inputs').get()).toEqual({n:0})
  expect(f.peer.get('request')?.state).toBe('reserved');expect(f.accept().duplicate).toBe(false)
})
test('private materials and absent human roots cannot become public peer requests',()=>{
  const f=fixture();f.private();expect(()=>f.root()).toThrow(/公开/)
  const g=fixture();expect(()=>g.peer.start({id:'r',taskId:'task-a',sourceId:'bot-claim',actorBotId:'a'})).toThrow(/人类/)
})
test('network acknowledgement does not pretend helper acceptance; persistent outbox retries same ID',()=>{
  const f=fixture();f.request();const d=f.peer.pendingDeliveries()[0]!
  f.peer.delivered(d.id);expect(f.peer.get('request')?.state).toBe('reserved');expect(f.peer.pendingDeliveries()).toHaveLength(0)
  f.setNow(31001);const reopened=new PeerStore(f.db,f.bindings)
  expect(reopened.pendingDeliveries()[0]).toMatchObject({id:d.id,attempts:1,state:'sent'})
})

test('public result receipt and task continuation roll back together on write failure',()=>{
  const f=fixture();f.request();f.accept();f.peer.result({requestId:'request',resultId:'result',actorBotId:'b',helperTaskId:'helper-request',text:'公开结论'})
  expect(()=>f.peer.acceptResult(f.auth('b','a'),'request','result',()=>{f.db.query('INSERT INTO inputs VALUES(?,?,?)').run('temporary','task-a','result');throw new Error('commit failed')})).toThrow('commit failed')
  expect(f.peer.get('request')?.state).toBe('result_ready')
  expect(f.db.query('SELECT COUNT(*) AS n FROM inputs').get()).toEqual({n:0})
  expect(f.peer.acceptResult(f.auth('b','a'),'request','result',()=>{}).duplicate).toBe(false)
})

import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { mkdtempSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'

test('runtime store preserves Bot authorship, public provenance and one original-task continuation', () => {
  const dir = mkdtempSync(resolve('.task-unified/peer-store-'))
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  try {
    const roles = ['a', 'b'].map(botId => ({ botId, memberId: `member-${botId}`, machineId: `machine-${botId}`, name: botId, role: '评审', description: '公开资料评审', revision: 1 }))
    for (const botId of ['a', 'b']) store.conversations.save({ id: 'g', botId, kind: 'group', name: '产品群', ownerPhoneId: 'owner', epoch: 1, revision: 1, active: true, fromSeq: 10, roles })
    const source = store.receive({ botId: 'a', groupId: 'g', seq: 11, senderId: 'owner', memberId: 'owner-member', text: '请评审页面', createdAt: 1000, conversationEpoch: 1 })
    store.conversations.source({ id: source.id, botId: 'a', version: 1, audiences: ['owner', 'g@1'], dependencies: [], valid: true })
    const task = store.acceptWork({ inputId: source.id, newCase: { title: '页面', object: '页面', goal: '评审' }, goal: '评审页面', acceptance: [], mandate: { ownerPhoneId: 'owner', policyRevision: 1, directory: dir, allowedOps: ['read'], exclusions: [], mode: 'assess' }, replies: [] })
    const root = store.peers.start({ id: 'root', taskId: task.id, sourceId: source.id, actorBotId: 'a' })
    const request = store.peers.request({ id: 'request', rootId: root.id, actorBotId: 'a', helperBotId: 'b', text: '检查公开页面说明' })
    const helper: RuntimeBot = { botId: 'b', name: 'b', groupId: 'dm-b', ownerPhoneId: 'owner', sourceCwd: dir, directory: dir, platform: 'codex', policyRevision: 2, commandSandbox: true, permissions: { version: 1, directory: '.', read: 'allow', create: 'deny', edit: 'deny', delete: 'deny', execute: 'deny', commanders: 'owner', allowedPhoneIds: [] } }
    const auth = (botId: string, targetBotId: string): PeerAuth => ({ botId, targetBotId, machineId: `machine-${botId}`, groupId: 'g', epoch: 1 })
    const accepted = store.peers.acceptRequest(auth('a', 'b'), request.id, p => store.acceptPeerWork(p, helper).id)
    const helperTask = store.task(accepted.request.helperTaskId!)!
    const helperOrigin = store.inbox(helperTask.originInputId)!
    expect(helperOrigin).toMatchObject({ author: 'bot', senderId: 'a', peerRequestId: 'request', rootSourceId: source.id, sourceSeq: 11 })
    expect(helperTask.mandate).toMatchObject({ ownerPhoneId: 'owner', policyRevision: 2, allowedOps: ['read'], mode: 'assess' })
    expect(store.peers.acceptRequest(auth('a', 'b'), request.id, () => { throw new Error('duplicate') }).duplicate).toBe(true)
    store.peers.result({ requestId: request.id, resultId: 'result', actorBotId: 'b', helperTaskId: helperTask.id, text: '说明中有两个问题' })
    store.peers.acceptResult(auth('b', 'a'), request.id, 'result', p => { store.acceptPeerResult(p) })
    const input = store.inputs(task.id)[0]!
    expect(input).toMatchObject({ author: 'bot', peerRequestId: request.id, taskId: task.id, text: '说明中有两个问题', revision: task.revision })
    expect(store.inbox(input.inboxId)).toMatchObject({ author: 'bot', senderId: 'b', sourceSeq: 11 })
    expect(store.tasks()).toHaveLength(2)
    store.peers.acceptResult(auth('b', 'a'), request.id, 'result', () => { throw new Error('duplicate') })
    expect(store.inputs(task.id)).toHaveLength(1)
    expect(store.conversations.canUse('a', input.inboxId, 'g@1')).toBe(true)
    const sourcePolicy = store.conversations.policy('a', source.id)!
    store.conversations.source({ ...sourcePolicy, version: sourcePolicy.version + 1, valid: false })
    expect(store.conversations.canUse('b', helperOrigin.id, 'g@1')).toBe(false)
    expect(store.conversations.canUse('a', input.inboxId, 'g@1')).toBe(false)
    store.purgeBot('a')
    expect(store.peers.list()).toHaveLength(0)
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a stopped helper cannot create a descendant and a completed request cannot reopen waiting', () => {
  const f = fixture()
  f.request(); f.accept()
  f.saveTask({ ...f.task('helper-request')!, active: false })
  expect(() => f.peer.request({ id: 'child', rootId: 'root', parentRequestId: 'request', actorBotId: 'b', helperBotId: 'c', text: '继续评审' })).toThrow(/父协作|停止/)
  f.saveTask({ ...f.task('helper-request')!, active: true })
  f.peer.result({ requestId: 'request', resultId: 'result', actorBotId: 'b', helperTaskId: 'helper-request', text: '完成' })
  f.peer.acceptResult(f.auth('b', 'a'), 'request', 'result', () => {})
  expect(() => f.peer.beginWait('request', 'a', 'task-a', 'late-run')).toThrow(/完成|等待/)
})

test('a stopped local parent fences its already reserved second-layer request',()=>{
 const f=fixture();f.request();f.accept()
 f.peer.request({id:'child',rootId:'root',parentRequestId:'request',actorBotId:'b',helperBotId:'c',text:'公开检查'})
 f.saveTask({...f.task('helper-request')!,active:false})
 expect(()=>f.peer.requireCurrent('child')).toThrow(/父协作/)
 expect(f.peer.recover().map(p=>p.id)).toContain('child')
})
