import React from 'react';
import { MORI_ICON_SRC } from '@/data/avatars';
import { useDesktop } from '@/state/DesktopContext';
import { LockIcon, MoriWordmark, RefreshIcon } from '@/components/Icons';
import { QrCodeBox } from '@/components/QrCodeBox';

export const UnlockOverlay: React.FC = () => {
  const { daemon, pin, refreshPin, unlockApp } = useDesktop();

  const qrValue =
    daemon?.connectionCode && daemon.connectionCode.trim().length > 0
      ? daemon.connectionCode
      : JSON.stringify({ app: 'mori-desktop', pin: pin.replace(/\s+/g, ''), local: true });

  return (
    <section className="unlock-overlay" aria-label="解锁">
      <div className="unlock-card">
        <div className="unlock-brand">
          <div className="unlock-logo-row">
            <img src={MORI_ICON_SRC} alt="Mori" className="unlock-logo" />
            <MoriWordmark />
          </div>
          <div className="unlock-avatars">
            <img src="/avatars/felt-01.webp" alt="" />
            <img src="/avatars/felt-07.webp" alt="" />
            <img src="/avatars/felt-03.webp" alt="" />
            <img src="/avatars/felt-06.webp" alt="" />
          </div>
        </div>

        <QrCodeBox value={qrValue} size={196} />

        <div className="pin-pill">
          <span>{pin}</span>
          <button
            className="circle-icon-btn"
            type="button"
            title="刷新配对码"
            aria-label="刷新配对码"
            onClick={() => void refreshPin()}
          >
            <RefreshIcon />
          </button>
        </div>

        <div className="unlock-foot">
          <div className="unlock-pills">
            <span className="status-pill-pine">
              <span className="status-dot pulsing" />
              <span>{daemon?.running ? '本机就绪' : '本地待命'}</span>
            </span>
            <span className="lock-chip" style={{ cursor: 'default' }}>
              <LockIcon size={11} />
              <span>已加密</span>
            </span>
          </div>
          <button
            className="btn-obsidian"
            type="button"
            style={{ width: '100%' }}
            onClick={() => unlockApp('已解锁本机工作区')}
          >
            模拟扫码解锁
          </button>
        </div>
      </div>
    </section>
  );
};
