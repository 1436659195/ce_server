import { expect, test } from 'bun:test'
import { validateRouterReply } from '../src/cli/bot-runtime/reply-policy'

test('普通聊天自动识别纯文本与Markdown，不做100字硬拦截，保留原文上限', () => {
  expect(validateRouterReply(['收到。'])).toBe('plain')
  expect(validateRouterReply(['字'.repeat(60), '字'.repeat(41)])).toBe('plain')
  expect(validateRouterReply(['字'.repeat(150)])).toBe('plain')
  expect(validateRouterReply(['**收到**'])).toBe('markdown')
  expect(validateRouterReply(['- 要点一\n- 要点二'])).toBe('markdown')
  expect(() => validateRouterReply(['字'.repeat(8001)])).toThrow(/过长/)
})

test('真实Worker文字结果允许Markdown且不做500字硬拦截（由提示词软约束，保留原文上限）', () => {
  expect(validateRouterReply(['**结论**\n\n' + '字'.repeat(450)], { worker: true })).toBe('markdown')
  expect(validateRouterReply(['字'.repeat(600)], { worker: true })).toBe('markdown')
  expect(() => validateRouterReply(['x'.repeat(8001)], { worker: true })).toThrow(/过长/)
})

test('附件交付保持纯文本且不做100字硬拦截，按实际附件而非模型自报决定', () => {
  expect(validateRouterReply(['请查看附件。'], { worker: true, files: true })).toBe('plain')
  expect(() => validateRouterReply(['**请查看附件**'], { worker: true, files: true })).toThrow(/纯文本/)
  expect(validateRouterReply(['字'.repeat(101)], { worker: true, files: true })).toBe('plain')
})

test('Markdown链接按可见文字计数，并限制原文大小', () => {
  expect(validateRouterReply(['[说明](https://example.com/' + 'a'.repeat(600) + ')'], { worker: true })).toBe('markdown')
  expect(() => validateRouterReply(['x'.repeat(9000)], { worker: true })).toThrow()
})

test('中文、组合字形和emoji在纯文本下放行，气泡数量和非空仍有限制', () => {
  expect(validateRouterReply(['👨‍👩‍👧‍👦'.repeat(100)])).toBe('plain')
  expect(validateRouterReply(['e\u0301'.repeat(100)])).toBe('plain')
  expect(validateRouterReply(['👨‍👩‍👧‍👦'.repeat(101)])).toBe('plain')
  expect(() => validateRouterReply(['一', '二', '三', '四'], { worker: true })).toThrow(/3/)
  expect(() => validateRouterReply(['  '])).toThrow(/不能为空/)
})

test('含Markdown语法的普通回复自动标为markdown，普通路径与比较符号保持纯文本，附件交付仍拒绝Markdown', () => {
  for (const text of ['# 标题', '- 条目', '1. 条目', '> 引用', '`code`', '*强调*', '[链接](https://example.com)', '标题\n---']) {
    expect(validateRouterReply([text])).toBe('markdown')
    expect(() => validateRouterReply([text], { worker: true, files: true })).toThrow(/纯文本/)
  }
  expect(validateRouterReply(['路径 /tmp/a_b.md，CPU > 80% 时提醒。'])).toBe('plain')
})

test('Worker超长多泡仅受8000字原文上限约束', () => {
  expect(validateRouterReply(['```text\n[说明](https://example.com/' + 'a'.repeat(600) + ')\n```'], { worker: true })).toBe('markdown')
  expect(validateRouterReply(['**' + '字'.repeat(260) + '**', '字'.repeat(241)], { worker: true })).toBe('markdown')
  expect(() => validateRouterReply(['字'.repeat(4500), '字'.repeat(4500)], { worker: true })).toThrow(/过长/)
})
