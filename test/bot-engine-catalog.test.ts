import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engineCatalog, engineModels } from '../src/cli/bot-runtime/engine-catalog'
import { initialEngines } from '../src/cli/bot-runtime/engines'

const dirs: string[] = []
function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'ce-catalog-'))
  dirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir,{ recursive:true, force:true }) })

test('Codex merges current and profile models, exposing only model metadata and supported effort', async () => {
  const dir = temp()
  await Bun.write(join(dir,'config.toml'), 'model="work"\nmodel_provider="private"\n[profiles.review]\nmodel="another"\n[profiles.standard]\nmodel="work"')
  const rows = [{ id:'work', supportedReasoningEfforts:[{reasoningEffort:'max'},{reasoningEffort:'unknown'}] }]
  const result = await engineModels('codex',dir,rows)
  expect(result.model).toBe('work')
  expect(result.models.map(m=>m.id)).toEqual(['work','another'])
  expect(result.models[0].efforts).toEqual(['max'])
  expect(JSON.stringify(result)).not.toContain('private')
})

test('Codex falls back to visible local models when the CLI catalog is unavailable',async()=>{
  const dir=temp()
  await Bun.write(join(dir,'config.toml'),'invalid [[')
  await Bun.write(join(dir,'models_cache.json'),JSON.stringify({models:[
    {slug:'one',visibility:'list',supported_reasoning_levels:[{effort:'medium'}]},
    {slug:'hidden',visibility:'hide'}]}))
  expect(await engineModels('codex',dir)).toMatchObject({partial:true,models:[{id:'one',efforts:['medium']}]})
})

test('Claude honors user restrictions, model aliases and models without adjustable effort',async()=>{
  const dir=temp()
  await Bun.write(join(dir,'settings.json'),JSON.stringify({model:'sonnet',availableModels:['sonnet','lite[1m]'],env:{ANTHROPIC_MODEL:'outside',OTHER:'private'}}))
  const rows = [{value:'sonnet',displayName:'Sonnet',resolvedModel:'claude-sonnet-5',description:'private',supportsEffort:false},
    {value:'opus',displayName:'Opus',description:'private'}]
  const result=await engineModels('claude',dir,rows,{})
  expect(result.models.map(m=>m.id)).toEqual(['sonnet','lite[1m]'])
  expect(result.models[0]).toMatchObject({resolved:'claude-sonnet-5',efforts:[]})
  expect(JSON.stringify(result)).not.toContain('private')
  expect(initialEngines({model:'lite[1m]',routerEffort:'auto'},'claude')).toMatchObject({model:'lite[1m]'})
  await Bun.write(join(dir,'settings.json'),'{"availableModels":[]}')
  expect((await engineModels('claude',dir,rows,{})).models).toEqual([])
})

test('Claude 显式隔离时列表只采用后台环境与 CLI 提供的模型',async()=>{
  const dir=temp()
  await Bun.write(join(dir,'settings.json'),JSON.stringify({model:'ignored',env:{ANTHROPIC_MODEL:'other',ANTHROPIC_AUTH_TOKEN:'private'}}))
  const result=await engineModels('claude',dir,[],{CE_CLAUDE_USER_SETTINGS:'0',ANTHROPIC_MODEL:'daemon'})
  expect(result.models.map(m=>m.id)).toEqual(['daemon'])
  expect(result.model).toBe('daemon')
})

test('missing engines are omitted and concurrent device requests share discovery',async()=>{
  const missing=join(temp(),'missing')
  const get=engineCatalog({claude:missing,codex:missing})
  const first=get()
  expect(get()).toBe(first)
  expect(await first).toEqual([])
  expect(get()).not.toBe(first)
  await get()
})
