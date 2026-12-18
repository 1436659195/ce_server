import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPair } from '../src/shared/crypto'
import { digitalPersonThread } from '../src/cli/digital-person-thread'

function start(root: string, enabled: boolean) {
  const unavailable = () => { throw Error('unused') }
  return digitalPersonThread({
    entry:new URL('../src/cli/main.ts',import.meta.url).href, root, directory:root,
    cid:'test', identity:generateKeyPair(), relayUrl:'ws://127.0.0.1:1', enabled,
  }, {
    sid:()=>'test-sid', issue:unavailable, verify:unavailable, ticket:unavailable, revoke:unavailable,
    sessions:()=>[], writeStdin:unavailable, sendEnvelope() {},
    rosterSessions:async()=>({terminals:[],agentSessions:[]}),
  }, new Set(['owner']))
}

test('数字人独立线程处理同步与异步主机请求，透传消息接口并释放订阅', async () => {
  const root = mkdtempSync(join(tmpdir(),'ce-thread-'))
  const service = start(root,true)
  try {
    service.boot()
    const identity = await service.rpc({op:'chat.machineIdentity'},'owner')
    expect(service.ready).toBe(true)
    expect(identity).toMatchObject({ok:true, data:{sid:'test-sid', machineId:'test'}})
    expect(existsSync(join(root,'bot-runtime.sqlite'))).toBe(true)
    expect((await service.local({op:'roster'})).ok).toBe(true)
    const url = 'http://localhost/msg/v1/'
    expect((await service.http(new Request(url+'accounts'))).status).toBe(401)
    expect((await service.http(new Request('http://localhost/bot/tool'))).status).toBe(405)
    const headers = {authorization:'Bearer '+readFileSync(join(root,'messaging','api.token'),'utf8')}
    const account = await service.http(new Request(url+'accountCreate',{headers,method:'POST',body:JSON.stringify({name:'test'})}))
    const {data} = await account.json() as {data:{id:string}}
    const abort = new AbortController()
    const stream = await service.http(new Request(url+'watch?accountId='+data.id,{headers,signal:abort.signal}))
    expect(stream.headers.get('content-type')).toBe('application/x-ndjson')
    const read = stream.body!.getReader().read()
    abort.abort()
    expect((await read).done).toBe(true)
  } finally { await service.close(); rmSync(root,{recursive:true,force:true}) }
},10000)

test('消息线程启动失败时结束未决请求，修复后自动恢复且遵守仅通讯模式', async () => {
  const root = mkdtempSync(join(tmpdir(),'ce-thread-'))
  const token = join(root,'messaging','api.token')
  await Bun.write(token,'invalid')
  const service = start(root,false)
  try {
    const identity = () => service.rpc({op:'chat.machineIdentity'},'owner')
    expect((await identity())?.ok).toBe(false)
    expect(service.ready).toBe(false)
    await Bun.write(token,'x'.repeat(48))
    let result
    for (let n=0; n<100 && !result?.ok; n++) {
      await Bun.sleep(50)
      result = await identity()
    }
    expect(service.ready).toBe(true)
    expect(result).toMatchObject({ok:true,data:{sid:'test-sid'}})
    expect(existsSync(join(root,'bot-runtime.sqlite'))).toBe(false)
  } finally { await service.close(); rmSync(root,{recursive:true,force:true}) }
},10000)
