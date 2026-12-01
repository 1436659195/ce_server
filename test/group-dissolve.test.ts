import { test, expect } from 'bun:test'
import { GroupRegistry } from '../src/relay/groups'
test('owner dissolve is durable and idempotent for old and v2 groups; outsiders denied; offline seats learn closure', () => {
 for(const protocol of [undefined,2]){
 let disk='',fails=false
 const owner={id:{role:'phone',phoneId:'o'},sent:[] as any[]},other={id:{role:'phone',phoneId:'x'},sent:[] as any[]}
 const ctx={meta:(s:any)=>s.id,send:(s:any,w:string)=>s.sent.push(JSON.parse(Buffer.from(JSON.parse(w).payload,'base64').toString())),loadState:()=>disk||null,saveState:(s:string)=>{if(fails)throw Error('disk');disk=s}}
 let reg=new GroupRegistry(ctx),seq=0
 const call=(s:any,op:string,groupId?:string,payload:any={})=>{reg.handle(s,JSON.stringify({op,groupId,payload,reqId:String(++seq)}));return s.sent.at(-1).payload}
 const gid=call(owner,'group-create',undefined,{meta:{name:'test',protocol},ownerName:'owner'}).data.groupId
 expect(call(other,'group-dissolve',gid).ok).toBe(false)
 fails=true;expect(call(owner,'group-dissolve',gid).ok).toBe(false)
 fails=false;expect(call(owner,'group-sync',gid).ok).toBe(true)
 expect(call(owner,'group-dissolve',gid).ok).toBe(true)
 reg=new GroupRegistry(ctx)
 expect(call(owner,'group-dissolve',gid).ok).toBe(true)
 expect(call(other,'group-dissolve',gid).ok).toBe(false)
 expect(call(owner,'group-sync',gid).error.code).toBe('group_dissolved')
 expect(call(owner,'group-post',gid,{ct:'blocked'}).ok).toBe(false)
 }
})
