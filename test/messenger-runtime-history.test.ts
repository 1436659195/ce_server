import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MessengerStore } from '../src/cli/messaging/store'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { RuntimeMessagingHistory } from '../src/cli/bot-runtime/messaging-history'
import { migrateRuntimeHistory } from '../src/cli/bot-runtime/messaging-adapter'
import { createHash } from 'node:crypto'
test('Runtime history reads independent IM and retains Runtime source revocation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-im-history-')), im = new MessengerStore({ path: join(root, 'im.sqlite') }), runtime = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  try {
    im.upsertAccount({ id: 'bot', name: 'bot', ownerId: 'owner', createdAt: 1 }); im.setMembership({ accountId: 'bot', roomId: 'dm', memberId: 'me', active: true })
    im.putMessage({ ref: 'ref', roomId: 'dm', seq: 1, timestamp: 1, authorAccountId: 'owner', text: 'independent text' }, { accountIds: ['bot'] })
    const history = new RuntimeMessagingHistory(im, runtime)
    const page = await history.execute('bot', 'dm', 'chat_search', { query: 'independent' }, { ownerId: 'owner', audience: 'owner', epoch: 0 }) as any
    expect(page.messages[0].text).toBe('independent text')
    const policy = runtime.conversations.policy('bot', 'ref')!
    runtime.conversations.source({ ...policy, version: policy.version + 1, valid: false })
    expect((await history.execute('bot', 'dm', 'chat_search', { query: 'independent' }, { ownerId: 'owner', audience: 'owner', epoch: 0 }) as any).messages).toHaveLength(0)
    await expect(history.execute('bot', 'other', 'chat_read', { messageId: 'ref' }, { ownerId: 'owner', audience: 'owner', epoch: 0 })).rejects.toThrow('not_member')
  } finally { runtime.close(); im.close(); rmSync(root, { recursive: true, force: true }) }
})

test('default open history reads owner-visible sources across audiences and scoped mode restores disclosure limits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-open-history-')), im = new MessengerStore({ path: join(root, 'im.sqlite') }), runtime = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  try {
    im.upsertAccount({ id: 'bot', name: 'Bot', ownerId: 'owner', createdAt: 1 })
    im.setMembership({ accountId: 'bot', roomId: 'source', memberId: 'me', active: true })
    im.putMessage({ ref: 'private-ref', roomId: 'source', timestamp: 1, authorAccountId: 'owner', text: 'owner-visible source' }, { accountIds: ['bot'] })
    runtime.conversations.source({ id: 'private-ref', botId: 'bot', version: 1, valid: true, audiences: ['owner'], dependencies: [] })
    const history = new RuntimeMessagingHistory(im, runtime), scope = { ownerId: 'owner', audience: 'destination@3', epoch: 3 }
    expect((await history.execute('bot', 'source', 'chat_read', { messageId: 'private-ref' }, scope) as any).text).toBe('owner-visible source')
    runtime.saveSettings({ ...runtime.settings('bot'), communicationMode: 'scoped' } as any)
    expect((await history.execute('bot', 'source', 'chat_read', { messageId: 'private-ref' }, scope) as any).error).toBeDefined()
    runtime.saveSettings({ ...runtime.settings('bot'), communicationMode: 'open' } as any)
    runtime.conversations.source({ ...runtime.conversations.policy('bot', 'private-ref')!, version: 2, valid: false })
    expect((await history.execute('bot', 'source', 'chat_read', { messageId: 'private-ref' }, scope) as any).error).toBeDefined()
    im.setMembership({ accountId: 'bot', roomId: 'source', memberId: 'me', active: false })
    await expect(history.execute('bot', 'source', 'chat_recent', {}, scope)).rejects.toThrow('not_member')
  } finally { runtime.close(); im.close(); rmSync(root, { recursive: true, force: true }) }
})

test('signed group history identifies other humans from the authenticated author seat',async()=>{
  const root=mkdtempSync(join(tmpdir(),'signed-group-author-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
  try{
    im.upsertAccount({id:'bot',name:'Bot',ownerId:'owner',createdAt:1})
    im.setMembership({accountId:'bot',roomId:'g',memberId:'bot-seat',active:true})
    im.saveSetting('bindings:bot',{g:{memberId:'bot-seat',members:[{memberId:'visitor-seat',human:true,phoneId:'visitor',name:'Visitor'},{memberId:'owner-seat',human:true,phoneId:'owner',name:'Owner'},{memberId:'other-bot-seat',human:false,botId:'other-bot',ownerPhoneId:'owner',name:'Other bot'}]}})
    for(const [index,[ref,seat,account,name]] of [['visitor-event','visitor-seat','visitor','Visitor'],['bot-event','other-bot-seat','other-bot','Other bot'],['owner-event','owner-seat','owner','Owner']].entries()){
      im.putMessage({ref,roomId:'g',timestamp:index+1,authorAccountId:account,authorMemberId:seat,authorName:name,text:`message ${ref}`,signedEventDigest:`verified-${ref}`,transport:{version:1,eventId:ref,roomId:'g',authorAccountId:seat}},{accountIds:['bot']})
    }
    const history=new RuntimeMessagingHistory(im,runtime),scope={ownerId:'owner',audience:'owner',epoch:0}
    const page=await history.execute('bot','g','chat_recent',{order:'asc'},scope) as any
    expect(page.messages.map((message:any)=>[message.author,message.authorMemberId])).toEqual([['human','visitor-seat'],['bot','other-bot-seat'],['owner','owner-seat']])
    const original=await history.execute('bot','g','chat_read',{messageId:'visitor-event'},scope) as any
    expect(original).toMatchObject({author:'human',authorAccountId:'visitor',authorMemberId:'visitor-seat',authorName:'Visitor'})
  }finally{runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('signed history reuses the Runtime input source and never promotes another human to owner', async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-signed-history-')), im = new MessengerStore({ path: join(root, 'im.sqlite') }), runtime = new BotRuntimeStore(join(root, 'runtime.sqlite'))
  try {
    im.upsertAccount({ id: 'bot', name: 'bot', ownerId: 'owner', createdAt: 1 }); im.setMembership({ accountId: 'bot', roomId: 'g', memberId: 'me', active: true })
    im.putMessage({ ref: 'evt_signed', roomId: 'g', timestamp: 1, authorAccountId: 'other-member', text: 'other human', transport: { from: { human: true, phoneId: 'other-owner' } } }, { accountIds: ['bot'] })
    const input = runtime.receive({ botId: 'bot', groupId: 'g', seq: 1, sourceMessageRef: 'evt_signed', text: 'other human', senderId: 'other-member', memberId: 'me', createdAt: 1, receivedAt: 1 })
    runtime.conversations.source({ id: input.id, botId: 'bot', version: 1, valid: true, dependencies: [], audiences: ['owner'] })
    const history = new RuntimeMessagingHistory(im, runtime), scope = { ownerId: 'owner', audience: 'owner', epoch: 0 }
    const page = await history.execute('bot', 'g', 'chat_recent', {}, scope) as any
    expect(page.messages[0].id).toBe(input.id)
    expect(page.messages[0].author).toBe('human')
    migrateRuntimeHistory(runtime, im, 'bot')
    expect(im.read('bot', 'g').items.map(message => message.ref)).toEqual(['evt_signed'])
    expect(im.resolveAlias({ sourceSystem: 'runtime-inbox', accountId: 'bot', roomId: 'g', legacyId: input.id })).toBe('evt_signed')
    expect(im.resolveAlias({ sourceSystem: 'relay', accountId: 'bot', roomId: 'g', legacyId: 'g:1' })).toBeUndefined()
    expect((await history.execute('bot', 'g', 'chat_recent', { author: 'owner' }, scope) as any).messages).toHaveLength(0)
    runtime.conversations.source({ ...runtime.conversations.policy('bot', input.id)!, version: 2, valid: false })
    expect((await history.execute('bot', 'g', 'chat_read', { messageId: 'evt_signed' }, scope) as any).error).toBeDefined()
    expect(runtime.conversations.policy('bot', 'evt_signed')).toBeUndefined()
  } finally { runtime.close(); im.close(); rmSync(root, { recursive: true, force: true }) }
})

test('restarting Runtime history migration preserves the accepted signed reply identity', () => {
  const root=mkdtempSync(join(tmpdir(),'runtime-signed-reply-history-')),imPath=join(root,'im.sqlite'),runtimePath=join(root,'runtime.sqlite')
  let im=new MessengerStore({path:imPath}),runtime=new BotRuntimeStore(runtimePath)
  try {
    im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
    const reply=runtime.reply({botId:'bot',groupId:'g',author:'router',purpose:'answer',text:'published signed reply',key:'signed-reply',policyRevision:1})
    runtime.markReplySent(reply.id)
    const opKey=`runtime_${reply.id}`,message={ref:'evt_signed_runtime_reply',roomId:'g',timestamp:2,authorAccountId:'bot',authorMemberId:'me',text:reply.text,opKey,signedEventDigest:'verified-signed-reply-digest',transport:{version:1,eventId:'evt_signed_runtime_reply',roomId:'g'}}
    im.enqueueOutbox({id:'other-room-outbox',accountId:'bot',roomId:'other',opKey,message:{...message,roomId:'other',ref:'evt_other_room'},state:'accepted',createdAt:1})
    im.enqueueOutbox({id:'signed-reply-outbox',accountId:'bot',roomId:'g',opKey,message,state:'accepted',createdAt:2})
    im.putMessage(message,{accountIds:['bot']})
    const legacyRef=`msg_${createHash('sha256').update(JSON.stringify(['g','me',opKey])).digest('hex')}`
    const migrate=()=>migrateRuntimeHistory(runtime,im,'bot',{resolveReplyRef:()=>legacyRef})
    expect(migrate()).toEqual({imported:1,unresolvedReplies:0})
    im.close();runtime.close();im=new MessengerStore({path:imPath});runtime=new BotRuntimeStore(runtimePath)
    expect(migrate()).toEqual({imported:1,unresolvedReplies:0})
    expect(im.read('bot','g').items.map(item=>item.ref)).toEqual([message.ref])
    expect(im.message(legacyRef)).toBeUndefined()
    expect(im.resolveAlias({sourceSystem:'runtime-reply',accountId:'bot',roomId:'g',legacyId:opKey})).toBe(message.ref)
    expect(im.resolveAlias({sourceSystem:'runtime-reply-id',accountId:'bot',roomId:'g',legacyId:reply.id})).toBe(message.ref)
    expect(im.resolveAlias({sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:1'})).toBeUndefined()
    expect(runtime.messagingSourceRef('bot',reply.id)).toBe(message.ref)
    expect(runtime.messagingSourceRef('bot',opKey)).toBe(message.ref)
    const seq=runtime.existingRuntimeSequence('bot','g',message.ref)
    expect(seq).toBeGreaterThan(0)
    expect(runtime.runtimeMessageRefForSequence('bot','g',seq!)).toBe(message.ref)
    expect(runtime.messagingSourceRef('bot',`g:${seq}`)).toBeUndefined()
  } finally {runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('legacy sent reply migration keeps stable source aliases without allocating signed local sequences', () => {
  const root=mkdtempSync(join(tmpdir(),'runtime-legacy-reply-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
  try {
    im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
    const reply=runtime.reply({botId:'bot',groupId:'g',author:'router',purpose:'answer',text:'old published legacy reply',key:'legacy-reply',policyRevision:1})
    runtime.markReplySent(reply.id)
    const ref='msg_legacy_reply',opKey=`runtime_${reply.id}`
    const migrate=()=>migrateRuntimeHistory(runtime,im,'bot',{resolveReplyRef:()=>ref})
    expect(migrate()).toEqual({imported:1,unresolvedReplies:0})
    expect(migrate()).toEqual({imported:1,unresolvedReplies:0})
    expect(runtime.messagingSourceRef('bot',reply.id)).toBe(ref)
    expect(runtime.messagingSourceRef('bot',opKey)).toBe(ref)
    expect(runtime.existingRuntimeSequence('bot','g',ref)).toBeUndefined()
    expect(runtime.messagingSourceRef('bot','g:1')).toBeUndefined()
    expect(im.resolveAlias({sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:1'})).toBeUndefined()
  } finally {runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('legacy numeric history reads use the proven Relay alias while preserving polluted Runtime aliases', async () => {
  const root=mkdtempSync(join(tmpdir(),'runtime-numeric-source-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
  try {
    im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
    const oldRef='msg_old_migrated_reply',realRef='msg_real_relay_38'
    im.putMessage({ref:oldRef,roomId:'g',timestamp:1,authorAccountId:'bot',text:'old migrated reply'},{accountIds:['bot']})
    im.putMessage({ref:realRef,roomId:'g',seq:38,timestamp:2,authorAccountId:'owner',text:'real Relay message at sequence 38'},{accountIds:['bot'],aliases:[{sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:38'}]})
    runtime.saveMessagingSourceRef('bot','g:38',oldRef)
    runtime.conversations.source({id:'g:38',botId:'bot',version:2,valid:false,dependencies:[],audiences:['owner']})
    const history=new RuntimeMessagingHistory(im,runtime),scope={ownerId:'owner',audience:'owner',epoch:0}
    const read=await history.execute('bot','g','chat_read',{messageId:'g:38'},scope) as any
    expect(read).toMatchObject({id:realRef,messageRef:realRef,text:'real Relay message at sequence 38'})
    expect(history.resolveMessageRef('bot','g','g:38')).toBe(realRef)
    expect(runtime.messagingSourceRef('bot','g:38')).toBe(oldRef)
    expect(runtime.conversations.policy('bot','g:38')?.valid).toBe(false)
    expect(runtime.conversations.policy('bot',realRef)?.valid).toBe(true)
  } finally {runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('a Relay message cannot reuse a same-numbered signed input or revive its revoked source policy', async () => {
  const root=mkdtempSync(join(tmpdir(),'runtime-mixed-sequence-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
  try {
    im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
    const signedRef='evt_unrelated_signed_input',realRef='msg_real_relay_38'
    im.putMessage({ref:signedRef,roomId:'g',timestamp:1,authorAccountId:'owner',text:'unrelated signed input',signedEventDigest:'verified-unrelated-event'},{accountIds:['bot']})
    im.putMessage({ref:realRef,roomId:'g',seq:38,timestamp:2,authorAccountId:'owner',text:'independent Relay message'},{accountIds:['bot'],aliases:[{sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:38'}]})
    const input=runtime.receive({botId:'bot',groupId:'g',seq:38,sourceMessageRef:signedRef,text:'unrelated signed input',senderId:'owner',memberId:'human',createdAt:1})
    runtime.saveMessagingSourceRef('bot',input.id,signedRef)
    runtime.conversations.source({id:input.id,botId:'bot',version:2,valid:false,dependencies:[],audiences:['owner']})
    const history=new RuntimeMessagingHistory(im,runtime),scope={ownerId:'owner',audience:'owner',epoch:0}
    const read=await history.execute('bot','g','chat_read',{messageId:realRef},scope) as any
    expect(read).toMatchObject({id:realRef,messageRef:realRef,text:'independent Relay message'})
    expect(read.id).not.toBe(input.id)
    expect(runtime.messagingSourceRef('bot',input.id)).toBe(signedRef)
    expect(runtime.conversations.policy('bot',input.id)?.valid).toBe(false)
    expect((await history.execute('bot','g','chat_read',{messageId:signedRef},scope) as any).error).toBeDefined()
    expect(runtime.conversations.policy('bot',signedRef)).toBeUndefined()
  } finally {runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('a proven conversation record keeps its revoked numeric source policy when history is read by exact reference',async()=>{
 const root=mkdtempSync(join(tmpdir(),'runtime-record-source-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
 try{
  im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
  runtime.conversations.save({id:'g',botId:'bot',kind:'group',ownerPhoneId:'owner',name:'Group',active:true,epoch:1,revision:1,fromSeq:0,roles:[]})
  const ref='real-member-message'
  im.putMessage({ref,roomId:'g',seq:38,timestamp:1,authorAccountId:'other',text:'withdrawn source'},{accountIds:['bot'],aliases:[{sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:38'}]})
  runtime.conversations.message({id:'g:38',botId:'bot',conversationId:'g',epoch:1,seq:38,senderId:'other',author:'human',text:'withdrawn source',createdAt:1,activity:'human'})
  runtime.conversations.source({...runtime.conversations.policy('bot','g:38')!,version:2,valid:false})
  const history=new RuntimeMessagingHistory(im,runtime),scope={ownerId:'owner',audience:'owner',epoch:1}
  expect((await history.execute('bot','g','chat_read',{messageId:ref},scope) as any).error).toBeDefined()
  expect(runtime.conversations.policy('bot',ref)).toBeUndefined()
  expect(runtime.conversations.policy('bot','g:38')?.valid).toBe(false)
 }finally{runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('an unpolluted numeric source policy stays binding without an inbox or conversation record',async()=>{
 const root=mkdtempSync(join(tmpdir(),'runtime-numeric-policy-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
 try{
  im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
  im.putMessage({ref:'real-ref',roomId:'g',seq:1,timestamp:1,authorAccountId:'owner',text:'restricted source'},{accountIds:['bot'],aliases:[{sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:1'}]})
  runtime.conversations.source({id:'g:1',botId:'bot',version:2,valid:false,dependencies:[],audiences:['owner']})
  const history=new RuntimeMessagingHistory(im,runtime)
  expect((await history.execute('bot','g','chat_read',{messageId:'real-ref'},{ownerId:'owner',audience:'owner',epoch:0}) as any).error).toBeDefined()
  expect(runtime.conversations.policy('bot','real-ref')).toBeUndefined()
 }finally{runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})

test('a native legacy message reference is read without rewriting its polluted self alias',async()=>{
 const root=mkdtempSync(join(tmpdir(),'runtime-native-ref-history-')),im=new MessengerStore({path:join(root,'im.sqlite')}),runtime=new BotRuntimeStore(join(root,'runtime.sqlite'))
 try{
  im.upsertAccount({id:'bot',name:'bot',ownerId:'owner',createdAt:1});im.setMembership({accountId:'bot',roomId:'g',memberId:'me',active:true})
  im.putMessage({ref:'old-reply',roomId:'g',timestamp:1,authorAccountId:'bot',text:'old reply'},{accountIds:['bot']})
  im.putMessage({ref:'g:38',roomId:'g',seq:38,timestamp:2,authorAccountId:'owner',text:'native legacy message'},{accountIds:['bot'],aliases:[{sourceSystem:'relay',accountId:'bot',roomId:'g',legacyId:'g:38'}]})
  runtime.saveMessagingSourceRef('bot','g:38','old-reply')
  runtime.conversations.source({id:'g:38',botId:'bot',version:2,valid:false,dependencies:[],audiences:['owner']})
  const history=new RuntimeMessagingHistory(im,runtime),scope={ownerId:'owner',audience:'owner',epoch:0}
  const read=await history.execute('bot','g','chat_read',{messageId:'g:38'},scope) as any
  expect(read).toMatchObject({messageRef:'g:38',text:'native legacy message'})
  expect(read.id).not.toBe('g:38')
  expect(runtime.messagingSourceRef('bot',read.id)).toBe('g:38')
  expect((await history.execute('bot','g','chat_search',{query:'native'},scope) as any).messages.map((message:any)=>message.messageRef)).toEqual(['g:38'])
  expect(runtime.messagingSourceRef('bot','g:38')).toBe('old-reply')
  expect(runtime.conversations.policy('bot','g:38')?.valid).toBe(false)
 }finally{runtime.close();im.close();rmSync(root,{recursive:true,force:true})}
})
