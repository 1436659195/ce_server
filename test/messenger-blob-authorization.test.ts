import {afterEach,expect,test} from 'bun:test'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {BlindVault} from '../src/cli/messaging/blind-vault'
import {encryptBlob} from '../src/shared/blob-protocol'
let vault:BlindVault|undefined;let root:string
 afterEach(()=>{vault?.close();if(root)rmSync(root,{recursive:true,force:true})})
test('hash alone, another owner, altered action and expired capability cannot read or upload',()=>{
 let now=100
 root=mkdtempSync(join(tmpdir(),'vault-auth-'));vault=new BlindVault({root,deviceId:'l20',now:()=>now})
 const {manifest,cipherBytes}=encryptBlob(new TextEncoder().encode('secret'),{name:'r',mime:'text/plain'})
 const upload=vault.issueCapability({ownerId:'owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['upload'],expiresAt:1000})
 vault.put(upload,cipherBytes,{requestId:'r'})
 expect(()=>vault!.read(manifest.cipherHash)).toThrow('not_authorized')
 expect(()=>vault!.read(upload)).toThrow('not_authorized')
 const other=vault.issueCapability({ownerId:'other-owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['read'],expiresAt:1000})
 expect(()=>vault!.read(other)).toThrow('blob_expired')
 const read=vault.issueCapability({ownerId:'owner',cipherHash:manifest.cipherHash,cipherSize:manifest.cipherSize,actions:['read'],expiresAt:1000})
 const [body,sig]=read.split('.')
 const changed=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(body,'base64url').toString()),ownerId:'other-owner'})).toString('base64url')+'.'+sig
 expect(()=>vault!.read(changed)).toThrow('not_authorized')
 now=1001
 expect(()=>vault!.read(read)).toThrow('not_authorized')
 expect(()=>vault!.begin(upload,{requestId:'escape',cipherHash:'../../etc/passwd',cipherSize:10})).toThrow()
})
