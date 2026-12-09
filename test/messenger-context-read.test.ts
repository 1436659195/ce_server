import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import type {CodexActiveTurn,CodexTurn} from '../src/cli/bot-runtime/codex'
import type {RuntimeBot} from '../src/cli/bot-runtime/types'
const closes:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const close of closes.splice(0))await close()})
async function until(check:()=>boolean){for(let i=0;i<200&&!check();i++)await Bun.sleep(5);expect(check()).toBe(true)}
function fixture(options:{rejectStart?:boolean;failAckOnce?:boolean}={}){
 const root=mkdtempSync(join(tmpdir(),'messenger-context-')),store=new BotRuntimeStore(join(root,'runtime.sqlite'))
 const bot:RuntimeBot={botId:'a',name:'assistant',groupId:'dm',ownerPhoneId:'owner',platform:'claude',sourceCwd:root,directory:root,policyRevision:1,commandSandbox:false,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 store.saveSettings({...store.settings('a'),mode:'router-worker',revision:1})
 let accept:((turn:CodexActiveTurn)=>void)|undefined,finish:((turn:CodexTurn)=>void)|undefined,started=0,failAck=!!options.failAckOnce
 const acks:Array<{botId:string;roomId:string;seqs:number[]}>=[]
 const service=new BotRuntimeService({store,rootDir:root,routerQuietMs:0,tickMs:10,getBot:()=>bot,sendReply:async()=>{},checkAccess:async()=>{throw new Error('unexpected work')},openTools:()=>{throw new Error('unexpected tools')},
  contextAccepted:async(botId,roomId,seqs)=>{if(failAck){failAck=false;throw new Error('temporarily unavailable')};acks.push({botId,roomId,seqs})},
  createClient:()=>({initialize:async()=>{},startThread:async()=>'thread',resumeThread:async id=>id,startTurn:async()=>{started++;if(options.rejectStart)throw new Error('model rejected input');return new Promise<CodexActiveTurn>(resolve=>{accept=resolve})},steer:async()=>'',interrupt:async()=>{},close:async()=>{finish?.({id:'turn',status:'interrupted'})}}),
 })
 closes.push(async()=>{finish?.({id:'turn',status:'interrupted'});await service.close();store.close();rmSync(root,{recursive:true,force:true})})
 const send=(seq:number,text='read this')=>service.receive('a',{groupId:'dm',seq,senderId:'owner',memberId:'owner-member',text,createdAt:Date.now()})
 return{store,service,send,acks,get started(){return started},accept(){const done=new Promise<CodexTurn>(resolve=>{finish=resolve});accept!({threadId:'thread',turnId:'turn',done})},finish(){finish!({id:'turn',status:'failed',error:{message:'failed after accepted'}})}}
}
test('context read is emitted after the model channel accepts the exact input, before the model finishes',async()=>{
 const f=fixture();f.send(7);await until(()=>f.started===1)
 expect(f.acks).toEqual([])
 f.accept();await until(()=>f.acks.length===1)
 expect(f.acks).toEqual([{botId:'a',roomId:'dm',seqs:[7]}])
 f.finish();await Bun.sleep(10)
 expect(f.acks[0].seqs).toEqual([7])
})
test('a rejected start never marks an input as context read',async()=>{
 const f=fixture({rejectStart:true});f.send(9);await until(()=>f.started>0);await Bun.sleep(20)
 expect(f.acks).toEqual([])
})
test('accepted context acknowledgements survive a transient sink failure and retry independently of model completion',async()=>{
 const f=fixture({failAckOnce:true});f.send(12);await until(()=>f.started===1);f.accept()
 await until(()=>f.acks.length===1)
 expect(f.acks).toEqual([{botId:'a',roomId:'dm',seqs:[12]}])
})
