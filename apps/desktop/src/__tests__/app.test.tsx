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

describe('Mori Desktop UI', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        json: async () => ({ running: false }),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it('renders clean Messages home without top-left titlebar logo/wordmark and uses 联系人', () => {
    act(() => root.render(<App />));

    const titlebar = container.querySelector('.win-titlebar');
    expect(titlebar).toBeTruthy();
    expect(titlebar?.querySelector('.win-brand')).toBeNull();
    expect(container.querySelector('[aria-label="联系人"]')).toBeTruthy();
    expect(container.textContent).toContain('消息');
    expect(container.textContent).toContain('项目发布群');
    expect(container.textContent).not.toContain('团队');
  });

  it('renders VS Code workbench layout with left file tree, bottom 2-row host card drop-up, and unified top tabs', () => {
    act(() => root.render(<App />));

    const wbBtn = container.querySelector<HTMLButtonElement>('[aria-label="工作台"]');
    expect(wbBtn).toBeTruthy();
    act(() => wbBtn!.click());

    // Left file tree + bottom 2-row compact card
    expect(container.querySelector('.wb-file-tree')).toBeTruthy();
    const metricsRow = container.querySelector('.wb-host-metrics-row');
    expect(metricsRow?.textContent).toContain('CPU');
    expect(metricsRow?.textContent).toContain('内存');
    expect(metricsRow?.textContent).toContain('磁盘');

    // Click bottom machine row to expand drop-up selector
    const pickerRow = container.querySelector<HTMLButtonElement>('.wb-host-picker-row');
    expect(pickerRow?.textContent).toContain('Win-Studio');
    act(() => pickerRow!.click());
    expect(container.querySelector('.wb-machine-dropup')).toBeTruthy();

    // Right top unified VS Code tabs (numbered terminals + open file)
    const termTabs = container.querySelectorAll('.vsc-tab.is-term');
    expect(termTabs.length).toBe(3);
    expect(container.querySelectorAll('.vsc-tab.is-file').length).toBeGreaterThanOrEqual(1);

    // Strictly no 移除 or 接管 buttons on workbench
    expect(container.textContent).not.toContain('移除');
    expect(container.textContent).not.toContain('接管');
  });

  it('keeps default inputs empty on New Terminal and New Digital Person modals', () => {
    act(() => root.render(<App />));

    // Switch to workbench and open New Terminal modal
    const wbBtn = container.querySelector<HTMLButtonElement>('[aria-label="工作台"]');
    act(() => wbBtn!.click());
    const addTermBtn = container.querySelector<HTMLButtonElement>('[aria-label="新建终端"]');
    act(() => addTermBtn!.click());
    const termNameInput = container.querySelector<HTMLInputElement>('#newTermName');
    expect(termNameInput?.value).toBe('');

    // Switch to Contacts and open New Digital Person modal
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
