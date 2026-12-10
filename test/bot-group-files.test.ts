import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { GroupFiles } from '../src/cli/bot-runtime/group-files'

test('authenticated on-demand chunks preserve bytes, reject forged sender and recheck withdrawal',async()=>{
 const bytes=Buffer.from('public attachment '.repeat(5000)),manifest={id:'file',kind:'artifact' as const,botId:'a',name:'public.txt',mime:'text/plain',size:bytes.length,hash:createHash('sha256').update(bytes).digest('hex')}
 let active=true,reads=0,forged=false
 const hosts:Record<string,GroupFiles>={}
 const make=()=>new GroupFiles({
  manifest:(_bot,group,message,source,file)=>{if(!active||group!=='g'||message!=='g:1'||source!=='a'||file!=='file')throw Error('denied');return {attachment:manifest,epoch:1}},
  authorize:auth=>{if(!active||auth.machineId!==`m-${auth.botId}`||auth.epoch!==1||auth.groupId!=='g')throw Error('denied')},
  read:()=>{reads++;return bytes},
  send:async(from,group,target,event)=>{await hosts[target]!.receive({botId:forged?'intruder':from,machineId:`m-${from}`,groupId:group,epoch:1,targetBotId:target},event)},timeoutMs:30
 })
 hosts.a=make();hosts.b=make()
 const input={botId:'b',sourceBotId:'a',groupId:'g',messageId:'g:1',attachmentId:'file'}
 expect(await hosts.b!.fetch(input)).toEqual({attachment:manifest,bytes})
 expect(reads).toBeGreaterThan(1)
 forged=true;await expect(hosts.b!.fetch(input)).rejects.toThrow();forged=false
 active=false;await expect(hosts.b!.fetch(input)).rejects.toThrow()
})
test('incomplete or changed bytes never become a verified file',async()=>{
 const file={id:'file',kind:'artifact' as const,botId:'a',name:'file.txt',mime:'text/plain',size:4,hash:'0'.repeat(64)}
 const hosts:Record<string,GroupFiles>={}
 for(const id of ['a','b'])hosts[id]=new GroupFiles({manifest:()=>({attachment:file,epoch:1}),authorize:()=>{},read:()=>Buffer.from('oops'),send:async(from,group,target,event)=>{await hosts[target]!.receive({botId:from,machineId:from,groupId:group,epoch:1,targetBotId:target},event)},timeoutMs:30})
 await expect(hosts.b!.fetch({botId:'b',sourceBotId:'a',groupId:'g',messageId:'g:1',attachmentId:'file'})).rejects.toThrow()
})
