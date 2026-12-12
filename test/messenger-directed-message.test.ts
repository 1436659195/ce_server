import {expect,test} from 'bun:test'
import {createMessengerToolsFixture} from './support/messenger-tools-fixture'
import {routerCall} from './helpers/router-decision'

test('owner private greeting reaches a signed joined group once, excludes private drafts, and can be revoked',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try {
    const event=await f.humanSend(f.dmRoomId,'去项目讨论群@我，给我打个招呼。私密背景不要公开。')
    await f.waitUntil(()=>f.turns.some(t=>t.payload.conversation?.id===f.dmRoomId),'owner DM router')
    const main=f.turns.find(t=>t.payload.conversation?.id===f.dmRoomId)!,input=f.store.messages(f.botId).find(m=>m.sourceMessageRef===event.eventId)!
    const args={conversationId:f.groupRoomId,text:'PRIVATE DRAFT MUST NOT LEAK',opKey:'directed-greeting',instructionId:input.id}
    const sending=main.call('msg_send',args)
    await f.waitUntil(()=>f.turns.some(t=>t.toolNames.includes('directed_message')),'isolated expression')
    const isolated=f.turns.find(t=>t.toolNames.includes('directed_message'))!
    expect(isolated.toolNames).toEqual(['directed_message'])
    expect(isolated.payload).toMatchObject({instruction:{id:input.id,text:input.text}})
    expect(JSON.stringify(isolated.payload)).not.toContain('PRIVATE DRAFT')
    const actual='@Owner 你好，我来群里打个招呼！'
    await isolated.call('directed_message',{conversationId:f.groupRoomId,text:actual});isolated.finish()
    const receipt=await sending
    expect(receipt).toMatchObject({state:'accepted',text:actual})
    expect(receipt.messageRef).toStartWith('evt_')
    expect(await main.call('msg_send',args)).toEqual(receipt)
    const messages=(await f.humanRead(f.groupRoomId,{actor:'colleague'})).messages.filter(m=>m.authorAccountId==='assistant-member')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({eventId:receipt.messageRef,text:actual})
    expect(messages[0]!.plaintext.quote).toBeUndefined()
    expect(messages[0]!.plaintext.mentions).toContain('owner-member')
    expect(JSON.stringify(messages)).not.toContain('私密背景')
    expect(JSON.stringify(messages)).not.toContain('PRIVATE DRAFT')
    await expect(main.call('msg_send',{...args,instructionId:undefined,opKey:'try-copy-secret',text:'私密背景'})).rejects.toThrow()
    await f.waitUntil(()=>!!f.chat.messenger.store.visibleMessage(f.botId,receipt.messageRef),'accepted group message is locally visible')
    expect(await main.call('msg_revoke',{conversationId:f.groupRoomId,messageRef:receipt.messageRef,opKey:'revoke-directed-greeting'})).toMatchObject({revoked:true})
    expect((await f.humanRead(f.groupRoomId,{actor:'colleague'})).revocations.map(r=>r.eventId)).toContain(receipt.messageRef)
  } finally {await f.close()}
},20000)

test('a Worker cannot turn its private materials into a group instruction authorization',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try {
    const event=await f.humanSend(f.dmRoomId,'交给后台检查资料，在私聊回复。')
    await f.waitUntil(()=>f.turns.some(t=>t.payload.conversation?.id===f.dmRoomId),'private router')
    const main=f.turns.find(t=>t.payload.conversation?.id===f.dmRoomId)!,input=f.store.messages(f.botId).find(m=>m.sourceMessageRef===event.eventId)!
    await main.call('router_decide',routerCall({action:'start',feasibility:'can',replies:[],goal:'检查资料',delivery:'chat',newCase:{title:'检查',object:'资料',goal:'检查'},allowedOps:['read']}));main.finish()
    await f.waitUntil(()=>f.turns.some(t=>t.role==='worker'),'worker')
    await expect(f.turns.find(t=>t.role==='worker')!.call('msg_send',{conversationId:f.groupRoomId,text:'PRIVATE MATERIAL',opKey:'worker-forged',instructionId:input.id})).rejects.toThrow(/只有主人/)
    expect(f.turns.some(t=>t.toolNames.includes('directed_message'))).toBe(false)
    expect((await f.humanRead(f.groupRoomId)).messages).toHaveLength(0)
  }finally{await f.close()}
},20000)
