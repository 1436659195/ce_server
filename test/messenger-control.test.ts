import {afterEach,expect,test} from 'bun:test'
import {MessagingControl} from '../src/relay/messaging/control'
import {LocalSqliteControlStore} from '../src/relay/messaging/control-store'
import {createHash} from 'node:crypto'
import type {CustodyEnvelope} from '../src/shared/custody'
const stores:LocalSqliteControlStore[]=[]
afterEach(()=>{for(const s of stores.splice(0))s.close()})
export function envelope(id:string):CustodyEnvelope{const bytes=Buffer.from('cipher-'+id);return{ownerId:'owner',roomId:'room',eventId:id,digest:createHash('sha256').update(bytes).digest('hex'),ciphertext:bytes.toString('base64'),messageClass:'text'}}
test('conditional consensus-style transaction accepts exactly20 unique ciphertexts and preserves retries after release',async()=>{
 const s=new LocalSqliteControlStore(':memory:');stores.push(s);const c=new MessagingControl(s);await c.initialize()
 const results=await Promise.allSettled(Array.from({length:21},(_,i)=>c.accept('owner',envelope('e'+i))))
 expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(20)
 expect((await c.pending('owner','room'))).toHaveLength(20)
 await expect(c.accept('owner',{...envelope('e0'),metadata:{changed:true}})).rejects.toThrow('event_conflict')
 expect((await c.accept('owner',envelope('e0'))).duplicate).toBe(true)
 await c.ackCustody('owner',{ownerId:'owner',deviceId:'L20',roomId:'room',eventId:'e0',digest:envelope('e0').digest,storedAt:1})
 expect((await c.status('owner','room')).used).toBe(19)
 expect((await c.accept('owner',envelope('e0'))).duplicate).toBe(true)
 expect((await c.pending('owner','room')).some(e=>e.eventId==='e0')).toBe(false)
})
test('control mutations compare version atomically and operation IDs cannot change meaning',async()=>{
 const s=new LocalSqliteControlStore(':memory:');stores.push(s);const c=new MessagingControl(s);await c.initialize()
 const room=await c.createRoom('owner',{roomId:'room',ownerId:'owner',membershipEpoch:1,keyEpoch:1,members:['owner'],version:1},'create')
 expect(room.state.version).toBe(1)
 const next={...room.state,version:2,membershipEpoch:2,members:['owner','a']}
 await c.commitRoom('owner',{opId:'invite',roomId:'room',expectedVersion:1,next})
 expect((await c.commitRoom('owner',{opId:'invite',roomId:'room',expectedVersion:1,next})).duplicate).toBe(true)
 await expect(c.commitRoom('owner',{opId:'other',roomId:'room',expectedVersion:1,next:{...next,members:['owner','b']}})).rejects.toThrow('control_version_conflict')
 await expect(c.commitRoom('owner',{opId:'invite',roomId:'room',expectedVersion:1,next:{...next,members:['owner','b']}})).rejects.toThrow('operation_conflict')
 expect((await c.room('room'))?.members).toEqual(['owner','a'])
})
test('rqlite zero rows_affected omitted in JSON remains an explicit no-op',async()=>{
 const {RqliteControlStore}=await import('../src/relay/messaging/control-store')
 const control=new RqliteControlStore({endpoints:['http://127.0.0.1:1'],fetch:async()=>Response.json({results:[{last_insert_id:1,rows:null}]}) as never})
 expect((await control.transaction(['INSERT OR IGNORE INTO x VALUES (1)']))[0].rowsAffected).toBe(0)
})
