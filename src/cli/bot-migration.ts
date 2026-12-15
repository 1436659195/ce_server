import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentRec } from './chat'
import type { BotRuntimeService } from './bot-runtime/service'
import type { MessengerEngine } from './messaging/engine'
import type { BotTransfer } from '../shared/group'
import { botPermissionPreset } from './bot-permissions'
import { revokeExecutorCredentials } from './messaging/local-api'

interface Context {
  cid: string
  owner: string
  pubKey: string
  path: string
  runtime: BotRuntimeService
  im: MessengerEngine
  agents: Record<string,AgentRec>
  save(): void
  busy(id: string): boolean
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_, item) =>
  !item || typeof item !== 'object' || Array.isArray(item) ? item : Object.fromEntries(Object.keys(item).sort().map(key => [key,item[key]]))
)).digest('hex')
const secret = () => randomBytes(32).toString('hex')
const valid = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,150}$/.test(id) && !(id in Object.prototype)

function source(ctx: Context, botId: string) {
  const { im,runtime,owner } = ctx
  const entry = Object.entries(ctx.agents).find(([,r]) => r.bot?.id === botId)
  const bot = entry?.[1].bot
  if (!entry || !bot || bot.retirement || bot.policy?.ownerPhoneId !== owner || im.store.account(botId)?.ownerId !== owner)
    throw Error('只有主人能迁移本机数字人')
  if (ctx.busy(botId) || bot.onboarding && bot.onboarding.status !== 'ready' ||
      Object.values(entry[1].groups).some(g => g.peerQueue?.length || g.botQueue?.length) ||
      im.store.outbox(botId,['queued','dispatching','unknown']).length || runtime.store.pendingReplies(botId).length ||
      runtime.store.pendingMemoryJobs(botId).length || runtime.store.runningMemoryJobs().some(m => m.botId === botId))
    throw Error('尚有消息、任务、雇佣或记忆工作，请处理后迁移')
  runtime.assertDirectoryChangeAllowed(botId)
  const [name,record] = entry
  const { profile,avatarId,scope,exclusions,communicationMode,rounds } = runtime.store.settings(botId)
  const rooms = Object.entries(im.identity(botId).groups).filter(([,b]) => b.active !== false).map(([id,binding]) => {
    if (binding.signedOnly || im.store.setting(`signed-room:${id}`) || binding.meta?.protocol !== 2)
      throw Error('当前仅支持同一中继的协议 2 非签名会话')
    const keys = im.store.setting<{current?:number;keys:Record<string,string>}>(`keys:${id}`)
    if (!keys || !keys.keys[String(binding.meta.keyEpoch ?? keys.current ?? 0)]) throw Error('请先同步最新的群密钥')
    return {id,binding,keys,history:im.store.transferHistory(botId,id)}
  })
  return {
    name, platform:record.platform, dmGroupId:bot.dmGroupId,
    onboarding:bot.onboarding && {...bot.onboarding,directory:'/',error:undefined},
    settings:{profile,avatarId,scope,exclusions,communicationMode,rounds},
    memories:runtime.store.memories(botId), experiences:runtime.store.experiences(botId).map(e=>({...e,materials:undefined})),rooms,
    ontology:runtime.store.ontology.export(botId),
  }
}

interface Header { botId:string; migrationId:string; owner:string; sourceCid:string; targetCid:string }
interface Bundle extends Header {
  data: ReturnType<typeof source>
  permit: string
  cancel: string
}
interface Receipt extends Header { token: string }
interface Staged { targetKey:string; digest:string; ontologyProtocol?:number }
interface Movement {
  header: Header
  status: 'exported'|'committing'|'committed'|'staged'|'active'|'cancelled'
  bundle?: Bundle
  token?: string
  cancelToken?: string
  targetKey?: string
  name?: string
}
export interface MigrationRequest {
  action:'identity'|'export'|'stage'|'commit'|'activate'|'cancel'
  botId?:string
  migrationId?:string
  targetCid?:string
  bundle?:Bundle
  staged?:Staged
  receipt?:Receipt
  cancelled?:Receipt
}

function transfer(bundle: Bundle, staged: Staged, phase: BotTransfer['phase']): BotTransfer {
  const {owner,botId,sourceCid,targetCid} = bundle
  if (!staged || staged.digest !== hash(bundle)) throw Error('暂存与源数据不一致，请重新迁移')
  if (bundle.data.ontology && staged.ontologyProtocol!==1) throw Error('目标机未确认支持本体迁移，请升级后重试')
  return {phase,owner,botId,sourceCid,targetCid,...staged,
    rooms:bundle.data.rooms.map(({id,binding})=>({id,memberId:binding.memberId,epoch:binding.meta?.keyEpoch}))}
}

function checkTarget(ctx:Context,bundle:Bundle) {
  const {data,botId,migrationId} = bundle
  const {agents,im,runtime} = ctx
  const name = data.name
  if(data.ontology && (!runtime.store.ontology.available || data.ontology.protocol!==1)) throw Error('不支持此版本的本体迁移')
  if(runtime.store.ontology.available){
    const prior=runtime.store.ontology.export(botId)
    if(prior && (!data.ontology || hash(prior)!==hash(data.ontology))) throw Error('目标机已有其他本体记录')
  }
  for (const key of [`move-name:${name}`,`move-id:${botId}`]) {
    const pending=im.store.setting<string>(key)
    if (pending && pending!==migrationId) throw Error('目标机已有同名或同编号的迁移正在等待激活')
  }
  const retry = agents[name]?.importedBy === migrationId && agents[name]?.bot?.id === botId
  if (!name?.trim() || name.length > 150 || name in Object.prototype || !retry &&
      (name in agents || Object.values(agents).some(r=>r.bot?.id===botId) || im.store.account(botId) ||
       im.store.accounts().some(a=>a.name===name) || runtime.store.isPurged(botId) || runtime.store.memories(botId).length ||
       runtime.store.experiences(botId).length || runtime.store.tasks(botId).length))
    throw Error('目标机已有同名或同编号数字人')
  for (const item of data.memories) if (item.botId!==botId || runtime.store.memory(item.id)?.botId && runtime.store.memory(item.id)?.botId!==botId) throw Error('记忆冲突')
  for (const item of data.experiences) if (item.botId!==botId || runtime.store.experience(item.id)?.botId && runtime.store.experience(item.id)?.botId!==botId) throw Error('经验冲突')
  for (const {id,binding,keys} of data.rooms) {
    if (binding.signedOnly || binding.meta?.protocol!==2 || im.store.setting(`signed-room:${id}`)) throw Error('会话不支持迁移')
    const existing=im.store.setting<{keys:Record<string,string>}>(`keys:${id}`)
    for (const [epoch,key] of Object.entries(keys.keys)) if (!/^\d+$/.test(epoch) || Buffer.from(key,'base64').length!==32 || existing?.keys[epoch] && existing.keys[epoch]!==key) throw Error('目标机会话密钥冲突')
  }
}

function install(ctx:Context,bundle:Bundle) {
  const {data,botId,migrationId,owner} = bundle
  const {agents,im,runtime,cid} = ctx
  checkTarget(ctx,bundle)
  const cwd=join(ctx.path,botId)
  mkdirSync(cwd,{recursive:true,mode:0o700})
  agents[data.name]={
    importedBy:migrationId,cwd,platform:data.platform,groups:{},joinedAt:Date.now(),
    bot:{id:botId,sourceSessionId:`migrated-${migrationId}`,dmGroupId:data.dmGroupId,onboarding:data.onboarding,
      policy:{ownerPhoneId:owner,permissions:botPermissionPreset('readonly'),revision:1}},
  }
  ctx.save()
  runtime.store.transaction(()=>{
    runtime.store.saveSettings({...data.settings,botId,revision:1,model:'',mode:'disabled'})
    for(const m of data.memories) runtime.store.saveMemory(m)
    for(const e of data.experiences) runtime.store.saveExperience(e)
    if(data.ontology) {
      const prior=runtime.store.ontology.export(botId)
      if(prior && hash(prior)!==hash(data.ontology)) throw Error('目标机已有其他本体记录')
      if(!prior) runtime.store.ontology.import(botId,data.ontology)
    }
  })
  im.createAccount({id:botId,name:data.name,deviceId:cid,ownerId:owner,platform:data.platform,legacyBotId:botId})
  for(const {id,binding,keys,history} of data.rooms) {
    for(const [epoch,key] of Object.entries(keys.keys)) im.setKey(id,key,Number(epoch))
    const members=binding.members?.map(m=>m.memberId===binding.memberId?{...m,machineId:cid,pubKey:ctx.pubKey}:m)
    im.importBinding(botId,id,{...binding,members})
    im.store.restoreHistory(botId,id,history)
  }
  im.store.saveSetting(`executor-detached:${botId}`,true)
  im.store.saveSetting(`move-frozen:${botId}`,false)
  im.store.saveSetting(`move-name:${data.name}`,false)
  im.store.saveSetting(`move-id:${botId}`,false)
}

export async function migrateBot(req: MigrationRequest,ctx:Context) {
  const {owner,cid,im,runtime} = ctx
  const {action} = req
  const input = action==='stage' ? req.bundle : action==='activate' ? req.receipt : req
  const botId=input?.botId, migrationId=input?.migrationId
  if (!valid(botId) || !valid(migrationId)) throw Error('迁移编号或数字人编号无效')
  const key=`move:${botId}:${migrationId}`, frozen=`move-frozen:${botId}`
  const saved=im.store.setting<Movement>(key)
  if (saved && saved.header.owner!==owner) throw Error('需要迁移发起人')
  const write=(move:Movement)=>im.store.saveSetting(key,move)
  if(action==='export') {
    const {targetCid}=req
    if (!targetCid || targetCid===cid) throw Error('请选择其他机器')
    if (saved) {
      if(saved.header.sourceCid!==cid || saved.header.targetCid!==targetCid || !saved.bundle) throw Error('该迁移已结束或目标已变更')
      return {bundle:saved.bundle}
    }
    if (im.store.setting(frozen)) throw Error('正在迁移或已迁出')
    const data=source(ctx,botId)
    const header={botId,migrationId,owner,sourceCid:cid,targetCid}
    const token=secret(),cancelToken=secret()
    const bundle={...header,data,permit:hash(token),cancel:hash(cancelToken)}
    if (Buffer.byteLength(JSON.stringify(bundle))>2097152) throw Error('数字人迁移包超过 2 MiB，暂不支持')
    write({header,status:'exported',bundle,token,cancelToken})
    return {bundle}
  }
  if(action==='stage' && req.bundle) {
    const bundle=req.bundle
    if(bundle.owner!==owner || bundle.targetCid!==cid || bundle.sourceCid===cid || Buffer.byteLength(JSON.stringify(bundle))>2097152 ||
       saved && (saved.status!=='staged' || hash(saved.bundle)!==hash(bundle))) throw Error('迁移目标、发起人或内容不符')
    checkTarget(ctx,bundle)
    const staged={targetKey:ctx.pubKey,digest:hash(bundle),ontologyProtocol:1}
    const result=await im.requestPrimary('group-bot-transfer',undefined,transfer(bundle,staged,'stage'))
    if(!result.ok) throw Error(result.error?.message ?? '暂存未确认')
    checkTarget(ctx,bundle)
    im.store.transaction(()=>{
      im.store.saveSetting(`move-name:${bundle.data.name}`,migrationId)
      im.store.saveSetting(`move-id:${botId}`,migrationId)
      write({header:{botId,migrationId,sourceCid:bundle.sourceCid,targetCid:cid,owner},status:'staged',bundle,targetKey:ctx.pubKey})
    })
    return {botId,migrationId,staged}
  }
  if(!saved && action==='cancel') return {botId,migrationId}
  if(!saved) throw Error('未找到迁移记录')
  const {header,status,bundle,token,cancelToken}=saved
  if(action==='cancel') {
    if(status==='cancelled') return {cancelled:{...header,token:cancelToken}}
    if(status==='staged' && bundle && hash(req.cancelled?.token ?? '')===bundle.cancel) {
      im.store.transaction(()=>{
        im.store.saveSetting(`move-name:${bundle.data.name}`,false)
        im.store.saveSetting(`move-id:${botId}`,false)
        write({header,status:'cancelled'})
      })
      return {botId,migrationId}
    }
    if(status!=='exported') throw Error('需要源机取消证明，已提交的迁移不能取消')
    write({header,status:'cancelled',cancelToken})
    return {cancelled:{...header,token:cancelToken}}
  }
  if(action==='commit' && header.sourceCid===cid && token) {
    const receipt={...header,token}
    if(status==='committed') return {receipt}
    if(!req.staged || !bundle || !['exported','committing'].includes(status)) throw Error('未提交，请先在目标机暂存')
    const payload=transfer(bundle,req.staged,'commit')
    if(status==='exported') {
      if(im.store.setting(frozen) || hash(source(ctx,botId))!==hash(bundle.data)) throw Error('数字人或会话已更新，请重新迁移')
      im.store.transaction(()=>{
        im.store.saveSetting(frozen,migrationId)
        write({...saved,status:'committing'})
      })
    }
    const result=await im.requestPrimary('group-bot-transfer',undefined,payload)
    if(!result.ok) {
      if(status==='exported') im.store.transaction(()=>{im.store.saveSetting(frozen,false);write(saved)})
      throw Error(result.error?.message ?? '中继未确认迁移')
    }
    await runtime.retireBot(botId)
    const rec=ctx.agents[bundle.data.name]
    if(!rec?.bot || rec.bot.id!==botId) throw Error('源数字人状态异常，请重试提交')
    rec.bot.retirement={ownerPhoneId:owner,requestedAt:Date.now(),completedAt:Date.now()}
    ctx.save()
    revokeExecutorCredentials(im,botId)
    im.store.transaction(()=>{
      im.store.upsertAccount({...im.store.account(botId)!,disabled:true})
      im.store.saveSetting(`executor-detached:${botId}`,true)
      write({header,status:'committed',token})
    })
    return {receipt}
  }
  if(action==='activate' && header.targetCid===cid && req.receipt?.owner===owner && req.receipt.targetCid===cid) {
    if(status==='active' && token===req.receipt.token) return {botId,name:saved.name}
    if(saved.targetKey!==ctx.pubKey) throw Error('目标机身份已变化，请恢复暂存时的机器密钥')
    if(status!=='staged' || !bundle || hash(req.receipt.token ?? '')!==bundle.permit) throw Error('缺少源机已停用的有效回执')
    checkTarget(ctx,bundle)
    im.store.saveSetting(frozen,migrationId)
    im.store.transaction(()=>{
      install(ctx,bundle)
      write({header,status:'active',token:req.receipt!.token,name:bundle.data.name})
    })
    return {botId,name:bundle.data.name}
  }
  throw Error('迁移状态或操作不正确')
}
