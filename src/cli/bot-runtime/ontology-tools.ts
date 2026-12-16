import { z } from 'zod/v4'
import type { CodexToolSpec } from './codex'
import { MEMORY_PROPOSE_TOOL, MEMORY_WRITE_SCHEMA } from './memory'
import { ontologySchemas } from './ontology'
import type { BotRuntimeStore } from './store'
import type { OntologyContext } from './ontology-projection'
import type { RuntimeInbox } from './types'

export type OntologyMode = 'off' | 'read' | 'shadow' | 'managed'
export function ontologyMode(store: BotRuntimeStore): OntologyMode {
  if (!store.ontology?.available) return 'off'
  const mode = process.env.CE_ONTOLOGY_MODE ?? 'managed'
  return mode === 'managed' || mode === 'shadow' || mode === 'read' ? mode : 'off'
}

const descriptions = {
  ontology_search: 'Find objects or personal records. Filter by Event (shared history), Claim (capability judgment), Link (knowledge association) or Message (original words). Use recordId to check evidence. Up to 20 per page, continue with nextCursor.',
  ontology_query: 'Follow one or two hops from a known ref. Use participated_in for shared events. Up to 20 per page. Distinguish system facts, declarations and judgments.',
  ontology_explain: 'Check evidence, counterevidence and the latest status of one relationship before relying on it.',
  ontology_upsert: 'Save a durable, evidenced Claim (demonstrated), Event (participated_in) or Link (relevant_to). Create at version 0, update with recordId and full evidence.',
  ontology_remove: 'Withdraw a personal judgment. For owner_forget include instructionId of the explicit current owner request. Does not erase chat history.'
}
const json = (schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>
const specs: CodexToolSpec[] = Object.entries(ontologySchemas).map(([name, schema]) => {
  const inputSchema = json(schema)
  if (name === 'ontology_remove') Object.assign(inputSchema.properties as object, { instructionId: { type: 'string' } })
  return { name, inputSchema, description: descriptions[name as keyof typeof descriptions] }
})
export const isOntologyRead = (tool: string) => ['ontology_search', 'ontology_query', 'ontology_explain'].includes(tool)
export const ontologyTools = (mode: OntologyMode = 'off') => mode === 'off' ? [] : mode === 'managed' ? specs : specs.filter(t => isOntologyRead(t.name))
export const ontologyInstructions = (mode: OntologyMode) =>
  '查共同经历用 ontology_search 的 Event 类型，核对原话用 ontology_explain。找不到时可从本人查 participated_in，消息命中只说明原话仍在。偏好查记忆，方法查经验。关系不授予权限。区分事实、自述、观察、推断，冲突时核对依据。普通沟通无需查图。主人委托明确时可直接用自己的话去已加入的群里询问，尊重明确保密要求，按真实回执汇报。' +
  (mode === 'managed' ? '只保存有长期价值、可验证的关联。使用本轮工具返回的引用和版本。一次交付仅支持具体观察，分清委托、执行和验收。不要记录寒暄、赞美、猜测和待办，不能改写人格。仅在主人明确要求忘记该判断时使用 owner_forget。写入冲突重读一次，失败不阻塞正常业务。' : '')

export function ontologyTurn(store: BotRuntimeStore, ctx: OntologyContext, mode: OntologyMode, messages: RuntimeInbox[]) {
  let reads = 0, writes = 0, remaining = 12000
  const shown = new Set<string>()
  return (tool: string, args: Record<string, unknown>) => {
    if (mode !== ontologyMode(store) || !ontologyTools(mode).some(t => t.name === tool)) throw Error('disabled')
    if (isOntologyRead(tool)) {
      if (++reads > 5) throw Error('本轮关联查询已达上限，请使用现有结果')
      const result = store.ontology.tool(ctx, tool, args, remaining)
      const found: string[] = []
      const text = JSON.stringify(result, (key, value) => {
        if (typeof value === 'string' && ['ref', 'scopeRef', 'subject', 'object', 'recordId'].includes(key)) found.push(value)
        return value
      })
      if (text.length > remaining) throw Error('请缩小本体查询范围或减少条数')
      remaining -= text.length
      for (const ref of found) shown.add(ref)
      return result
    }
    if (++writes > 3) throw Error('本轮认知修改已达上限')
    const { instructionId, ...input } = args
    if (instructionId !== undefined && tool !== 'ontology_remove') throw Error('invalid_request')
    const refs = tool === 'ontology_upsert'
      ? [input.subject, input.object, input.scopeRef, ...(Array.isArray(input.evidence) ? input.evidence.map(e => e?.ref) : [])] : []
    if (input.recordId) refs.push(input.recordId)
    if (refs.some(ref => !shown.has(String(ref)))) throw Error('请先查询相关对象及依据')
    const ownerForget = tool === 'ontology_remove' && input.reason === 'owner_forget' && ctx.owner === true && messages.some(m =>
      m.id === instructionId && m.groupId === ctx.bot.groupId && m.senderId === ctx.bot.ownerPhoneId && m.author !== 'bot' && !m.revokedAt && store.inbox(m.id)?.text === m.text && !store.inbox(m.id)?.revokedAt)
    return store.ontology.tool({ ...ctx, ownerForget }, tool, input)
  }
}

export const reviewPrompt = '\nknowledgeCandidates 最多三项，缺少可靠依据时留空。仅用 knowledge 的 ref 和版本，expectedVersion 为 0，scopeRef 取依据的会话。actorRef 表示消息作者、任务执行者或协作方，sourceRefs 是直接来源，同批资料不一定相关。Event 用当前数字人 participated_in 已发生的 Task 或 Message。Claim 用执行者 demonstrated Capability，仅凭具体已验收的 Task 或 Delegation，不能把委托、转述当成执行。Link 用现有 Memory 或 Experience relevant_to 相关任务、成员或能力。每项需附同一会话内对应消息、已完成任务或协作的 support 证据。跳过寒暄、情绪、赞美、待办、自述、猜测与重复转述。偏好归记忆，方法归经验。'
export const reviewTool = { ...MEMORY_PROPOSE_TOOL, inputSchema: json(MEMORY_WRITE_SCHEMA.extend({ knowledgeCandidates: z.array(ontologySchemas.ontology_upsert).max(3).optional() })) }
export function ontologyReview(store: BotRuntimeStore, ctx: OntologyContext, batchId: string, ids: Parameters<BotRuntimeStore['ontology']['anchors']>[1]) {
  const mode = ontologyMode(store)
  if (mode !== 'managed' && mode !== 'shadow') return
  try {
    const knowledge = store.ontology.anchors(ctx, ids)
    if (!knowledge.length) return
    const refs = new Map(knowledge.map(n => [n.ref, n]))
    return { knowledge, commit(candidates: unknown) {
      if (!Array.isArray(candidates) || candidates.length > 3 || mode !== ontologyMode(store)) return
      return candidates.map((candidate, i) => {
        try {
          const input = ontologySchemas.ontology_upsert.parse(candidate)
          if (input.expectedVersion || input.recordId || ![input.subject, input.object, input.scopeRef].every(ref => refs.has(ref)) ||
            input.evidence.some(e => refs.get(e.ref)?.version !== e.version) ||
            !input.evidence.some(e => e.role === 'support' && ['Message', 'Task', 'Delegation'].includes(refs.get(e.ref)?.type ?? ''))) return 'ignored'
          if (mode === 'shadow') return 'candidate'
          return store.ontology.tool(ctx, 'ontology_upsert', { ...input, requestId: 'review:' + batchId + ':' + i })
        } catch { return 'ignored' }
      })
    } }
  } catch { return }
}
