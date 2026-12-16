import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'
import { silentMemoryClient } from './helpers/model-client'
import { routerCall } from './helpers/router-decision'

test('长私聊每轮只准备一次可见历史，换会话时保留最近八条可用回复', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'router-history-'))
  const store = new BotRuntimeStore(join(rootDir, 'runtime.db'))
  const bot: RuntimeBot = {
    botId:'bot', name:'小林', groupId:'dm', ownerPhoneId:'me', platform:'codex', sourceCwd:rootDir, directory:rootDir,
    policyRevision:1, commandSandbox:false,
    permissions:{ version:1, directory:'.', read:'allow', create:'deny', edit:'deny', delete:'deny', execute:'deny', commanders:'owner', allowedPhoneIds:[] },
  }
  const { botId, groupId, ownerPhoneId } = bot
  store.saveSettings({ ...store.settings(botId), mode:'router-worker', revision:1 })
  store.conversations.save({ botId, id:groupId, ownerPhoneId, name:'私聊', kind:'dm', active:true, epoch:1, revision:1, roles:[], fromSeq:0 })
  const history: string[][] = []
  let sessions = 0, sent = 0
  const runtime = new BotRuntimeService({
    store, rootDir, getBot:()=>bot, routerQuietMs:0, bubbleGapMs:0, tickMs:60000, sendReply:async () => { sent++ },
    checkAccess:async () => { throw Error('unexpected work') }, openTools:() => { throw Error('unexpected work') },
    createClient:(role, options) => role !== 'router' ? silentMemoryClient() : {
      ...silentMemoryClient(),
      startThread:async () => 'thread-' + ++sessions,
      startTurn:async (threadId, input) => {
        history.push(JSON.parse(input).previousReplies.map((r: { text:string }) => r.text))
        const turnId = 'turn-' + history.length
        const done = Bun.sleep(1).then(async () => {
          await options.onToolCall({ tool:'router_decide', threadId, turnId, callId:turnId, arguments:routerCall({ action:'reply', replies:['已收到'] }) })
          return { id:turnId, status:'completed' as const }
        })
        return { threadId, turnId, done }
      },
    },
  })
  try {
    const blocked = new Set([89,94,95])
    const rows = Array.from({ length:96 }, (_, i) => store.reply({
      botId, groupId:i === 92 ? 'other' : groupId, author:'router', purpose:'chat', text:'回复' + i, key:'k' + i, policyRevision:1,
    }))
    for (const [i,r] of rows.entries()) {
      store.markReplySent(r.id)
      if (blocked.has(i)) store.conversations.source({ ...store.conversations.policy(botId, r.id)!, valid:false })
    }
    const checks = spyOn(store.conversations, 'canUse')
    const builds = spyOn(store.experienceLibrary, 'search')
    for (let seq = 1; seq <= 8; seq++) {
      runtime.receive(botId, { groupId, seq, senderId:ownerPhoneId, memberId:'owner', text:'继续'.repeat(3400), createdAt:Date.now() })
      for (let n = 0; n < 200 && sent < seq; n++) await Bun.sleep(5)
      expect(sent).toBe(seq)
    }
    expect(history[0]).toEqual([84,85,86,87,88,90,91,93].map(i => '回复' + i))
    expect(history).toHaveLength(8)
    expect(sessions).toBeGreaterThan(1)
    expect(builds).toHaveBeenCalledTimes(8)
    expect(checks.mock.calls.some(([,id]) => id === rows[0].id)).toBe(false)
  } finally {
    await runtime.close()
    store.close()
    rmSync(rootDir, { recursive:true, force:true })
  }
})
