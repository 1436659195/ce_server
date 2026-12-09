import React, { useState } from 'react';
import { MORI_ICON_SRC } from '@/data/avatars';
import { machineTunnelHub } from '@/bridge/machineSync';
import { useDesktop } from '@/state/DesktopContext';
import { LockIcon, MoriWordmark, RefreshIcon } from '@/components/Icons';
import { QrCodeBox } from '@/components/QrCodeBox';

export const UnlockOverlay: React.FC = () => {
  const { daemon, pin, refreshPin, unlockWithPin, unlockFromPairedPhone } = useDesktop();
  const [showPinEntry, setShowPinEntry] = useState(false);
  const [pinInput, setPinInput] = useState('');

  const myDeskId = machineTunnelHub.getDeviceId();
  const connectedPhones = (daemon?.phones ?? []).filter((p) => p.id !== myDeskId);
  const hasQr = Boolean(daemon?.running && daemon.connectionCode && daemon.connectionCode.trim().length > 0);

  const handlePinSubmit = () => {
    if (!pinInput.trim()) return;
    if (unlockWithPin(pinInput)) {
      setPinInput('');
    }
  };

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

        {hasQr ? (
          <QrCodeBox value={daemon!.connectionCode!} size={196} />
        ) : (
          <div
            className="qr-box"
            style={{
              width: 224,
              height: 224,
              display: 'grid',
              placeItems: 'center',
              color: 'var(--ink-3)',
              fontSize: 13,
            }}
          >
            正在启动本机服务...
          </div>
        )}

        <div className="pin-pill">
          <span>{pin || '--- ---'}</span>
          <button
            className="circle-icon-btn"
            type="button"
            title="刷新配对码"
            aria-label="刷新配对码"
            disabled={!daemon?.running}
            onClick={() => void refreshPin()}
          >
            <RefreshIcon />
          </button>
        </div>

        <div className="unlock-foot">
          <div className="unlock-pills">
            <span className="status-pill-pine">
              <span className={`status-dot ${daemon?.running ? 'pulsing' : 'off'}`} />
              <span>{daemon?.running ? '等待手机扫码' : '启动中'}</span>
            </span>
            <span className="lock-chip" style={{ cursor: 'default' }}>
              <LockIcon size={11} />
              <span>已加密</span>
            </span>
          </div>

          {connectedPhones.length > 0 ? (
            <button
              className="btn-obsidian"
              type="button"
              style={{ width: '100%' }}
              onClick={unlockFromPairedPhone}
            >
              进入工作区 · {connectedPhones[0].name || '已配对手机'}
            </button>
          ) : showPinEntry ? (
            <div style={{ display: 'flex', gap: 8, width: '100%' }}>
              <input
                className="field-input"
                type="text"
                inputMode="numeric"
                maxLength={7}
                value={pinInput}
                onChange={(e) => setPinInput(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handlePinSubmit()}
                placeholder="输入 6 位 PIN"
                autoComplete="off"
                autoFocus
                style={{ flex: 1, textAlign: 'center', letterSpacing: '0.16em', fontFamily: 'var(--mono)' }}
              />
              <button className="btn-obsidian" type="button" onClick={handlePinSubmit}>
                进入
              </button>
            </div>
          ) : (
            <button
              className="btn-outline"
              type="button"
              style={{ width: '100%' }}
              disabled={!pin}
              onClick={() => setShowPinEntry(true)}
            >
              使用 6 位 PIN 进入
            </button>
          )}
        </div>
      </div>
    </section>
  );
};
