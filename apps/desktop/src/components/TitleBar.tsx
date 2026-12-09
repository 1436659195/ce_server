import React from 'react';
import { localCeBridge } from '@/bridge/localCeBridge';

export const TitleBar: React.FC = () => (
  <header className="win-titlebar" data-tauri-drag-region>
    <div className="win-controls">
      <button
        className="win-ctrl-btn"
        type="button"
        aria-label="最小化"
        onClick={() => void localCeBridge.windowMinimize()}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3">
          <line x1="2" y1="6" x2="10" y2="6" />
        </svg>
      </button>
      <button
        className="win-ctrl-btn"
        type="button"
        aria-label="最大化"
        onClick={() => void localCeBridge.windowToggleMaximize()}
      >
        <svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3">
          <rect x="2" y="2" width="8" height="8" rx="1" />
        </svg>
      </button>
      <button
        className="win-ctrl-btn close"
        type="button"
        aria-label="最小化到托盘"
        onClick={() => void localCeBridge.windowHideToTray()}
      >
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
          <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
        </svg>
      </button>
    </div>
  </header>
);
