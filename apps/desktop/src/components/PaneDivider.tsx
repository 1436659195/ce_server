import React, { useEffect, useRef } from 'react';

/**
 * Desktop adaptation of ce-platform-app-v3's PaneDivider (tablet mode).
 * Resizes the page list pane (`.page-host .sidebar`) via the CSS variable
 * `--pane-preferred-width` on the `.desktop-body` host, keeps the width in
 * localStorage, collapses when dragged past the minimum width, and restores
 * from the edge handle. Views stay mounted while collapsed (width 0,
 * visibility hidden, inert) so sessions and drafts survive.
 *
 * Differences from the App version: no fold mode / Capacitor display
 * features (Windows is always the tablet-like rail layout), pointer hit
 * area is a 12px full-height strip tuned for the mouse, and collapse state
 * survives page switches because the host element persists.
 */

interface Props {
  /** Persistent container that owns the layout CSS variables. */
  shell: React.RefObject<HTMLDivElement | null>;
  /** False on pages without a list pane (e.g. 电脑与服务). */
  active: boolean;
}

const COLLAPSE_OVERSHOOT = 72;
const RESTORE_PULL = 40;
const SPLIT_MIN_VIEWPORT = 600; // CSS px client width that enables the split pane
const CONTENT_MIN = 320; // reserved for the workspace on the right
const WIDTH_KEY = 'mori.pane-width.desktop.v1';
const HINT_KEY = 'mori.pane-collapse-hint.desktop.v1';

export function PaneDivider({ shell, active }: Props) {
  const separator = useRef<HTMLDivElement>(null);
  const restore = useRef<HTMLButtonElement>(null);
  const hint = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = shell.current;
    const grip = separator.current;
    const edge = restore.current;
    const tip = hint.current;
    if (!host || !grip || !edge || !tip) return;
    if (!active) {
      // Pages without a list pane (e.g. 电脑与服务) must not show the divider;
      // host-level width/collapse state stays untouched for the next page.
      host.removeAttribute('data-pane-split');
      host.removeAttribute('data-pane-resizing');
      host.removeAttribute('data-pane-collapse-ready');
      host.removeAttribute('data-pane-settling');
      host.style.removeProperty('--pane-drag-width');
      return;
    }

    let preferred: number | undefined;
    try {
      const raw = localStorage.getItem(WIDTH_KEY);
      if (raw !== null && Number.isFinite(Number(raw))) preferred = Number(raw);
    } catch {
      /* private storage */
    }
    // Host-level attributes survive page switches, so keep a collapsed pane
    // collapsed when the divider re-initializes for the next page.
    let collapsed = host.hasAttribute('data-pane-collapsed');
    let pointer: number | null = null;
    let target: HTMLElement = grip;
    let startX = 0;
    let startY = 0;
    let startWidth = 0;
    let width = 0;
    let dx = 0;
    let dy = 0;
    let frame = 0;
    let ready = false;
    let blockClick = false;
    let moved = false;
    let hintPending = false;
    let hintFrame = 0;
    let hintTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const wide = () => host.clientWidth >= SPLIT_MIN_VIEWPORT;
    const railWidth = () => host.querySelector('.nav-rail')?.getBoundingClientRect().width ?? 0;
    const bounds = () => ({
      min: 216,
      max: Math.max(216, host.clientWidth - railWidth() - CONTENT_MIN),
    });
    const listPane = () => host.querySelector<HTMLElement>('.page-host .sidebar');
    const measure = () => listPane()?.getBoundingClientRect().width || bounds().min;
    const hideHint = () => {
      tip.hidden = true;
      clearTimeout(hintTimer);
      cancelAnimationFrame(hintFrame);
      hintPending = false;
    };
    const settle = () => {
      host.setAttribute('data-pane-settling', 'true');
      clearTimeout(settleTimer);
      settleTimer = setTimeout(() => host.removeAttribute('data-pane-settling'), 200);
    };
    const apply = (value: number) => {
      width = Math.round(Math.max(bounds().min, Math.min(bounds().max, Number.isFinite(value) ? value : 216)));
      host.style.setProperty('--pane-preferred-width', `${width}px`);
      grip.setAttribute('aria-valuenow', String(width));
      grip.setAttribute('aria-valuetext', `列表栏 ${width} 像素，向左拖动可收起`);
    };
    const save = (value: number) => {
      preferred = value;
      try {
        localStorage.setItem(WIDTH_KEY, String(value));
      } catch {
        /* private storage */
      }
    };
    const renderCollapsed = () => {
      const hidden = collapsed && wide();
      if (hidden) host.setAttribute('data-pane-collapsed', 'true');
      else host.removeAttribute('data-pane-collapsed');
      grip.tabIndex = hidden || !wide() ? -1 : 0;
      edge.hidden = !hidden;
      // Keep all views alive, including terminal sessions and chat drafts.
      host.querySelectorAll<HTMLElement>('.page-host .sidebar').forEach((node) => node.toggleAttribute('inert', hidden));
    };
    const expand = () => {
      if (!wide() || !collapsed) return;
      collapsed = false;
      settle();
      renderCollapsed();
      apply(preferred ?? startWidth);
      if (document.activeElement === edge) grip.focus({ preventScroll: true });
    };
    const clear = (commit = false) => {
      if (pointer === null) return;
      const id = pointer;
      pointer = null;
      cancelAnimationFrame(frame);
      if (target === edge) {
        if (commit && dx >= RESTORE_PULL && Math.abs(dx) > Math.abs(dy) * 1.5) expand();
        if (!commit || moved) blockClick = true;
      } else if (commit && moved) {
        settle();
        if (ready) {
          const focus = document.activeElement;
          const moveFocus = focus === grip || !!focus?.closest('.page-host .sidebar');
          save(startWidth);
          collapsed = true;
          hideHint();
          renderCollapsed();
          if (moveFocus) edge.focus({ preventScroll: true });
        } else {
          apply(width);
          save(width);
        }
      } else apply(startWidth);
      ready = false;
      host.removeAttribute('data-pane-resizing');
      host.removeAttribute('data-pane-collapse-ready');
      host.style.removeProperty('--pane-drag-width');
      if (typeof target.hasPointerCapture === 'function' && target.hasPointerCapture(id)) {
        target.releasePointerCapture(id);
      }
    };
    const refresh = () => {
      clear();
      host.style.removeProperty('--pane-preferred-width');
      // Explicit value (not toggleAttribute): the CSS hooks match [data-pane-split="true"].
      if (wide()) host.setAttribute('data-pane-split', 'true');
      else host.removeAttribute('data-pane-split');
      if (wide() && preferred !== undefined) apply(preferred);
      renderCollapsed();
      const b = bounds();
      grip.setAttribute('aria-valuemin', String(b.min));
      grip.setAttribute('aria-valuemax', String(b.max));
      grip.setAttribute('aria-valuenow', String(Math.round(measure())));
      if (wide() && !collapsed) {
        let seen = false;
        try {
          seen = localStorage.getItem(HINT_KEY) === 'seen';
        } catch {
          /* private storage */
        }
        if (!seen && tip.hidden && !hintPending) {
          hintPending = true;
          // Commit only when a frame can actually show the hint.
          hintFrame = requestAnimationFrame(() => {
            hintPending = false;
            tip.hidden = false;
            try {
              localStorage.setItem(HINT_KEY, 'seen');
            } catch {
              /* private storage */
            }
            hintTimer = setTimeout(hideHint, 5000);
          });
        }
      } else hideHint();
    };
    const down = (event: PointerEvent) => {
      if (!wide() || pointer !== null || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      hideHint();
      clearTimeout(settleTimer);
      host.removeAttribute('data-pane-settling');
      target = event.currentTarget as HTMLElement;
      startWidth = width = collapsed ? preferred ?? bounds().min : measure();
      startX = event.clientX;
      startY = event.clientY;
      dx = dy = 0;
      ready = moved = blockClick = false;
      pointer = event.pointerId;
      if (typeof target.setPointerCapture === 'function') target.setPointerCapture(pointer);
      if (target === grip) host.setAttribute('data-pane-resizing', 'true');
    };
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointer) return;
      dx = event.clientX - startX;
      dy = event.clientY - startY;
      moved ||= Math.hypot(dx, dy) > 8;
      if (target === edge || !moved) return;
      host.setAttribute('data-pane-resizing', 'true');
      const raw = startWidth + dx;
      const b = bounds();
      width = Math.round(Math.max(b.min, Math.min(b.max, raw)));
      ready = raw < b.min - COLLAPSE_OVERSHOOT && dx < -COLLAPSE_OVERSHOOT && Math.abs(dx) > Math.abs(dy) * 1.5;
      host.toggleAttribute('data-pane-collapse-ready', ready);
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        apply(width);
        // Resist the final stretch: list text does not collapse abruptly while resizing.
        if (raw < b.min) host.style.setProperty('--pane-drag-width', `${b.min - Math.min(48, (b.min - raw) * 0.3)}px`);
        else host.style.removeProperty('--pane-drag-width');
        if (ready) grip.setAttribute('aria-valuetext', '松开收起列表栏');
      });
    };
    const up = (event: PointerEvent) => {
      if (event.pointerId === pointer) {
        move(event);
        clear(true);
      }
    };
    const cancel = () => clear();
    const click = (event: MouseEvent) => {
      if (!blockClick || event.detail === 0) expand();
    };
    const keydown = (event: KeyboardEvent) => {
      if (!wide()) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        clear();
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        clear();
        startWidth = measure();
        save(startWidth);
        collapsed = true;
        hideHint();
        settle();
        renderCollapsed();
        edge.focus({ preventScroll: true });
        return;
      }
      const b = bounds();
      const current = measure();
      const step = event.shiftKey ? 40 : 16;
      const value =
        event.key === 'Home'
          ? b.min
          : event.key === 'End'
            ? b.max
            : event.key === 'ArrowLeft'
              ? current - step
              : event.key === 'ArrowRight'
                ? current + step
                : undefined;
      if (value === undefined) return;
      event.preventDefault();
      clear();
      apply(value);
      save(width);
    };
    refresh();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(refresh) : undefined;
    observer?.observe(host);
    for (const node of [grip, edge] as HTMLElement[]) {
      node.addEventListener('pointerdown', down);
      node.addEventListener('pointermove', move);
      node.addEventListener('pointerup', up);
      node.addEventListener('pointercancel', cancel);
      node.addEventListener('lostpointercapture', cancel);
    }
    grip.addEventListener('keydown', keydown);
    edge.addEventListener('click', click);
    window.addEventListener('resize', refresh);
    window.addEventListener('blur', cancel);
    document.addEventListener('visibilitychange', cancel);
    return () => {
      clear();
      cancelAnimationFrame(frame);
      clearTimeout(hintTimer);
      clearTimeout(settleTimer);
      observer?.disconnect();
      hideHint();
      // Width (--pane-preferred-width) and collapse (data-pane-collapsed) live
      // on the persistent host on purpose: they survive page switches. Only
      // transient drag state is stripped here.
      for (const name of ['data-pane-resizing', 'data-pane-collapse-ready', 'data-pane-settling']) host.removeAttribute(name);
      host.style.removeProperty('--pane-drag-width');
      for (const node of [grip, edge] as HTMLElement[]) {
        node.removeEventListener('pointerdown', down);
        node.removeEventListener('pointermove', move);
        node.removeEventListener('pointerup', up);
        node.removeEventListener('pointercancel', cancel);
        node.removeEventListener('lostpointercapture', cancel);
      }
      grip.removeEventListener('keydown', keydown);
      edge.removeEventListener('click', click);
      window.removeEventListener('resize', refresh);
      window.removeEventListener('blur', cancel);
      document.removeEventListener('visibilitychange', cancel);
    };
  }, [shell, active]);

  return (
    <>
      <div
        ref={separator}
        className="pane-divider"
        role="separator"
        aria-label="调整列表栏宽度，向左拖动可收起，按回车收起"
        aria-orientation="vertical"
        aria-controls="pane-list"
        tabIndex={0}
      />
      <button
        ref={restore}
        className="pane-restore"
        type="button"
        hidden
        aria-label="展开列表栏，可点击或向右拖动"
        aria-controls="pane-list"
      >
        <span aria-hidden="true" />
      </button>
      <div ref={hint} className="pane-hint" role="status" hidden>
        向左拖动可收起
      </div>
      <div className="pane-collapse-cue" aria-hidden="true">
        松开收起
      </div>
      <div className="pane-frost pane-frost-left" aria-hidden="true" />
      <div className="pane-frost pane-frost-right" aria-hidden="true" />
    </>
  );
}
