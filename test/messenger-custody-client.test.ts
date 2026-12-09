import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CustodyClient } from '../src/cli/messaging/custody-client'
import { custodyEnvelopeForMessage } from '../src/shared/custody'
import type { GroupEnvelope } from '../src/shared/group'
test('authorized nonmember host persists candidate before ack and exposes history only after commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'custody-client-')), sent: GroupEnvelope[] = []
  const client = new CustodyClient({ directory: root, deviceId: 'host', send: env => sent.push(env), request: async () => ({ ok: true, reqId: '', data: { envelopes: [], items: [] } }) })
  const envelope = custodyEnvelopeForMessage('owner', 'private-room', { seq: 1, ts: 1, ct: 'AQ==', from: { memberId: 'sender', name: 'sender' } })
  envelope.metadata = { ...envelope.metadata, pendingPublication: true }
  try {
    client.onEnvelope({ op: 'custody-put', payload: envelope })
    expect(sent).toHaveLength(0)
    client.authorizeOwner('owner'); sent.length = 0
    client.onEnvelope({ op: 'custody-put', payload: envelope })
    expect(sent.some(env => env.op === 'custody-ack')).toBe(true)
    expect(client.store('owner').get('owner', 'private-room', envelope.eventId)).toBeUndefined()
    client.onEnvelope({ op: 'custody-commit', payload: { ownerId: 'owner', roomId: 'private-room', eventId: envelope.eventId, digest: envelope.digest } })
    expect(client.store('owner').get('owner', 'private-room', envelope.eventId)?.ciphertext).toBe('AQ==')
  } finally { client.close(); rmSync(root, { recursive: true, force: true }) }
})
test('custody ack and history response return on their source Relay without using the primary sender',async()=>{
 const root=mkdtempSync(join(tmpdir(),'custody-source-')),primary:GroupEnvelope[]=[],secondary:GroupEnvelope[]=[]
 const client=new CustodyClient({directory:root,deviceId:'host',send:env=>primary.push(env),request:async()=>({ok:true,reqId:'',data:{envelopes:[],items:[]}})})
 try{client.authorizeOwner('owner');const envelope=custodyEnvelopeForMessage('owner','room',{seq:1,ts:1,ct:'AQ==',from:{memberId:'member',name:'Member'}});client.onEnvelope({op:'custody-put',payload:envelope},env=>secondary.push(env));client.onEnvelope({op:'custody-get',reqId:'read-on-secondary',payload:{ownerId:'owner',roomId:'room',eventId:envelope.eventId}},env=>secondary.push(env));expect(primary).toEqual([]);expect(secondary.map(e=>e.op)).toEqual(['custody-ack','custody-response']);expect((secondary[1].payload as any).data.ciphertext).toBe(envelope.ciphertext)}finally{client.close();rmSync(root,{recursive:true,force:true})}
})
test('owner grant retries a hello that was already rejected before the grant arrived',async()=>{
 const root=mkdtempSync(join(tmpdir(),'custody-grant-race-'));let attempts=0,rejectFirst!:(error:Error)=>void
 const client=new CustodyClient({directory:root,deviceId:'host',send(){},authorize:async()=>{attempts++;if(attempts===1)await new Promise<void>((_,reject)=>{rejectFirst=reject})},request:async()=>({ok:true,reqId:'',data:{envelopes:[],items:[]}})})
 try{client.authorizeOwner('owner');rejectFirst(new Error('custody_forbidden'));client.onEnvelope({op:'custody-authorize',payload:{ownerId:'owner',authorized:true}});await new Promise(resolve=>setTimeout(resolve,0));expect(attempts).toBe(2)}finally{client.close();rmSync(root,{recursive:true,force:true})}
})
