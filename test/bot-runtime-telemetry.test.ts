import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BotRuntimeStore } from '../src/cli/bot-runtime/store'
import { BotRuntimeService } from '../src/cli/bot-runtime/service'
import type { RuntimeBot } from '../src/cli/bot-runtime/types'

const tempDirs: string[] = []
const stores: BotRuntimeStore[] = []
const services: BotRuntimeService[] = []

afterEach(async () => {
  while (services.length) await services.pop()!.close()
  while (stores.length) stores.pop()!.close()
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('BotRuntime token telemetry and task steps', () => {
  test('aggregates monthly token usage and records bounded task steps in RuntimeView', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ce-telemetry-'))
    tempDirs.push(dir)
    const store = new BotRuntimeStore(join(dir, 'runtime.sqlite'))
    stores.push(store)

    const bot: RuntimeBot = {
      botId: 'bot_tel',
      name: '小微',
      groupId: 'g_dm_tel',
      ownerPhoneId: 'owner_1',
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
        allowedPhoneIds: ['owner_1'],
      },
      policyRevision: 1,
      commandSandbox: false,
      workerAccessMode: 'full-access',
      platform: 'claude',
    }
    store.saveSettings({ botId: bot.botId, mode: 'router-worker', revision: 1, profile: '小微', model: 'claude-sonnet-4-5' })

    const now = Date.now()
    store.recordTokenUsage({
      botId: bot.botId,
      role: 'router',
      inputTokens: 4000,
      outputTokens: 600,
      cachedTokens: 2000,
      totalTokens: 6600,
      estCostUsd: 0.04,
      model: 'claude-sonnet-4-5',
      elapsedSec: 3,
      at: now - 1000,
    })
    store.recordTokenUsage({
      botId: bot.botId,
      taskId: 'task_1',
      role: 'worker',
      inputTokens: 12000,
      outputTokens: 2400,
      cachedTokens: 5000,
      totalTokens: 19400,
      estCostUsd: 0.12,
      model: 'claude-sonnet-4-5',
      elapsedSec: 42,
      at: now,
    })
    // Record an old entry (>30d ago) that must be excluded from monthly total
    store.recordTokenUsage({
      botId: bot.botId,
      role: 'worker',
      inputTokens: 99999,
      outputTokens: 1000,
      totalTokens: 100999,
      estCostUsd: 1.5,
      model: 'claude-sonnet-4-5',
      elapsedSec: 60,
      at: now - 40 * 86_400_000,
    })

    const inbox = store.receive({
      botId: bot.botId,
      groupId: bot.groupId,
      seq: 1,
      senderId: bot.ownerPhoneId,
      memberId: 'm1',
      text: '整理发布一页纸',
      createdAt: now,
    })
    const c = { id: 'case_1', botId: bot.botId, title: '发布会', object: '汇报页', goal: '整理发布一页纸', summary: '', createdAt: now, updatedAt: now }
    store.saveCase(c)
    const task = store.acceptWork({
      inputId: inbox.id,
      caseId: c.id,
      goal: '整理发布一页纸',
      acceptance: ['输出 HTML'],
      mandate: {
        ownerPhoneId: bot.ownerPhoneId,
        policyRevision: 1,
        directory: dir,
        allowedOps: ['read', 'create', 'edit'],
        exclusions: [],
        mode: 'execute',
      },
      replyText: '好的，我马上整理',
    })
    store.appendTaskStep(
      task.id,
      { kind: 'plan', text: '分析已有产品卖点' },
      { currentStep: '正在分析产品卖点', pct: 35 },
    )
    store.appendTaskStep(
      task.id,
      { kind: 'done', text: '已生成汇报页 HTML' },
      {
        currentStep: '已完成',
        pct: 100,
        tokens: {
          inputTokens: 12000,
          outputTokens: 2400,
          cachedTokens: 5000,
          totalTokens: 19400,
          contextUsedPct: 6,
          estCostUsd: 0.12,
          model: 'claude-sonnet-4-5',
          elapsedSec: 42,
        },
      },
    )
    store.updateTask(task.id, { state: 'completed' })

    const service = new BotRuntimeService({
      store,
      rootDir: dir,
      getBot: () => bot,
      sendReply: async () => {},
      checkAccess: async () => ({ directory: dir, permissions: bot.permissions, revision: 1 }),
      openTools: () => ({ call: async () => '{}', close: () => {} }),
    })
    services.push(service)

    const view = service.view(bot.botId, bot.ownerPhoneId)
    expect(view.capabilities.tokenTelemetry).toBe(1)
    expect(view.usageSummary?.monthlyTokens).toEqual({
      used: 26000,
      inputTokens: 16000,
      outputTokens: 3000,
      cachedTokens: 7000,
      tasksCompleted: 1,
      estCostUsd: 0.16,
    })
    const viewTask = view.tasks.find((t) => t.id === task.id)!
    expect(viewTask.pct).toBe(100)
    expect(viewTask.currentStep).toBe('已完成')
    expect(viewTask.steps).toHaveLength(2)
    expect(viewTask.tokens?.totalTokens).toBe(19400)
  })
})
