import { expect, test } from 'bun:test'
const load = () => import('../src/cli/bot-runtime/group-collaboration-runtime').catch(() => undefined)
test('group planning rejects injected permissions without replacing the owner goal with a finished probe', async () => {
  const module = await load()
  expect(module?.GroupCollaborationModel).toBeDefined()
  const model = new module!.GroupCollaborationModel(async () => ({ items: [{ id: 'a', title: '修改', goal: '修改', requiredCapabilities: ['admin'], workspaceTags: [], dependsOn: [], readOnly: false }] }))
  await expect(model.plan('b', '修改页面', [])).rejects.toThrow('plan_failed')
})
test('malformed classification stays ordinary discussion instead of scheduling work', async () => {
  const module = await load()
  expect(module?.GroupCollaborationModel).toBeDefined()
  const model = new module!.GroupCollaborationModel(async () => ({ intent: 'run_everything' }))
  expect(await model.classify('b', 'hi', [])).toEqual({ intent: 'discussion' })
})

for (const [code, response] of [
  ['invalid_plan', { items: [] }],
  ['invalid_dependencies', { items: [{ id: 'a', title: '读取', goal: '读取', requiredCapabilities: ['read'], workspaceTags: [], dependsOn: ['missing'], readOnly: true }] }],
  ['unknown_workspace_tag', { items: [{ id: 'a', title: '读取', goal: '读取', requiredCapabilities: ['read'], workspaceTags: ['invented-private-machine'], dependsOn: [], readOnly: true }] }],
] as const) test(`planning failures expose the safe ${code} category and retain their internal cause`, async () => {
  const module = await load()
  const model = new module!.GroupCollaborationModel(async () => response)
  const error = await model.plan('b', '原始目标', []).catch(error => error)
  expect(error.code).toBe(code)
  expect(error.message).toContain(`plan_failed[${code}]`)
  expect(error.message).not.toContain('invented-private-machine')
  expect(error.cause).toBeInstanceOf(Error)
})
test('query errors retain the private cause without exposing it in the public planning failure', async () => {
  const module = await load(), cause = new Error('secret-provider-token-private-output')
  const model = new module!.GroupCollaborationModel(async () => { throw cause })
  const error = await model.plan('b', '原始目标', []).catch(error => error)
  expect(error.code).toBe('query_failed')
  expect(error.cause).toBe(cause)
  expect(error.message).not.toContain(cause.message)
})

test('planning declares its operation and bounded structured result contract instead of hiding it in prompt text',async()=>{
 const module=await load(),requests:any[]=[]
 const model=new module!.GroupCollaborationModel(async(_bot,request)=>{requests.push(request);return{items:[{id:'read',title:'核实',goal:'核实',requiredCapabilities:['read'],workspaceTags:[],dependsOn:[],readOnly:true}]}})
 await model.plan('b','原目标',['原验收'])
 expect(requests[0].kind).toBe('plan')
 expect(requests[0].data).toMatchObject({goal:'原目标',acceptance:['原验收']})
 expect(requests[0].schema.properties.items.maxItems).toBe(8)
})

test('evaluation and classification declare independent structured result contracts',async()=>{
 const module=await load(),requests:any[]=[]
 const agent:any={botId:'b',memberId:'mb',capabilities:['read'],workspaceTags:[]}
 const model=new module!.GroupCollaborationModel(async(_bot,request)=>{requests.push(request);return request.kind==='evaluate'?{decision:'can_do',reason:'真实条件',itemIds:['read'],factIds:[]}:{intent:'discussion'}},()=>agent)
 await model.evaluate('b',{roomId:'r',goal:'原目标',acceptance:[],items:[{id:'read',requiredCapabilities:['read'],workspaceTags:[]}],facts:[],blockers:[]} as any,1)
 await model.classify('b','普通交流',[])
 expect(requests.map(r=>r.kind)).toEqual(['evaluate','classify'])
 expect(requests[0].schema.properties.decision.enum).toContain('can_do')
 expect(requests[1].schema.properties.intent.enum).toContain('discussion')
})

test('feasibility assesses the host verified future executor separately from the isolated judgment session',async()=>{
 const module=await load(),requests:any[]=[]
 const executor:any={botId:'b',memberId:'mb',capabilities:['read','write'],workspaceTags:['machine:b'],reach:'online'}
 const model=new module!.GroupCollaborationModel(async(_bot,request)=>{
  requests.push(request)
  const data=request.data as any
  return data.executor?.capabilities.includes('write')&&data.judgment?.executionAuthority===false&&data.executionGate==='owner_confirmation_required'
   ?{decision:'can_do',reason:'执行器已具备能力，实际执行仍等待主人确认',itemIds:['report'],factIds:[]}
   :{decision:'need_probe',reason:'判断器当前没有写文件工具',itemIds:['report'],factIds:[]}
 },()=>executor)
 const card:any={roomId:'r',goal:'确认后创建报告',acceptance:[],items:[{id:'report',requiredCapabilities:['read','write'],workspaceTags:['machine:b']}],facts:[],blockers:[]}
 const assessment=await model.evaluate('b',card,1)
 expect(assessment.decision).toBe('can_do')
 expect(requests[0].data.executor).toEqual(executor)
 expect(requests[0].data.judgment).toEqual({executionAuthority:false,projectToolsAvailable:false})
 expect(requests[0].instructions).toContain('判断器缺少项目工具不代表执行器缺少能力')
 expect(requests[0].instructions).toContain('不能把可行性承诺当成已获执行授权')
})

test('separating judgment tools from executor permissions does not override a concrete missing prerequisite',async()=>{
 const module=await load()
 const executor:any={botId:'b',memberId:'mb',capabilities:['read','write'],workspaceTags:[]}
 const model=new module!.GroupCollaborationModel(async()=>({decision:'need_probe',reason:'尚未核实所需输入文件是否存在',itemIds:['report'],factIds:[]}),()=>executor)
 const assessment=await model.evaluate('b',{roomId:'r',goal:'创建报告',acceptance:[],items:[{id:'report',requiredCapabilities:['read','write'],workspaceTags:[]}],facts:[],blockers:[]} as any,1)
 expect(assessment.decision).toBe('need_probe')
 expect(assessment.reason).toBe('尚未核实所需输入文件是否存在')
 expect(assessment.outcome).toBe('assessed')
})

for(const failure of ['timeout','invalid_reference'] as const)test(`an ${failure} assessment is explicitly unavailable rather than a business need for a probe`,async()=>{
 const module=await load(),{GroupPlanningError}=await import('../src/cli/bot-runtime/group-collaboration-errors')
 const executor:any={botId:'b',memberId:'mb',capabilities:['read'],workspaceTags:[]}
 const model=new module!.GroupCollaborationModel(async()=>{
  if(failure==='timeout')throw new GroupPlanningError('query_timeout')
  return{decision:'can_do',reason:'invalid task reference',itemIds:['not-in-card'],factIds:[]}
 },()=>executor)
 const assessment=await model.evaluate('b',{roomId:'r',goal:'核实',acceptance:[],items:[{id:'read',requiredCapabilities:['read'],workspaceTags:[]}],facts:[],blockers:[]} as any,1)
 expect(assessment.outcome).toBe('unavailable')
 expect(assessment.errorCode).toBe(failure==='timeout'?'query_timeout':'invalid_result')
 expect(assessment.itemIds).toEqual([])
 expect(assessment.factIds).toEqual([])
})

test('a host verified missing executor capability remains a business assessment without invoking a model',async()=>{
 const module=await load();let queried=false
 const model=new module!.GroupCollaborationModel(async()=>{queried=true;throw new Error('must not run')},()=>({botId:'b',memberId:'mb',capabilities:['read'],workspaceTags:[]} as any))
 const assessment=await model.evaluate('b',{roomId:'r',goal:'创建报告',acceptance:[],items:[{id:'write',requiredCapabilities:['write'],workspaceTags:[]}],facts:[],blockers:[]} as any,1)
 expect(queried).toBe(false)
 expect(assessment.outcome).toBe('assessed')
 expect(assessment.decision).toBe('out_of_scope')
 expect(assessment.errorCode).toBeUndefined()
})

test('a failing local diagnostic sink never replaces the original planning failure or retries the model',async()=>{
 const module=await load(),{GroupPlanningError}=await import('../src/cli/bot-runtime/group-collaboration-errors');let calls=0
 const diagnostics:any[]=[]
 const model=new module!.GroupCollaborationModel(async()=>{calls++;throw new GroupPlanningError('query_timeout',new Error('private-provider-value'))},undefined,(_bot,diagnostic)=>{diagnostics.push(diagnostic);throw new Error('local diagnostic write failed')})
 const error=await model.plan('b','原目标',[]).catch(error=>error)
 expect(calls).toBe(1)
 expect(error.code).toBe('query_timeout')
 expect(diagnostics).toEqual([{kind:'plan',stage:'query',code:'query_timeout'}])
 expect(JSON.stringify(diagnostics)).not.toContain('private-provider-value')
})

const validDiagnosticItem={id:'read',title:'核实',goal:'核实',requiredCapabilities:['read'],workspaceTags:[],dependsOn:[],readOnly:true}
for(const [reason,code,response] of [
 ['invalid_items','invalid_plan',{items:[]}],
 ['invalid_item_fields','invalid_plan',{items:[{...validDiagnosticItem,title:'',goal:'private-provider-value'}]}],
 ['invalid_identifier','invalid_plan',{items:[{...validDiagnosticItem,id:'private.provider.value'}]}],
 ['readonly_capability_conflict','invalid_plan',{items:[{...validDiagnosticItem,requiredCapabilities:['write']}]}],
 ['duplicate_item_id','invalid_dependencies',{items:[validDiagnosticItem,validDiagnosticItem]}],
 ['self_dependency','invalid_dependencies',{items:[{...validDiagnosticItem,dependsOn:['read']}]}],
 ['unknown_dependency','invalid_dependencies',{items:[{...validDiagnosticItem,dependsOn:['private-provider-value']}]}],
 ['unknown_workspace_tag','unknown_workspace_tag',{items:[{...validDiagnosticItem,workspaceTags:['private-provider-value']}]}],
] as const)test(`planning domain diagnostics safely distinguish ${reason} without relaxing the rejection`,async()=>{
 const module=await load(),diagnostics:any[]=[];let calls=0
 const model=new module!.GroupCollaborationModel(async()=>{calls++;return response},undefined,(_bot,diagnostic)=>diagnostics.push(diagnostic))
 const error=await model.plan('private-bot-value','private-owner-value',[]).catch(error=>error)
 expect(error.code).toBe(code)
 expect(error.message).toContain(`plan_failed[${code}]`)
 expect(calls).toBe(1)
 expect(diagnostics).toEqual([{kind:'plan',stage:'domain',code,reason}])
 expect(JSON.stringify(diagnostics)).not.toContain('private-')
 expect(JSON.stringify(diagnostics)).not.toContain('private.provider.value')
})

for(const [reason,response] of [
 ['invalid_assessment_fields',{decision:'can_do',reason:'',itemIds:[],factIds:[]}],
 ['unknown_item_reference',{decision:'can_do',reason:'private-provider-value',itemIds:['private-item-value'],factIds:[]}],
 ['unknown_fact_reference',{decision:'can_do',reason:'private-provider-value',itemIds:['read'],factIds:['private-fact-value']}],
] as const)test(`assessment domain diagnostics safely distinguish ${reason} and remain unavailable`,async()=>{
 const module=await load(),diagnostics:any[]=[];let calls=0
 const executor:any={botId:'b',memberId:'mb',capabilities:['read'],workspaceTags:[]}
 const model=new module!.GroupCollaborationModel(async()=>{calls++;return response},()=>executor,(_bot,diagnostic)=>diagnostics.push(diagnostic))
 const result=await model.evaluate('b',{roomId:'r',goal:'private-owner-value',acceptance:[],items:[validDiagnosticItem],facts:[],blockers:[]} as any,1)
 expect(result.outcome).toBe('unavailable')
 expect(result.errorCode).toBe('invalid_result')
 expect(calls).toBe(1)
 expect(diagnostics).toEqual([{kind:'evaluate',stage:'domain',code:'invalid_result',reason}])
 expect(JSON.stringify(diagnostics)).not.toContain('private-')
})
