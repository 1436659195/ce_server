import { routerCall } from './helpers/router-decision'
import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot, RuntimeReply } from '../src/cli/bot-runtime/types'
import type { CodexTurn } from '../src/cli/bot-runtime/codex'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
async function until(check: () => boolean) { for (let i=0; i<300 && !check(); i++) await Bun.sleep(5); expect(check()).toBe(true) }
function fixture(seed?: (path: string) => void, bubbleGapMs = 0, acceptance: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ce-router-outlet-'))
  seed?.(join(dir, 'runtime.sqlite'))
  const store = new BotRuntimeStore(join(dir,'runtime.sqlite'))
  const bot: RuntimeBot = { botId:'b', name:'小林', groupId:'dm', ownerPhoneId:'owner', platform:'codex', sourceCwd:dir, directory:dir, policyRevision:1, commandSandbox:false,
    permissions:{version:1,directory:'.',read:'allow',create:'allow',edit:'allow',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]} }
  store.saveSettings({...store.settings('b'),mode:'router-worker',revision:1,profile:'负责运维，跟用户自然聊天。'})
  const sent: RuntimeReply[]=[]
  const interrupted:string[]=[]
  const turns: Array<{context:any; call:(tool:string,args:Record<string,unknown>)=>Promise<any>; decide:(args:Record<string,unknown>)=>Promise<any>;finish:(status?:string)=>void}>=[]
  const workerContexts: any[]=[]
  let offline=false
  const service = new BotRuntimeService({store,rootDir:dir,routerQuietMs:0,bubbleGapMs,getBot:()=>bot,
    sendReply:async r=>{if(offline) throw new Error('offline');sent.push(r)},checkAccess:async()=>{throw new Error('no work')},openTools:()=>{throw new Error('no work')},
    createClient:(role,options)=>{
      if(role==='worker') {
        let finish: ((v:CodexTurn)=>void)|undefined
        return {initialize:async()=>{},startThread:async()=> 'worker-thread',resumeThread:async id=>id,
          startTurn:async(threadId,text)=>{workerContexts.push(JSON.parse(text));return{threadId,turnId:'worker-turn',done:new Promise<CodexTurn>(resolve=>{finish=resolve})}},
          steer:async()=>'',interrupt:async()=>{finish?.({id:'worker-turn',status:'interrupted'})},close:async()=>{finish?.({id:'worker-turn',status:'interrupted'})}}
      }
      expect(role).toBe('router'); let finish:((v:CodexTurn)=>void)|undefined
      return {initialize:async()=>{},startThread:async()=> 'thread',resumeThread:async id=>id,
        startTurn:async(threadId,text)=>{
          const turnId=`turn-${turns.length}`;const done=new Promise<CodexTurn>(r=>{finish=r});const resolve=finish!
          turns.push({context:JSON.parse(text),call:(tool,args)=>options.onToolCall({threadId,turnId,callId:turnId,tool,arguments:args}),decide:args=>options.onToolCall({threadId,turnId,callId:turnId,tool:'router_decide',arguments:routerCall({action:'reply',feasibility:'can',...args})}),finish:(status='completed')=>resolve({id:turnId,status})})
          return{threadId,turnId,done}
        },steer:async()=>'',interrupt:async(_,id)=>{interrupted.push(id);finish?.({id,status:'interrupted'})},close:async()=>{finish?.({id:'closed',status:'interrupted'})}}
    }})
  let seq=0
  const send=(text:string)=>service.receive('b',{groupId:'dm',seq:++seq,text,senderId:'owner',memberId:'om',createdAt:Date.now()})
  const origin=store.receive({botId:'b',groupId:'dm',seq:++seq,text:'示例引擎是什么，和示例控制台什么关系',senderId:'owner',memberId:'om',createdAt:Date.now()})
  const task=store.acceptWork({inputId:origin.id,newCase:{title:'产品关系',object:'示例引擎',goal:'理解产品'},goal:origin.text,acceptance,replies:[],mandate:{ownerPhoneId:'owner',policyRevision:1,directory:dir,allowedOps:['read'],exclusions:[],mode:'execute'}})
  store.updateTask(task.id,{state:'running'})
  const output=(text='示例引擎是语义引擎，示例控制台是管理平台。来源：内部资料§3.4。',extra:Partial<RuntimeReply>={})=>{
    if(extra.purpose==='result') store.updateTask(task.id,{state:'completed',review:{state:'pending',rounds:store.task(task.id)?.review?.rounds??0}})
    return store.reply({botId:'b',groupId:'dm',author:'worker',purpose:'answer',text,policyRevision:1,inputId:origin.id,taskId:task.id,taskRevision:store.task(task.id)!.revision,key:crypto.randomUUID(),...extra})
  }
  cleanups.push(async()=>{await service.close();store.close();rmSync(dir,{recursive:true,force:true})})
  return{store,bot,task,origin,service,sent,turns,interrupted,workerContexts,send,output,setOffline:(v:boolean)=>{offline=v}}
}

test('提交成功后结束多余生成，校验失败仍能修正，下一轮正常接话',async()=>{
  const f=fixture()
  f.output('核对完毕。',{purpose:'result'})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({replies:[]})).rejects.toThrow(/反思/)
  await new Promise<void>(resolve=>setImmediate(resolve))
  expect(f.interrupted).toEqual([])
  await f.turns[0].decide({replies:['已核实。']})
  await until(()=>f.interrupted.length===1)
  f.send('还在吗');await until(()=>f.turns.length===2)
  await f.turns[1].decide({replies:['在。']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
  expect(f.interrupted).toEqual(['turn-0'])
  expect(f.sent.map(r=>r.text)).toEqual(['已核实。','在。'])
})

test.each([undefined, 'files'] as const)('task_inspect 披露原交付要求 %s，旧任务保持未知',async delivery=>{
  const f=fixture(undefined,0,['交付 TXT 文件'])
  f.store.updateTask(f.task.id,{delivery})
  f.send('核对一下原来的交付要求')
  await until(()=>f.turns.length===1)
  const detail=await f.turns[0].call('task_inspect',{taskId:f.task.id})
  expect(detail.delivery).toBe(delivery)
  expect(detail.acceptance).toEqual(['交付 TXT 文件'])
  await f.turns[0].decide({replies:['原要求是交付 TXT 文件。']});f.turns[0].finish()
})

test('Worker内部原文不能直发，必须经同一个Router生成对外回复',async()=>{
  const f=fixture();const source=f.output()
  expect(f.service.maySend(source)).toBe(false)
  await f.service.flush('b');expect(f.sent).toHaveLength(0)
  await until(()=>f.turns.length===1)
  expect(f.turns[0].context.workerMessage).toMatchObject({id:source.id,text:source.text})
  expect(f.turns[0].context.currentMessages).toEqual([])
  expect(f.turns[0].context.reflection).toBeUndefined()
  await f.turns[0].decide({workerReplyId:source.id,replies:['示例引擎负责理解用户的话，示例控制台是使用它的管理平台。']});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  expect(f.sent[0]).toMatchObject({author:'router',sourceReplyId:source.id,taskId:f.task.id,purpose:'answer',inputId:f.origin.id})
  expect(f.sent[0].text).not.toContain('来源')
  expect(f.store.replies('b').find(r=>r.id===source.id)).toMatchObject({state:'routed',text:source.text})
})

test('文件引用由宿主绑定到前台输出，模型不能用空气泡吞掉文件',async()=>{
  const f=fixture();f.store.saveArtifact({id:'artifact-a',botId:'b',caseId:f.task.caseId,taskId:f.task.id,title:'报告',mime:'text/html',path:join(f.bot.directory,'report.html'),size:20,hash:'hash',revision:1,createdAt:Date.now()})
  const source=f.output('报告已完成，实际文件已导出。',{purpose:'result',artifactIds:['artifact-a']})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({workerReplyId:source.id,replies:[]})).rejects.toThrow(/文件|附件/)
  await f.turns[0].decide({workerReplyId:source.id,replies:['**报告好了。**','文件在这里。']});f.turns[0].finish()
  await until(()=>f.sent.length===2)
  expect(f.sent[0].text).toBe('报告好了。')
  expect(f.sent.flatMap(r=>r.artifactIds??[])).toEqual(['artifact-a'])
  expect(f.sent.every(r=>r.author==='router'&&r.sourceReplyId===source.id)).toBe(true)
  expect(f.sent.every(r=>r.format==='plain')).toBe(true)
  expect(f.store.task(f.task.id)?.review?.state).toBe('approved')
})

test('执行失败必须由前台明确告知，不能静默丢弃',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'failed'})
  const source=f.output('任务未完成：会话恢复失败。',{purpose:'unable'})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.reflection).toContain('Report the failure')
  await expect(f.turns[0].decide({workerReplyId:source.id,replies:[],basis:'无需告知'})).rejects.toThrow(/失败/)
  await f.turns[0].decide({workerReplyId:source.id,replies:['任务未完成，会话恢复失败。']});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  expect(f.sent[0]).toMatchObject({purpose:'unable',taskId:f.task.id,sourceReplyId:source.id})
})

test('必要问题必须由前台提出并保留questionId，不能静默丢弃',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:'q1',text:'报告给谁看？',options:['技术','业务'],createdAt:Date.now()}})
  const source=f.output('报告面向技术人员还是业务人员？',{purpose:'question',questionId:'q1'})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({workerReplyId:source.id,replies:[]})).rejects.toThrow(/必要问题/)
  await f.turns[0].decide({workerReplyId:source.id,replies:['这份报告是给技术同事还是业务同事看的？']});f.turns[0].finish()
  await until(()=>f.sent.length===1);expect(f.sent[0]).toMatchObject({author:'router',questionId:'q1',purpose:'question'})
})

test('整理Worker结果时有新消息，旧表达失效后带上用户原话重新判断',async()=>{
  const f=fixture();const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  const message=f.send('只用一句话说它们的关系')
  expect(await f.turns[0].decide({workerReplyId:source.id,replies:['旧回复']})).toMatchObject({superseded:true});f.turns[0].finish()
  await until(()=>f.turns.length===2)
  expect(f.turns[1].context.currentMessages[0].id).toBe(message.id)
  expect(f.turns[1].context.workerMessage.id).toBe(source.id)
  await f.turns[1].decide({workerReplyId:source.id,workerReplyIndexes:[0],replies:['示例控制台是使用示例引擎语义引擎的管理平台。']});f.turns[1].finish()
  await until(()=>f.sent.length===1);expect(f.store.inbox(message.id)?.state).toBe('routed')
})

test('内部Worker结果不能当新用户命令派工',async()=>{
  const f=fixture();const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({action:'start',workerReplyId:source.id,replies:['再派一个'],delivery:'chat',goal:'重复工作',newCase:{title:'重复',object:'重复',goal:'重复'},allowedOps:['read']})).rejects.toThrow(/内部|用户/)
  expect(f.store.tasks('b')).toHaveLength(1);expect(f.sent).toHaveLength(0)
})

test('前台失败保留Worker原文，不退回直发；新用户输入可以触发重试',async()=>{
  const f=fixture();const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  f.turns[0].finish('failed');await until(()=>!!f.store.settings('b').error)
  expect(f.sent).toHaveLength(0);expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('pending')
  f.send('刚才的结果呢');await until(()=>f.turns.length===2)
  await f.turns[1].decide({workerReplyId:source.id,workerReplyIndexes:[0],replies:['示例引擎是语义引擎，示例控制台是用它的管理平台。']});f.turns[1].finish()
  await until(()=>f.sent.length===1)
})

test('前台生成后的网络重试保持相同编号，不再调用模型',async()=>{
  const f=fixture();f.setOffline(true);const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  await f.turns[0].decide({workerReplyId:source.id,replies:['查清楚了，示例控制台使用示例引擎提供语义理解。']});f.turns[0].finish()
  await until(()=>f.store.replies('b').some(r=>r.author==='router'&&!!r.attemptedAt))
  const pending=f.store.pendingReplies('b').find(r=>r.author==='router')!
  f.setOffline(false);await f.service.flush('b')
  expect(f.sent.map(r=>r.id)).toEqual([pending.id]);expect(f.turns).toHaveLength(1)
})

test('Worker结果到达时废弃尚未提交的旧前台表达，合并用户消息与结果',async()=>{
  const f=fixture();const input=f.send('结果出来了吗');await until(()=>f.turns.length===1)
  const source=f.output();await f.service.flush('b')
  expect(await f.turns[0].decide({replies:['旧的等待回复']})).toMatchObject({superseded:true});f.turns[0].finish()
  await until(()=>f.turns.length===2)
  expect(f.turns[1].context.currentMessages[0].id).toBe(input.id)
  await f.turns[1].decide({workerReplyId:source.id,workerReplyIndexes:[0],replies:['结果有了，示例控制台使用示例引擎。']});f.turns[1].finish()
  await until(()=>f.sent.length===1);expect(f.sent[0].text).not.toContain('等待')
})

function groupConversation(f: ReturnType<typeof fixture>) {
  f.service.configureGroupChat({verifyGroupObservation:()=>true,publishActivity:async()=>{}})
  f.service.registerConversation('b',{id:'group',botId:'b',kind:'group',name:'产品群',ownerPhoneId:'owner',epoch:1,revision:1,active:true,fromSeq:0,roles:[],recipientIds:['om']})
  let seq=0
  return (text:string)=>f.service.receive('b',{groupId:'group',seq:++seq,text,senderId:'owner',memberId:'om',author:'human',sourceMessageRef:`group:${seq}`,groupAddressing:{botIds:['b'],all:false},createdAt:Date.now()})
}

test('私聊Worker结果反复刷新不会废弃无关群聊，群消息和私聊结果都能送达',async()=>{
  const f=fixture();const sendGroup=groupConversation(f)
  const input=sendGroup('群里的问题请先答复');await until(()=>f.turns.length===1)
  const source=f.output('私聊调查已经完成',{purpose:'result'})
  for(let i=0;i<3;i++)await f.service.flush('b')
  expect(f.turns[0].context.workerMessage).toBeNull()
  expect(await f.turns[0].decide({replies:['群里的问题收到。']})).toMatchObject({accepted:true})
  f.turns[0].finish()
  await until(()=>f.turns.length===2)
  expect(f.turns[1].context.currentMessages).toEqual([])
  expect(f.turns[1].context.workerMessage.id).toBe(source.id)
  await f.turns[1].decide({workerReplyId:source.id,replies:['私聊调查结果已经完成。']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
  expect(f.sent.map(r=>({groupId:r.groupId,text:r.text}))).toEqual([
    {groupId:'group',text:'群里的问题收到。'},
    {groupId:'dm',text:'私聊调查结果已经完成。'},
  ])
  expect(f.store.inbox(input.id)?.state).toBe('routed')
  expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('routed')
  expect(f.turns).toHaveLength(2)
})

test('另一会话的高优先Worker问题不会遮住当前会话的结果合流',async()=>{
  const f=fixture();const sendGroup=groupConversation(f)
  const origin=f.store.receive({botId:'b',groupId:'group',seq:100,text:'调查群内事项',senderId:'owner',memberId:'om',author:'human',sourceMessageRef:'group:100',conversationEpoch:1,createdAt:Date.now()})
  const task=f.store.acceptWork({inputId:origin.id,newCase:{title:'群内事项',object:'产品',goal:'调查'},goal:origin.text,acceptance:[],replies:[],mandate:f.task.mandate})
  f.store.updateTask(task.id,{state:'completed',review:{state:'pending',rounds:0}})
  const source=f.store.reply({botId:'b',groupId:'group',conversationEpoch:1,author:'worker',purpose:'result',text:'群内调查完成',policyRevision:1,inputId:origin.id,taskId:task.id,taskRevision:task.revision,key:'group-result'})
  f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:'dm-question',text:'私聊报告给谁看？',options:[],createdAt:Date.now()}})
  const question=f.output('私聊报告给谁看？',{purpose:'question',questionId:'dm-question'})
  const input=sendGroup('群内调查有结果了吗');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.workerMessage?.id).toBe(source.id)
  for(let i=0;i<3;i++)await f.service.flush('b')
  expect(await f.turns[0].decide({workerReplyId:source.id,workerReplyIndexes:[0],replies:['群内调查已经完成。']})).toMatchObject({accepted:true})
  f.turns[0].finish();await until(()=>f.turns.length===2)
  expect(f.turns[1].context.workerMessage.id).toBe(question.id)
  await f.turns[1].decide({workerReplyId:question.id,replies:['私聊报告是给谁看的？']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
  expect(f.sent.map(r=>r.groupId)).toEqual(['group','dm'])
  expect(f.store.inbox(input.id)?.state).toBe('routed')
  expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('routed')
  expect(f.store.replies('b').find(r=>r.id===question.id)?.state).toBe('routed')
  expect(f.turns).toHaveLength(2)
})

test('用户回答必要问题后，整理中的旧问题失效并按新消息重新判断',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:'q1',text:'给谁看',options:[],createdAt:Date.now()}})
  const source=f.output('给谁看？',{purpose:'question',questionId:'q1'})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  const answer=f.store.receive({botId:'b',groupId:'dm',seq:50,senderId:'owner',memberId:'om',text:'给技术同事',createdAt:Date.now()})
  f.store.acceptInput({inputId:answer.id,taskId:f.task.id,expectedRevision:1,kind:'answer',replies:[]})
  expect(await f.turns[0].decide({workerReplyId:source.id,replies:['给谁看？']})).toMatchObject({superseded:true});f.turns[0].finish()
  await until(()=>f.store.replies('b').find(r=>r.id===source.id)?.state==='cancelled')
  expect(f.sent).toEqual([])
})

test('合并处理新指令时，若会吞掉附件必须回滚工单与原输入',async()=>{
  const f=fixture();const source=f.output('附件报告已生成',{purpose:'result',artifactIds:['file-1']})
  const input=f.send('再调查另一个问题');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({workerReplyId:source.id,workerReplyIndexes:[],action:'start',delivery:'chat',newCase:{title:'新问题',object:'对象B',goal:'调查'},goal:'调查新问题',allowedOps:['read'],replies:[]})).rejects.toThrow(/附件|文件/)
  expect(f.store.tasks('b')).toHaveLength(1);expect(f.store.inbox(input.id)?.state).toBe('pending')
  expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('pending')
})

test('同轮新任务的接话不能代替已有任务的交付反馈',async()=>{
  const f=fixture(),source=f.output('已核对两者的关系。',{purpose:'result'})
  f.send('另外调查一下产品 B');await until(()=>f.turns.length===1)
  const start={action:'start',delivery:'chat',newCase:{title:'产品 B',object:'产品 B',goal:'调查'},goal:'调查产品 B',allowedOps:['read']}
  const turn=f.turns[0]
  await expect(turn.decide({...start,replies:['我来查 B。'],workerReplyIndexes:[],basis:'先处理新需求'})).rejects.toThrow(/workerReplyIndexes/)
  expect(f.store.task(f.task.id)?.review?.state).toBe('pending')
  await turn.decide({...start,replies:['控制台调用了引擎。','我来查 B。'],workerReplyIndexes:[0]});turn.finish()
  await until(()=>f.sent.length===2)
  expect(f.sent.map(r=>r.sourceReplyId)).toEqual([source.id,undefined])
})

test('长需求保留原话和最新限制，进度追问只随对应的回答返回',async()=>{
  const f=fixture()
  const add=(seq:number,text:string,kind:'append'|'ask_worker')=>{
    const input=f.store.receive({...f.origin,seq,text})
    return f.store.acceptInput({inputId:input.id,taskId:f.task.id,expectedRevision:seq-1,kind,replies:[]})
  }
  add(2,'资料'.repeat(1000)+'仅分析，不改文件。','append')
  const status=add(3,'现在查到哪里了？','ask_worker')
  f.output('正在核对资料。',{inputId:status.inboxId})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.workerMessage.request).toBe(status.text)
  await f.turns[0].decide({replies:['我还在核对资料。']});f.turns[0].finish()
  f.output('已核对。',{purpose:'result'})
  await f.service.flush('b');await until(()=>f.turns.length===2)
  const {request}=f.turns[1].context.workerMessage
  expect(request).toHaveLength(1600)
  expect(request.startsWith(f.origin.text)).toBe(true)
  expect(request.endsWith('仅分析，不改文件。')).toBe(true)
  await expect(f.turns[1].decide({replies:[],basis:'已经报告过进度'})).rejects.toThrow(/反思/)
  await f.turns[1].decide({replies:['已核实两者关系，没有改动文件。']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
})

test('新话不能取消尚未送出的执行失败提示',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'failed'})
  const source=f.output('任务未完成。',{purpose:'unable'})
  f.store.presentWorkerReply('b',source.id,['任务未完成。'],'')
  const delivery=f.store.pendingReplies('b')[0]
  f.send('哈哈');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({replies:[],cancelReplyIds:[delivery.id]})).rejects.toThrow(/取消/)
  expect(f.store.pendingReplies('b').some(r=>r.id===delivery.id)).toBe(true)
})

test('新话不能取消尚未送出的必要问题与文件气泡',async()=>{
  const f=fixture();f.setOffline(true)
  const source=f.output('报告准备好了',{purpose:'result',artifactIds:['file-1']})
  // 让新输入先暂停发送，再由Router判断旧气泡；无需模拟网络请求。
  f.store.presentWorkerReply('b',source.id,['文件在这。'],'')
  const delivery=f.store.pendingReplies('b')[0]
  f.send('哈哈');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({replies:[],cancelReplyIds:[delivery.id]})).rejects.toThrow(/取消/)
  expect(f.store.pendingReplies('b').some(r=>r.id===delivery.id)).toBe(true)
})

test('内部长结果保留证据，前台Worker文字允许Markdown且保留原文8000字上限',async()=>{
  const f=fixture();const source=f.output('事实及证据。'.repeat(50))
  await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.workerMessage.text).toBe(source.text)
  await expect(f.turns[0].decide({workerReplyId:source.id,replies:['字'.repeat(4500),'字'.repeat(4500)]})).rejects.toThrow(/过长/)
  expect(()=>f.output('字'.repeat(4001))).toThrow(/4000/)
  const text='**结论**\n\n'+'字'.repeat(600)
  await f.turns[0].decide({workerReplyId:source.id,replies:[text]});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  expect(f.sent[0]).toMatchObject({text,format:'markdown',sourceReplyId:source.id})
})

test('上一轮使用过Worker后，下一轮普通回复独立判断纯文本与Markdown且不继承sourceReplyId',async()=>{
  const f=fixture();const source=f.output()
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await f.turns[0].decide({workerReplyId:source.id,replies:['**结论**\n示例控制台使用示例引擎。']});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  const input=f.send('谢谢，你还在吗');await until(()=>f.turns.length===2)
  expect(f.turns[1].context.workerMessage).toBeNull()
  await f.turns[1].decide({replies:['在的。']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
  expect(f.sent[1]).toMatchObject({text:'在的。',format:'plain',inputId:input.id})
  expect(f.sent[1].sourceReplyId).toBeUndefined()
  const input2=f.send('列出几点说明');await until(()=>f.turns.length===3)
  await f.turns[2].decide({replies:['- 第一点说明\n- 第二点说明']});f.turns[2].finish()
  await until(()=>f.sent.length===3)
  expect(f.sent[2]).toMatchObject({text:'- 第一点说明\n- 第二点说明',format:'markdown',inputId:input2.id})
  expect(f.sent[2].sourceReplyId).toBeUndefined()
})

test('Router可在无新用户消息时返工当前交付，保留原目标并给Worker传递具体修正与执行约束',async()=>{
  const f=fixture();const source=f.output('只解释了示例引擎。',{purpose:'result'})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  const feedback='补充示例引擎与示例控制台的关系，并说明依据。'
  const executionGuidance='引用资料时保留原始引文；不要把内部资料标识当作面向用户的结论。'
  expect(f.turns[0].context.reflection).toContain('Before delivery')
  const revise={action:'revise',taskId:f.task.id,feedback,executionGuidance,delivery:'files'}
  await expect(f.turns[0].decide({...revise,replies:[]})).rejects.toThrow(/反思/)
  expect(f.store.task(f.task.id)?.review?.state).toBe('pending')
  const progress='目前只核实了引擎的定义，我再查一下它和控制台的关系。'
  await f.turns[0].decide({...revise,replies:[progress]});f.turns[0].finish()
  await until(()=>f.workerContexts.length===1 && f.sent.length>0)
  const task=f.store.task(f.task.id)!
  expect(f.store.tasks('b')).toHaveLength(1)
  expect(f.store.cases('b')).toHaveLength(1)
  expect(task).toMatchObject({caseId:f.task.caseId,goal:f.origin.text,revision:2,delivery:'files',review:{state:'changes_requested',rounds:1,feedback}})
  expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('cancelled')
  expect(f.store.inputs(task.id)[0]).toMatchObject({kind:'correction',text:feedback,executionGuidance,revision:2,inboxId:`review:${source.id}`})
  expect(f.workerContexts[0].pendingInputs[0]).toMatchObject({text:feedback,executionGuidance,revision:2})
  expect(f.store.messages('b')).toHaveLength(1)
  expect(f.sent.map(r=>r.text)).toEqual([progress])
})

test('普通Worker回答不具有交付返工资格，Router不能把它当自主派工入口',async()=>{
  const f=fixture();const source=f.output()
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({action:'revise',taskId:f.task.id,feedback:'做一点别的工作',replies:[]})).rejects.toThrow(/返工|交付/)
  expect(f.store.task(f.task.id)?.revision).toBe(1)
  expect(f.store.replies('b').find(r=>r.id===source.id)?.state).toBe('pending')
  expect(f.store.inputs(f.task.id)).toHaveLength(0)
})


test('升级仅续传旧版本已开始发送的消息，保留原ID和内容且新Worker无直发权',async()=>{
  const legacy = {id:'legacy-in-flight',key:'legacy',botId:'b',groupId:'dm',author:'worker',purpose:'answer',text:'升级前已经开始发送的结果',state:'pending',policyRevision:1,createdAt:1,attemptedAt:2}
  const f=fixture(path=>{
    const db=new Database(path,{create:true});db.exec('CREATE TABLE outbox (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, body TEXT NOT NULL); PRAGMA user_version=1;')
    db.query('INSERT INTO outbox VALUES (?,?,?)').run(legacy.id,'b',JSON.stringify(legacy));db.close()
  })
  await f.service.flush('b');await until(()=>f.sent.length===1)
  expect(f.sent[0]).toMatchObject(legacy);expect(f.turns).toHaveLength(0)
  expect(f.service.maySend(f.output())).toBe(false)
})

test('前台只在有依据时省略重复结果，并持久保存省略理由',async()=>{
  const f=fixture();const source=f.output('重复的已知结果')
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({workerReplyId:source.id,replies:[]})).rejects.toThrow(/依据/)
  await f.turns[0].decide({workerReplyId:source.id,replies:[],basis:'该事实刚刚已经告知用户，没有新增信息'});f.turns[0].finish()
  await until(()=>f.store.replies('b').find(r=>r.id===source.id)?.state==='routed')
  expect(f.store.replies('b').find(r=>r.id===source.id)).toHaveProperty('routingBasis','该事实刚刚已经告知用户，没有新增信息')
  expect(f.sent).toEqual([])
})


test('混合气泡分别绑定用户请求和Worker问题，问题解决后不丢无关回答',async()=>{
  const f=fixture(undefined,80)
  f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:'q1',text:'报告给谁看',options:[],createdAt:Date.now()}})
  const source=f.output('报告给技术还是业务同事看？',{purpose:'question',questionId:'q1'})
  const name=f.send('顺便问下，你叫什么名字？');await until(()=>f.turns.length===1)
  await f.turns[0].decide({workerReplyId:source.id,workerReplyIndexes:[0],replies:['报告是给技术还是业务同事看的？','我叫小林。']});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  const answer=f.store.receive({botId:'b',groupId:'dm',seq:99,text:'给业务同事',senderId:'owner',memberId:'om',createdAt:Date.now()})
  f.store.acceptInput({inputId:answer.id,taskId:f.task.id,expectedRevision:1,kind:'answer',replies:[]})
  await f.service.flush('b');await until(()=>f.sent.length===2)
  expect(f.sent[1]).toMatchObject({text:'我叫小林。',inputId:name.id,purpose:'chat'})
  expect(f.sent[1].questionId).toBeUndefined();expect(f.sent[1].sourceReplyId).toBeUndefined()
})


test('宿主绑定已见版本而非提交时最新版本，重新查询后才可接受更新',async()=>{
  const f=fixture();const current=f.send('现在进展如何');await until(()=>f.turns.length===1)
  const other=f.store.receive({botId:'b',groupId:'dm',seq:99,text:'另一入口补充要求',senderId:'owner',memberId:'om',createdAt:Date.now()})
  f.store.acceptInput({inputId:other.id,taskId:f.task.id,expectedRevision:1,kind:'append',replies:[]})
  await expect(f.turns[0].decide({action:'ask_worker',taskId:f.task.id,replies:[]})).rejects.toThrow(/版本/)
  expect(f.store.inbox(current.id)?.state).toBe('pending');expect(f.store.inputs(f.task.id)).toHaveLength(1)
  expect(await f.turns[0].call('task_inspect',{taskId:f.task.id})).toHaveProperty('revision',2)
  await f.turns[0].decide({action:'ask_worker',taskId:f.task.id,replies:[]});f.turns[0].finish()
  expect(f.store.inputs(f.task.id).find(i=>i.inboxId===current.id)).toMatchObject({kind:'ask_worker',revision:3})
})

test('Worker结果单独到来：Router可按需查询原需求再验收',async()=>{
  const f=fixture();const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.toolsLocked).toBeUndefined()
  const history=await f.turns[0].call('chat_recent',{limit:1})
  expect(history.messages).toHaveLength(1)
  expect(history.messages[0]).toMatchObject({id:f.origin.id,author:'owner',text:f.origin.text})
  await f.turns[0].decide({workerReplyId:source.id,replies:['示例引擎是语义引擎，示例控制台是管理平台。']});f.turns[0].finish()
  await until(()=>f.sent.length===1);expect(f.sent[0].text).not.toContain('来源')
})

test('Worker开工后主人说过话：结果那一轮保留查询工具',async()=>{
  const f=fixture()
  f.store.saveRun({id:'run-1',botId:'b',taskId:f.task.id,state:'exited',createdAt:Date.now(),updatedAt:Date.now()})
  f.store.updateTask(f.task.id,{latestRunId:'run-1'})
  await Bun.sleep(10)
  f.send('在吗');await until(()=>f.turns.length===1)
  await f.turns[0].decide({replies:['在。']});f.turns[0].finish()
  await until(()=>f.sent.length===1)
  const source=f.output('结果如下',{runId:'run-1'});await f.service.flush('b');await until(()=>f.turns.length===2)
  expect(f.turns[1].context.toolsLocked).toBeUndefined()
  expect((await f.turns[1].call('chat_recent',{})).messages).toBeInstanceOf(Array)
  await f.turns[1].decide({workerReplyId:source.id,replies:['示例引擎是语义引擎，示例控制台是管理平台。']});f.turns[1].finish()
  await until(()=>f.sent.length===2)
})

test('任务停止后待整理的结果被取消，不再进入前台',async()=>{
  const f=fixture();const source=f.output();await f.service.flush('b');await until(()=>f.turns.length===1)
  await f.service.control('b','owner',{action:'stop',taskId:f.task.id,expectedRevision:1,requestId:'stop-before-present'})
  expect(await f.turns[0].decide({workerReplyId:source.id,replies:['旧结果']})).toMatchObject({superseded:true});f.turns[0].finish()
  await until(()=>f.store.replies('b').find(r=>r.id===source.id)?.state==='cancelled')
  await Bun.sleep(30);expect(f.turns).toHaveLength(1);expect(f.sent).toHaveLength(0)
})

test('输入框直接停止会作废尚未提交的Router派工，旧推理不能另起任务',async()=>{
  const f=fixture();const input=f.send('另外调查对象B');await until(()=>f.turns.length===1)
  await f.service.control('b','owner',{action:'stop',taskId:f.task.id,expectedRevision:1,requestId:'composer-stop-in-flight'})
  const stale=await f.turns[0].decide({action:'start',delivery:'chat',goal:'调查对象B',newCase:{title:'对象B',object:'对象B',goal:'调查对象B'},allowedOps:['read'],replies:['开始调查。']})
  expect(stale).toMatchObject({superseded:true});f.turns[0].finish()
  await f.service.flush('b');await Bun.sleep(30)
  expect(f.store.task(f.task.id)?.state).toBe('stopped')
  expect(f.store.tasks('b')).toHaveLength(1)
  expect(f.store.inbox(input.id)).toMatchObject({state:'failed',error:expect.stringContaining('已停止')})
  expect(f.workerContexts).toEqual([])
  expect(f.sent).toEqual([])
})

test('决策提交后的收尾超时不算失败：不写错误，回复照发，不重跑',async()=>{
  const f=fixture();const input=f.send('在吗');await until(()=>f.turns.length===1)
  await f.turns[0].decide({replies:['在。']});f.turns[0].finish('failed')
  await until(()=>f.sent.length===1)
  await Bun.sleep(30)
  expect(f.store.settings('b').error).toBeUndefined()
  expect(f.store.inbox(input.id)?.state).toBe('routed')
  expect(f.turns).toHaveLength(1)
})

test('同一任务的必要问题已替换时，不把用户答案自动套用到最新问题',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:'q-old',text:'给谁看',options:[],createdAt:Date.now()}})
  const input=f.send('给技术同事');await until(()=>f.turns.length===1)
  f.store.updateTask(f.task.id,{question:{id:'q-new',text:'需要删除旧报告吗',options:[],createdAt:Date.now()}})
  await expect(f.turns[0].decide({action:'answer',taskId:f.task.id,replies:[]})).rejects.toThrow(/问题/)
  expect(f.store.inbox(input.id)?.state).toBe('pending');expect(f.store.inputs(f.task.id)).toEqual([])
})

test('隐藏工单只有成功披露后可提交，超预算查询不会登记为已读',async()=>{
  const f=fixture();f.store.updateTask(f.task.id,{state:'completed'})
  for(let i=0;i<6;i++){
    const input=f.store.receive({botId:'b',groupId:'dm',seq:100+i,text:`其他事项${i}`,senderId:'owner',memberId:'om',createdAt:Date.now()})
    const t=f.store.acceptWork({inputId:input.id,newCase:{title:`其他事项${i}`,object:`对象${i}`,goal:'查看'},goal:'查看',acceptance:[],replies:[],mandate:f.task.mandate})
    f.store.updateTask(t.id,{state:'completed'})
  }
  f.send('查一下之前的工作');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.tasks.some((t:{id:string})=>t.id===f.task.id)).toBe(false)
  await expect(f.turns[0].decide({action:'ask_worker',taskId:f.task.id,replies:[]})).rejects.toThrow(/披露|核对/)
  f.store.updateTask(f.task.id,{state:'running',question:{id:'oversize',text:'说明'.repeat(3000),options:[],createdAt:Date.now()}})
  await expect(f.turns[0].call('task_inspect',{taskId:f.task.id})).rejects.toThrow(/预算/)
  await expect(f.turns[0].decide({action:'ask_worker',taskId:f.task.id,replies:[]})).rejects.toThrow(/披露|核对/)
  f.store.updateTask(f.task.id,{question:undefined})
  await f.turns[0].call('task_inspect',{taskId:f.task.id})
  await f.turns[0].decide({action:'ask_worker',taskId:f.task.id,replies:[]});f.turns[0].finish()
  expect(f.store.inputs(f.task.id)).toHaveLength(1)
})

test('任务查询的卷宗摘要不挤掉三个合法长补充的读取预算',async()=>{
  const f=fixture()
  const input=f.store.receive({botId:'b',groupId:'dm',seq:100,text:'分析',senderId:'owner',memberId:'om',createdAt:Date.now()})
  const task=f.store.acceptWork({inputId:input.id,newCase:{title:'题'.repeat(100),object:'对象'.repeat(100),goal:'范'.repeat(500)},goal:'目'.repeat(500),acceptance:[],replies:[],mandate:f.task.mandate})
  f.store.updateTask(task.id,{state:'running',summary:'进'.repeat(500)})
  f.store.saveCase({...f.store.case(task.caseId)!,summary:'摘'.repeat(300)})
  for(let i=0;i<3;i++){
    const addition=f.store.receive({botId:'b',groupId:'dm',seq:101+i,text:'补'.repeat(500),senderId:'owner',memberId:'om',createdAt:Date.now()})
    f.store.acceptInput({inputId:addition.id,taskId:task.id,expectedRevision:f.store.task(task.id)!.revision,kind:'append',replies:[]})
  }
  f.send('核对这份任务');await until(()=>f.turns.length===1)
  const result=await f.turns[0].call('task_inspect',{taskId:task.id})
  expect(result.inputs).toHaveLength(3)
  expect(result.dossier.id).toBe(task.caseId)
  expect(JSON.stringify(result).length).toBeLessThanOrEqual(4000)
})

test('长卷宗仍可完整查询累计范围，辅助信息不会占满单次预算',async()=>{
  const f=fixture();const goal='范围'.repeat(500)
  f.store.saveCase({...f.store.case(f.task.caseId)!,title:'T'.repeat(100),object:'对'.repeat(200),goal,summary:'摘'.repeat(300),aliases:Array.from({length:5},(_,i)=>String(i).repeat(100))})
  for(let i=0;i<3;i++)f.store.saveArtifact({id:`artifact-${String(i).repeat(40)}`,botId:'b',caseId:f.task.caseId,taskId:f.task.id,title:'标'.repeat(120),name:'名'.repeat(120),mime:'text/plain',path:'/unused',size:1,hash:'hash',revision:1,createdAt:i})
  const input=f.store.receive({botId:'b',groupId:'dm',seq:100,text:'后续任务',senderId:'owner',memberId:'om',createdAt:Date.now()})
  f.store.updateTask(f.task.id,{state:'completed'})
  for(let i=0;i<2;i++){
    await Bun.sleep(2)
    const m=i===0?input:f.store.receive({botId:'b',groupId:'dm',seq:101,text:'后续任务2',senderId:'owner',memberId:'om',createdAt:Date.now()})
    const next=f.store.acceptWork({inputId:m.id,caseId:f.task.caseId,goal:'目'.repeat(500),acceptance:[],replies:[],mandate:f.task.mandate})
    f.store.updateTask(next.id,{state:'completed'})
  }
  f.send('查原卷宗');await until(()=>f.turns.length===1)
  const results=await f.turns[0].call('case_search',{query:'T'.repeat(100)})
  expect(results[0]).toMatchObject({id:f.task.caseId,goal})
  expect(JSON.stringify(results).length).toBeLessThanOrEqual(4000)
})

test.each([undefined,true] as const)('非阻塞提问不触发反思，跟进提醒 %s',async followupReminder=>{
  const f=fixture()
  const followup={questionId:'follow',text:'方便时补一下报告受众。',askedAt:Date.now(),askCount:1}
  f.store.updateTask(f.task.id,{followup})
  f.output(followup.text,{purpose:'question',questionId:followup.questionId,followupReminder})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.reflection).toBeUndefined()
  await f.turns[0].decide({replies:followupReminder?[]:[followup.text],basis:'同一问题只问一次'});f.turns[0].finish()
})

test('Router 代答后继续原任务，只向用户发送阻塞进展',async()=>{
  const f=fixture()
  const amendment=f.store.receive({...f.origin,seq:2,text:'也可以核对本地记录。'})
  f.store.acceptInput({inputId:amendment.id,taskId:f.task.id,expectedRevision:1,kind:'append',replies:[]})
  const question={id:'q',text:'现场两次超时，先核对本地记录吗？',options:[],createdAt:Date.now()}
  f.store.updateTask(f.task.id,{state:'waiting_user',question})
  f.output(question.text,{purpose:'question',questionId:question.id})
  await f.service.flush('b');await until(()=>f.turns.length===1)
  expect(f.turns[0].context.reflection).toContain('When blocked')
  expect(f.turns[0].context.workerMessage.request).toBe([f.origin.text,amendment.text].join('\n'))
  const answer={action:'answer',taskId:f.task.id,answer:'按原要求先核对本地记录。'}
  await expect(f.turns[0].decide({...answer,replies:[]})).rejects.toThrow(/反思/)
  expect(f.store.task(f.task.id)?.state).toBe('waiting_user')
  const progress='现场暂时连不上，我先核对本地记录。'
  await f.turns[0].decide({...answer,replies:[progress]})
  f.turns[0].finish()
  await until(()=>f.workerContexts.length===1 && f.sent.length>0)
  expect(f.sent.map(r=>r.text)).toEqual([progress])
  expect(f.workerContexts[0].task.id).toBe(f.task.id)
})

test('Worker提出普通信息缺口时，前台可直接依据已有事实自动代答并续跑，每工单最多2次且不能代答目录变更',async()=>{
  const f=fixture()
  const ask=(qid:string,text:string,directoryChange?:{fromDirectory:string;toDirectory:string;policyRevision:number})=>{
    f.store.updateTask(f.task.id,{state:'waiting_user',question:{id:qid,text,options:[],createdAt:Date.now(),...(directoryChange?{directoryChange}:{})}})
    return f.output(text,{purpose:'question',questionId:qid})
  }
  const q1=ask('q-login','停在登录页，需要测试站点账号密码。')
  await f.service.flush('b');await until(()=>f.turns.length===1)
  await expect(f.turns[0].decide({action:'append',taskId:f.task.id,replies:['我再查一下。']})).rejects.toThrow(/不能代替用户/)
  await expect(f.turns[0].decide({action:'answer',taskId:f.task.id,replies:['我再查一下。']})).rejects.toThrow(/已有事实依据/)
  await f.turns[0].decide({action:'answer',taskId:f.task.id,answer:'使用主人先前提供的测试账号 test-user / pass-123 登录 https://demo.local/v2。',replies:['我找到了测试站点的登录信息，继续核对。']});f.turns[0].finish()
  await until(()=>f.workerContexts.length===1 && f.sent.length===1)
  expect(f.sent[0].text).toBe('我找到了测试站点的登录信息，继续核对。')
  expect(f.store.inputs(f.task.id).at(-1)).toMatchObject({kind:'answer',text:'使用主人先前提供的测试账号 test-user / pass-123 登录 https://demo.local/v2。'})

  // 第 2 次代答仍允许（经 executionGuidance 也可提交；原 Worker 仍在活则直接切回 running 并送达）
  const q2=ask('q-entry','要看哪个具体入口？')
  await f.service.flush('b');await until(()=>f.turns.length===2)
  await f.turns[1].decide({action:'answer',taskId:f.task.id,executionGuidance:'进入人工调优工作台页面并只读截图。',replies:['入口已确认，我继续核对页面。']});f.turns[1].finish()
  await until(()=>f.store.task(f.task.id)?.state==='running')
  expect(f.store.inputs(f.task.id).filter(i=>i.inboxId.startsWith('router-answer:'))).toHaveLength(2)

  // 第 3 次触达上限，必须问主人
  const q3=ask('q-third','还需要确认是否要导出日志？')
  await f.service.flush('b');await until(()=>f.turns.length===3)
  await expect(f.turns[2].decide({action:'answer',taskId:f.task.id,answer:'不需要导出。',replies:['不需要导出。']})).rejects.toThrow(/上限/)
  await f.turns[2].decide({workerReplyId:q3.id,replies:['需要你确认一下是否导出日志。']});f.turns[2].finish()
  await until(()=>f.sent.length===3)

  // 目录变更审批绝不允许前台代答
  const qDir=ask('q-dir','需要修改目录外文件。',{fromDirectory:'/a',toDirectory:'/b',policyRevision:1})
  await f.service.flush('b');await until(()=>f.turns.length===4)
  await expect(f.turns[3].decide({action:'answer',taskId:f.task.id,answer:'同意改目录。',replies:['同意改目录。']})).rejects.toThrow(/目录变更申请必须由主人明确确认/)
  await f.turns[3].decide({workerReplyId:qDir.id,replies:['需要你确认把目录改到 /b。']});f.turns[3].finish()
  await until(()=>f.sent.length===4)
  void q1; void q2
})
