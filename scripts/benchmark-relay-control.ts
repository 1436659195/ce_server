import {MessagingControl} from '../src/relay/messaging/control'
import {RqliteControlStore} from '../src/relay/messaging/control-store'
import {RqliteTestCluster} from '../test/support/rqlite-cluster'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
const cluster=new RqliteTestCluster()
try{
 await cluster.start()
 const control=new MessagingControl(new RqliteControlStore({endpoints:cluster.endpoints}));await control.initialize()
 const latency:number[]=[]
 for(let i=0;i<100;i++){
  const bytes=Buffer.from(`benchmark-${i}`),start=performance.now()
  await control.accept('owner',{ownerId:'owner',roomId:`room-${Math.floor(i/20)}`,eventId:`e-${i}`,ciphertext:bytes.toString('base64'),digest:createHash('sha256').update(bytes).digest('hex'),messageClass:'text'})
  latency.push(performance.now()-start)
 }
 latency.sort((a,b)=>a-b)
 console.log(JSON.stringify({scenario:'same-host three-voter loopback, sequential 100 small text commits in five rooms',p50Ms:latency[49],p95Ms:latency[94],maxMs:latency[99],rssKiB:cluster.processes.map(child=>{if(!child?.pid)return null;const text=readFileSync(`/proc/${child.pid}/status`,'utf8');return Number(text.match(/^VmRSS:\s+(\d+)/m)?.[1])})},null,2))
}finally{await cluster.close()}
