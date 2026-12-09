import { describe, test, expect } from 'bun:test'
import { displayWidth, renderCard, truncatePath, truncateText } from '../src/cli/console'

describe('console TUI 渲染辅助函数', () => {
  test('displayWidth 忽略 ANSI 并按双宽计算中文', () => {
    expect(displayWidth('abc')).toBe(3)
    expect(displayWidth('中文')).toBe(4)
    expect(displayWidth('\x1b[32m● 已连中继\x1b[0m')).toBe(10)
  })

  test('truncateText 与 truncatePath 在宽度限制内保留省略号', () => {
    expect(displayWidth(truncateText('这是一段很长的中文提示信息用于测试截断', 12))).toBeLessThanOrEqual(12)
    expect(truncateText('短文本', 12)).toBe('短文本')

    const longPath = '/data/AI-project/personal_xm/coding_everywhere_v2/ce-server-repo'
    const cut = truncatePath(longPath, 24)
    expect(cut.startsWith('…')).toBe(true)
    expect(cut.endsWith('ce-server-repo')).toBe(true)
    expect(displayWidth(cut)).toBeLessThanOrEqual(24)
  })

  test('renderCard 每行（含中文与 ANSI）与顶底边框显示宽度完全一致', () => {
    const out = renderCard({
      title: '运行状态',
      rightTag: '\x1b[32m● 已连中继\x1b[0m',
      width: 60,
      lines: [
        '中继地址  \x1b[36mws://101.132.161.59:8606\x1b[0m',
        'PTY 宿主  \x1b[32m✓ 运行中\x1b[0m  PID 1234',
      ],
    })
    const rows = out.split('\n')
    expect(rows.length).toBe(4)
    for (const row of rows) {
      expect(displayWidth(row)).toBe(60)
    }
  })
})
