import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('qrcode', () => ({
  default: {
    toString: vi.fn(async () => '<svg data-testid="qr-svg"></svg>'),
  },
}));

/**
 * App 级集成：真实 DesktopContext + 真实 deriveServiceNotice。
 * 验证「服务健康（running + wsConnected）」这一正常路径整棵树不出现服务提示条——不误报。
 */
describe('App 集成（后台服务正常路径）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    const validPubKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)));
    vi.stubGlobal(
      'WebSocket',
      class MockWebSocket {
        static OPEN = 1;
        readyState = 0;
        binaryType = 'arraybuffer';
        close() {}
        send() {}
      },
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        json: async () => ({
          running: true,
          pid: 12345,
          wsConnected: true,
          pin: '246810',
          connectionCode: JSON.stringify({
            r: 'ws://127.0.0.1:8606',
            s: 'sid1',
            k: validPubKey,
            t: 'tok',
            name: 'MyWinPC',
          }),
          phones: [],
          paired: [],
        }),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('服务运行且中继已连：界面不出现服务提示条', async () => {
    await act(async () => {
      root.render(<App />);
    });
    expect(container.querySelector('.service-notice')).toBeNull();
    expect(container.textContent).not.toContain('本机后台服务');
  });

  it('服务未运行（dev 代理失败）：出现「服务未运行」提示条与重试入口', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    await act(async () => {
      root.render(<App />);
    });
    const banner = container.querySelector('.service-notice');
    expect(banner?.getAttribute('data-kind')).toBe('down');
    expect(container.textContent).toContain('本机后台服务未运行');
    expect(container.querySelector('.service-notice-retry')?.textContent).toContain('重试启动');
  });
});
