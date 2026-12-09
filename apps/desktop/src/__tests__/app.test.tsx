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

describe('Mori Desktop UI (100% Real Data)', () => {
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

  it('starts locked on first open with real QR scan overlay and no fake unlock button', async () => {
    await act(async () => {
      root.render(<App />);
    });

    const overlay = container.querySelector('.unlock-overlay');
    expect(overlay).toBeTruthy();
    expect(container.textContent).not.toContain('模拟扫码解锁');
    expect(container.textContent).toContain('等待手机扫码');
  });

  it('renders clean empty Messages home without fake data, no top-left brand, and uses 联系人', async () => {
    localStorage.setItem('mori_desktop_unlocked_session', JSON.stringify({ at: Date.now() }));
    await act(async () => {
      root.render(<App />);
    });

    const titlebar = container.querySelector('.win-titlebar');
    expect(titlebar).toBeTruthy();
    expect(titlebar?.querySelector('.win-brand')).toBeNull();
    expect(container.querySelector('[aria-label="联系人"]')).toBeTruthy();
    expect(container.textContent).toContain('消息');
    expect(container.textContent).toContain('暂无对话');
    expect(container.textContent).not.toContain('项目发布群');
    expect(container.textContent).not.toContain('小微');
    expect(container.textContent).not.toContain('团队');
  });

  it('renders VS Code workbench layout with left file tree, bottom 2-row host card drop-up, and no fake terminals', async () => {
    localStorage.setItem('mori_desktop_unlocked_session', JSON.stringify({ at: Date.now() }));
    await act(async () => {
      root.render(<App />);
    });

    const wbBtn = container.querySelector<HTMLButtonElement>('[aria-label="工作台"]');
    expect(wbBtn).toBeTruthy();
    act(() => wbBtn!.click());

    expect(container.querySelector('.wb-file-tree')).toBeTruthy();
    const metricsRow = container.querySelector('.wb-host-metrics-row');
    expect(metricsRow?.textContent).toContain('CPU');
    expect(metricsRow?.textContent).toContain('内存');
    expect(metricsRow?.textContent).toContain('磁盘');

    const pickerRow = container.querySelector<HTMLButtonElement>('.wb-host-picker-row');
    expect(pickerRow).toBeTruthy();
    act(() => pickerRow!.click());
    expect(container.querySelector('.wb-machine-dropup')).toBeTruthy();

    // No fake terminal buttons or forbidden actions
    expect(container.textContent).not.toContain('移除');
    expect(container.textContent).not.toContain('接管');
    expect(container.textContent).not.toContain('开发终端');
  });

  it('keeps default inputs empty on New Terminal and New Digital Person modals', async () => {
    localStorage.setItem('mori_desktop_unlocked_session', JSON.stringify({ at: Date.now() }));
    await act(async () => {
      root.render(<App />);
    });

    const wbBtn = container.querySelector<HTMLButtonElement>('[aria-label="工作台"]');
    act(() => wbBtn!.click());
    const addTermBtn = container.querySelector<HTMLButtonElement>('[aria-label="新建终端"]');
    act(() => addTermBtn!.click());
    const termNameInput = container.querySelector<HTMLInputElement>('#newTermName');
    expect(termNameInput?.value).toBe('');

    const closeBtn = container.querySelector<HTMLButtonElement>('.modal-head [aria-label="关闭"]');
    act(() => closeBtn!.click());
    const contactsBtn = container.querySelector<HTMLButtonElement>('[aria-label="联系人"]');
    act(() => contactsBtn!.click());
    const addBotBtn = container.querySelector<HTMLButtonElement>('[aria-label="新建数字人"]');
    act(() => addBotBtn!.click());
    expect(container.querySelector<HTMLInputElement>('#newBotName')?.value).toBe('');
    expect(container.querySelector<HTMLInputElement>('#newBotRole')?.value).toBe('');
  });
});
