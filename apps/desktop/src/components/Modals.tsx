import React, { useEffect, useState } from 'react';
import { ALL_FELT_SRCS } from '@/data/avatars';
import { REMOTE_MACHINE_CATALOG } from '@/data/seedData';
import { useDesktop } from '@/state/DesktopContext';
import type { EngineKind } from '@/types/mori';
import { CheckIcon, CloseIcon } from './Icons';
import { QrCodeBox } from './QrCodeBox';

export const Modals: React.FC = () => {
  const {
    modal,
    closeModal,
    machines,
    activeMachine,
    bots,
    previewDoc,
    importRemoteMachines,
    connectMachineByCode,
    createDigitalPerson,
    createTerminal,
    createGroupChat,
    showToast,
  } = useDesktop();

  // Add machine modal state
  const [addMachineTab, setAddMachineTab] = useState<'phone' | 'code'>('phone');
  const [selectedRemotes, setSelectedRemotes] = useState<string[]>(['aliyun-l20', 'mac-studio']);
  const [rawConnCode, setRawConnCode] = useState('');
  const [rawPairPin, setRawPairPin] = useState('');

  // New bot modal state (strictly empty default inputs!)
  const [botName, setBotName] = useState('');
  const [botRole, setBotRole] = useState('');
  const [botEngine, setBotEngine] = useState<EngineKind>('Claude Code');
  const [botMachine, setBotMachine] = useState('Win-Studio');
  const [botAvatar, setBotAvatar] = useState(ALL_FELT_SRCS[7]);

  // New terminal modal state (strictly empty default name!)
  const [termName, setTermName] = useState('');
  const [termDir, setTermDir] = useState('');

  // New group modal state (strictly empty default name!)
  const [groupName, setGroupName] = useState('');
  const [groupMembers, setGroupMembers] = useState<string[]>(['xiaowei', 'xiaohei']);

  useEffect(() => {
    if (modal === 'machine') {
      setAddMachineTab('phone');
      setRawConnCode('');
      setRawPairPin('');
    } else if (modal === 'bot') {
      setBotName('');
      setBotRole('');
      setBotEngine('Claude Code');
      setBotMachine(machines[0]?.name ?? 'Win-Studio');
      setBotAvatar(ALL_FELT_SRCS[7]);
    } else if (modal === 'terminal') {
      setTermName('');
      setTermDir(activeMachine.defaultDir);
    } else if (modal === 'group') {
      setGroupName('');
      setGroupMembers(bots.slice(0, 2).map((b) => b.id));
    }
  }, [activeMachine.defaultDir, bots, machines, modal]);

  useEffect(() => {
    if (!modal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [closeModal, modal]);

  if (!modal) return null;

  return (
    <div className="modal-backdrop" onClick={closeModal}>
      {/* Add Remote Machines Modal */}
      {modal === 'machine' && (
        <div className="modal-card wide" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>添加电脑</h3>
            <button className="circle-icon-btn" type="button" aria-label="关闭" onClick={closeModal}>
              <CloseIcon />
            </button>
          </div>
          <div className="modal-body">
            <div className="add-machine-split">
              <div className="qr-col">
                <QrCodeBox value={`mori-import-machines:${Date.now()}`} size={184} />
                <span className="tag pine">手机扫码</span>
              </div>
              <div className="phone-preview">
                <div className="phone-preview-head">
                  <span>{addMachineTab === 'phone' ? 'Mori 手机端' : '真实连接码'}</span>
                  <div className="seg-bar" style={{ padding: 2, borderRadius: 9 }}>
                    <button
                      type="button"
                      className={`seg-btn ${addMachineTab === 'phone' ? 'active' : ''}`}
                      style={{ padding: '3px 10px', fontSize: 11.5 }}
                      onClick={() => setAddMachineTab('phone')}
                    >
                      手机选择
                    </button>
                    <button
                      type="button"
                      className={`seg-btn ${addMachineTab === 'code' ? 'active' : ''}`}
                      style={{ padding: '3px 10px', fontSize: 11.5 }}
                      onClick={() => setAddMachineTab('code')}
                    >
                      连接码直连
                    </button>
                  </div>
                </div>

                {addMachineTab === 'phone' ? (
                  REMOTE_MACHINE_CATALOG.map((m) => {
                    const already = machines.some((x) => x.id === m.id);
                    const checked = selectedRemotes.includes(m.id);
                    return (
                      <button
                        key={m.id}
                        type="button"
                        className={`phone-machine-row ${checked ? 'checked' : ''}`}
                        onClick={() =>
                          setSelectedRemotes((prev) =>
                            prev.includes(m.id) ? prev.filter((id) => id !== m.id) : [...prev, m.id],
                          )
                        }
                      >
                        <span className="phone-row-left">
                          <span className="check-box">{checked && <CheckIcon size={11} />}</span>
                          <span className="phone-row-info">
                            <strong>{m.name}</strong>
                            <small>{m.spec}</small>
                          </span>
                        </span>
                        <span className={`tag ${already ? 'pine' : 'neutral'}`}>{already ? '已添加' : '远程'}</span>
                      </button>
                    );
                  })
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <textarea
                      className="field-input"
                      style={{ height: 92, padding: '10px 12px', resize: 'none', fontFamily: 'var(--mono)', fontSize: 11.5 }}
                      value={rawConnCode}
                      onChange={(e) => setRawConnCode(e.target.value)}
                      placeholder='{"r":"wss://...","s":"...","k":"...","t":"..."}'
                    />
                    <input
                      className="field-input"
                      type="text"
                      value={rawPairPin}
                      onChange={(e) => setRawPairPin(e.target.value)}
                      placeholder="6 位配对 PIN（已授权可留空）"
                      autoComplete="off"
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button className="btn-outline" type="button" onClick={closeModal}>
              取消
            </button>
            <button
              className="btn-obsidian"
              type="button"
              onClick={() => {
                if (addMachineTab === 'phone') {
                  importRemoteMachines(selectedRemotes);
                } else {
                  connectMachineByCode(rawConnCode, rawPairPin);
                }
              }}
            >
              {addMachineTab === 'phone' ? '确认发送' : '立即连接'}
            </button>
          </div>
        </div>
      )}

      {/* New Digital Person Modal (empty defaults!) */}
      {modal === 'bot' && (
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>新建数字人</h3>
            <button className="circle-icon-btn" type="button" aria-label="关闭" onClick={closeModal}>
              <CloseIcon />
            </button>
          </div>
          <div className="modal-body">
            <div className="field-group">
              <label htmlFor="newBotName">名称</label>
              <input
                id="newBotName"
                className="field-input"
                type="text"
                value={botName}
                onChange={(e) => setBotName(e.target.value)}
                placeholder="输入名称"
                autoComplete="off"
              />
            </div>
            <div className="field-group">
              <label htmlFor="newBotRole">职责</label>
              <input
                id="newBotRole"
                className="field-input"
                type="text"
                value={botRole}
                onChange={(e) => setBotRole(e.target.value)}
                placeholder="输入职责"
                autoComplete="off"
              />
            </div>
            <div className="field-group">
              <label>引擎</label>
              <div className="pill-picker">
                {(['Claude Code', 'Codex', 'Gemini'] as const).map((eng) => (
                  <button
                    key={eng}
                    type="button"
                    className={`pick-pill ${botEngine === eng ? 'active' : ''}`}
                    onClick={() => setBotEngine(eng)}
                  >
                    {eng}
                  </button>
                ))}
              </div>
            </div>
            <div className="field-group">
              <label htmlFor="newBotMachine">所在电脑</label>
              <select
                id="newBotMachine"
                className="field-input"
                value={botMachine}
                onChange={(e) => setBotMachine(e.target.value)}
              >
                {machines.map((m) => (
                  <option key={m.id} value={m.name}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field-group">
              <label>形象</label>
              <div className="modal-avatar-grid">
                {ALL_FELT_SRCS.map((src) => (
                  <button
                    key={src}
                    type="button"
                    className={`avatar-choice ${botAvatar === src ? 'active' : ''}`}
                    onClick={() => setBotAvatar(src)}
                  >
                    <img src={src} alt="" />
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button className="btn-outline" type="button" onClick={closeModal}>
              取消
            </button>
            <button
              className="btn-obsidian"
              type="button"
              onClick={() => {
                if (!botName.trim()) {
                  showToast('请输入名称');
                  return;
                }
                createDigitalPerson({
                  name: botName.trim(),
                  role: botRole.trim(),
                  engine: botEngine,
                  machine: botMachine,
                  avatar: botAvatar,
                });
              }}
            >
              创建
            </button>
          </div>
        </div>
      )}

      {/* New Terminal Modal (strictly empty default name!) */}
      {modal === 'terminal' && (
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>新建终端</h3>
            <button className="circle-icon-btn" type="button" aria-label="关闭" onClick={closeModal}>
              <CloseIcon />
            </button>
          </div>
          <div className="modal-body">
            <div className="field-group">
              <label htmlFor="newTermName">名称</label>
              <input
                id="newTermName"
                className="field-input"
                type="text"
                value={termName}
                onChange={(e) => setTermName(e.target.value)}
                placeholder="留空自动编号"
                autoComplete="off"
              />
            </div>
            <div className="field-group">
              <label htmlFor="newTermDir">工作目录</label>
              <input
                id="newTermDir"
                className="field-input"
                type="text"
                value={termDir}
                onChange={(e) => setTermDir(e.target.value)}
                placeholder="工作目录路径"
                autoComplete="off"
              />
            </div>
          </div>
          <div className="modal-foot">
            <button className="btn-outline" type="button" onClick={closeModal}>
              取消
            </button>
            <button
              className="btn-obsidian"
              type="button"
              onClick={() => void createTerminal({ name: termName, cwd: termDir })}
            >
              新建
            </button>
          </div>
        </div>
      )}

      {/* New Group Chat Modal (strictly empty default name!) */}
      {modal === 'group' && (
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>发起协作群</h3>
            <button className="circle-icon-btn" type="button" aria-label="关闭" onClick={closeModal}>
              <CloseIcon />
            </button>
          </div>
          <div className="modal-body">
            <div className="field-group">
              <label htmlFor="newGroupName">群名称</label>
              <input
                id="newGroupName"
                className="field-input"
                type="text"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder="输入群名称"
                autoComplete="off"
              />
            </div>
            <div className="field-group">
              <label>成员</label>
              <div className="pill-picker">
                {bots.map((b) => {
                  const selected = groupMembers.includes(b.id);
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className={`pick-pill ${selected ? 'active' : ''}`}
                      onClick={() =>
                        setGroupMembers((prev) =>
                          prev.includes(b.id) ? prev.filter((id) => id !== b.id) : [...prev, b.id],
                        )
                      }
                    >
                      <span className="av-felt xs">
                        <img src={b.avatar} alt={b.name} />
                      </span>
                      <span>{b.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
          <div className="modal-foot">
            <button className="btn-outline" type="button" onClick={closeModal}>
              取消
            </button>
            <button
              className="btn-obsidian"
              type="button"
              onClick={() => {
                if (!groupName.trim()) {
                  showToast('请输入群名称');
                  return;
                }
                if (groupMembers.length === 0) {
                  showToast('请至少选择 1 位数字人');
                  return;
                }
                createGroupChat({ name: groupName.trim(), memberIds: groupMembers });
              }}
            >
              创建群聊
            </button>
          </div>
        </div>
      )}

      {/* Deliverable Doc Preview Modal */}
      {modal === 'doc' && previewDoc && (
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>{previewDoc.title}</h3>
            <button className="circle-icon-btn" type="button" aria-label="关闭" onClick={closeModal}>
              <CloseIcon />
            </button>
          </div>
          <div className="modal-body">
            <span className="tag neutral" style={{ width: 'fit-content' }}>
              {previewDoc.meta}
            </span>
            <div
              style={{ fontSize: 13.5, lineHeight: 1.7, color: 'var(--ink-1)' }}
              dangerouslySetInnerHTML={{ __html: previewDoc.bodyHtml }}
            />
          </div>
          <div className="modal-foot">
            <button className="btn-obsidian" type="button" onClick={closeModal}>
              关闭
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
