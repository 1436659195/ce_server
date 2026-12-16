import { afterEach,expect,test } from 'bun:test'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MemoryRetrieval } from '../src/cli/bot-runtime/memory-retrieval'
import { MEMORY_WRITE_TOOL,MEMORY_PROPOSE_TOOL } from '../src/cli/bot-runtime/memory'
import type { RuntimeMemory } from '../src/cli/bot-runtime/types'

const topic='青屿展台 q617 物料盘点格式'
const appliesTo='仅本次青屿展台 Q617 物料管理期间的盘点'
const now=1800000000000
const a={botId:'b',senderId:'owner',channel:'dm',project:'Mori'}
const cleanup:Array<()=>void>=[]
afterEach(()=>{for(const f of cleanup.splice(0))f()})

function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'q617-'))
  const store=new BotRuntimeStore(join(dir,'bot.sqlite'))
  const lib=store.memoryLibrary
  const retrieval=new MemoryRetrieval(lib)
  cleanup.push(()=>{retrieval.close();store.close();rmSync(dir,{recursive:true,force:true})})
  const put=(id:string,prompt:string,patch:Partial<RuntimeMemory>={})=>store.saveMemory({
    id,...a,topic,prompt,appliesTo,scope:{},status:'active',tier:'mid',format:2,version:1,kind:'agreement',
    source:{inboxId:id,quote:prompt,context:'',sentAt:now},triggers:{count:0},startsAt:now,
    createdAt:now,updatedAt:now,expiresAt:now+1000,...patch,
  })
  const save=(seq:number,prompt:string,previous?:string,patch:object={})=>{
    const msg=store.receive({botId:a.botId,senderId:a.senderId,groupId:a.channel,seq,memberId:'owner',createdAt:now+seq,text:prompt})
    const changes=[{action:'save',kind:'agreement',tier:'mid',topic,appliesTo,scope:{},prompt,sourceInboxId:msg.id,quote:prompt,expiresAt:now+1000,
      conflicts:previous?[{memoryId:previous,version:1,relation:'supersedes'}]:[],...patch}]
    return lib.write({requestId:msg.id,expectedRevision:lib.revision(a),changes},{...a,actor:'router',batch:[msg]},now+10).items[0].id
  }
  const ids=(at=now+10)=>lib.effective(a,at).map(m=>m.id).sort()
  return {lib,put,save,ids,retrieval}
}

test('a conditional override replaces the matching Q617 rule in disclosure and ordinary search while keeping manual access', async()=>{
  const {lib,put,retrieval,ids}=fixture()
  put('v1','按仓库地址排序')
  put('v2','按物料颜色排序',{startsAt:now+5,overrides:['v1']})
  expect(ids(now+2)).toEqual(['v1'])
  expect(ids()).toEqual(['v2'])
  expect((await retrieval.disclose(a,'Q617 盘点',now+10)).mid.map(m=>m.id)).toEqual(['v2'])
  expect((await retrieval.search(a,{query:'仓库地址'},now+10)).items.map(m=>m.id)).toEqual(['v2'])
  expect((await retrieval.search(a,{topic},now+10)).items.find(m=>m.id==='v1')?.effective).toBe(false)
  expect((await retrieval.search(a,{history:true},now+10)).total).toBe(2)
  expect(lib.read(a,'v1').prompt).toBe('按仓库地址排序')
})

test('a verified chain hides ancestors across an expired intermediate and restores the default afterwards',async()=>{
  const {put,retrieval,ids}=fixture()
  put('base','按仓库地址排序')
  put('second','按类别排序',{overrides:['base'],expiresAt:now+100})
  put('third','按颜色排序',{overrides:['second'],expiresAt:now+300})
  expect(ids()).toEqual(['third'])
  expect(ids(now+150)).toEqual(['third'])
  expect((await retrieval.disclose(a,'仓库地址',now+150)).mid.map(m=>m.id)).toEqual(['third'])
  expect(ids(now+300)).toEqual(['base'])
})

test('narrower conditions, specific scope, different topic and ambiguous siblings never infer a permanent replacement',()=>{
  const {put,ids}=fixture()
  put('base','按仓库地址排序')
  put('condition','按类别排序',{overrides:['base'],appliesTo:appliesTo+'且仅限晚上'})
  put('scope','按颜色排序',{overrides:['base'],scope:{project:'Mori'}})
  put('other-topic','按型号排序',{overrides:['base'],topic:'样品展示'})
  put('parallel','按到货时间排序')
  expect(ids()).toEqual(['base','condition','other-topic','parallel','scope'])
  put('child1','按数量排序',{overrides:['base']})
  put('child2','按尺寸排序',{overrides:['base']})
  expect(ids()).toEqual(['child1','child2','condition','other-topic','parallel','scope'])
})

test('bounded Q617 supersedes becomes a reversible override only under verified identical conditions',()=>{
  const {lib,save,ids}=fixture()
  const base=save(1,'按仓库地址排序')
  const next=save(2,'按物料颜色排序',base,{expiresAt:now+200})
  expect(lib.read(a,base).status).toBe('active')
  expect(lib.read(a,next).overrides).toEqual([base])
  expect(ids()).toEqual([next])
  expect(ids(now+200)).toEqual([base])
  for(const tool of [MEMORY_WRITE_TOOL,MEMORY_PROPOSE_TOOL])expect(tool.description).toContain('overrides')
})

test('a narrower bounded instruction cannot claim to permanently replace a broader agreement',()=>{
  const {save,ids}=fixture()
  const base=save(1,'按仓库地址排序')
  expect(()=>save(2,'晚上按颜色排序',base,{appliesTo:appliesTo+'且仅限晚上'})).toThrow(/范围|临时/)
  expect(ids()).toEqual([base])
})

test('many successive agreements can refer to all older versions without repeating any in the prompt',async()=>{
  const {put,retrieval}=fixture()
  const versions:string[]=[]
  for(let i=0;i<32;i++){
    const id='form'+i
    put(id,i?'新格式'+i:'仓库地址',{overrides:[...versions]})
    versions.push(id)
  }
  expect((await retrieval.disclose(a,'仓库地址',now+10)).mid.map(m=>m.id)).toEqual(['form31'])
})
