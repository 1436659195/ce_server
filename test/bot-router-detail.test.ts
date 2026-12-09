import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RouterTrace } from '../src/cli/bot-runtime/router-trace'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function fixture(botId = 'bot') {
  const root = mkdtempSync(join(tmpdir(), 'ce-router-detail-')); directories.push(root)
  const path = join(root, 'bot-runtime', 'router-detail.jsonl')
  const source = { id: 'trace-1', botId, trigger: 'user' as const, inputIds: ['input-1'] }
  const trace = new RouterTrace(source, root)
  const rows = () => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const request = (input = JSON.stringify({ currentMessage: { text: '界面太松，专业上怎么说？' } })) => trace.request({
    threadId: 'thread-1', platform: 'codex', model: 'test-model', effort: 'low', instructions: '结合上下文理解用户正在推进的事情。',
    tools: [{ name: 'router_decide', description: '提交回复', inputSchema: { type: 'object' } }], input, inputId: 'input-1', sessionReused: false,
  })
  return { root, path, trace, rows, request }
}

test('详细日志在模型返回之前持久化实际请求，并串联公开输出、工具和最终决策', () => {
  const f = fixture()
  const input = JSON.stringify({ currentMessage: { text: '界面太松，专业上怎么说？' }, profile: '负责优化App', recentMessages: [{ text: 'x'.repeat(2400) }] })
  f.request(input)
  expect(existsSync(f.path)).toBe(true)
  const request = f.rows()[0]
  expect(request).toMatchObject({ schemaVersion: 1, id: 'trace-1', botId: 'bot', phase: 'initial', event: 'request', seq: 1, pid: process.pid })
  expect(request.timestamp).toBeGreaterThan(0)
  expect(request.data).toMatchObject({ input: JSON.parse(input), inputChars: input.length, inputSha256: createHash('sha256').update(input).digest('hex'), instructions: '结合上下文理解用户正在推进的事情。', instructionsSha256: createHash('sha256').update('结合上下文理解用户正在推进的事情。').digest('hex'), threadId: 'thread-1', model: 'test-model', sessionReused: false })
  expect(request.data.tools[0].name).toBe('router_decide')
  expect(request.data.inputText).toBe(input)
  f.trace.accepted({ threadId: 'thread-1', turnId: 'turn-1' })
  f.trace.tool('chat_recent', { limit: 3 }, { startedAt: Date.now(), ok: true, output: { items: [{ text: '之前正在调整消息列表' }] } })
  const decision = { action: 'reply', replies: ['这叫提高信息密度。要我接着调吗？'] }
  f.trace.decision(decision)
  f.trace.turn({ id: 'turn-1', status: 'completed', items: [{ type: 'agentMessage', id: 'a1', text: '已提交' }], usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48 } }, Date.now())
  f.trace.write(f.root, true, false)
  const rows = f.rows()
  expect(rows.map(row => row.event)).toEqual(['request', 'accepted', 'tool', 'decision', 'turn', 'finish'])
  expect(rows.map(row => row.seq)).toEqual([1, 2, 3, 4, 5, 6])
  expect(rows[2].data.output.items[0].text).toBe('之前正在调整消息列表')
  expect(rows[3].data.decision).toEqual(decision)
  expect(rows[4].data.messages).toEqual([{ id: 'a1', text: '已提交' }])
  expect(rows[4].data.usage.inputTokens).toBe(40)
  expect(rows[4]).toMatchObject({ threadId: 'thread-1', turnId: 'turn-1' })
  expect(rows[5].data.outcome).toBe('committed')
  expect(statSync(f.path).mode & 0o777).toBe(0o600)
  expect(statSync(join(f.root, 'bot-runtime')).mode & 0o777).toBe(0o700)
})

test('逐字请求保持原始空白、字段顺序、转义与一兆字节正文，凭据只替换对应值', () => {
  const f = fixture()
  const input = '{\n  "z": "' + 'x'.repeat(1024 * 1024) + '",\n  "a": "literal\\\\path\\nline",\n  "unicode": "\\u4f60\\u597d"\n}'
  f.request(input)
  expect(f.rows()[0].data.inputText).toBe(input)
  expect(f.rows()[0].truncated).toBeUndefined()
  const g = fixture()
  const secrets = '{  "\\u0074oken" : "hidden-encoded", "note": "\\u4f60\\u597d", "inside": "{\\"apiKey\\":\\"hidden-inner\\",\\"note\\":1}" }'
  g.request(secrets)
  const raw = g.rows()[0].data.inputText
  expect(raw).not.toContain('hidden-encoded')
  expect(raw).not.toContain('hidden-inner')
  expect(raw).toContain('"note": "\\u4f60\\u597d"')
  expect(raw).toStartWith('{  "\\u0074oken" : ')
})

test('工具开始和完成即时记录相同callId，卡住时也能看到已发起调用', () => {
  const f = fixture(); f.request(); f.trace.accepted({ threadId: 'thread-1', turnId: 'turn-1' })
  const startedAt = Date.now()
  f.trace.toolStarted('chat_read', { messageId: 'm1' }, { startedAt, callId: 'call-1' })
  expect(f.rows().at(-1)).toMatchObject({ event: 'tool_start', threadId: 'thread-1', turnId: 'turn-1', data: { callId: 'call-1', tool: 'chat_read' } })
  f.trace.tool('chat_read', { messageId: 'm1' }, { startedAt, callId: 'call-1', ok: true, output: { text: '已读到原话' } })
  expect(f.rows().at(-1)).toMatchObject({ event: 'tool', data: { callId: 'call-1', output: { text: '已读到原话' } } })
})

test('嵌套字段、JSON字符串、凭据赋值和URL均脱敏，token计数仍可诊断', () => {
  const f = fixture()
  const input = JSON.stringify({
    currentMessage: { text: 'Authorization: Bearer bearer-secret-123 Proxy-Authorization: Basic cmV2aWV3OnNlY3JldA== password="word with spaces" 密码：中文口令 https://alice:url-password@example.com/api?api_key=query-secret#fragment-secret' },
    nested: { apiKey: 'api-secret', access_token: 'access-secret', refreshToken: 'refresh-secret', pin: '593829', password: 'hidden-pass', tokenUsage: { inputTokens: 42, outputTokens: 7 } },
    embedded: JSON.stringify({ credentials: { clientSecret: 'embedded-secret' }, publicNote: '正常记录' }),
  })
  f.request(input)
  f.trace.tool('lookup', { headers: { Authorization: 'Basic auth-secret' } }, { startedAt: Date.now(), ok: false, error: new Error('token=error-secret Bearer failed-secret') })
  const text = readFileSync(f.path, 'utf8')
  for (const secret of ['bearer-secret-123', 'cmV2aWV3OnNlY3JldA==', 'word with spaces', '中文口令', 'alice', 'url-password', 'query-secret', 'fragment-secret', 'api-secret', 'access-secret', 'refresh-secret', '593829', 'hidden-pass', 'embedded-secret', 'auth-secret', 'error-secret', 'failed-secret']) expect(text).not.toContain(secret)
  expect(f.rows()[0].data.input.nested.tokenUsage).toEqual({ inputTokens: 42, outputTokens: 7 })
  expect(text).toContain('正常记录')
  expect(text).toContain('example.com/api')
})

test('无凭据URL逐字保留，敏感对象数组整体隐藏而工具schema仍完整', () => {
  const f = fixture()
  const input = JSON.stringify({
    text: 'HTTP://Example.test:80 https://example.com wss://socket.test:443',
    password: { value: 'wrapped-password-secret', nested: { ignored: true } },
    credentials: ['array-credential-secret', { nested: 'nested-credential-secret' }],
    headers: { 'Set-Cookie': ['sid=cookie-secret; HttpOnly'] },
  }, null, 2)
  f.trace.request({ threadId: 'thread', platform: 'codex', instructions: '正常指令', input, inputId: 'i', sessionReused: false, tools: [
    { name: 'example', description: '完整schema', inputSchema: { type: 'object', properties: { password: { type: 'string' }, token: { type: 'string' }, credentials: { type: 'array', items: { type: 'string' } } } } },
  ] })
  const row = f.rows()[0]
  expect(row.data.inputText).toContain('HTTP://Example.test:80 https://example.com wss://socket.test:443')
  for (const secret of ['wrapped-password-secret', 'array-credential-secret', 'nested-credential-secret', 'cookie-secret']) expect(readFileSync(f.path, 'utf8')).not.toContain(secret)
  expect(row.data.tools[0].inputSchema.properties).toEqual({ password: { type: 'string' }, token: { type: 'string' }, credentials: { type: 'array', items: { type: 'string' } } })
})

test('敏感容器内的值不会泄漏到结构化视图或原文视图', () => {
  const f = fixture()
  f.request(JSON.stringify({ password: { value: 'wrapped-secret' }, credentials: ['array-secret'], headers: { 'Set-Cookie': ['sid=cookie-secret'] } }))
  for (const secret of ['wrapped-secret', 'array-secret', 'cookie-secret']) expect(readFileSync(f.path, 'utf8')).not.toContain(secret)
})

test('正文中的Cookie认证header按整行值脱敏并保留后续正常内容', () => {
  const f = fixture()
  f.request(JSON.stringify({ text: 'Cookie: sid=plain-cookie-secret; session=second-cookie-secret\nSet-Cookie: id=set-cookie-secret; HttpOnly\n后续正常内容' }))
  const text = readFileSync(f.path, 'utf8')
  for (const secret of ['plain-cookie-secret', 'second-cookie-secret', 'set-cookie-secret']) expect(text).not.toContain(secret)
  expect(f.rows()[0].data.input.text).toContain('\n后续正常内容')
})

test('决策回复、公开模型文本和工具返回中的JSON字符串保持原类型及字面内容', () => {
  const f = fixture()
  const text = '{  "z": 1,\n "a": "\\u4f60\\u597d", "literal": "\\\\path" }'
  f.trace.decision({ replies: [text] })
  f.trace.turn({ id: 'turn', status: 'completed', items: [{ type: 'agentMessage', text }] }, Date.now())
  f.trace.tool('chat_read', {}, { startedAt: Date.now(), ok: true, output: { text, rawJson: text } })
  const rows = f.rows()
  expect(rows[0].data.decision.replies[0]).toBe(text)
  expect(rows[1].data.messages[0].text).toBe(text)
  expect(rows[2].data.output).toEqual({ text, rawJson: text })
})

test('模型输出只记录公开assistant文本，不保留reasoning或其他内部item', () => {
  const f = fixture(); f.request()
  f.trace.turn({ id: 'turn-1', status: 'completed', items: [
    { type: 'reasoning', text: 'private-reasoning-secret', summary: ['private-summary-secret'] },
    { type: 'agentMessage', id: 'a1', text: '公开回复', reasoning: 'nested-reasoning-secret', arbitrary: 'ignored-field' },
    { type: 'functionCall', arguments: 'private-tool-provider-payload' },
  ] }, Date.now())
  const text = readFileSync(f.path, 'utf8')
  for (const secret of ['private-reasoning-secret', 'private-summary-secret', 'nested-reasoning-secret', 'ignored-field', 'private-tool-provider-payload']) expect(text).not.toContain(secret)
  expect(f.rows().at(-1).data.messages).toEqual([{ id: 'a1', text: '公开回复' }])
})

test('nudge、失败和最终未提交结果保留相位与脱敏错误', () => {
  const f = fixture(); f.request()
  f.trace.markNudge(); f.trace.accepted({ threadId: 'thread-1', turnId: 'nudge-1' })
  f.trace.failed(new Error('upstream token=not-for-log'))
  f.trace.write(f.root, false, true)
  const rows = f.rows()
  expect(rows.find(row => row.event === 'nudge').phase).toBe('nudge')
  expect(rows.find(row => row.event === 'accepted').phase).toBe('nudge')
  expect(rows.some(row => row.event === 'failure')).toBe(true)
  expect(rows.at(-1).data).toMatchObject({ outcome: 'superseded', nudged: true })
  expect(readFileSync(f.path, 'utf8')).not.toContain('not-for-log')
})

test('日志故障和循环数据不会中断路由，软链接不会写入外部文件', () => {
  const f = fixture()
  writeFileSync(join(f.root, 'bot-runtime'), 'not a directory')
  expect(() => { f.request(); f.trace.accepted({ threadId: 't', turnId: 'u' }); f.trace.decision({ action: 'reply' }); f.trace.write(f.root, true, false) }).not.toThrow()
  const g = fixture()
  mkdirSync(join(g.root, 'bot-runtime'))
  const outside = join(g.root, 'outside'); writeFileSync(outside, 'unchanged', { mode: 0o644 }); symlinkSync(outside, g.path)
  expect(() => g.request()).not.toThrow()
  expect(readFileSync(outside, 'utf8')).toBe('unchanged')
  expect(statSync(outside).mode & 0o777).toBe(0o644)
  const h = fixture(); const cyclic: Record<string, unknown> = { note: 'safe' }; cyclic.self = cyclic
  expect(() => h.trace.decision(cyclic)).not.toThrow()
  expect(h.rows()[0].truncated).toBe(true)
})

test('详细事件有大小上限并明确标记截断', () => {
  const f = fixture()
  f.trace.decision({ replies: Array.from({ length: 300 }, () => '很长的公开文本'.repeat(3000)) })
  const text = readFileSync(f.path, 'utf8')
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8 * 1024 * 1024)
  expect(f.rows()[0].truncated).toBe(true)
})

test('超大请求即使截断也保留原始字符数与指纹供核验', () => {
  const f = fixture()
  const input = JSON.stringify({ text: '量'.repeat(2 * 1024 * 1024) })
  f.request(input)
  const row = f.rows()[0]
  expect(row.truncated).toBe(true)
  expect(row.data.inputChars).toBe(input.length)
  expect(row.data.inputSha256).toBe(createHash('sha256').update(input).digest('hex'))
  expect(row.data.instructionsChars).toBe('结合上下文理解用户正在推进的事情。'.length)
  expect(row.data.instructionsSha256).toBe(createHash('sha256').update('结合上下文理解用户正在推进的事情。').digest('hex'))
  expect(statSync(f.path).size).toBeLessThanOrEqual(8 * 1024 * 1024)
})

test('详细日志达到16MB轮转且purge同时清理活动和历史文件中的目标Bot', () => {
  const f = fixture('drop')
  mkdirSync(join(f.root, 'bot-runtime'))
  writeFileSync(f.path, 'x'.repeat(16 * 1024 * 1024), { mode: 0o600 })
  f.request()
  expect(existsSync(`${f.path}.1`)).toBe(true)
  const keep = new RouterTrace({ id: 'keep-trace', botId: 'keep', trigger: 'user', inputIds: [] }, f.root)
  keep.decision({ action: 'reply' })
  writeFileSync(`${f.path}.1`, JSON.stringify({ id: 'old-drop', botId: 'drop' }) + '\n' + JSON.stringify({ id: 'old-keep', botId: 'keep' }) + '\n', { mode: 0o600 })
  RouterTrace.purge(f.root, 'drop')
  expect(f.rows().map(row => row.botId)).toEqual(['keep'])
  expect(readFileSync(`${f.path}.1`, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).botId)).toEqual(['keep'])
})
