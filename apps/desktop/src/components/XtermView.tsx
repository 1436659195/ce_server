import React, { useEffect, useRef } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { terminalStreams } from '@/bridge/relay/terminalStreams';

interface XtermViewProps {
  machineId: string;
  remoteSid: string;
  finger?: string;
  onData: (data: string) => void;
  onResize: (rows: number, cols: number, finger?: string) => void;
}

export const XtermView: React.FC<XtermViewProps> = ({
  machineId,
  remoteSid,
  finger,
  onData,
  onResize,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const onDataRef = useRef(onData);
  const onResizeRef = useRef(onResize);
  onDataRef.current = onData;
  onResizeRef.current = onResize;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.45,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace',
      theme: {
        background: '#161A18',
        foreground: '#E3EAE6',
        cursor: '#4ADE9E',
        selectionBackground: 'rgba(74, 222, 158, 0.28)',
        black: '#161A18',
        red: '#F87171',
        green: '#4ADE9E',
        yellow: '#F5B951',
        blue: '#73B3FF',
        magenta: '#C084FC',
        cyan: '#5EEAD4',
        white: '#E3EAE6',
        brightBlack: '#64726B',
        brightGreen: '#6EE7B7',
        brightWhite: '#FFFFFF',
      },
      scrollback: 5000,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);

    const doFit = () => {
      try {
        fit.fit();
        if (term.rows > 0 && term.cols > 0) {
          onResizeRef.current(term.rows, term.cols, finger);
        }
      } catch {
        // ignore layout race
      }
    };

    const raf = requestAnimationFrame(() => {
      doFit();
      term.focus();
    });
    const settleTimer = window.setTimeout(doFit, 220);
    const dataDisp = term.onData((data) => onDataRef.current(data));
    const unsub = terminalStreams.subscribe(
      machineId,
      remoteSid,
      (chunk) => term.write(chunk),
      () => term.reset(),
    );

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => doFit()) : null;
    ro?.observe(el);

    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(settleTimer);
      ro?.disconnect();
      unsub();
      dataDisp.dispose();
      term.dispose();
    };
  }, [finger, machineId, remoteSid]);

  return <div ref={hostRef} className="xterm-host" />;
};
