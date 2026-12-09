import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { MessagingRuntimeAdapter, migrateRuntimeHistory } from '../src/cli/bot-runtime/messaging-adapter'
import { MessengerStore } from '../src/cli/messaging/store'
import type { MessengerEvent, MessagingMessage } from '../src/shared/messaging'
const roots:string[]=[]
const closers:Array<()=>void>=[]
afterEach(()=>{for(const close of closers.splice(0))close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'messenger-bridge-'));roots.push(root)
 const store=new MessengerStore({path:join(root,'im.sqlite')});const runtimeStore=new BotRuntimeStore(join(root,'runtime.sqlite'));closers.push(()=>store.close(),()=>runtimeStore.close())
 store.upsertAccount({id:'a',name:'a',createdAt:1})
 const listeners=new Set<(event:MessengerEvent)=>void>()
 const engine={store,subscribe:(listener:(event:MessengerEvent)=>void)=>{listeners.add(listener);return()=>{listeners.delete(listener)}}}
 const message:MessagingMessage={ref:'r:1',roomId:'r',seq:1,timestamp:1,authorAccountId:'owner',text:'hello'}
 return {store,runtimeStore,engine,message}
}
test('IM replay stages delivery and offset together, stopped Runtime leaves history unconsumed',async()=>{
 const f=fixture();let enabled=false
 f.store.putMessage(f.message,{accountIds:['a']})
 const adapter=new MessagingRuntimeAdapter({...f,enabled:()=>enabled,dispatch:(_account,message)=>{
  f.runtimeStore.receive({botId:'a',groupId:message.roomId,seq:message.seq!,memberId:'ma',senderId:message.authorAccountId,text:message.text,createdAt:message.timestamp})
 }})
 await adapter.drain()
 expect(f.runtimeStore.messagingCursor('a')).toBe('0')
 expect(f.runtimeStore.messages('a')).toHaveLength(0)
 enabled=true
 await adapter.drain();await adapter.drain()
 expect(f.runtimeStore.messages('a')).toHaveLength(1)
 expect(f.runtimeStore.messagingPending('a')).toHaveLength(0)
 expect(Number(f.runtimeStore.messagingCursor('a'))).toBeGreaterThan(0)
})
test('crash after Runtime input commit replays pending delivery without duplicating input',async()=>{
 const f=fixture();f.store.putMessage(f.message,{accountIds:['a']});let fail=true
 const options={...f,dispatch:(_account:string,message:MessagingMessage)=>{
  f.runtimeStore.receive({botId:'a',groupId:message.roomId,seq:message.seq!,memberId:'ma',senderId:message.authorAccountId,text:message.text,createdAt:message.timestamp})
  if(fail)throw new Error('simulated crash')
 }}
 const first=new MessagingRuntimeAdapter(options)
 await expect(first.drain()).rejects.toThrow('simulated crash')
 expect(f.runtimeStore.messagingPending('a')).toHaveLength(1)
 fail=false
 await new MessagingRuntimeAdapter(options).drain()
 expect(f.runtimeStore.messages('a')).toHaveLength(1)
 expect(f.runtimeStore.messagingPending('a')).toHaveLength(0)
})
test('legacy Runtime inbox migrates under stable source alias without moving source policies',()=>{
 const f=fixture()
 const input=f.runtimeStore.receive({botId:'a',groupId:'r',seq:1,memberId:'ma',senderId:'owner',text:'legacy',createdAt:1})
 const report=migrateRuntimeHistory(f.runtimeStore,f.store,'a')
 migrateRuntimeHistory(f.runtimeStore,f.store,'a')
 expect(report.imported).toBe(1)
 const ref=f.store.resolveAlias({sourceSystem:'runtime-inbox',accountId:'a',roomId:'r',legacyId:input.id})
 expect(ref).toBe('r:1')
 expect(f.runtimeStore.messagingSourceRef('a',input.id)).toBe(ref)
 expect(f.runtimeStore.inbox(input.id)?.text).toBe('legacy')
 expect(f.store.read('a','r').items).toHaveLength(1)
})
