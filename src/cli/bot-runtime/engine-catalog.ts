import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { botCliAvailable } from '../bot-cli'
import { ClaudeRuntime, useClaudeUserSettings } from './claude'
import { CodexAppServer } from './codex'
import { efforts, modelId } from './engines'
import type { Effort, RuntimeEngine } from './types'

interface Model { id: string; name?: string; resolved?: string; efforts: Effort[] }
interface Catalog { engine: RuntimeEngine; model: string; models: Model[]; partial: boolean }
type Config = {
  model?: string; profiles?: Record<string, { model?: string }>; review_model?: string
  env?: Record<string,string>; availableModels?: string[]; fallbackModel?: string[]
  models?: { slug: string; visibility?: string; supported_reasoning_levels?: { effort: string }[] }[]
}

async function read(path: string): Promise<Config> {
  try {
    const file = Bun.file(path)
    if (file.size > 4_000_000) return {}
    const data = path.endsWith('.toml') ? Bun.TOML.parse(await file.text()) : await file.json()
    return data && typeof data === 'object' ? data : {}
  } catch { return {} }
}

const valid = (value: unknown): value is string => !!value && modelId.safeParse(value).success
const array = <T>(list?: T[]) => Array.isArray(list) ? list : []
export async function engineModels(engine: RuntimeEngine, dir: string, live?: Awaited<ReturnType<typeof ClaudeRuntime.models>> | Awaited<ReturnType<typeof CodexAppServer.models>>, env = process.env): Promise<Catalog> {
  const models = new Map<string,Model>()
  const levels = (values?: string[]) => values ? efforts[engine].filter(v => values.includes(v)) : ['low','medium','high'] as Effort[]
  const add = (id: unknown, supported?: string[], name?: string, resolved?: string) => {
    if (!valid(id) || models.has(id) || models.size >= 200) return
    models.set(id, { id, efforts: levels(supported), ...(name && name !== id ? { name: name.slice(0,80) } : {}), ...(valid(resolved) && resolved !== id ? { resolved } : {}) })
  }
  let model: string | undefined
  if (engine === 'claude') {
    const config = useClaudeUserSettings(env) ? await read(join(dir,'settings.json')) : {}
    const configured = (key: string) => env[key] ?? config.env?.[key]
    const allowed = config.availableModels
    model = config.model || configured('ANTHROPIC_MODEL')
    for (const row of (live ?? []) as Awaited<ReturnType<typeof ClaudeRuntime.models>>) {
      if (row.value === 'default') { model ||= row.resolvedModel; continue }
      add(row.value, row.supportsEffort === false ? [] : row.supportedEffortLevels, row.displayName, row.resolvedModel)
    }
    for (const id of [...array(allowed), ...array(config.fallbackModel), model]) add(id)
    for (const key of ['ANTHROPIC_MODEL','ANTHROPIC_DEFAULT_OPUS_MODEL','ANTHROPIC_DEFAULT_SONNET_MODEL','ANTHROPIC_DEFAULT_HAIKU_MODEL']) {
      if (![...models.values()].some(m => m.resolved === configured(key))) add(configured(key))
    }
    if (Array.isArray(allowed)) for (const [id,item] of models) {
      if (!allowed.some(a => valid(a) && [id,item.resolved].some(v => v && (v === a || v.startsWith(a+'-') || v.startsWith('claude-'+a+'-'))))) models.delete(id)
    }
  } else {
    const config = await read(join(dir,'config.toml'))
    model = config.model
    for (const row of (live ?? []) as Awaited<ReturnType<typeof CodexAppServer.models>>) {
      const id = row.model || row.id
      if (row.isDefault) model ||= id
      add(id, row.supportedReasoningEfforts?.map(e => e.reasoningEffort), row.displayName)
    }
    if (!models.size) for (const row of array((await read(join(dir,'models_cache.json'))).models)) {
      if (row?.visibility === 'list') add(row.slug, Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels.map(e => e?.effort) : undefined)
    }
    add(model)
    for (const p of Object.values(config.profiles ?? {})) add(p?.model)
    add(config.review_model)
  }
  return { engine, model: model && models.has(model) ? model : '', models: [...models.values()], partial: !live?.length }
}

async function inspect(engine: RuntimeEngine, executable: string) {
  if (!await botCliAvailable(engine, executable)) return
  const claude = engine === 'claude'
  const dir = claude ? process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude') : process.env.CODEX_HOME || join(homedir(),'.codex')
  const live = await (claude ? ClaudeRuntime : CodexAppServer).models(executable, tmpdir()).catch(() => undefined)
  return engineModels(engine, dir, live)
}

export function engineCatalog(paths: Partial<Record<RuntimeEngine,string>> = {}) {
  let loading: Promise<Catalog[]> | undefined
  return () => loading ??= Promise.all((['claude','codex'] as const).map(engine => inspect(engine, paths[engine] || engine).catch(() => undefined)))
    .then(rows => rows.filter((row): row is Catalog => !!row)).finally(() => { loading = undefined })
}
