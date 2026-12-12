import {expect, test} from 'bun:test'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BotRuntimeStore} from '../src/cli/bot-runtime/store'

test('open communication publishes exact text while preserving source revocation and scope rollback', () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-publication-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  try {
    store.conversations.save({id:'team', botId:'b', kind:'group', name:'Team', ownerPhoneId:'owner', epoch:1, revision:1, active:true, fromSeq:0, roles:[]})
    store.conversations.source({id:'private', botId:'b', version:1, valid:true, audiences:['owner'], dependencies:[]})
    const reply = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:'请帮我核对接口。', key:'help', policyRevision:1, sourceRefs:[{id:'private', version:1}]})
    expect(store.conversations.canUse('b', 'private', 'team@1')).toBe(false)
    expect(store.conversations.canUse('b', reply.id, 'team@1')).toBe(true)
    expect((reply as any).openCommunication).toBe(true)
    store.conversations.source({...store.conversations.policy('b','private')!, valid:false, version:2})
    expect(store.conversations.canUse('b', reply.id, 'team@1')).toBe(false)
    store.saveSettings({...store.settings('b'), communicationMode:'scoped'} as any)
    store.conversations.source({id:'other-private', botId:'b', version:1, valid:true, audiences:['owner'], dependencies:[]})
    const scoped = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:'旧模式仍需披露许可。', key:'scoped', policyRevision:1, sourceRefs:[{id:'other-private', version:1}]})
    expect(store.conversations.canUse('b', scoped.id, 'team@1')).toBe(false)
  } finally { store.close(); rmSync(directory, {recursive:true, force:true}) }
})

test('100 open conversation turns remain usable and all lose access when their private leaf is revoked', () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-publication-long-chat-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  try {
    store.conversations.save({id:'team', botId:'b', kind:'group', name:'Team', ownerPhoneId:'owner', epoch:1, revision:1, active:true, fromSeq:0, roles:[]})
    store.conversations.source({id:'private-leaf', botId:'b', version:1, valid:true, audiences:['owner'], dependencies:[]})
    const replies: string[] = [], blockedRounds: number[] = []
    let previous: {id:string; version:number} | undefined
    for (let round = 1; round <= 100; round++) {
      const sourceRefs = [{id:'private-leaf', version:1}, ...(previous ? [previous] : [])]
      const reply = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:`继续对话第 ${round} 轮。`, key:`long-chat:${round}`, policyRevision:1, sourceRefs})
      replies.push(reply.id)
      if (!store.conversations.canUse('b', reply.id, 'team@1')) blockedRounds.push(round)
      previous = {id:reply.id, version:store.conversations.policy('b', reply.id)!.version}
    }
    store.conversations.source({...store.conversations.policy('b','private-leaf')!, valid:false, version:2})
    expect(replies.map(id => store.conversations.canUse('b', id, 'team@1'))).toEqual(Array(100).fill(false))
    expect(blockedRounds).toEqual([])
  } finally { store.close(); rmSync(directory, {recursive:true, force:true}) }
})

test('open publication cannot flatten away a stale intermediate reply version', () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-publication-stale-reference-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  try {
    store.conversations.save({id:'team', botId:'b', kind:'group', name:'Team', ownerPhoneId:'owner', epoch:1, revision:1, active:true, fromSeq:0, roles:[]})
    store.conversations.source({id:'private-leaf', botId:'b', version:1, valid:true, audiences:['owner'], dependencies:[]})
    const first = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:'第一轮公开答复。', key:'intermediate', policyRevision:1, sourceRefs:[{id:'private-leaf', version:1}]})
    const original = store.conversations.policy('b', first.id)!
    store.conversations.source({...original, version:original.version + 1})
    const stale = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:'引用的旧版本不能恢复有效。', key:'stale-descendant', policyRevision:1, sourceRefs:[{id:first.id, version:original.version}, {id:'private-leaf', version:1}]})
    expect(store.conversations.canUse('b', stale.id, 'team@1')).toBe(false)
  } finally { store.close(); rmSync(directory, {recursive:true, force:true}) }
})

test('open publication cannot flatten away a source dependency cycle', () => {
  const directory = mkdtempSync(join(tmpdir(), 'open-publication-cycle-'))
  const store = new BotRuntimeStore(join(directory, 'runtime.sqlite'))
  try {
    store.conversations.save({id:'team', botId:'b', kind:'group', name:'Team', ownerPhoneId:'owner', epoch:1, revision:1, active:true, fromSeq:0, roles:[]})
    store.conversations.source({id:'reply_cycle', botId:'b', version:1, valid:true, audiences:['owner'], dependencies:[{id:'reply_cycle', version:1}]})
    const reply = store.reply({botId:'b', groupId:'team', author:'router', purpose:'chat', text:'循环来源不能恢复有效。', key:'cycle-descendant', policyRevision:1, sourceRefs:[{id:'reply_cycle', version:1}]})
    expect(store.conversations.canUse('b', reply.id, 'team@1')).toBe(false)
  } finally { store.close(); rmSync(directory, {recursive:true, force:true}) }
})
