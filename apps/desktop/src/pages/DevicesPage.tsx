import React from 'react';
import { useDesktop } from '@/state/DesktopContext';
import { CloseIcon, LockIcon } from '@/components/Icons';

export const DevicesPage: React.FC = () => {
  const {
    daemon,
    serviceRunning,
    restartService,
    toggleServiceRunning,
    machines,
    bots,
    pairedDevices,
    disconnectDevice,
    selectMachine,
    setPage,
    openModal,
    lockApp,
    logoutAll,
  } = useDesktop();

  const onlineMachines = machines.filter((m) => m.kind !== 'local' || serviceRunning).length;

  return (
    <div className="page-host">
      <main className="scroll-canvas">
        <div className="devices-inner">
          <section className="me-hero">
            <div className="me-hero-top">
              <div className="me-hero-user">
                <div className="me-hero-avatar">我</div>
                <div>
                  <h2>Win-Studio · Windows 端</h2>
                  <small>
                    <LockIcon size={12} />
                    <span>
                      端到端加密 · {daemon?.running ? `已连本机 ce v${daemon.version ?? '2'}` : '本机直连'}
                    </span>
                  </small>
                </div>
              </div>
            </div>
            <div className="me-hero-metrics">
              <div>
                <strong>
                  {onlineMachines} / {machines.length}
                </strong>
                <span>在线电脑</span>
              </div>
              <div>
                <strong>{bots.length} 位</strong>
                <span>数字人</span>
              </div>
              <div>
                <strong>825.4k</strong>
                <span>本月 Token</span>
              </div>
            </div>
          </section>

          <section className="mori-card">
            <div className="mori-card-head">
              <h3>本机服务</h3>
              <span className={`tag ${serviceRunning ? 'pine' : 'neutral'}`}>
                {serviceRunning ? '运行中' : '已停止'}
              </span>
            </div>
            <div className="service-row">
              <div className="service-status-wrap">
                <span className={`status-dot ${serviceRunning ? 'pulsing' : 'off'}`} />
                <strong>ce 守护进程</strong>
                <code>
                  {daemon?.running ? `PID ${daemon.pid} · PTY Host v${daemon.ptyHost?.protocolVersion ?? 2}` : '127.0.0.1:32841 · PTY Host v2'}
                </code>
              </div>
              <div className="service-actions">
                {serviceRunning ? (
                  <>
                    <button className="btn-outline" type="button" onClick={() => void restartService()}>
                      <span>重启服务</span>
                      <span className="tag pine">终端不断</span>
                    </button>
                    <button className="btn-danger-soft" type="button" onClick={() => void toggleServiceRunning()}>
                      完全停止
                    </button>
                  </>
                ) : (
                  <button className="btn-obsidian" type="button" onClick={() => void toggleServiceRunning()}>
                    启动服务
                  </button>
                )}
              </div>
            </div>
          </section>

          <section className="mori-card">
            <div className="mori-card-head">
              <h3>我的电脑</h3>
              <button className="btn-obsidian" type="button" onClick={() => openModal('machine')}>
                + 添加其他电脑
              </button>
            </div>
            {machines.map((m) => {
              const off = m.kind === 'local' && !serviceRunning;
              return (
                <div key={m.id} className="device-item">
                  <div className="device-item-left">
                    <span className={`status-dot ${off ? 'off' : 'pulsing'}`} />
                    <div>
                      <strong>{m.name}</strong>
                      <small>
                        {m.kind === 'local' ? '本机直连' : m.spec || '远程电脑'} · {m.conn}
                      </small>
                    </div>
                  </div>
                  <div className="service-actions">
                    <span className={`tag ${m.kind === 'local' ? 'pine' : 'neutral'}`}>
                      {m.kind === 'local' ? '本机直连' : '远程'}
                    </span>
                    <button
                      className="btn-outline"
                      type="button"
                      onClick={() => {
                        selectMachine(m.id);
                        setPage('workbench');
                      }}
                    >
                      工作台
                    </button>
                  </div>
                </div>
              );
            })}
          </section>

          <section className="mori-card">
            <div className="mori-card-head">
              <h3>同工作区设备</h3>
              <span className="tag neutral">{pairedDevices.length} 台</span>
            </div>
            {pairedDevices.map((d) => (
              <div key={d.id} className="device-item">
                <div className="device-item-left">
                  <span className="status-dot" />
                  <div>
                    <strong>{d.name}</strong>
                    <small>{d.detail}</small>
                  </div>
                </div>
                <div className="service-actions">
                  <span className={`tag ${d.roleCls}`}>{d.role}</span>
                  {d.removable && (
                    <button
                      className="circle-icon-btn"
                      type="button"
                      title="断开"
                      aria-label={`断开 ${d.name}`}
                      onClick={() => void disconnectDevice(d.id)}
                    >
                      <CloseIcon size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </section>

          <div className="security-actions">
            <button className="btn-outline" type="button" onClick={lockApp}>
              锁定客户端
            </button>
            <button className="btn-danger-soft" type="button" onClick={logoutAll}>
              退出登录
            </button>
          </div>
        </div>
      </main>
    </div>
  );
};
