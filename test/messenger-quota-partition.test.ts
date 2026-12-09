import {expect,test} from 'bun:test'
import {createHash} from 'node:crypto'
import {MessagingControl} from '../src/relay/messaging/control'
import {RqliteControlStore} from '../src/relay/messaging/control-store'
import {hasRqlited,RqliteTestCluster} from './support/rqlite-cluster'
const envelope=(id:string)=>{const data=Buffer.from('cipher-'+id);return{ownerId:'owner',roomId:'room',eventId:id,ciphertext:data.toString('base64'),digest:createHash('sha256').update(data).digest('hex'),messageClass:'text' as const}}
test.skipIf(!hasRqlited)('real majority serializes competing20th21st and isolated old leader cannot accept another slot',async()=>{
 const cluster=new RqliteTestCluster()
 try{
  await cluster.start()
  const endpoints=cluster.endpoints
  const clients=endpoints.map(endpoint=>new MessagingControl(new RqliteControlStore({endpoints:[endpoint],timeoutMs:750})))
  await clients[0].initialize()
  const results=await Promise.allSettled(Array.from({length:21},(_,i)=>clients[i%3].accept('owner',envelope('e'+i))))
  expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(20)
  const old=await cluster.leader()
  for(let i=0;i<3;i++)if(i!==old)cluster.pause(i)
  await expect(clients[old].accept('owner',{...envelope('no-majority'),roomId:'other-room'})).rejects.toThrow('quota_authority_unavailable')
  await expect(clients[old].status('owner','room')).rejects.toThrow('quota_authority_unavailable')
  for(let i=0;i<3;i++)if(i!==old)cluster.resume(i)
  await cluster.until(async()=>{try{return(await clients[0].status('owner','room')).used===20}catch{return false}})
  expect((await clients[0].pending('owner','room')).length).toBe(20)
 }finally{await cluster.close()}
},30000)
test.skipIf(!hasRqlited)('real two-voter cluster refuses new quota when one voter stops',async()=>{
 const cluster=new RqliteTestCluster()
 try{
  await cluster.start(2)
  const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints,timeoutMs:750}));await control.initialize()
  const leader=await cluster.leader();await cluster.stop(1-leader)
  await expect(control.accept('owner',envelope('no-quorum'))).rejects.toThrow('quota_authority_unavailable')
 }finally{await cluster.close()}
},30000)
