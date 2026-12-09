import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {MessagingControl} from '../src/relay/messaging/control'
import {RqliteControlStore,type ControlFetch} from '../src/relay/messaging/control-store'
import {hasRqlited,RqliteTestCluster} from './support/rqlite-cluster'
const envelope=(id:string)=>{const data=Buffer.from('cipher-'+id);return{ownerId:'owner',roomId:'room',eventId:id,ciphertext:data.toString('base64'),digest:createHash('sha256').update(data).digest('hex'),messageClass:'text' as const}}
test.skipIf(!hasRqlited)('real three-node control cluster restores accepted payload and quota after leader failure',async()=>{
 const cluster=new RqliteTestCluster()
 try{
  await cluster.start()
  const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints,timeoutMs:1000}));await control.initialize()
  await control.accept('owner',envelope('before-failure'))
  const leader=await cluster.leader();await cluster.stop(leader)
  await cluster.until(async()=>{const n=await cluster.leader();return n!==leader})
  const after=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints.filter((_,i)=>i!==leader),timeoutMs:1000}))
  expect((await after.pending('owner','room')).map(e=>e.eventId)).toEqual(['before-failure'])
  expect((await after.accept('owner',envelope('before-failure'))).duplicate).toBe(true)
  await after.accept('owner',envelope('after-failure'))
  expect((await after.status('owner','room')).used).toBe(2)
 }finally{await cluster.close()}
},30000)
test.skipIf(!hasRqlited)('unknown commit result retries one durable event without spending a second slot',async()=>{
 const cluster=new RqliteTestCluster()
 try{
  await cluster.start();let loseNext=false,lost=0
  const fetcher:ControlFetch=async(input,init)=>{const response=await fetch(input,init);if(loseNext&&String(input).includes('/db/request')){loseNext=false;lost++;await response.arrayBuffer();throw new Error('simulated_response_lost_after_commit')}return response}
  const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints,timeoutMs:1000,fetch:fetcher}));await control.initialize();loseNext=true
  const result=await control.accept('owner',envelope('unknown-result'))
  expect(lost).toBe(1);expect(result.duplicate).toBe(true)
  expect((await control.status('owner','room')).used).toBe(1)
  expect((await control.pending('owner','room')).map(e=>e.eventId)).toEqual(['unknown-result'])
 }finally{await cluster.close()}
},30000)
