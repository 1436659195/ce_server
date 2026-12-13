import React, { useEffect, useMemo, useState } from 'react';
import { getAllFilesOfMachine, useDesktop } from '@/state/DesktopContext';
import {
  CheckIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CloseIcon,
  DocIcon,
  FolderIcon,
  PlusIcon,
  TerminalPromptIcon,
} from '@/components/Icons';
import { XtermView } from '@/components/XtermView';

export const WorkbenchPage: React.FC = () => {
  const {
    machines,
    activeMachine,
    selectMachine,
    serviceRunning,
    openFilesByMachine,
    activeTabByMachine,
    toggleFolder,
    openFileTab,
    closeFileTab,
    selectTerminalTab,
    clearTerminal,
    sendLiveTerminalData,
    resizeLiveTerminal,
    openModal,
    setPage,
  } = useDesktop();

  const [dropupOpen, setDropupOpen] = useState(false);

  const isLocalStopped = activeMachine.kind === 'local' && !serviceRunning;
  const allFiles = useMemo(() => getAllFilesOfMachine(activeMachine), [activeMachine]);
  const openFiles = openFilesByMachine[activeMachine.id] ?? (allFiles[0] ? [allFiles[0].path] : []);
  const activeTab =
    activeTabByMachine[activeMachine.id] ??
    (activeMachine.terminals[0]
      ? { kind: 'term' as const, id: activeMachine.terminals[0].id }
      : allFiles[0]
        ? { kind: 'file' as const, path: allFiles[0].path }
        : null);

  const activeTerm =
    activeTab?.kind === 'term'
      ? activeMachine.terminals.find((t) => t.id === activeTab.id) ?? activeMachine.terminals[0] ?? null
      : null;

  const activeFile =
    activeTab?.kind === 'file' ? allFiles.find((f) => f.path === activeTab.path) ?? null : null;

  const repoLabel = useMemo(() => {
    const segs = activeMachine.defaultDir.replace(/\\/g, '/').split('/').filter(Boolean);
    return segs[segs.length - 1] || activeMachine.name;
  }, [activeMachine]);

  useEffect(() => {
    const onDocClick = () => setDropupOpen(false);
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, []);

  const cpuVal = isLocalStopped ? 0 : activeMachine.metrics.cpu;
  const memVal = isLocalStopped ? 0 : activeMachine.metrics.mem;
  const diskVal = activeMachine.metrics.disk;

  return (
    <div className="page-host">
      {/* Left Sidebar: VS Code File Explorer + Bottom 2-Row Compact Host Card with Drop-Up */}
      <section className="sidebar compact" id="pane-list" aria-label="文件树">
        <div className="sidebar-head">
          <h1 className="sidebar-title">文件</h1>
          <div className="top-actions">
            <span className="tag neutral">{repoLabel}</span>
          </div>
        </div>

        <div className="wb-file-tree">
          {activeMachine.files.length === 0 ? (
            <div style={{ padding: '24px 16px', color: 'var(--ink-3)', fontSize: 12.5 }}>
              {activeMachine.liveConnected ? '当前目录为空' : '正在连接目录...'}
            </div>
          ) : (
            activeMachine.files.map((group, gi) => (
              <React.Fragment key={group.folder}>
                <button
                  className="tree-item"
                  type="button"
                  onClick={() => toggleFolder(activeMachine.id, gi)}
                >
                  <ChevronRightIcon
                    size={12}
                    style={{
                      color: 'var(--ink-3)',
                      transform: group.open ? 'rotate(90deg)' : 'rotate(0deg)',
                      transition: 'transform 0.14s ease',
                    }}
                  />
                  <FolderIcon size={15} style={{ color: 'var(--pine)' }} />
                  <span>{group.folder}</span>
                </button>

                {group.open &&
                  group.items.map((file) => {
                    const isFileActive = activeTab?.kind === 'file' && activeTab.path === file.path;
                    return (
                      <button
                        key={file.path}
                        className={`tree-item indent ${isFileActive ? 'active' : ''}`}
                        type="button"
                        onClick={() => openFileTab(activeMachine.id, file.path)}
                      >
                        <DocIcon
                          size={14}
                          style={{ color: isFileActive ? 'var(--pine)' : 'var(--ink-3)' }}
                        />
                        <span>{file.name}</span>
                      </button>
                    );
                  })}
              </React.Fragment>
            ))
          )}
        </div>

        {/* Bottom 2-Row Compact Host Card (Row 1: CPU/MEM/Disk, Row 2: Machine Picker -> Drop-Up) */}
        <div className={`wb-host-dock ${dropupOpen ? 'open' : ''}`} onClick={(e) => e.stopPropagation()}>
          {dropupOpen && (
            <div className="wb-machine-dropup" role="listbox" aria-label="切换电脑">
              {machines.map((m) => {
                const offline = m.kind === 'local' ? !serviceRunning : !m.liveConnected;
                const selected = m.id === activeMachine.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={`wb-dropup-item ${selected ? 'active' : ''}`}
                    onClick={() => {
                      selectMachine(m.id);
                      setDropupOpen(false);
                    }}
                  >
                    <span className="wb-dropup-item-left">
                      <span className={`status-dot ${offline ? 'off' : 'pulsing'}`} />
                      <span className="wb-dropup-meta">
                        <strong>{m.name}</strong>
                        <small>{offline ? '未连接' : `${m.shell} · ${m.terminals.length} 终端`}</small>
                      </span>
                    </span>
                    <span className="wb-dropup-right">
                      <span className={`tag ${m.kind === 'local' ? 'pine' : 'neutral'}`}>
                        {m.kind === 'local' ? '直连' : '远程'}
                      </span>
                      {selected && <CheckIcon size={14} />}
                    </span>
                  </button>
                );
              })}
              <div className="wb-dropup-divider" />
              <button
                type="button"
                className="wb-dropup-add"
                onClick={() => {
                  setDropupOpen(false);
                  openModal('machine');
                }}
              >
                <PlusIcon size={15} />
                <span>添加电脑</span>
              </button>
            </div>
          )}

          <div className="wb-host-card">
            <div className="wb-host-metrics-row">
              <span className="wb-metric-item">
                CPU <strong>{cpuVal}%</strong>
              </span>
              <span className="wb-metric-sep" />
              <span className="wb-metric-item">
                内存 <strong>{memVal}%</strong>
              </span>
              <span className="wb-metric-sep" />
              <span className="wb-metric-item">
                磁盘 <strong>{diskVal}%</strong>
              </span>
            </div>

            <button
              type="button"
              className="wb-host-picker-row"
              aria-expanded={dropupOpen}
              onClick={() => setDropupOpen((v) => !v)}
            >
              <span className="wb-host-picker-left">
                <span className={`status-dot ${isLocalStopped || !activeMachine.liveConnected ? 'off' : 'pulsing'}`} />
                <strong>{activeMachine.name}</strong>
              </span>
              <span className="wb-host-picker-right">
                <span className={`tag ${activeMachine.kind === 'local' ? 'pine' : 'neutral'}`}>
                  {activeMachine.kind === 'local' ? '直连' : '远程'}
                </span>
                <ChevronUpIcon />
              </span>
            </button>
          </div>
        </div>
      </section>

      {/* Right Stage: VS Code Unified Top Tab Bar (Terminals + Open Files) + Real PTY Terminal/Code Body */}
      <main className="workbench-stage">
        <div className="wb-vsc-tabbar">
          {activeMachine.terminals.map((t) => {
            const isAct = activeTerm?.id === t.id;
            return (
              <button
                key={`term-${t.id}`}
                type="button"
                className={`vsc-tab is-term ${isAct ? 'active' : ''}`}
                title={t.name || `终端 ${t.id}`}
                onClick={() => selectTerminalTab(activeMachine.id, t.id)}
              >
                <TerminalPromptIcon />
                <span>
                  {t.id}
                  {t.name ? ` · ${t.name}` : ''}
                </span>
              </button>
            );
          })}

          <button
            type="button"
            className="vsc-tab-add"
            title="新建终端"
            aria-label="新建终端"
            onClick={() => openModal('terminal')}
          >
            <PlusIcon size={14} />
          </button>

          {openFiles.length > 0 && <span className="vsc-tab-sep" />}

          {openFiles.map((fpath) => {
            const fObj = allFiles.find((f) => f.path === fpath);
            if (!fObj) return null;
            const isAct = activeFile?.path === fObj.path;
            return (
              <button
                key={`file-${fObj.path}`}
                type="button"
                className={`vsc-tab is-file ${isAct ? 'active' : ''}`}
                title={fObj.path}
                onClick={() => openFileTab(activeMachine.id, fObj.path)}
              >
                <DocIcon size={13} style={{ color: isAct ? 'var(--pine)' : 'var(--ink-3)' }} />
                <span>{fObj.name}</span>
                <span
                  className="vsc-tab-close"
                  role="button"
                  aria-label="关闭文件"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeFileTab(activeMachine.id, fObj.path);
                  }}
                >
                  <CloseIcon size={11} />
                </span>
              </button>
            );
          })}
        </div>

        <div className="wb-body">
          {activeTab?.kind === 'file' && activeFile ? (
            <div className="code-pane">
              <div className="code-pane-head">
                <strong>{activeFile.path}</strong>
                <span className="tag neutral">
                  {activeFile.lang}
                  {activeFile.size ? ` · ${activeFile.size}` : ''}
                </span>
              </div>
              <div className="code-viewer">
                {activeFile.loaded === false ? (
                  <div style={{ padding: 20, color: 'var(--ink-3)', fontSize: 13 }}>正在读取文件...</div>
                ) : (
                  activeFile.content.split('\n').map((line, i) => (
                    <div key={i} className="code-line">
                      <span className="code-ln">{i + 1}</span>
                      <span className="code-src">{line}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : isLocalStopped ? (
            <div className="terminal-surface">
              <div className="term-offline">
                <strong>本机服务已停止</strong>
                <button className="btn-obsidian" type="button" onClick={() => setPage('devices')}>
                  前往启动服务
                </button>
              </div>
            </div>
          ) : activeTerm && activeMachine.liveConnected && activeTerm.remoteSid ? (
            <div className="terminal-surface">
              <div className="term-head">
                <div className="term-head-left">
                  <span className="status-dot" />
                  <span className="term-cwd">{activeTerm.cwd}</span>
                  <span>· {activeMachine.shell}</span>
                  <span className="tag pine">实时 PTY</span>
                </div>
                <button
                  className="term-clear-btn"
                  type="button"
                  onClick={() => clearTerminal(activeMachine.id, activeTerm.id)}
                >
                  清屏
                </button>
              </div>

              <XtermView
                machineId={activeMachine.id}
                remoteSid={activeTerm.remoteSid}
                finger={activeTerm.finger}
                onData={(data) => sendLiveTerminalData(activeMachine.id, activeTerm.remoteSid!, data)}
                onResize={(rows, cols, finger) =>
                  resizeLiveTerminal(activeMachine.id, activeTerm.remoteSid!, rows, cols, finger)
                }
              />
            </div>
          ) : (
            <div className="terminal-surface">
              <div className="term-offline">
                <strong>{activeMachine.liveConnected ? '暂无运行中的终端' : '正在连接本机终端...'}</strong>
                {activeMachine.liveConnected && (
                  <button className="btn-obsidian" type="button" onClick={() => openModal('terminal')}>
                    + 新建终端
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
