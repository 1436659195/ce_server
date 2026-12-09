import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {MessengerStore} from '../src/cli/messaging/store'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {MessagingRuntimeAdapter} from '../src/cli/bot-runtime/messaging-adapter'
import type {MessagingMessage} from '../src/shared/messaging'
const closes:Array<()=>void>=[]
afterEach(()=>{for(const close of closes.splice(0))close()})
function fixture(){
 const root=mkdtempSync(join(tmpdir(),'messenger-backlog-')),store=new MessengerStore(join(root,'im.sqlite')),runtimeStore=new BotRuntimeStore(join(root,'runtime.sqlite'))
 closes.push(()=>{store.close();runtimeStore.close();rmSync(root,{recursive:true,force:true})})
 store.upsertAccount({id:'a',name:'Assistant',createdAt:1});store.setMembership({accountId:'a',roomId:'r',memberId:'member-a',fromSeq:1})
 const put=(seq:number,mentioned=false)=>store.putMessage({ref:`r:${seq}`,roomId:'r',seq,timestamp:seq,authorAccountId:'owner',text:`message ${seq}`,mentions:mentioned?['member-a']:[]},{accountIds:['a']})
 for(let seq=1;seq<=60;seq++)put(seq,seq===5||seq===12)
 store.upsertRoom({id:'r',name:'room',incomplete:false})
 const dispatched:MessagingMessage[]=[]
 const options={engine:{store,subscribe:()=>()=>{}},runtimeStore,dispatch:async(_account:string,message:MessagingMessage)=>{dispatched.push(message)}}
 return{store,runtimeStore,put,dispatched,options}
}
test('60 recovered messages remain in IM history; only early mentions and the latest 20 reach the model intake',async()=>{
 const f=fixture();await new MessagingRuntimeAdapter(f.options).drain()
 expect(f.store.read('a','r',{limit:200}).items).toHaveLength(60)
 expect(f.dispatched.map(message=>message.seq)).toEqual([5,12,...Array.from({length:20},(_,i)=>i+41)])
 const state=f.store.readState('a','r')
 expect(state.archivedRefs).toHaveLength(38)
 expect(state.contextReadRefs).toEqual([])
 expect(f.runtimeStore.messagingPending('a')).toHaveLength(0)
})
test('a recovery gap holds the whole batch until complete; repair retains the original early mentions',async()=>{
 const f=fixture();f.store.upsertRoom({id:'r',name:'room',incomplete:true,gaps:[{from:10,to:11}]})
 const adapter=new MessagingRuntimeAdapter(f.options);await adapter.drain()
 expect(f.dispatched).toHaveLength(0);expect(f.store.readState('a','r').readRefs).toEqual([])
 expect(f.runtimeStore.messagingPending('a')).toHaveLength(60)
 f.store.upsertRoom({id:'r',name:'room',incomplete:false,gaps:[]});await adapter.drain()
 expect(f.dispatched.map(message=>message.seq)).toContain(5)
 expect(f.dispatched).toHaveLength(22)
})
test('the recovery focus is durable across dispatch failure and arrivals beyond its high water start another batch',async()=>{
 const f=fixture();let fail=true
 const adapter=new MessagingRuntimeAdapter({...f.options,dispatch:async(account,message)=>{
   if(fail){fail=false;f.put(61);throw new Error('model intake unavailable')}
   await f.options.dispatch(account,message)
 }})
 await expect(adapter.drain()).rejects.toThrow('model intake unavailable')
 await new MessagingRuntimeAdapter({...f.options}).drain()
 expect(f.dispatched.map(message=>message.seq)).toEqual([5,12,...Array.from({length:21},(_,i)=>i+41)])
 expect(f.store.readState('a','r').archivedRefs).not.toContain('r:5')
 expect(f.store.readState('a','r').archivedRefs).not.toContain('r:41')
})
test('all opaque application events survive a mixed offline backlog beyond the chat focus window',async()=>{
 const f=fixture(),refs=Array.from({length:25},(_,i)=>`app:${i+1}`)
 for(let i=0;i<refs.length;i++)f.store.putMessage({ref:refs[i]!,roomId:'r',seq:61+i,timestamp:61+i,authorAccountId:'owner',text:'',application:{namespace:'example.durable-application',version:1,payload:{operation:i}}},{accountIds:['a']})
 for(let seq=100;seq<130;seq++)f.put(seq)
 await new MessagingRuntimeAdapter(f.options).drain()
 expect(f.dispatched.filter(message=>message.application).map(message=>message.ref)).toEqual(refs)
 expect(f.dispatched.filter(message=>!message.application).map(message=>message.seq)).toEqual([5,12,...Array.from({length:20},(_,i)=>i+110)])
 expect(f.store.readState('a','r').archivedRefs.some(ref=>refs.includes(ref))).toBe(false)
})
test('an application previously marked as chat archive is recovered and dispatched',async()=>{
 const f=fixture()
 f.store.putMessage({ref:'application',roomId:'r',seq:61,timestamp:61,authorAccountId:'owner',text:'',application:{namespace:'example.durable-application',version:1,payload:{action:'stop'}}},{accountIds:['a']})
 for(const event of f.store.events('a',undefined,200).items)f.runtimeStore.stageMessagingEvent('a',event,event.messageRef?f.store.visibleMessage('a',event.messageRef):undefined)
 const queued=f.runtimeStore.messagingPending('a').find(item=>item.event.messageRef==='application')!
 f.runtimeStore.setMessagingRecovery('a',[queued.event.id],'archive')
 await new MessagingRuntimeAdapter(f.options).drain()
 expect(f.dispatched.some(message=>message.ref==='application')).toBe(true)
 expect(f.store.readState('a','r').archivedRefs).not.toContain('application')
})
test('chat recovery gaps do not withhold already authenticated application control records',async()=>{
 const f=fixture()
 f.store.putMessage({ref:'application',roomId:'r',seq:61,timestamp:61,authorAccountId:'owner',text:'',application:{namespace:'example.durable-application',version:1,payload:{action:'cancel'}}},{accountIds:['a']})
 f.store.upsertRoom({id:'r',name:'room',incomplete:true,gaps:[{from:10,to:11}]})
 await new MessagingRuntimeAdapter(f.options).drain()
 expect(f.dispatched.map(message=>message.ref)).toEqual(['application'])
})
