import { test, expect } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hub } from '../src/relay/hub'
import { ChatHub, type ChatHubOpts } from '../src/cli/chat'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { botPermissionPreset } from '../src/cli/bot-permissions'
import { generateKeyPair, open, seal, sharedSecret } from '../src/shared/crypto'

const wait = async (condition: () => boolean, ms = 2500) => {
  const end = Date.now() + ms
  while (!condition() && Date.now() < end) await Bun.sleep(10)
  expect(condition()).toBe(true)
}
const b64 = (data: Uint8Array) => Buffer.from(data).toString('base64')

async function room(answerGuest?: ChatHubOpts['answerGuest'], quota = 20, expiresAt = Date.now()+120000) {
  const root = mkdtempSync(join(tmpdir(), 'hire-qa-'))
  const hub = new Hub(join(root, 'relay.json'),100,null,join(root, 'groups.json'))
  const client = (receive: (event: any) => void) => ({
    send(frame: string) {
      const { type, payload } = JSON.parse(frame)
      if (type === 9) receive(JSON.parse(Buffer.from(payload,'base64').toString()))
    },
    post(event: unknown) { hub.onMessage(this, JSON.stringify({ type: 9, payload: b64(Buffer.from(JSON.stringify(event))) })) },
  })
  const ce = client(event => chat.onEnvelope(event))
  const {sid, token} = hub.register('pc', ce)
  const keys = generateKeyPair(), roomKey = crypto.getRandomValues(new Uint8Array(32))
  const statePath = join(root, 'chat.json')
  const agent = { cwd: root, joinedAt: Date.now(), platform: 'codex', groups: {}, bot: {id:'bot', dmGroupId:'private', policy:{ ownerPhoneId:'owner', permissions:botPermissionPreset('readonly'),revision:1 }}}
  writeFileSync(statePath, JSON.stringify({v:1, agents:{小李:agent},keys:{},hires:{}}))
  const chat = new ChatHub({cid:'pc',statePath,rootDir:root,privKey:keys.privateKey,pubKey:keys.publicKey,sendEnvelope:e=>ce.post(e),answerGuest})
  const store = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  store.saveSettings({...store.settings('bot'),profile:'主人私人资料',mode:'router-worker',revision:1})
  const runtime = new BotRuntimeService({store,rootDir:root,getBot:id=>chat.runtimeBot(id),sendReply:async()=>{throw Error('unexpected runtime')},checkAccess:async()=>{throw Error('no tools')},openTools(){ throw Error('no tools') }})
  await chat.attachBotRuntime(runtime)
  let response: any
  const owner = client(e => {
    if (e.op === 'group-result' && e.payload.reqId) response = e.payload
    if (e.payload?.event === 'member-joined' && e.payload.member.pubKey) {
      const ephemeral = generateKeyPair()
      const slot = b64(Buffer.concat([ephemeral.publicKey,seal(sharedSecret(ephemeral.privateKey,keys.publicKey),roomKey)]))
      owner.post({op:'group-keyslot-set',groupId:e.groupId,payload:{groupId:e.groupId, memberId:e.payload.member.memberId,slot}})
    }
  })
  expect(hub.joinPhone(sid,token,owner,'owner')).toBe(true)
  const request = async (op: string, payload: object, groupId?: string) => {
    response = undefined
    owner.post({op,groupId,payload,reqId:crypto.randomUUID()})
    await wait(()=>!!response)
    if (!response.ok) throw Error(JSON.stringify(response.error))
    expect(response.ok).toBe(true)
    return response.data
  }
  const {groupId} = await request('group-create',{meta:{name:'临时分享',kind:'hire'},ownerName:'主人'})
  const invite = await request('group-invite',{groupId},groupId)
  const hire = await request('group-hire-set',{groupId},groupId)
  const setup = await chat.hireSetup({name:'小李',botId:'bot',code:invite.code,quota:{maxTokens:quota,expiresAt}},'owner')
  if (!setup.ok) throw Error(setup.error)
  expect(setup.ok).toBe(true)
  const replies: string[] = []
  let readUpTo = 0
  const guest = client(e=>{
    if (e.op==='group-msg') readUpTo = e.payload.seq
    if (e.op==='group-msg' && !e.payload.from.human) replies.push(JSON.parse(Buffer.from(open(roomKey,Buffer.from(e.payload.ct,'base64'))!).toString()).text)
  })
  const joined = hub.guestJoin(guest,hire.code)
  if (!joined.ok) throw Error('guest join failed')
  return { chat,store,replies,groupId,
    ask(text: string){guest.post({op:'group-post',groupId,payload:{ct:b64(seal(roomKey,Buffer.from(JSON.stringify({kind:'text',text})))),memberId:joined.memberId,readUpTo}})},
    async close(){await chat.close();await runtime.close();store.close();hub.close();rmSync(root,{recursive:true,force:true})}
  }
}

test('shared assistant answers encrypted guest text alone and meters usage', async()=>{
  const input: string[] = []
  const r = await room(async q=>{input.push(q.text);return {text:'回答',tokens:20}})
  try {
    r.ask('访客提问')
    await wait(()=>r.replies.length===1)
    expect(r.replies[0]).toBe('回答')
    r.ask('超额')
    await wait(()=>r.replies.length===2)
    expect(r.replies[1]).toContain('额度已用完')
    expect(input).toEqual(['访客提问'])
    expect(r.store.tasks('bot')).toHaveLength(0)
    expect(r.chat.hireStatus().data).toMatchObject([{used:{runs:1,tokens:20}}])
  } finally {await r.close()}
})

test('expired share rejects guest questions without model usage',async()=>{
  let calls = 0
  const r = await room(async()=>{calls++;return {text:'回答',tokens:1}},20,Date.now()-1)
  try {
    r.ask('到期后提问')
    await wait(()=>r.replies.length===1)
    expect(r.replies[0]).toContain('已到期')
    expect(calls).toBe(0)
  } finally {await r.close()}
})

test('missing token metering stops the next guest question',async()=>{
  let calls = 0
  const r = await room(async()=>{calls++;return {text:'回答',tokens:undefined}})
  try {
    r.ask('无法计量')
    await wait(()=>r.replies.length===1)
    r.ask('再次提问')
    await wait(()=>r.replies.length===2)
    expect(r.replies[1]).toContain('暂停')
    expect(calls).toBe(1)
  } finally {await r.close()}
})

test('closing share aborts active question and suppresses late reply',async()=>{
  let signal: AbortSignal | undefined
  const r=await room(async q=>{
    signal=q.signal
    await new Promise(resolve=>q.signal.addEventListener('abort',resolve,{once:true}))
    return {text:'迟到消息',tokens:10}
  })
  try{
    r.ask('停止之前')
    await wait(()=>!!signal)
    expect(r.chat.hireClose({groupId:r.groupId}).ok).toBe(true)
    expect(signal?.aborted).toBe(true)
    r.ask('停止以后')
    await Bun.sleep(50)
    expect(r.replies).toEqual([])
  }finally{await r.close()}
})

test.skipIf(process.env.CE_HIRE_LIVE_MODEL!=='codex')('live Codex answers a guest with no tools',async()=>{
  const r=await room(undefined,20000)
  try{
    r.ask('只回答 37 加 46 的数字结果')
    await wait(()=>r.replies.length>0,90000)
    expect(r.replies[0]).toContain('83')
    expect(r.store.tasks('bot')).toHaveLength(0)
    const [record]=r.chat.hireStatus().data as any[]
    expect(record.used.tokens).toBeGreaterThan(0)
  }finally{await r.close()}
},100000)
