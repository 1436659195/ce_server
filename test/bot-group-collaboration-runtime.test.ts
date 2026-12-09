import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeService} from '../src/cli/bot-runtime/service'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import type {RuntimeBot} from '../src/cli/bot-runtime/types'
const cleanup:Array<()=>Promise<void>>=[]
afterEach(async()=>{for(const fn of cleanup.splice(0))await fn()})
function fixture(){
 const directory=mkdtempSync(join(tmpdir(),'retired-group-runtime-')),store=new BotRuntimeStore(join(directory,'runtime.sqlite'))
 const bot:RuntimeBot={botId:'b',name:'Bot',groupId:'dm',ownerPhoneId:'owner',directory,sourceCwd:directory,platform:'codex',policyRevision:1,commandSandbox:true,permissions:{version:1,directory:'.',read:'allow',create:'deny',edit:'deny',delete:'deny',execute:'deny',commanders:'owner',allowedPhoneIds:[]}}
 let modelStarts=0
 const runtime=new BotRuntimeService({store,rootDir:directory,getBot:()=>bot,tickMs:100000,sendReply:async()=>{},checkAccess:async()=>{throw Error('unexpected project admission')},openTools(){throw Error('unexpected project tools')},createClient(){modelStarts++;throw Error('legacy application cannot invoke a model')}})
 store.saveSettings({...store.settings('b'),mode:'router-worker'})
 cleanup.push(async()=>{await runtime.close();store.close();rmSync(directory,{recursive:true,force:true})})
 return{store,runtime,bot,models:()=>modelStarts}
}
test('legacy group application commands cannot install a scheduler or start model and Worker work',async()=>{
 const f=fixture();f.runtime.configureGroupCollaboration({context:()=>undefined,send:async()=>{throw Error('legacy send')},verifySource:()=>false})
 await f.runtime.receiveGroupApplication('b',{type:'command',action:'create',roomId:'g',cardId:'old-card',membershipEpoch:1,goalEpoch:1,opId:'old-create',goal:'旧自动规划'} as any,{roomId:'g',messageRef:'old-message',actor:{memberId:'human',ownerId:'owner',human:true},membershipEpoch:1,createdAt:1})
 expect(f.runtime.groups).toBeUndefined();expect(f.models()).toBe(0);expect(f.store.tasks('b')).toEqual([]);expect(f.store.groupBoards.get('g','old-card')).toBeUndefined()
})
test('activating ordinary group chat fences and stops persisted automatic group work',async()=>{
 const f=fixture();(f.store as any).put('tasks',{id:'legacy',botId:'b',caseId:'old-case',groupId:'g',originInputId:'old-source',requesterMemberId:'human',goal:'旧自动任务',acceptance:[],mandate:{ownerPhoneId:'owner',directory:f.bot.directory,policyRevision:1,allowedOps:['read'],exclusions:[],mode:'assess'},state:'queued',revision:1,summary:'历史结果保留',createdAt:1,updatedAt:1,groupWork:{roomId:'g',cardId:'old-card',itemId:'old-item',goalEpoch:1,claimEpoch:1,membershipEpoch:1,coordinatorBotId:'b',coordinatorMemberId:'bm',readOnly:true}})
 expect((f.runtime as any).taskExecutionCurrent(f.store.task('legacy'))).toBe(false)
 f.runtime.configureGroupChat({verifyGroupObservation:()=>false,publishActivity:async()=>{}})
 for(let i=0;i<20&&f.store.task('legacy')?.state!=='stopped';i++)await Bun.sleep(1)
 expect(f.store.task('legacy')).toMatchObject({state:'stopped',summary:'历史结果保留'});expect(f.models()).toBe(0)
})
