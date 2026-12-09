export type GroupPlanningErrorCode = 'query_failed' | 'query_timeout' | 'query_unavailable' | 'query_incomplete' | 'query_cleanup_failed' | 'invalid_result' | 'invalid_json' | 'response_too_large' | 'invalid_plan' | 'invalid_dependencies' | 'unknown_workspace_tag'
const reasons: Record<GroupPlanningErrorCode, string> = {
  query_failed: '会审模型调用失败', query_timeout: '会审模型响应超时', query_unavailable: '汇总数字人暂不可用',
  query_incomplete: '会审模型未完成结构化结果提交', query_cleanup_failed: '会审会话关闭未能确认', invalid_result: '会审结果不符合约定结构', invalid_json: '会审结果不是有效JSON', response_too_large: '会审结果过长',
  invalid_plan: '会审分工格式无效', invalid_dependencies: '会审分工依赖无效', unknown_workspace_tag: '会审引用了未登记的工作区标签',
}
/** Only this bounded message crosses IM; cause stays in the local error chain. */
export class GroupPlanningError extends Error {
  constructor(readonly code: GroupPlanningErrorCode, cause?: unknown) {
    super(`plan_failed[${code}]：${reasons[code]}；原目标保持待处理，请重试会审`, { cause })
    this.name = 'GroupPlanningError'
  }
}
export function groupPlanningError(error: unknown): GroupPlanningError {
  if (error instanceof GroupPlanningError) return error
  const message = error instanceof Error ? error.message : ''
  const savedCode = /^plan_failed\[([a-z_]+)\]/.exec(message)?.[1]
  const code = savedCode && Object.hasOwn(reasons, savedCode) ? savedCode as GroupPlanningErrorCode
    : message === 'group_model_timeout' ? 'query_timeout'
    : ['invalid_plan', 'invalid_work_item', 'invalid_capabilities', 'cyclic_dependencies'].includes(message) ? 'invalid_plan'
    : 'query_failed'
  return new GroupPlanningError(code, error)
}
export function groupPlanningRetryable(failure: GroupPlanningError): boolean { return failure.code !== 'query_cleanup_failed' }
