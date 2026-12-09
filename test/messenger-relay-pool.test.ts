import {expect,test} from 'bun:test'
import golden from './fixtures/messaging-event-golden.json'
import {MessagingRelayPool,type SignedRelaySource} from '../src/cli/messaging/relay-pool'
import type {SignedMessagingEvent} from '../src/shared/messaging-event'
test('pool persists one event identity across unavailable primary and merges duplicate sources deterministically',async()=>{
 const event=golden.event as SignedMessagingEvent
 const alive:SignedRelaySource={id:'alive',post:async e=>({status:'accepted',eventId:e.eventId}),sync:async()=>[event,event]}
 const failed:SignedRelaySource={id:'failed',post:async()=>{throw new Error('offline')},sync:async()=>{throw new Error('offline')}}
 const pool=new MessagingRelayPool([failed,alive]);expect((await pool.post(event)).eventId).toBe(event.eventId)
 const result=await pool.sync('room',async()=>({ownerSigningPublicKey:golden.ownerSigningPublicKey,now:1000}))
 expect(result.events).toHaveLength(1);expect(result.unavailable).toEqual(['failed'])
})
test('a fast source with custody gaps cannot hide a complete secondary source or its machine error',async()=>{
 const event=golden.event as SignedMessagingEvent,base={post:async(e:SignedMessagingEvent)=>({status:'accepted' as const,eventId:e.eventId}),sync:async()=>[]}
 const pool=new MessagingRelayPool([{...base,id:'gap',request:async()=>({reqId:'a',ok:true,data:{events:[],gaps:[event.eventId]}})},{...base,id:'complete',request:async()=>({reqId:'b',ok:true,data:{events:[event],gaps:[]}})}])
 expect(((await pool.request('group-event-sync','room',{})).data as any).events).toEqual([event])
 const refused=new MessagingRelayPool([{...base,id:'quota',request:async()=>({reqId:'q',ok:false,error:{code:'offline_buffer_full',message:'full'}})}])
 expect((await refused.request('group-event-post','room',{})).error?.code).toBe('offline_buffer_full')
})
