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
 * PaneDivider desktop tests. happy-dom has no layout engine, so the shell's
 * clientWidth and the list pane's measured width are stubbed to a 1200px-wide
 * window (split mode on, max list = 1200 - 64 - 320 = 816, min 216).
 */
const WINDOW_W = 1200;
const RAIL_W = 64;
const LIST_START_W = 326;

describe('PaneDivider (desktop tablet-mode list pane)', () => {
  let container: HTMLDivElement;
  let root: Root;

  const stubLayout = () => {
    const body = container.querySelector<HTMLElement>('.desktop-body');
    if (!body) throw new Error('desktop-body missing');
    Object.defineProperty(body, 'clientWidth', { value: WINDOW_W, configurable: true });
    const rail = body.querySelector<HTMLElement>('.nav-rail');
    if (rail) vi.spyOn(rail, 'getBoundingClientRect').mockReturnValue({ width: RAIL_W } as DOMRect);
    const sidebar = body.querySelector<HTMLElement>('.page-host .sidebar');
    // happy-dom has no layout: model "list width follows the applied CSS var"
    // the way a real browser resolves --pane-list-width before measuring.
    if (sidebar)
      vi.spyOn(sidebar, 'getBoundingClientRect').mockImplementation(
        () => ({ width: parseFloat(body.style.getPropertyValue('--pane-preferred-width')) || LIST_START_W }) as DOMRect,
      );
    return body;
  };

  const key = (el: Element, key: string, shift = false) =>
    act(() => {
      el.dispatchEvent(
        new KeyboardEvent('keydown', { key, shiftKey: shift, bubbles: true, cancelable: true }),
      );
    });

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
          connectionCode: JSON.stringify({ r: 'ws://127.0.0.1:8606', s: 'sid1', k: validPubKey, t: 'tok', name: 'MyWinPC' }),
          phones: [],
          paired: [],
        }),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    localStorage.setItem('mori_desktop_unlocked_session', JSON.stringify({ at: Date.now() }));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderApp = async () => {
    await act(async () => {
      root.render(<App />);
    });
    const body = stubLayout();
    // happy-dom has no layout engine: the mount effect saw clientWidth 0.
    // Re-fire the size hook after stubbing so the divider enables split mode.
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    return body;
  };

  it('enables split mode with separator semantics on a 1200px window', async () => {
    const body = await renderApp();
    expect(body.hasAttribute('data-pane-split')).toBe(true);
    const grip = container.querySelector<HTMLElement>('.pane-divider');
    expect(grip?.getAttribute('role')).toBe('separator');
    expect(grip?.getAttribute('aria-controls')).toBe('pane-list');
    expect(grip?.getAttribute('aria-valuemin')).toBe('216');
    expect(grip?.getAttribute('aria-valuemax')).toBe(String(WINDOW_W - RAIL_W - 320));
    expect(grip?.getAttribute('tabindex')).toBe('0');
  });

  it('keyboard-resizes the list, clamps to bounds and remembers the width', async () => {
    const body = await renderApp();
    const grip = container.querySelector<HTMLElement>('.pane-divider')!;
    grip.focus();

    key(grip, 'ArrowLeft');
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe(String(LIST_START_W - 16) + 'px');

    key(grip, 'ArrowRight', true); // shift = coarse step 40
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe(String(LIST_START_W - 16 + 40) + 'px');

    key(grip, 'End');
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe(String(WINDOW_W - RAIL_W - 320) + 'px');

    key(grip, 'Home');
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe('216px');
    expect(localStorage.getItem('mori.pane-width.desktop.v1')).toBe('216');
  });

  it('collapses via Enter keeping the pane mounted and inert, restores from the edge handle', async () => {
    const body = await renderApp();
    const grip = container.querySelector<HTMLElement>('.pane-divider')!;
    const sidebar = container.querySelector<HTMLElement>('.page-host .sidebar')!;
    grip.focus();

    key(grip, 'Enter');
    expect(body.getAttribute('data-pane-collapsed')).toBe('true');
    expect(sidebar.hasAttribute('inert')).toBe(true);
    expect(document.querySelector<HTMLElement>('.page-host .sidebar')).toBeTruthy(); // still mounted
    const restore = container.querySelector<HTMLElement>('.pane-restore');
    expect(restore?.hidden).toBe(false);
    expect(grip.tabIndex).toBe(-1); // grip leaves the tab order while collapsed

    act(() => restore!.click());
    expect(body.hasAttribute('data-pane-collapsed')).toBe(false);
    expect(sidebar.hasAttribute('inert')).toBe(false);
    expect(restore?.hidden).toBe(true);
    expect(document.activeElement).toBe(grip); // focus handed back to the divider
  });

  it('keeps the width across page switches and re-reads storage on re-init', async () => {
    await renderApp();
    const body = container.querySelector<HTMLElement>('.desktop-body')!;
    const grip = container.querySelector<HTMLElement>('.pane-divider')!;
    key(grip, 'End'); // width = 816, saved to localStorage

    // Same divider instance persists across page switches: width survives.
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="联系人"]')!.click());
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(body.hasAttribute('data-pane-split')).toBe(true);
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe('816px');
    expect(container.querySelector('.page-host .sidebar')?.hasAttribute('inert')).toBe(false);

    // Round-trip through 电脑与服务 flips `active`, so the effect re-initializes
    // and re-reads the stored width (simulating a persisted preference).
    localStorage.setItem('mori.pane-width.desktop.v1', '500');
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="电脑与服务"]')!.click());
    expect(body.hasAttribute('data-pane-split')).toBe(false);
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="消息"]')!.click());
    act(() => stubLayout());
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    expect(body.hasAttribute('data-pane-split')).toBe(true);
    expect(body.style.getPropertyValue('--pane-preferred-width')).toBe('500px');
  });

  it('does not enable split mode on the devices page (no list pane)', async () => {
    await renderApp();
    const devicesBtn = container.querySelector<HTMLButtonElement>('[aria-label="电脑与服务"]')!;
    act(() => devicesBtn.click());
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    const body = container.querySelector<HTMLElement>('.desktop-body')!;
    expect(body.hasAttribute('data-pane-split')).toBe(false);
    expect(container.querySelector('.desktop-body .pane-divider')).toBeTruthy(); // mounted but display:none via CSS
  });
});
