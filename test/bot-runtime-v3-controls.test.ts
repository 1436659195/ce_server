import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'

const tempDirs: string[] = []
const services: Array<{ service: BotRuntimeService; store: BotRuntimeStore }> = []

afterEach(async () => {
  while (services.length) {
    const s = services.pop()!
    await s.service.close()
    s.store.close()
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function setupHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-v3-ctrl-'))
  tempDirs.push(dir)
  const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
  const bot: RuntimeBot = {
    botId: 'bot_xiaohei',
    name: '小黑',
    groupId: 'g_dm_xiaohei',
    ownerPhoneId: 'phone_owner',
    sourceCwd: dir,
    directory: dir,
    permissions: {
      version: 1,
      directory: dir,
      read: 'allow',
      create: 'allow',
      edit: 'allow',
      delete: 'ask',
      execute: 'allow',
      commanders: 'owner',
      allowedPhoneIds: ['phone_owner'],
    },
    policyRevision: 1,
    commandSandbox: false,
    workerAccessMode: 'full-access',
    platform: 'codex',
  }
  store.saveSettings({
    botId: bot.botId,
    mode: 'router-worker',
    revision: 1,
    profile: '我是小黑',
    model: 'gpt-5-codex',
  })
  let now = 1733200000000
  const service = new BotRuntimeService({
    store,
    rootDir: dir,
    automationNow: () => now,
    getBot: (id) => {
      if (id === bot.botId || id === bot.name) return bot
      throw new Error('Bot not found')
    },
    sendReply: async () => {},
    checkAccess: async () => ({ directory: dir, permissions: bot.permissions, revision: bot.policyRevision }),
    openTools: () => ({ call: async () => '{}', close: () => {} }),
  })
  services.push({ service, store })
  return { dir, store, service, bot, setNow: (t: number) => { now = t } }
}

describe('BotRuntime v3 owner controls', () => {
  test('memory add / suppress / unsuppress / confirm_review / revoke lifecycle', async () => {
    const { service, store, bot } = setupHarness()

    const v1 = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'req-add-1',
      action: 'add',
      text: '每次交付前先跑完整测试并贴出通过数。',
    })
    expect(v1.capabilities.memoryManage).toBe(1)
    expect(v1.memory.active).toHaveLength(1)
    const memId = v1.memory.active[0]!.id
    expect(v1.memory.active[0]!.prompt).toBe('每次交付前先跑完整测试并贴出通过数。')

    // Flag as needsReview and confirm via owner action
    const raw = store.memory(memId)!
    store.saveMemory({ ...raw, needsReview: true })
    const vReview = service.view(bot.botId, bot.ownerPhoneId)
    expect(vReview.memory.review.map((m) => m.id)).toContain(memId)

    const vConfirmed = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'req-confirm-1',
      action: 'confirm_review',
      id: memId,
    })
    expect(vConfirmed.memory.review).toHaveLength(0)
    expect(vConfirmed.memory.active[0]!.needsReview).toBe(false)

    // Suppress moves memory to memory.suppressed while keeping memory.active clean
    const vSup = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'req-sup-1',
      action: 'suppress',
      id: memId,
    })
    expect(vSup.memory.active).toHaveLength(0)
    expect(vSup.memory.suppressed).toHaveLength(1)
    expect(vSup.memory.suppressed![0]!.id).toBe(memId)

    // Unsuppress restores it to memory.active
    const vUnsup = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'req-unsup-1',
      action: 'unsuppress',
      id: memId,
    })
    expect(vUnsup.memory.active).toHaveLength(1)
    expect(vUnsup.memory.suppressed).toHaveLength(0)
  })

  test('experience disable hides from search while remaining toggleable in RuntimeView', async () => {
    const { service, store, bot } = setupHarness()
    const inbox = store.receive({
      botId: bot.botId,
      groupId: bot.groupId,
      seq: 1,
      senderId: bot.ownerPhoneId,
      memberId: 'm_owner',
      text: '总结一下键盘适配经验',
      createdAt: 1733200000000,
    })
    const saved = store.experienceLibrary.save(
      bot.botId,
      {
        requestId: 'exp-save-1',
        content: {
          title: '移动端键盘弹起与滚动适配',
          object: 'Android WebView',
          goal: '键盘跟随不跳动',
          applicability: 'Capacitor 聊天页',
          pitfalls: ['不要依赖 100dvh'],
          steps: ['切 ADJUST_NOTHING 并用 translate3d 跟随'],
          verification: ['升起/落地/收起无闪烁'],
        },
        changeSummary: '初版沉淀',
      },
      { inboxId: inbox.id },
    )
    expect(store.experienceLibrary.search(bot.botId).total).toBe(1)

    const vOff = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'exp-off-1',
      target: 'experience',
      action: 'disable',
      id: saved.id,
    })
    expect(vOff.capabilities.experienceToggle).toBe(1)
    expect(vOff.experiences.find((e) => e.id === saved.id)?.state).toBe('disabled')
    expect(store.experienceLibrary.search(bot.botId).total).toBe(0)

    const vOn = await service.memoryControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'exp-on-1',
      target: 'experience',
      action: 'enable',
      id: saved.id,
    })
    expect(vOn.experiences.find((e) => e.id === saved.id)?.state).toBe('active')
    expect(store.experienceLibrary.search(bot.botId).total).toBe(1)
  })

  test('owner automation CRUD (cron + metric) and avatarId settings persistence', async () => {
    const { service, bot } = setupHarness()

    // Create cron job
    const v1 = await service.automationControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'auto-1',
      action: 'create',
      name: '每天早报',
      payload: '汇总昨晚完成的事项与今日重点',
      schedule: { kind: 'cron', expr: '30 8 * * *', timezone: 'Asia/Shanghai' },
    })
    expect(v1.capabilities.automations).toBe(1)
    expect(v1.automations).toHaveLength(1)
    const cronJob = v1.automations![0]!
    expect(cronJob.kind).toBe('cron')
    expect(cronJob.status).toBe('enabled')

    // Create metric monitor
    const v2 = await service.automationControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'auto-2',
      action: 'create',
      name: '显存告警',
      payload: '检查显存占用并提醒清理',
      schedule: { kind: 'every', everyMs: 60_000, anchorMs: 1733200000000 },
      condition: {
        kind: 'metric',
        targetId: 'host',
        metric: 'gpu.utilization',
        above: 90,
        sustainMs: 180_000,
        recoverBelow: 80,
        cooldownMs: 300_000,
      },
    })
    expect(v2.automations).toHaveLength(2)
    expect(v2.automations!.find((a) => a.name === '显存告警')?.kind).toBe('metric')

    // Toggle paused -> enabled -> delete
    const vPaused = await service.automationControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'auto-3',
      action: 'toggle',
      id: cronJob.id,
      expectedRevision: cronJob.revision,
      enabled: false,
    })
    const pausedJob = vPaused.automations!.find((a) => a.id === cronJob.id)!
    expect(pausedJob.status).toBe('paused')

    const vDel = await service.automationControl(bot.botId, bot.ownerPhoneId, {
      requestId: 'auto-4',
      action: 'delete',
      id: cronJob.id,
      expectedRevision: pausedJob.revision,
    })
    expect(vDel.automations!.some((a) => a.id === cronJob.id)).toBe(false)

    // Update avatarId & scope via configure
    const vCfg = await service.configure(bot.botId, bot.ownerPhoneId, vDel.settings.revision, {
      avatarId: 'felt-08',
      scope: '前端界面与移动端适配',
      exclusions: '不删除证书',
    })
    expect(vCfg.settings.avatarId).toBe('felt-08')
    expect(vCfg.settings.scope).toBe('前端界面与移动端适配')
    expect(vCfg.settings.exclusions).toBe('不删除证书')
  })
})
