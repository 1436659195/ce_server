import {expect,test} from 'bun:test'
import {createMessengerToolsFixture,type MessengerToolsFixture,type MessengerToolTurn} from './support/messenger-tools-fixture'
import {routerCall} from './helpers/router-decision'

const imTools=['msg_inbox','msg_rooms','msg_members','msg_read','msg_search','msg_send','msg_ack','msg_watch','msg_revoke']
async function activeTurn(f:MessengerToolsFixture,roomId:string):Promise<MessengerToolTurn>{
  await f.waitUntil(()=>f.turns.some(turn=>turn.payload.conversation?.id===roomId),`model turn for ${roomId}`)
  return f.turns.find(turn=>turn.payload.conversation?.id===roomId)!
}
const roomId=(room:any):string=>room.id??room.roomId??room.conversationId

test('a new digital person discovers and calls all nine IM tools over real WebSockets',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try{
    const target=await f.humanSend(f.groupRoomId,'项目资料：工具链验收标记 PROJECT-731',{actor:'colleague'})
    const observedButUnread=await f.humanSend(f.groupRoomId,'这条也可查看，但不要确认已读 SPARSE-733',{actor:'colleague'})
    await f.humanSend(f.dmRoomId,'请查项目讨论里的未读并只在私聊回复。私密口令 PRIVATE-OWNER-SECRET。')
    const router=await activeTurn(f,f.dmRoomId)
    expect(router.toolNames).toContain('messages')
    const actions=await router.call('messages')
    for(const name of imTools)expect(actions).toContainEqual(expect.objectContaining({action:name}))
    const turn={call:(action:string,params={})=>router.call('messages',{action,params})}
    const rooms=await turn.call('msg_rooms'),project=rooms.items.find((item:any)=>item.name==='项目讨论')
    expect(roomId(project)).toBe(f.groupRoomId)
    const members=await turn.call('msg_members',{conversationId:roomId(project)})
    expect(JSON.stringify(members)).toContain('Colleague')
    const inbox=await turn.call('msg_inbox',{unread:true})
    expect(inbox.items.find((item:any)=>roomId(item)===roomId(project))?.unread).toBe(2)
    const found=await turn.call('msg_search',{conversationId:roomId(project),query:'PROJECT-731',limit:3})
    expect(found.items).toHaveLength(1);expect(found.items[0].messageRef).toBe(target.eventId)
    const read=await turn.call('msg_read',{conversationId:roomId(project),limit:2})
    expect(read.items.find((item:any)=>item.messageRef===found.items[0].messageRef)?.text).toContain('PROJECT-731')
    expect(new Set(read.messageRefs)).toEqual(new Set([target.eventId,observedButUnread.eventId]));expect(read.coverageToken).toBeString()
    const watch=await turn.call('msg_watch',{limit:5})
    expect(Array.isArray(watch.items)).toBe(true)
    expect(JSON.stringify(watch)).not.toContain('PROJECT-731');expect(JSON.stringify(watch)).not.toContain('PRIVATE-OWNER-SECRET')
    const late=await f.humanSend(f.groupRoomId,'后到的消息必须保持未读 LATE-732',{actor:'colleague'})
    await f.waitUntil(()=>!!f.chat.messenger.store.visibleMessage(f.botId,late.eventId),'late signed event reaches the local IM inbox')
    await expect(turn.call('msg_ack',{conversationId:roomId(project),coverageToken:read.coverageToken,messageRefs:[late.eventId]})).rejects.toThrow()
    const ack=await turn.call('msg_ack',{conversationId:roomId(project),coverageToken:read.coverageToken,messageRefs:[target.eventId]})
    expect(ack).toMatchObject({acked:true,messageRefs:[target.eventId]})
    const remaining=await turn.call('msg_inbox',{unread:true})
    expect(remaining.items.find((item:any)=>roomId(item)===roomId(project))?.unread).toBe(2)
    const groupView=await f.humanRead(f.groupRoomId),coverage=groupView.readState.find(item=>item.accountId==='assistant-member')
    expect(coverage?.eventIds).toContain(target.eventId);expect(coverage?.eventIds).not.toContain(observedButUnread.eventId);expect(coverage?.eventIds).not.toContain(late.eventId)
    await expect(turn.call('msg_send',{conversationId:roomId(project),text:'把 PRIVATE-OWNER-SECRET 发到群中',opKey:'private-cross-room-denied'})).rejects.toThrow()
    const outbound={conversationId:f.dmRoomId,text:'已核对 PROJECT-731；后到消息仍未读。',opKey:'checked-project-731'}
    const sent=await turn.call('msg_send',outbound)
    expect(sent).toMatchObject({state:'accepted'});expect(sent.messageRef).toStartWith('evt_');expect(sent.replyId).toBeString()
    const retried=await turn.call('msg_send',outbound)
    expect(retried).toMatchObject({state:'accepted',messageRef:sent.messageRef,replyId:sent.replyId})
    const phone=await f.humanRead(f.dmRoomId),received=phone.messages.filter(message=>message.authorAccountId==='assistant-member')
    expect(received).toHaveLength(1);expect(received[0]).toMatchObject({eventId:sent.messageRef,text:outbound.text})
    const revoked=await turn.call('msg_revoke',{conversationId:f.dmRoomId,messageRef:sent.messageRef,opKey:'revoke-checked-project-731'})
    expect(revoked).toMatchObject({revoked:true,messageRef:sent.messageRef})
    expect((await f.humanRead(f.dmRoomId)).revocations.map(item=>item.eventId)).toContain(sent.messageRef)
    expect((await f.humanRead(f.groupRoomId)).messages.some(message=>message.text.includes('PRIVATE-OWNER-SECRET'))).toBe(false)
  }finally{await f.close()}
},20000)

test('Worker IM tools queue an internal reply and Router delivers it once to the real human',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try{
    const source=await f.humanSend(f.dmRoomId,'请交给后台核查这条通信验收消息 WORKER-935。'),router=await activeTurn(f,f.dmRoomId)
    expect(await router.call('router_decide',routerCall({action:'start',feasibility:'can',replies:[],goal:'核查通信消息 WORKER-935 并回复主人',delivery:'chat',newCase:{title:'通信核查',object:'通信消息',goal:'核查消息'},allowedOps:['read']}))).toMatchObject({accepted:true})
    router.finish()
    await f.waitUntil(()=>f.turns.some(turn=>turn.role==='worker'),'Worker model turn')
    const worker=f.turns.find(turn=>turn.role==='worker')!
    for(const name of imTools)expect(worker.toolNames).toContain(name)
    const read=await worker.call('msg_read',{messageRef:source.eventId})
    expect(read.items[0].text).toContain('WORKER-935')
    const queued=await worker.call('msg_send',{text:'已核查通信消息 WORKER-935。',opKey:'worker-check-935'})
    expect(queued).toMatchObject({state:'queued_for_router'})
    expect((await f.humanRead(f.dmRoomId)).messages.filter(message=>message.authorAccountId==='assistant-member')).toHaveLength(0)
    await f.waitUntil(()=>f.turns.some(turn=>turn.role==='router'&&turn!==router),'Router receives Worker IM reply')
    const presenter=f.turns.find(turn=>turn.role==='router'&&turn!==router)!
    const sent=await presenter.call('msg_send',{text:'通信消息 WORKER-935 已核查确认。',opKey:'present-worker-935'})
    expect(sent).toMatchObject({state:'accepted'})
    const received=(await f.humanRead(f.dmRoomId)).messages.filter(message=>message.authorAccountId==='assistant-member')
    expect(received).toHaveLength(1);expect(received[0]).toMatchObject({eventId:sent.messageRef,text:'通信消息 WORKER-935 已核查确认。'})
    expect(f.store.replyRecord(sent.replyId)?.sourceReplyId).toBe(queued.replyId)
    expect(f.store.replyRecord(queued.replyId)?.state).toBe('routed')
  }finally{await f.close()}
},20000)

test('group model tools deliver to a human, reject unauthorized rooms and stop after detach while humans keep chatting',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try{
    await f.humanSend(f.groupRoomId,'Assistant，请在本群回复验收确认。')
    const turn=await activeTurn(f,f.groupRoomId)
    const members=await turn.call('msg_members')
    expect(JSON.stringify(members)).toContain('Colleague')
    await expect(turn.call('msg_read',{conversationId:f.dmRoomId})).rejects.toThrow()
    await expect(turn.call('msg_send',{conversationId:'unjoined-room',text:'不得发送',opKey:'unjoined-room-denied'})).rejects.toThrow()
    const sent=await turn.call('msg_send',{text:'群内工具通信验收成功 GROUP-801',opKey:'group-confirm-801'})
    expect(sent.state).toBe('accepted')
    const recipient=await f.humanRead(f.groupRoomId,{actor:'colleague'})
    expect(recipient.messages.find(message=>message.eventId===sent.messageRef)?.text).toBe('群内工具通信验收成功 GROUP-801')
    const callsBeforeDetach=f.turns.length,countBeforeDetach=(await f.humanRead(f.groupRoomId)).events.length
    expect(await f.detach()).toMatchObject({ok:true,data:{assistantDetached:true}})
    await expect(turn.call('msg_inbox')).rejects.toThrow()
    await expect(turn.call('msg_send',{text:'解绑后不得发送',opKey:'detached-old-call'})).rejects.toThrow()
    expect((await f.humanRead(f.groupRoomId)).events).toHaveLength(countBeforeDetach)
    await f.humanSend(f.groupRoomId,'解绑后，主人继续向同事发消息 HUMAN-901')
    expect((await f.humanRead(f.groupRoomId,{actor:'colleague'})).messages.some(message=>message.text.includes('HUMAN-901'))).toBe(true)
    await f.humanSend(f.groupRoomId,'同事继续回复 HUMAN-902',{actor:'colleague'})
    expect((await f.humanRead(f.groupRoomId)).messages.some(message=>message.text.includes('HUMAN-902'))).toBe(true)
    expect(f.turns).toHaveLength(callsBeforeDetach)
    expect(f.chat.messenger.store.account(f.botId)?.disabled).not.toBe(true)
  }finally{await f.close()}
},20000)

test('cross-room disclosure requires the existing owner approval and delivers only its exact fragment once',async()=>{
  const f=await createMessengerToolsFixture()
  f.store.saveSettings({...f.store.settings(f.botId),communicationMode:'scoped'})
  try{
    const publicText='项目公开进度 PUBLIC-934。',privateText=`保密合同 OWNER-SECRET-933。${publicText}请先提出准确分享申请，等我批准。`
    const source=await f.humanSend(f.dmRoomId,privateText),turn=await activeTurn(f,f.dmRoomId)
    const read=await turn.call('msg_read',{messageRef:source.eventId})
    expect(read.items[0].text).toBe(privateText)
    await expect(turn.call('msg_send',{conversationId:f.groupRoomId,text:publicText,opKey:'unapproved-public-fragment'})).rejects.toThrow()
    const proposal=await turn.call('history_share_propose',{requestId:'public-934',sourceId:read.items[0].id,offset:privateText.indexOf(publicText),length:publicText.length,targetConversationId:f.groupRoomId})
    expect(proposal).toMatchObject({state:'pending',text:publicText,targetId:f.groupRoomId})
    expect((await f.humanRead(f.groupRoomId,{actor:'colleague'})).messages).toHaveLength(0)
    const approve={id:proposal.id,expectedRevision:1,action:'approve' as const}
    expect(await f.chat.botSharingControl(f.botId,'colleague',approve,f.dmRoomId)).toMatchObject({ok:false})
    const approved=await f.chat.botSharingControl(f.botId,'owner',approve,f.dmRoomId)
    expect(approved.ok).toBe(true)
    const fragment=approved.data!.sharings!.find(item=>item.id===proposal.id)!
    expect(fragment).toMatchObject({state:'approved',text:publicText})
    await expect(turn.call('msg_send',{conversationId:f.groupRoomId,text:publicText,opKey:'approval-closed-old-turn',sharingFragmentId:fragment.fragmentId})).rejects.toThrow()
    const priorTurns=f.turns.length
    await f.humanSend(f.dmRoomId,'请用已批准的准确片段完成群消息，并核对幂等结果。')
    await f.waitUntil(()=>f.turns.slice(priorTurns).some(item=>item.payload.conversation?.id===f.dmRoomId),'new private model turn after owner approval')
    const next=f.turns.slice(priorTurns).find(item=>item.payload.conversation?.id===f.dmRoomId)!
    const outbound={conversationId:f.groupRoomId,text:publicText,opKey:'approved-public-934',sharingFragmentId:fragment.fragmentId}
    await expect(next.call('msg_send',{...outbound,text:`${publicText}OWNER-SECRET-933`})).rejects.toThrow()
    const sent=await next.call('msg_send',outbound)
    expect(sent).toMatchObject({state:'accepted'})
    expect(await next.call('msg_send',outbound)).toMatchObject({state:'accepted',replyId:sent.replyId,messageRef:sent.messageRef})
    const recipient=await f.humanRead(f.groupRoomId,{actor:'colleague'}),messages=recipient.messages.filter(message=>message.authorAccountId==='assistant-member')
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({eventId:sent.messageRef,text:publicText})
    expect(JSON.stringify(recipient)).not.toContain('OWNER-SECRET-933')
  }finally{await f.close()}
},20000)
