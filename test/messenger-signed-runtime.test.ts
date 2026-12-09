import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'
import {normalizeSignedDelivery} from '../src/cli/bot-runtime/signed-delivery'
import type {MessagingMessage} from '../src/shared/messaging'
const closes:Array<()=>void>=[]
afterEach(()=>{for(const close of closes.splice(0))close()})
function fixture(){const root=mkdtempSync(join(tmpdir(),'signed-runtime-'));let store=new BotRuntimeStore(join(root,'runtime.sqlite'));closes.push(()=>{store.close();rmSync(root,{recursive:true,force:true})});return{get store(){return store},restart(){store.close();store=new BotRuntimeStore(join(root,'runtime.sqlite'))}}}
const message=(ref='evt_abc'):MessagingMessage=>({ref,roomId:'r',timestamp:100,text:'hello signed owner',authorAccountId:'owner',authorMemberId:'human-owner',authorName:'Owner',transport:{version:1,eventId:ref,roomId:'r',authorAccountId:'human-owner',authorDeviceId:'phone',opKey:ref,keyEpoch:2,membershipEpoch:3,ciphertext:'b3BhcXVl',routes:[],messageClass:'text'}})
const binding={memberId:'assistant',members:[{memberId:'human-owner',name:'Owner',human:true,phoneId:'owner',joinedAt:1,lastSeenAt:1,readUpTo:0}]}
test('a verified signed message becomes a normal Runtime input with a persisted positive local sequence',()=>{
 const f=fixture();f.store.receive({botId:'a',groupId:'r',seq:50,text:'old',senderId:'owner',memberId:'human-owner',createdAt:1})
 const normalized=normalizeSignedDelivery(f.store,'a',message(),binding)
 expect(normalized.seq).toBe(51)
 expect(normalized.ref).toBe('evt_abc')
 expect(normalized.transport).toMatchObject({seq:51,sourceMessageRef:'evt_abc',protocol:2,ct:'b3BhcXVl',membershipEpoch:3,keyEpoch:2,from:{memberId:'human-owner',name:'Owner',human:true}})
 expect(message()).not.toHaveProperty('seq')
 f.restart()
 expect(normalizeSignedDelivery(f.store,'a',message(),binding).seq).toBe(51)
 expect(normalizeSignedDelivery(f.store,'a',message('evt_next'),binding).seq).toBe(52)
})
test('allocation respects the conversation visibility floor and stays isolated across accounts and rooms',()=>{
 const f=fixture()
 expect(normalizeSignedDelivery(f.store,'a',message(),{...binding,minimumSeq:1000}).seq).toBe(1001)
 expect(normalizeSignedDelivery(f.store,'b',message(),binding).seq).toBe(1)
 expect(normalizeSignedDelivery(f.store,'a',{...message(),roomId:'other',transport:{...(message().transport as object),roomId:'other'}},binding).seq).toBe(1)
})
test('the Runtime intake preserves the authoritative event ref while numeric aliases remain idempotent',()=>{
 const f=fixture();const normalized=normalizeSignedDelivery(f.store,'a',message(),binding)
 const wire=normalized.transport as {seq:number;sourceMessageRef:string}
 const input={botId:'a',groupId:'r',seq:wire.seq,sourceMessageRef:wire.sourceMessageRef,text:normalized.text,senderId:'owner',memberId:'human-owner',createdAt:100}
 const first=f.store.receive(input),again=f.store.receive(input)
 expect(first.id).toBe(again.id)
 expect(first.sourceMessageRef).toBe('evt_abc')
})
