import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateKeyPair } from '../src/shared/crypto'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { MessagingLocalApi } from '../src/cli/messaging/local-api'
const cleanups: Array<()=>void> = []
afterEach(()=>{for(const cleanup of cleanups.splice(0).reverse())cleanup()})
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'msg-api-')),keys=generateKeyPair()
  cleanups.push(()=>rmSync(root,{recursive:true,force:true}))
  const engine=new MessengerEngine({cid:'machine',privateKey:keys.privateKey,publicKey:keys.publicKey,directory:root,sendEnvelope:()=>{}})
  cleanups.push(()=>engine.close())
  const api=new MessagingLocalApi(engine,{tokenPath:join(root,'api.token')})
  const token=readFileSync(join(root,'api.token'),'utf8').trim()
  const call=(op:string,body:Record<string,unknown>={},credential=token)=>api.handle(new Request(`http://localhost/msg/v1/${op}`,{method:'POST',headers:{'authorization':`Bearer ${credential}`,'content-type':'application/json'},body:JSON.stringify(body)}))
  return {engine,api,call,token}
}
test('local API requires a credential and creates an account without Runtime',async()=>{
  const f=fixture()
  expect((await f.call('accounts',{},'invalid')).status).toBe(401)
  const created=await (await f.call('accountCreate',{id:'ordinary',name:'普通账号'})).json() as any
  expect(created.ok).toBe(true);expect(created.data.id).toBe('ordinary')
  expect((await (await f.call('accounts')).json() as any).data).toHaveLength(1)
})
test('delegated credentials cannot switch accounts or administer another account',async()=>{
  const f=fixture();f.engine.createAccount({id:'a',name:'A'});f.engine.createAccount({id:'b',name:'B'})
  const delegated=await (await f.call('credential',{accountIds:['a'],actions:['inbox','read']})).json() as any
  const credential=delegated.data.token
  expect((await (await f.call('inbox',{accountId:'a'},credential)).json() as any).ok).toBe(true)
  expect((await f.call('inbox',{accountId:'b'},credential)).status).toBe(403)
  expect((await f.call('accountCreate',{name:'unauthorized'},credential)).status).toBe(403)
})
