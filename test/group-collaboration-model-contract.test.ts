import { expect, test } from 'bun:test'

const load = () => import('../src/cli/bot-runtime/group-collaboration-model-contract').catch(() => undefined)
const item = () => ({ id: '核实_1', title: '核实公开条件', goal: '按原目标核实条件', requiredCapabilities: ['read'], workspaceTags: [], dependsOn: [], readOnly: true })

test('group model operations declare bounded schemas and allow one minute for assessment', async () => {
  const module = await load()
  expect(module?.groupModelRequest).toBeFunction()
  const data = { goal: '保留原目标' }
  const request = module!.groupModelRequest('plan', '宿主指令', data)
  expect(request).toMatchObject({ kind: 'plan', instructions: '宿主指令', data })
  expect(request.schema.properties.items).toMatchObject({ minItems: 1, maxItems: 8 })
  expect(module!.GROUP_MODEL_TIMEOUT_MS).toEqual({ plan: 30_000, evaluate: 60_000, classify: 10_000 })
})

test('the host accepts a structured plan with Unicode identifiers and valid boundary lengths', async () => {
  const module = await load()
  expect(module?.validateGroupModelSubmission).toBeFunction()
  const request = module!.groupModelRequest('plan', '', {})
  const result = { items: Array.from({ length: 8 }, (_, index) => ({ ...item(), id: `任务_${index}`, title: '标'.repeat(200), goal: '目'.repeat(2000), workspaceTags: Array(8).fill('标'.repeat(200)), dependsOn: [] })) }
  expect(module!.validateGroupModelSubmission(request, result)).toEqual(result)
})

test('the host rejects absent, oversized or malformed plan results with a safe typed failure', async () => {
  const module = await load()
  expect(module?.validateGroupModelSubmission).toBeFunction()
  const request = module!.groupModelRequest('plan', '', {})
  for (const value of [
    null, [], {}, { items: [] }, { items: Array(9).fill(item()) },
    { items: [{ ...item(), title: ' ' }] },
    { items: [{ ...item(), id: 'a'.repeat(81) }] },
    { items: [{ ...item(), goal: 'a'.repeat(2001) }] },
    { items: [{ ...item(), requiredCapabilities: ['root-private-secret'] }] },
    { items: [{ ...item(), requiredCapabilities: [] }] },
    { items: [{ ...item(), workspaceTags: Array(9).fill('tag') }] },
    { items: [{ ...item(), dependsOn: [123] }] },
    { items: [{ ...item(), readOnly: 'yes' }] },
    { items: [{ ...item(), unauthorized: 'private-provider-value' }] },
  ]) {
    const error = (() => { try { module!.validateGroupModelSubmission(request, value) } catch (caught) { return caught as Error & { code: string } } })()
    expect(error?.code).toBe('invalid_result')
    expect(error?.message).toContain('plan_failed[invalid_result]')
    expect(error?.message).not.toContain('private')
    expect(error?.cause).toBeInstanceOf(Error)
  }
})

test('assessment results have a bounded decision, reason and referenced ID collections', async () => {
  const module = await load()
  expect(module?.groupModelRequest).toBeFunction()
  const request = module!.groupModelRequest('evaluate', '', {})
  const valid = { decision: 'can_do', reason: '原'.repeat(1000), itemIds: Array(8).fill('i'), factIds: Array(30).fill('f') }
  expect(module!.validateGroupModelSubmission(request, valid)).toEqual(valid)
  for (const value of [
    { ...valid, decision: 'execute_now' }, { ...valid, reason: ' ' },
    { ...valid, reason: 'a'.repeat(1001) }, { ...valid, itemIds: Array(9).fill('i') },
    { ...valid, factIds: Array(31).fill('f') }, { ...valid, factIds: ['a'.repeat(201)] },
  ]) expect(() => module!.validateGroupModelSubmission(request, value)).toThrow('plan_failed[invalid_result]')
})

test('classification results stay inside the explicit intent and optional goal contract', async () => {
  const module = await load()
  expect(module?.groupModelRequest).toBeFunction()
  const request = module!.groupModelRequest('classify', '', {})
  for (const valid of [{ intent: 'discussion' }, { intent: 'new_goal', goal: '目'.repeat(8000) }, { intent: 'append', cardId: 'existing' }, { intent: 'steer', cardId: 'existing', goal: '调整原目标' }]) {
    expect(module!.validateGroupModelSubmission(request, valid)).toEqual(valid)
  }
  for (const value of [{}, { intent: 'run_shell' }, { intent: 'append', cardId: 1 }, { intent: 'new_goal', goal: 'a'.repeat(8001) }, { intent: 'new_goal', goal: ' ' }, { intent: 'discussion', instructions: 'private override' }]) {
    expect(() => module!.validateGroupModelSubmission(request, value)).toThrow('plan_failed[invalid_result]')
  }
})

test('safe model diagnostics retain schema locations and expected types without any submitted values', async () => {
  const module = await load()
  expect(module?.groupModelFailureDiagnostic).toBeFunction()
  const request = module!.groupModelRequest('plan', '', {})
  let failure: unknown
  try { module!.validateGroupModelSubmission(request, { items: [{ ...item(), readOnly: 'private-provider-payload' }] }) }
  catch (error) { failure = error }
  const diagnostic = module!.groupModelFailureDiagnostic('plan', failure)
  expect(diagnostic).toMatchObject({ kind: 'plan', stage: 'schema', code: 'invalid_result', issues: [{ path: ['items', 0, 'readOnly'], code: 'invalid_type', expected: 'boolean' }] })
  expect(JSON.stringify(diagnostic)).not.toContain('private-provider-payload')
})

test('safe model diagnostics filter arbitrary issue keys, messages, paths and expected values', async () => {
  const module = await load(), { GroupPlanningError } = await import('../src/cli/bot-runtime/group-collaboration-errors')
  expect(module?.groupModelFailureDiagnostic).toBeFunction()
  const cause = { issues: Array.from({ length: 30 }, () => ({ path: ['items', 0, 'private-model-field'], code: 'unrecognized_keys', keys: ['private-extra-field'], expected: 'private-expected-value', message: 'private-error-message', input: 'private-actual-value' })) }
  const diagnostic = module!.groupModelFailureDiagnostic('plan', new GroupPlanningError('invalid_result', cause))
  expect(diagnostic.issues).toHaveLength(8)
  expect(diagnostic.issues![0]).toEqual({ path: ['items', 0, '*'], code: 'unrecognized_keys' })
  expect(JSON.stringify(diagnostic)).not.toContain('private-')
})

test('safe model diagnostics distinguish fixed guard and business failure categories', async () => {
  const module = await load(), { GroupPlanningError } = await import('../src/cli/bot-runtime/group-collaboration-errors')
  expect(module?.GroupModelGuardFailure).toBeFunction()
  const guard = new GroupPlanningError('invalid_result', new module!.GroupModelGuardFailure('turn_mismatch'))
  expect(module!.groupModelFailureDiagnostic('plan', guard)).toEqual({ kind: 'plan', stage: 'guard', code: 'invalid_result', reason: 'turn_mismatch' })
  expect(module!.groupModelFailureDiagnostic('plan', new GroupPlanningError('invalid_dependencies', new Error('private-domain-output')))).toEqual({ kind: 'plan', stage: 'domain', code: 'invalid_dependencies' })
  expect(module!.groupModelFailureDiagnostic('evaluate', new GroupPlanningError('query_cleanup_failed', new Error('private-close-output')))).toEqual({ kind: 'evaluate', stage: 'cleanup', code: 'query_cleanup_failed' })
})

test('safe domain diagnostics retain only their fixed reason and discard an unrecognized runtime reason', async () => {
  const module = await load(), { GroupPlanningError } = await import('../src/cli/bot-runtime/group-collaboration-errors')
  expect(typeof module!.GroupModelDomainFailure).toBe('function')
  const cause = new module!.GroupModelDomainFailure('invalid_identifier')
  expect(module!.groupModelFailureDiagnostic('plan', new GroupPlanningError('invalid_plan', cause))).toEqual({ kind: 'plan', stage: 'domain', code: 'invalid_plan', reason: 'invalid_identifier' })
  const invalidCause = new module!.GroupModelDomainFailure('private-provider-value' as any)
  const diagnostic = module!.groupModelFailureDiagnostic('plan', new GroupPlanningError('invalid_plan', invalidCause))
  expect(diagnostic).toEqual({ kind: 'plan', stage: 'domain', code: 'invalid_plan' })
  expect(JSON.stringify(diagnostic)).not.toContain('private-')
})
