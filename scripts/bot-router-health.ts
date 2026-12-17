import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { RouterTraceToolEntry as Call } from '../src/cli/bot-runtime/router-trace'

export function routerHealth(lines: string[], bot?: string, since = 0) {
  const calls: Call[] = [], first: Call[] = []
  let superseded = 0, dropped = 0
  for (const line of lines) {
    if (!line.trim()) continue
    let row: { botId: string, startedAt: number, tools: Call[], droppedTools?: number }
    try { row = JSON.parse(line) } catch { dropped++; continue }
    if (bot && row.botId !== bot || row.startedAt < since) continue
    dropped += row.droppedTools ?? 0
    const tools = row.tools.filter(t => t.origin !== 'host')
    const active = tools.filter(t => !t.result?.superseded).sort((a, b) => a.startedAt - b.startedAt)
    superseded += tools.length - active.length
    calls.push(...active)
    const decision = active.find(t => t.tool === 'router_decide')
    if (decision) first.push(decision)
  }
  function rate(entries: Call[]) {
    const sample = entries.sort((a, b) => a.startedAt - b.startedAt).slice(-100)
    const total = sample.length, success = sample.filter(t => t.ok && t.result?.accepted !== false).length
    return { success, total, percent: total ? +(100 * success / total).toFixed(1) : null, meets90: dropped || total < 100 ? null : success >= 90 }
  }
  return { tools: rate(calls), firstDecision: rate(first), superseded, dropped }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { dir: { type: 'string' }, bot: { type: 'string' }, since: { type: 'string' } } })
  const since = values.since ? Date.parse(values.since) : 0
  if (!Number.isFinite(since)) throw Error('请指定有效的起始日期和时间')
  const trace = join(values.dir ?? join(homedir(), '.ce'), 'bot-runtime', 'router-trace.jsonl')
  const lines = [trace + '.1', trace].filter(existsSync).flatMap(path => readFileSync(path, 'utf8').split('\n'))
  console.log(JSON.stringify(routerHealth(lines, values.bot, since), null, 2))
}
