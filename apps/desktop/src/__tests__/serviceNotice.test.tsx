import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deriveServiceNotice, RELAY_FAIL_POLLS, type ServiceNotice } from '@/state/serviceNotice';
import { ServiceNoticeBanner } from '@/components/ServiceNoticeBanner';
import type { CeDaemonState, CeServiceStatus } from '@/types/mori';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** useDesktop 的受控替身：每个用例设置想要的 serviceNotice / 回调 */
const desktopStub: {
  serviceNotice: ServiceNotice | null;
  retryServiceStart: ReturnType<typeof vi.fn>;
  restartService: ReturnType<typeof vi.fn>;
} = {
  serviceNotice: null,
  retryServiceStart: vi.fn(async () => {}),
  restartService: vi.fn(async () => {}),
};

vi.mock('@/state/DesktopContext', () => ({
  useDesktop: () => desktopStub,
}));

const runningDaemon = (wsConnected?: boolean, error?: string): CeDaemonState => ({
  running: true,
  wsConnected,
  error,
});

describe('deriveServiceNotice（后台服务启动状态 → 界面提示）', () => {
  it('服务未运行且无任何状态时：不提示（防启动初期闪现）', () => {
    expect(deriveServiceNotice(null, null, 0, false)).toBeNull();
  });

  it('正常路径（运行中 + 中继已连/未知）恒为 null，不误报', () => {
    expect(deriveServiceNotice(runningDaemon(true), { phase: 'ready', wsConnected: true }, 0, false)).toBeNull();
    expect(deriveServiceNotice(runningDaemon(undefined), { phase: 'ready' }, 0, false)).toBeNull();
    expect(deriveServiceNotice(runningDaemon(true), null, 0, false)).toBeNull();
  });

  it('中继未连上：连续未达阈值不提示，达到阈值提示“连不上中继”且与启动失败区分', () => {
    expect(deriveServiceNotice(runningDaemon(false), { phase: 'ready', wsConnected: false }, RELAY_FAIL_POLLS - 1, false)).toBeNull();
    const notice = deriveServiceNotice(runningDaemon(false), { phase: 'ready', wsConnected: false }, RELAY_FAIL_POLLS, false);
    expect(notice?.kind).toBe('relay');
    expect(notice?.severe).toBe(false);
    expect(notice?.retryable).toBe(true);
    expect(notice?.title).toContain('连不上中继');
    expect(notice?.title).not.toContain('启动失败');
  });

  it('启动失败（进程提前退出/创建失败）：红色警示 + 重试，原因透传给界面', () => {
    const notice = deriveServiceNotice(
      { running: false },
      { phase: 'start-failed', reason: 'exited', detail: '进程已退出（退出码 1）' },
      0,
      false,
    );
    expect(notice?.kind).toBe('start-failed');
    expect(notice?.severe).toBe(true);
    expect(notice?.retryable).toBe(true);
    expect(notice?.detail).toBe('进程已退出（退出码 1）');
  });

  it('启动超时与启动失败是两种不同提示', () => {
    const notice = deriveServiceNotice({ running: false }, { phase: 'timeout', reason: 'starting' }, 0, false);
    expect(notice?.kind).toBe('timeout');
    expect(notice?.kind).not.toBe('start-failed');
    expect(notice?.severe).toBe(true);
    expect(notice?.retryable).toBe(true);
  });

  it('正在启动：信息性提示（不标红、无重试按钮）', () => {
    const notice = deriveServiceNotice({ running: false }, { phase: 'starting' }, 0, false);
    expect(notice?.kind).toBe('starting');
    expect(notice?.severe).toBe(false);
    expect(notice?.retryable).toBe(false);
    expect(notice?.title).toContain('正在启动');
  });

  it('服务未运行且无跟踪状态：通用“未运行”提示（带轮询到的错误原因）', () => {
    const notice = deriveServiceNotice({ running: false, error: '连接本机 ce 失败' }, null, 0, false);
    expect(notice?.kind).toBe('down');
    expect(notice?.detail).toBe('连接本机 ce 失败');
    expect(notice?.retryable).toBe(true);
  });

  it('用户主动停止服务：不弹“未运行”提示；但真实的失败/超时仍要提示', () => {
    expect(deriveServiceNotice({ running: false }, { phase: 'ready' }, 0, true)).toBeNull();
    expect(deriveServiceNotice({ running: false }, null, 0, true)).toBeNull();
    const failed = deriveServiceNotice({ running: false }, { phase: 'start-failed', detail: 'x' }, 0, true);
    expect(failed?.kind).toBe('start-failed');
  });
});

describe('ServiceNoticeBanner（界面提示条）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    desktopStub.retryServiceStart.mockClear();
    desktopStub.restartService.mockClear();
  });

  it('无提示时完全不渲染节点（不影响任何布局）', () => {
    desktopStub.serviceNotice = null;
    act(() => {
      root.render(<ServiceNoticeBanner />);
    });
    expect(container.querySelector('.service-notice')).toBeNull();
  });

  it('启动失败时显示通俗标题、原因和「重试启动」按钮', () => {
    desktopStub.serviceNotice = {
      kind: 'start-failed',
      title: '本机后台服务没启动成功',
      detail: '进程已退出（退出码 1）',
      retryable: true,
      severe: true,
    };
    act(() => {
      root.render(<ServiceNoticeBanner />);
    });
    const banner = container.querySelector('.service-notice');
    expect(banner?.getAttribute('role')).toBe('alert');
    expect(container.textContent).toContain('本机后台服务没启动成功');
    expect(container.textContent).toContain('进程已退出（退出码 1）');
    const retry = container.querySelector<HTMLButtonElement>('.service-notice-retry');
    expect(retry?.textContent).toContain('重试启动');
    act(() => {
      retry?.click();
    });
    expect(desktopStub.retryServiceStart).toHaveBeenCalledTimes(1);
    expect(desktopStub.restartService).not.toHaveBeenCalled();
  });

  it('连不上中继时按钮是「重启服务重连」，并可手动关闭提示', () => {
    desktopStub.serviceNotice = {
      kind: 'relay',
      title: '本机后台服务已启动，但暂时连不上中继服务器',
      retryable: true,
      severe: false,
    };
    act(() => {
      root.render(<ServiceNoticeBanner />);
    });
    const retry = container.querySelector<HTMLButtonElement>('.service-notice-retry');
    expect(retry?.textContent).toContain('重启服务重连');
    act(() => {
      retry?.click();
    });
    expect(desktopStub.restartService).toHaveBeenCalledTimes(1);
    expect(desktopStub.retryServiceStart).not.toHaveBeenCalled();

    act(() => {
      container.querySelector<HTMLButtonElement>('.service-notice-close')?.click();
    });
    expect(container.querySelector('.service-notice')).toBeNull();
  });

  it('信息性提示（正在启动）没有重试按钮，但可手动关闭', () => {
    desktopStub.serviceNotice = { kind: 'starting', title: '正在启动本机后台服务…', retryable: false, severe: false };
    act(() => {
      root.render(<ServiceNoticeBanner />);
    });
    expect(container.querySelector('.service-notice-retry')).toBeNull();
    expect(container.querySelector('.service-notice-close')).not.toBeNull();
    expect(container.textContent).toContain('正在启动本机后台服务…');
  });
});

/** CeServiceStatus 的形状自检：Rust 侧 payload 字段向前端类型的映射不被悄悄改坏 */
describe('CeServiceStatus payload 兼容', () => {
  it('接受 Rust 推送的完整 payload', () => {
    const payload: CeServiceStatus = {
      phase: 'start-failed',
      wsConnected: null,
      reason: 'exited',
      detail: '进程已退出（退出码 101）',
    };
    expect(payload.phase).toBe('start-failed');
  });
});
