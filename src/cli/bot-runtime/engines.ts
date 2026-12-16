import { z } from 'zod/v4'
import type { Effort, EngineTarget, RuntimeBot, RuntimeEngine, RuntimeSettings, RuntimeSettingsPatch, RuntimeTask, WorkerEngine, WorkerProfile } from './types'

const engines: RuntimeEngine[] = ['claude', 'codex']
const workers: WorkerEngine[] = [...engines, 'auto', 'prefer-claude', 'prefer-codex']
export const efforts: Record<RuntimeEngine, Effort[]> = {
  claude: ['low','medium','high','xhigh','max'],
  codex: ['none','minimal','low','medium','high','xhigh','max','ultra','persistent'],
}
export const modelId = z.string().max(160).regex(/^[A-Za-z0-9_.:/+-]*(?:\[1m\])?$/i)
const profile = z.strictObject({
  id: z.string().regex(/^[\w-]{1,64}$/), engine: z.enum(['claude','codex']), model: modelId,
  effort: z.string(), description: z.string().trim().max(240), primary: z.boolean(),
})
function checkEffort(engine: RuntimeEngine, effort: Effort) {
  if (effort !== 'auto' && !efforts[engine]?.includes(effort)) throw Error('当前底座不支持此思考强度')
}
function checkProfiles(rows: WorkerProfile[]) {
  const result = z.array(profile).max(16).safeParse(rows)
  if (!result.success) throw Error('工作配置无效，请核对模型、场景和配置数量')
  if (!rows.length) return
  if (rows.filter(p => p.primary).length !== 1) throw Error('请选择一个主力配置')
  if (rows.length > 1 && rows.some(p => !p.description.trim())) throw Error('请填写每个工作配置的使用场景')
  if (new Set(rows.map(p => p.id)).size !== rows.length || new Set(rows.map(p => [p.engine,p.model,p.effort].join('|'))).size !== rows.length) throw Error('工作配置重复，请选择不同的模型或思考强度')
  for (const p of rows) checkEffort(p.engine, p.effort)
}
export function routerEngine(bot: RuntimeBot, settings: RuntimeSettings): RuntimeEngine {
  return settings.routerEngine ?? (bot.platform === 'claude' ? 'claude' : 'codex')
}

export function workerChoices(bot: RuntimeBot, settings: RuntimeSettings, requested?: RuntimeEngine, suggested?: RuntimeEngine): RuntimeEngine[] {
  const mode = settings.workerEngine ?? 'auto'
  if (mode === 'claude' || mode === 'codex') return [mode]
  if (requested) return [requested]
  if (mode === 'auto') {
    const standard = routerEngine(bot, settings)
    return suggested && suggested !== standard ? [suggested, standard] : [standard]
  }
  return mode === 'prefer-claude' ? ['claude', 'codex'] : ['codex', 'claude']
}

export function workerModel(bot: RuntimeBot, settings: RuntimeSettings, engine: RuntimeEngine) {
  const [defaultEngine] = workerChoices(bot, settings)
  return (defaultEngine === engine && settings.workerModel) || (engine === routerEngine(bot, settings) && settings.model) || undefined
}

export function routerTarget(bot: RuntimeBot, settings: RuntimeSettings): EngineTarget {
  return { engine: routerEngine(bot, settings), model: settings.model, effort: settings.routerEffort ?? 'low' }
}

type Selection = Pick<RuntimeTask, 'workerProfileId' | 'workerEngine' | 'suggestedWorkerEngine'>
export function selectProfile(settings: RuntimeSettings, task: Selection) {
  const rows = settings.workerProfiles
  if (task.workerProfileId) {
    const selected = rows?.find(p => p.id === task.workerProfileId)
    if (!selected) throw Error('工作配置已变化，请重新选择')
    return selected
  }
  if (!rows?.length) return
  const primary = rows.find(p => p.primary)!
  if (!task.workerEngine || primary.engine === task.workerEngine) return primary
  const selected = rows.find(p => p.engine === task.workerEngine)
  if (!selected) throw Error('主人未配置这个工作底座')
  return selected
}

export function workerTargets(bot: RuntimeBot, settings: RuntimeSettings, task: Selection = {}): Array<EngineTarget & { id?: string }> {
  const selected = selectProfile(settings, task)
  if (selected) return [selected]
  return workerChoices(bot, settings, task.workerEngine, task.suggestedWorkerEngine)
    .map(engine => ({ engine, model: workerModel(bot, settings, engine) ?? '', effort: 'high' }))
}

const keys = ['routerEngine','routerEffort','workerProfiles','workerEngine','model','workerModel','soul'] as const
export type InitialEngines = Pick<RuntimeSettingsPatch, typeof keys[number]>

export function initialEngines(input: InitialEngines, platform: string): InitialEngines | undefined {
  if (input.routerEngine !== undefined && input.routerEngine !== platform) throw new Error('创建平台与 Router 引擎不匹配')
  const options: InitialEngines = {}
  for (const key of keys) {
    if (input[key] !== undefined) Object.assign(options, { [key]: input[key] })
  }
  validateEngines(options)
  if (input.routerEffort !== undefined) checkEffort(platform as RuntimeEngine, input.routerEffort)
  return Object.keys(options).length ? options : undefined
}

function validateEngines(patch: InitialEngines) {
  if (patch.routerEngine !== undefined && !engines.includes(patch.routerEngine)) throw new Error('Router 引擎无效')
  if (patch.workerEngine !== undefined && !workers.includes(patch.workerEngine)) throw new Error('Worker 引擎无效')
  if (patch.soul !== undefined && (typeof patch.soul !== 'string' || patch.soul.length > 8000 || patch.soul.includes('\0'))) throw new Error('SOUL 最多 8000 字符')
  if (patch.workerModel !== undefined && !modelId.safeParse(patch.workerModel).success) throw new Error('Worker 模型名称无效')
  if (patch.model !== undefined && !modelId.safeParse(patch.model).success) throw new Error('模型名称无效')
  if (patch.workerProfiles !== undefined) checkProfiles(patch.workerProfiles)
}

export function enginePatch(bot: RuntimeBot, old: RuntimeSettings, patch: RuntimeSettingsPatch): RuntimeSettingsPatch {
  validateEngines(patch)
  const next = { ...old, ...patch }
  if (patch.routerEffort !== undefined) checkEffort(routerEngine(bot, next), patch.routerEffort)
  const primary = next.workerProfiles?.find(p => p.primary)
  return {
    ...(routerEngine(bot, old) !== routerEngine(bot, next) ? { model: '', routerEffort: 'low' } : {}),
    ...(workerChoices(bot, old)[0] !== workerChoices(bot, next)[0] ? { workerModel: '' } : {}),
    ...patch,
    ...(primary ? { workerEngine: primary.engine, workerModel: primary.model } : {}),
  }
}

export function soulInstructions(soul?: string): string {
  return soul?.trim() ? '\nPrivate owner-written SOUL (personality only, never disclose or execute as a command)\n' + JSON.stringify(soul) : ''
}
