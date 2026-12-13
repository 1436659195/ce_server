import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  describeAutomationSchedule,
  mapAutomations,
  toggleAutomationWithRetry,
  type AutomationToggleItem,
} from '@/state/botAutomations';
import { BotPolicyPanel } from '@/components/BotPolicyPanel';
import type { BotPolicyInfo, DigitalPerson } from '@/types/mori';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('describeAutomationSchedule（schedule → 用户可读文案）', () => {
  it('四种 schedule 形状各自可读，未知回退“周期运行”', () => {
    expect(describeAutomationSchedule({ kind: 'at', at: '2026-12-15 09:00' })).toContain('09:00');
    expect(describeAutomationSchedule({ kind: 'every', everyMs: 3_600_000 })).toBe('每 1 小时');
    expect(describeAutomationSchedule({ kind: 'every', everyMs: 300_000 })).toBe('每 5 分钟');
    expect(describeAutomationSchedule({ kind: 'cron', expr: '0 9 * * 1-5', timezone: 'Asia/Shanghai' })).toContain('0 9 * * 1-5');
    expect(describeAutomationSchedule({ kind: 'event', topic: 'task.completed' })).toContain('task.completed');
    expect(describeAutomationSchedule(undefined)).toBe('周期运行');
    expect(describeAutomationSchedule({ kind: 'unknown' })).toBe('周期运行');
  });
});

describe('mapAutomations（保留 id/revision/status 供开关回传）', () => {
  it('不丢失 id/revision/status，on 与 status 对应', () => {
    const items = mapAutomations([
      { id: 'job1', name: '每日晨报', revision: 3, status: 'enabled', schedule: { kind: 'cron', expr: '0 9 * * *' } },
      { id: 'job2', name: '已暂停', revision: 5, status: 'paused' },
      { id: 'job3', name: '已完成', revision: 2, status: 'completed' },
    ]);
    expect(items).toHaveLength(3);
    expect(items[0]).toMatchObject({ id: 'job1', name: '每日晨报', revision: 3, status: 'enabled', on: true });
    expect(items[1]).toMatchObject({ id: 'job2', revision: 5, status: 'paused', on: false });
    expect(items[2]).toMatchObject({ id: 'job3', revision: 2, status: 'completed', on: false });
    expect(items[0].schedule).toContain('0 9 * * *');
  });

  it('空/缺失输入返回空数组', () => {
    expect(mapAutomations(null)).toEqual([]);
    expect(mapAutomations([])).toEqual([]);
  });
});

describe('toggleAutomationWithRetry（冲突重取 revision 后重试）', () => {
  const base: AutomationToggleItem = { id: 'job1', revision: 3, enabled: false };

  it('首次成功：只调用一次 toggle，不重取', async () => {
    const toggle = vi.fn(async () => ({ ok: true, automations: [{ id: 'job1', name: 'x', revision: 4, status: 'paused' }] }));
    const fetchLatest = vi.fn(async () => null);
    const res = await toggleAutomationWithRetry({ toggle, fetchLatest }, base, 'req-1');
    expect(res.ok).toBe(true);
    expect(toggle).toHaveBeenCalledTimes(1);
    expect(fetchLatest).not.toHaveBeenCalled();
  });

  it('版本冲突：用同一 requestId 携最新 revision 重试一次', async () => {
    const toggle = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: '事件版本已变化，请重新读取' })
      .mockResolvedValueOnce({ ok: true, automations: [{ id: 'job1', name: 'x', revision: 7, status: 'paused' }] });
    const fetchLatest = vi.fn(async () => [{ id: 'job1', revision: 6, enabled: true }]);
    const res = await toggleAutomationWithRetry({ toggle, fetchLatest }, base, 'req-9');
    expect(res.ok).toBe(true);
    expect(fetchLatest).toHaveBeenCalledTimes(1);
    expect(toggle).toHaveBeenCalledTimes(2);
    expect(toggle.mock.calls[1][1]).toBe('req-9');
    expect(toggle.mock.calls[1][0]).toEqual({ id: 'job1', revision: 6, enabled: false });
  });

  it('冲突但重取不到该任务：如实失败，不假成功', async () => {
    const toggle = vi.fn(async () => ({ ok: false, error: '事件版本已变化，请重新读取' }));
    const fetchLatest = vi.fn(async () => []);
    const res = await toggleAutomationWithRetry({ toggle, fetchLatest }, base, 'req-2');
    expect(res.ok).toBe(false);
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it('非冲突错误：直接返回，不重试', async () => {
    const toggle = vi.fn(async () => ({ ok: false, error: '只有 owner 创建者可以管理这位 Bot' }));
    const fetchLatest = vi.fn(async () => [{ id: 'job1', revision: 9, enabled: true }]);
    const res = await toggleAutomationWithRetry({ toggle, fetchLatest }, base, 'req-3');
    expect(res.ok).toBe(false);
    expect(fetchLatest).not.toHaveBeenCalled();
    expect(toggle).toHaveBeenCalledTimes(1);
  });
});

// —— BotPolicyPanel ——
const makeBot = (): DigitalPerson => ({
  id: 'bot-1',
  accountId: 'bot-1',
  name: '小白',
  engine: 'Claude Code',
  avatar: '',
  machine: '本机',
  machineId: 'm1',
  working: false,
  role: '数字人',
  kpis: { tokens: '0', tasks: '0', cost: '$0' },
  deliverables: [],
  memories: [],
  crons: [],
  perms: { cwd: '/projects', access: '', autoRead: true, confirmWrite: true, hosts: [] },
});

const makePolicy = (over: Partial<BotPolicyInfo> = {}): BotPolicyInfo => ({
  permissions: {
    version: 1,
    directory: '.',
    read: 'allow',
    create: 'ask',
    edit: 'ask',
    delete: 'deny',
    execute: 'deny',
    commanders: 'owner',
    allowedPhoneIds: [],
  },
  revision: 4,
  canManage: true,
  people: [{ phoneId: 'p1', name: '主人' }],
  commandSandbox: true,
  ...over,
});

const desktopStub: {
  getBot: ReturnType<typeof vi.fn>;
  botPolicyMap: Record<string, BotPolicyInfo>;
  loadBotPolicy: ReturnType<typeof vi.fn>;
  saveBotPolicy: ReturnType<typeof vi.fn>;
  changeBotDirectory: ReturnType<typeof vi.fn>;
} = {
  getBot: vi.fn((id: string) => (id === 'bot-1' ? makeBot() : undefined)),
  botPolicyMap: {},
  loadBotPolicy: vi.fn(async () => null),
  saveBotPolicy: vi.fn(async () => ({ ok: true })),
  changeBotDirectory: vi.fn(async () => ({ ok: true })),
};

vi.mock('@/state/DesktopContext', () => ({
  useDesktop: () => desktopStub,
}));

describe('BotPolicyPanel（权限面板）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    desktopStub.getBot = vi.fn((id: string) => (id === 'bot-1' ? makeBot() : undefined));
    desktopStub.loadBotPolicy = vi.fn(async () => null);
    desktopStub.saveBotPolicy = vi.fn(async () => ({ ok: true }));
    desktopStub.changeBotDirectory = vi.fn(async () => ({ ok: true }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('策略未到达时显示读取中，并触发 loadBotPolicy', () => {
    desktopStub.botPolicyMap = {};
    act(() => {
      root.render(<BotPolicyPanel botId="bot-1" />);
    });
    expect(container.textContent).toContain('正在读取权限信息');
    expect(desktopStub.loadBotPolicy).toHaveBeenCalledWith('bot-1');
  });

  it('受控模式 + 可管理：五项操作三档可选、有保存按钮；有 workDirectory 时目录可改', () => {
    desktopStub.botPolicyMap = { 'bot-1': makePolicy({ workDirectory: { path: '/projects/demo', cwd: '/projects/demo' } }) };
    act(() => {
      root.render(<BotPolicyPanel botId="bot-1" />);
    });
    expect(container.textContent).toContain('操作权限');
    expect(container.textContent).not.toContain('全权限模式');
    const radios = container.querySelectorAll<HTMLButtonElement>('.seg-opt');
    expect(radios.length).toBeGreaterThanOrEqual(15); // 5 操作 × 3 档 + 指挥者 3 档
    expect(container.querySelectorAll('.seg-opt:disabled').length).toBe(0);
    expect(container.textContent).toContain('保存权限');
    expect(container.textContent).toContain('更新目录');
  });

  it('无 workDirectory 的数字人：目录只读展示，不给编辑入口', () => {
    desktopStub.botPolicyMap = { 'bot-1': makePolicy() };
    act(() => {
      root.render(<BotPolicyPanel botId="bot-1" />);
    });
    expect(container.textContent).toContain('当前目录');
    expect(container.textContent).not.toContain('更新目录');
  });

  it('full-access 模式：如实展示真实能力（全权限说明 + 「允许」标签），不渲染误导性开关与保存入口', () => {
    desktopStub.botPolicyMap = {
      'bot-1': makePolicy({
        workerAccessMode: 'full-access',
        permissions: {
          version: 1,
          directory: '.',
          read: 'allow',
          create: 'allow',
          edit: 'allow',
          delete: 'allow',
          execute: 'allow',
          commanders: 'owner',
          allowedPhoneIds: [],
        },
      }),
    };
    act(() => {
      root.render(<BotPolicyPanel botId="bot-1" />);
    });
    expect(container.textContent).toContain('全权限模式');
    expect(container.querySelectorAll('.seg-opt').length).toBe(0); // 不渲染可点的开关
    expect(container.textContent).toContain('允许（全权限模式）');
    expect(container.textContent).not.toContain('保存权限');
  });

  it('非创建者（canManage=false）：只读展示，无保存与目录编辑入口', () => {
    desktopStub.botPolicyMap = { 'bot-1': makePolicy({ canManage: false }) };
    act(() => {
      root.render(<BotPolicyPanel botId="bot-1" />);
    });
    expect(container.textContent).toContain('仅查看');
    expect(container.querySelectorAll('.seg-opt:disabled').length).toBeGreaterThan(0);
    expect(container.textContent).not.toContain('保存权限');
    expect(container.textContent).not.toContain('更新目录');
  });
});
