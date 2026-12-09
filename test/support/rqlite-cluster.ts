import {spawn, type ChildProcess} from 'node:child_process'
import {createServer} from 'node:net'
import {mkdtempSync,rmSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
export const rqlitedBinary=process.env.CE_RQLITED_BIN
export const hasRqlited=Boolean(rqlitedBinary&&existsSync(rqlitedBinary))
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms))
async function port():Promise<number>{return new Promise((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(0,'127.0.0.1',()=>{const address=server.address();if(!address||typeof address==='string'){reject(new Error('port'));return}server.close(error=>error?reject(error):resolve(address.port))})})}
export class RqliteTestCluster {
 readonly root=mkdtempSync(join(tmpdir(),'ce-rqlite-cluster-'))
 readonly processes:Array<ChildProcess|undefined>=[]
 readonly endpoints:string[]=[]
 readonly raftAddresses:string[]=[]
 private logs:string[]=[]
 private stopped=false
 async start(count=3):Promise<void>{
  if(!hasRqlited)throw new Error('set CE_RQLITED_BIN to verified rqlited')
  for(let i=0;i<count;i++){this.endpoints.push(`http://127.0.0.1:${await port()}`);this.raftAddresses.push(`127.0.0.1:${await port()}`);this.logs.push('')}
  for(let i=0;i<count;i++)this.spawn(i,count)
  try{await this.until(async()=>{const statuses=await Promise.all(this.endpoints.map(async url=>{try{const r=await fetch(`${url}/status`,{signal:AbortSignal.timeout(500)});return await r.json() as {store?:{leader?:{node_id?:string};raft?:{state?:string}}}}catch{return undefined}}));return statuses.some(s=>s?.store?.raft?.state==='Leader')},15000)}catch(error){await this.close();throw new Error(`${error instanceof Error?error.message:String(error)}\n${this.logs.join('\n').slice(-12000)}`)}
 }
 private spawn(i:number,count:number):void{
  const args=['-node-id',`n${i}`,'-http-addr',new URL(this.endpoints[i]).host,'-raft-addr',this.raftAddresses[i],'-bootstrap-expect',String(count),'-join',this.raftAddresses.join(','),'-raft-election-timeout','500ms','-raft-heartbeat-timeout','500ms',join(this.root,`n${i}`)]
  const child=spawn(rqlitedBinary!,args,{stdio:['ignore','pipe','pipe']});this.processes[i]=child
  child.stdout?.on('data',data=>{this.logs[i]=(this.logs[i]+data.toString()).slice(-12000)});child.stderr?.on('data',data=>{this.logs[i]=(this.logs[i]+data.toString()).slice(-12000)})
 }
 async leader():Promise<number>{for(let i=0;i<this.endpoints.length;i++){try{const status=await(await fetch(`${this.endpoints[i]}/status`,{signal:AbortSignal.timeout(500)})).json() as {store?:{raft?:{state?:string}}};if(status.store?.raft?.state==='Leader')return i}catch{/* stopped */}}throw new Error('no_leader')}
 async stop(index:number):Promise<void>{const child=this.processes[index];if(!child)return;this.processes[index]=undefined;child.kill('SIGTERM');await Promise.race([new Promise<void>(resolve=>child.once('exit',()=>resolve())),wait(2000).then(()=>{child.kill('SIGKILL')})])}
 pause(index:number):void{this.processes[index]?.kill('SIGSTOP')}
 resume(index:number):void{this.processes[index]?.kill('SIGCONT')}
 async until(check:()=>boolean|Promise<boolean>,timeout=10000):Promise<void>{const until=Date.now()+timeout;while(Date.now()<until){try{if(await check())return}catch{/* election in progress */}await wait(50)}throw new Error('rqlite_cluster_timeout')}
 async close():Promise<void>{if(this.stopped)return;this.stopped=true;for(const child of this.processes)child?.kill('SIGCONT');await Promise.all(this.processes.map((_,i)=>this.stop(i)));rmSync(this.root,{recursive:true,force:true})}
}
