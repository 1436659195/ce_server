import { z } from 'zod/v4'
import { GroupPlanningError, groupPlanningError, type GroupPlanningErrorCode } from './group-collaboration-errors'

export type GroupModelOperation = 'plan' | 'evaluate' | 'classify'
interface ResultSchema extends Record<string, unknown> {
  type: 'object'
  properties: Record<string, Record<string, unknown>>
  required: string[]
  additionalProperties: false
}
export interface GroupModelRequest {
  kind: GroupModelOperation
  instructions: string
  data: unknown
  schema: ResultSchema
}

/** These budgets include runtime initialization and remain independent of prompt wording. */
export const GROUP_MODEL_TIMEOUT_MS = { plan: 30_000, evaluate: 60_000, classify: 10_000 } as const

type GuardReason = 'session_inactive' | 'unexpected_tool' | 'thread_mismatch' | 'turn_mismatch' | 'duplicate_submission'
const diagnosticGuardReasons = new Set<GuardReason>(['session_inactive', 'unexpected_tool', 'thread_mismatch', 'turn_mismatch', 'duplicate_submission'])
export class GroupModelGuardFailure extends Error {
  constructor(readonly reason: GuardReason) { super('group_model_guard') }
}
type DomainReason = 'invalid_items' | 'invalid_item_fields' | 'invalid_identifier' | 'readonly_capability_conflict' | 'duplicate_item_id' | 'self_dependency' | 'unknown_dependency' | 'unknown_workspace_tag' | 'invalid_assessment_fields' | 'unknown_item_reference' | 'unknown_fact_reference'
const diagnosticDomainReasons = new Set<DomainReason>(['invalid_items', 'invalid_item_fields', 'invalid_identifier', 'readonly_capability_conflict', 'duplicate_item_id', 'self_dependency', 'unknown_dependency', 'unknown_workspace_tag', 'invalid_assessment_fields', 'unknown_item_reference', 'unknown_fact_reference'])
export class GroupModelDomainFailure extends Error {
  constructor(readonly reason: DomainReason) { super('group_model_domain') }
}
export interface GroupModelFailureDiagnostic {
  kind: GroupModelOperation
  stage: 'guard' | 'schema' | 'domain' | 'cleanup' | 'result_size' | 'query'
  code: GroupPlanningErrorCode
  reason?: GuardReason | DomainReason
  issues?: Array<{ path: Array<string | number>; code: string; expected?: string }>
}
const diagnosticFields = new Set(['items', 'id', 'title', 'goal', 'requiredCapabilities', 'workspaceTags', 'dependsOn', 'readOnly', 'decision', 'reason', 'itemIds', 'factIds', 'intent', 'cardId'])
const diagnosticIssueCodes = new Set(['invalid_type', 'too_big', 'too_small', 'invalid_format', 'invalid_value', 'unrecognized_keys', 'invalid_union', 'invalid_key', 'invalid_element', 'custom'])
const diagnosticTypes = new Set(['string', 'number', 'boolean', 'array', 'object', 'undefined', 'null', 'never', 'nonoptional'])
/** Only host-owned schema names and fixed categories survive; no issue message or input is retained. */
export function groupModelFailureDiagnostic(kind: GroupModelOperation, error: unknown): GroupModelFailureDiagnostic {
  const failure = groupPlanningError(error)
  for (let cause: unknown = failure, depth = 0; cause && typeof cause === 'object' && depth < 5; depth++) {
    if (cause instanceof GroupModelGuardFailure) return { kind, stage: 'guard', code: failure.code, ...(diagnosticGuardReasons.has(cause.reason) ? { reason: cause.reason } : {}) }
    if (cause instanceof GroupModelDomainFailure) return { kind, stage: 'domain', code: failure.code, ...(diagnosticDomainReasons.has(cause.reason) ? { reason: cause.reason } : {}) }
    const detail = cause as { issues?: unknown; cause?: unknown }
    if (Array.isArray(detail.issues)) return { kind, stage: 'schema', code: failure.code, issues: detail.issues.slice(0, 8).map(raw => {
      const issue = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
      const expected = [issue.expected, issue.origin].find(value => typeof value === 'string' && diagnosticTypes.has(value)) as string | undefined
      return {
        path: (Array.isArray(issue.path) ? issue.path : []).slice(0, 8).map(part => typeof part === 'string' && diagnosticFields.has(part) ? part : typeof part === 'number' && Number.isInteger(part) && part >= 0 && part <= 100000 ? part : '*'),
        code: typeof issue.code === 'string' && diagnosticIssueCodes.has(issue.code) ? issue.code : 'validation',
        ...(expected ? { expected } : {}),
      }
    }) }
    cause = detail.cause
  }
  const stage = failure.code === 'query_cleanup_failed' ? 'cleanup' : failure.code === 'response_too_large' ? 'result_size'
    : ['invalid_plan', 'invalid_dependencies', 'unknown_workspace_tag'].includes(failure.code) ? 'domain' : 'query'
  return { kind, stage, code: failure.code }
}

const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '\\S' })
const ids = (maxItems: number) => ({ type: 'array', maxItems, items: { type: 'string', maxLength: 200 } })
const object = (properties: ResultSchema['properties'], required = Object.keys(properties)): ResultSchema => ({
  type: 'object', properties, required, additionalProperties: false,
})

const schemas: Record<GroupModelOperation, ResultSchema> = {
  plan: object({
    items: { type: 'array', minItems: 1, maxItems: 8, items: object({
      // Identifier syntax, dependencies and workspace ownership remain semantic checks
      // in GroupCollaborationModel; the tool contract validates their structure.
      id: text(80), title: text(200), goal: text(2000),
      requiredCapabilities: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', enum: ['read', 'write', 'execute'] } },
      workspaceTags: ids(8), dependsOn: ids(8), readOnly: { type: 'boolean' },
    }) },
  }),
  evaluate: object({
    decision: { type: 'string', enum: ['can_do', 'need_probe', 'veto', 'out_of_scope'] },
    reason: text(1000), itemIds: ids(8), factIds: ids(30),
  }),
  classify: object({
    intent: { type: 'string', enum: ['discussion', 'new_goal', 'append', 'steer'] },
    cardId: { type: 'string' }, goal: text(8000),
  }, ['intent']),
}

export function groupModelRequest(kind: GroupModelOperation, instructions: string, data: unknown): GroupModelRequest {
  return { kind, instructions, data, schema: schemas[kind] }
}

/** The host validates actual tool arguments; model-generated prose is never a result. */
export function validateGroupModelSubmission(request: GroupModelRequest, args: unknown): unknown {
  try { return z.fromJSONSchema(request.schema).parse(args) }
  catch (cause) { throw new GroupPlanningError('invalid_result', cause) }
}
