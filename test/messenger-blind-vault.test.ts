import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {encryptBlob,decryptBlob} from '../src/shared/blob-protocol'
import {BlindVault} from '../src/cli/messaging/blind-vault'
const roots:string[]=[];const closers:Array<()=>void>=[]
afterEach(()=>{for(const f of closers.splice(0))f();for(const r of roots.splice(0))rmSync(r,{recursive:true,force:true})})
function fixture(options:{maxBytes?:number;ttlMs?:number;draftTtlMs?:number;now?:()=>number}={}){const root=mkdtempSync(join(tmpdir(),'blind-vault-'));roots.push(root);const vault=new BlindVault({root,deviceId:'l20',...options});closers.push(()=>vault.close());return {root,vault}}
const plain=new TextEncoder().encode('private-file-which-host-cannot-read')
test('actual NaCl ciphertext is portable, authenticated and blindly stored without file keys',()=>{
 const {root,vault}=fixture();const {manifest,cipherBytes}=encryptBlob(plain,{name:'report.txt',mime:'text/plain'})
 expect(manifest.cipherSize).toBe(plain.length+40)
 expect(decryptBlob(manifest,cipherBytes)).toEqual(plain)
 const broken=Uint8Array.from(cipherBytes);broken[40]^=1
 expect(()=>decryptBlob(manifest,broken)).toThrow('cipher_hash_mismatch')
 const cap=vault.issueCapability({ownerId:'owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['upload','read','claim'],expiresAt:Date.now()+60000})
 const receipt=vault.put(cap,cipherBytes,{requestId:'req'})
 expect(receipt.deviceId).toBe('l20')
 const encrypted=vault.read(cap)
 expect(encrypted).toEqual(cipherBytes)
 expect(new TextDecoder().decode(encrypted)).not.toContain('private-file')
 expect(JSON.stringify(vault.inventory('owner'))).not.toContain(manifest.fileKey)
 expect(readFileSync(join(root,'vault.sqlite')).includes(Buffer.from(manifest.fileKey))).toBe(false)
})
test('chunk retry and restart resume preserve offsets and only verified complete files receive custody',()=>{
 const {root,vault}=fixture();const {manifest,cipherBytes}=encryptBlob(plain,{name:'r.txt',mime:'text/plain'})
 const cap=vault.issueCapability({ownerId:'owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['upload','read'],expiresAt:Date.now()+60000})
 const begin=vault.begin(cap,{requestId:'req',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize})
 expect(vault.chunk(cap,begin.uploadId,0,cipherBytes.subarray(0,20)).offset).toBe(20)
 expect(vault.chunk(cap,begin.uploadId,0,cipherBytes.subarray(0,20)).offset).toBe(20)
 expect(()=>vault.finish(cap,begin.uploadId)).toThrow('upload_incomplete')
 vault.close()
 const resumed=new BlindVault({root,deviceId:'l20'});closers.push(()=>resumed.close())
 expect(resumed.begin(cap,{requestId:'req',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize}).offset).toBe(20)
 resumed.chunk(cap,begin.uploadId,20,cipherBytes.subarray(20))
 expect(resumed.finish(cap,begin.uploadId).cipherHash).toBe(manifest.cipherHash)
 expect(resumed.read(cap)).toEqual(cipherBytes)
})
test('GC respects leases, expires old replicas and refuses quota protected by active transfer',()=>{
 let now=1000
 const {vault}=fixture({maxBytes:160,ttlMs:100,now:()=>now})
 const one=encryptBlob(new Uint8Array(60),{name:'1',mime:'application/octet-stream'})
 const two=encryptBlob(new Uint8Array(60).fill(2),{name:'2',mime:'application/octet-stream'})
 const cap=(m:typeof one.manifest)=>vault.issueCapability({ownerId:'owner',cipherHash:m.cipherHash,cipherSize:m.cipherSize,actions:['upload','read','claim'],expiresAt:100000})
 const c1=cap(one.manifest),c2=cap(two.manifest)
 vault.put(c1,one.cipherBytes,{requestId:'1'})
 const lease=vault.lease(c1,1000)
 expect(()=>vault.put(c2,two.cipherBytes,{requestId:'2'})).toThrow('storage_full')
 now+=200
 vault.gc('owner')
 expect(vault.read(c1)).toEqual(one.cipherBytes)
 vault.releaseLease(c1,lease.id)
 now+=101;vault.gc('owner')
 expect(()=>vault.read(c1)).toThrow('blob_expired')
})
test('cancelled drafts never delete a claimed message object and abandoned completed uploads expire',()=>{
 let now=100
 const {vault}=fixture({now:()=>now,ttlMs:10000,draftTtlMs:100})
 const first=encryptBlob(plain,{name:'r',mime:'text/plain'})
 const cap=vault.issueCapability({ownerId:'owner',cipherHash:first.manifest.cipherHash,cipherSize:first.manifest.cipherSize,actions:['upload','read','claim'],expiresAt:100000})
 const u=vault.begin(cap,{requestId:'one',cipherHash:first.manifest.cipherHash,cipherSize:first.manifest.cipherSize,draftId:'draft'})
 vault.chunk(cap,u.uploadId,0,first.cipherBytes);vault.finish(cap,u.uploadId);vault.claim(cap,'room:message');vault.cancel(cap,u.uploadId)
 expect(vault.read(cap)).toEqual(first.cipherBytes)
 const second=encryptBlob(plain,{name:'r2',mime:'text/plain'})
 const other=vault.issueCapability({ownerId:'owner',cipherHash:second.manifest.cipherHash,cipherSize:second.manifest.cipherSize,actions:['upload','read'],expiresAt:100000})
 vault.put(other,second.cipherBytes,{requestId:'abandoned'})
 now+=101;vault.gc('owner')
 expect(()=>vault.read(other)).toThrow('blob_expired')
 expect(vault.read(cap)).toEqual(first.cipherBytes)
})
test('backend opens the same deterministic attachment vector as the App',()=>{
 const cipherBytes=Buffer.from('AAECAwQFBgcICQoLDA0ODxAREhMUFRYXxsZl16hNs9XZZcXBd47CHx+YXSGzlexV7xzqUAv9M+cmwCL/7VFLjnTKCvE7sw==','base64')
 const manifest={v:2 as const,kind:'blob' as const,cipher:'xsalsa20-poly1305' as const,cipherHash:'56d32b32ec216a9095f2353ebed1ff688febdb4b212095f86391fc71eea141e3',plainHash:'0b03e56ee1e0d861f2023dcc0554f0197910c8cc4548e3f9f851a58bba3deeda',fileKey:'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',plainSize:30,cipherSize:70,name:'fixture.txt',mime:'text/plain',hosts:[],access:[]}
 expect(new TextDecoder().decode(decryptBlob(manifest,cipherBytes))).toBe('Agent_NET encrypted attachment')
})

test('message references survive expiry and quota pressure without extending read grants',()=>{
 let now=10
 const {vault}=fixture({now:()=>now,ttlMs:100,draftTtlMs:50,maxBytes:120})
 const put=(id:string)=>{
  const {manifest,cipherBytes}=encryptBlob(plain,{name:id,mime:'text/plain'})
  const grant=()=>vault.issueCapability({ownerId:'owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['upload','read','claim'],expiresAt:now+150})
  const cap=grant()
  vault.put(cap,cipherBytes,{requestId:id})
  return {cap,grant,cipherBytes}
 }
 const sent=put('sent')
 vault.claim(sent.cap,'room:1')
 now+=200
 expect(vault.gc().removed).toBe(0)
 expect(()=>vault.read(sent.cap)).toThrow()
 expect(()=>put('new')).toThrow('storage_full')
 expect(vault.read(sent.grant())).toEqual(sent.cipherBytes)
})
