import React, { useMemo, useState } from 'react';
import { ALL_FELT_SRCS } from '@/data/avatars';
import { useDesktop } from '@/state/DesktopContext';
import type { DossierTab, EngineKind } from '@/types/mori';
import { PlusIcon, SearchIcon } from '@/components/Icons';

function engineTagCls(engine: EngineKind): 'group' | 'indigo' | 'neutral' {
  if (engine === 'Claude Code') return 'group';
  if (engine === 'Codex') return 'indigo';
  return 'neutral';
}

export const ContactsPage: React.FC = () => {
  const {
    bots,
    activeBotId,
    setActiveBotId,
    getBot,
    swapBotAvatar,
    addMemoryRule,
    toggleBotCron,
    unbindBotExecutor,
    openDmWithBot,
    openModal,
  } = useDesktop();

  const [search, setSearch] = useState('');
  const [subTab, setSubTab] = useState<DossierTab>('tasks');
  const [avatarPopOpen, setAvatarPopOpen] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState('');

  const filteredBots = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bots;
    return bots.filter(
      (b) =>
        b.name.toLowerCase().includes(q) ||
        b.engine.toLowerCase().includes(q) ||
        b.machine.toLowerCase().includes(q) ||
        b.role.toLowerCase().includes(q),
    );
  }, [bots, search]);

  const bot = getBot(activeBotId) ?? bots[0];

  const commitMemory = () => {
    if (!bot || !memoryDraft.trim()) return;
    const val = memoryDraft;
    setMemoryDraft('');
    void addMemoryRule(bot.id, val);
  };

  return (
    <div className="page-host" onClick={() => avatarPopOpen && setAvatarPopOpen(false)}>
      {/* Left Contacts List */}
      <section className="sidebar" aria-label="联系人">
        <div className="sidebar-head">
          <h1 className="sidebar-title">联系人</h1>
          <div className="top-actions">
            <button
              className="circle-icon-btn filled"
              type="button"
              title="新建数字人"
              aria-label="新建数字人"
              onClick={() => openModal('bot')}
            >
              <PlusIcon size={17} />
            </button>
          </div>
        </div>
        <div className="inbox-controls">
          <label className="search-pill">
            <SearchIcon />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索数字人、引擎或电脑"
              autoComplete="off"
            />
          </label>
        </div>
        <div className="thread-list">
          {filteredBots.map((b) => (
            <button
              key={b.id}
              type="button"
              className={`chat-row ${b.id === bot?.id ? 'active' : ''}`}
              onClick={() => {
                setActiveBotId(b.id);
                setAvatarPopOpen(false);
              }}
            >
              <span className="av-wrap">
                <span className="av-felt">
                  <img src={b.avatar} alt={b.name} />
                </span>
                {b.working && <span className="av-dot" />}
              </span>
              <span className="row-main">
                <span className="row-top">
                  <span className="row-name-wrap">
                    <span className="row-name">{b.name}</span>
                    <span className={`tag ${engineTagCls(b.engine)}`}>{b.engine}</span>
                  </span>
                </span>
                <span className="row-bottom">
                  <span className="row-preview">
                    {b.machine} · {b.working ? '办公中' : '空闲'}
                  </span>
                </span>
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Right Digital Person Dossier */}
      <main className="scroll-canvas">
        {!bot ? (
          <div className="mori-empty-stage">
            <span className="av-felt lg">
              <img src={ALL_FELT_SRCS[6]} alt="数字人" />
            </span>
            <strong>暂无数字人</strong>
            <button className="btn-obsidian" type="button" onClick={() => openModal('bot')}>
              + 新建数字人
            </button>
          </div>
        ) : (
          <div className="dossier-inner">
            <section className="dossier-hero">
              <div className="dossier-av-col">
                <span className="av-felt lg">
                  <img src={bot.avatar} alt={bot.name} />
                </span>
                <button
                  className="swap-av-btn"
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setAvatarPopOpen((v) => !v);
                  }}
                >
                  换形象
                </button>
              </div>

              {avatarPopOpen && (
                <div className="avatar-popover" onClick={(e) => e.stopPropagation()}>
                  {ALL_FELT_SRCS.map((src) => (
                    <button
                      key={src}
                      type="button"
                      className={`avatar-choice ${bot.avatar === src ? 'active' : ''}`}
                      onClick={() => {
                        void swapBotAvatar(bot.id, src);
                        setAvatarPopOpen(false);
                      }}
                    >
                      <img src={src} alt="" />
                    </button>
                  ))}
                </div>
              )}

              <div className="dossier-meta">
                <div className="dossier-title-row">
                  <h2>{bot.name}</h2>
                  {bot.detached ? (
                    <span className="tag neutral">仅通信</span>
                  ) : (
                    <>
                      <span className="tag indigo">助手</span>
                      <span className={`tag ${engineTagCls(bot.engine)}`}>{bot.engine}</span>
                    </>
                  )}
                </div>
                <p className="dossier-role">{bot.role}</p>
                <div className="dossier-host-row">
                  <span className={`status-dot ${bot.working ? 'pulsing' : 'off'}`} />
                  <span>
                    {bot.machine} · {bot.perms.cwd}
                  </span>
                </div>
              </div>

              <button className="btn-obsidian" type="button" onClick={() => void openDmWithBot(bot.id)}>
                发消息
              </button>
            </section>

            <div className="seg-bar">
              {(
                [
                  ['tasks', '任务'],
                  ['memory', '记忆'],
                  ['schedule', '定时'],
                  ['perms', '权限'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`seg-btn ${subTab === k ? 'active' : ''}`}
                  onClick={() => setSubTab(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            {subTab === 'tasks' && (
              <>
                <div className="kpi-strip">
                  <div className="kpi-cell">
                    <strong>{bot.kpis.tokens}</strong>
                    <span>本月 Token</span>
                  </div>
                  <div className="kpi-cell">
                    <strong>{bot.kpis.tasks}</strong>
                    <span>完成任务</span>
                  </div>
                  <div className="kpi-cell">
                    <strong>{bot.kpis.cost}</strong>
                    <span>预估消耗</span>
                  </div>
                </div>
                {bot.deliverables.length > 0 ? (
                  bot.deliverables.map((d, idx) => (
                    <div key={`${d.title}-${idx}`} className="task-item-card">
                      <div>
                        <strong>{d.title}</strong>
                        <small>{d.meta}</small>
                      </div>
                      <span className={`tag ${d.cls}`}>{d.status}</span>
                    </div>
                  ))
                ) : (
                  <div className="mori-card">
                    <div className="rule-row">
                      <span style={{ color: 'var(--ink-3)' }}>暂无任务记录</span>
                    </div>
                  </div>
                )}
              </>
            )}

            {subTab === 'memory' && (
              <div className="mori-card">
                <div className="mori-card-head">
                  <h3>长期记忆</h3>
                  <span className="tag neutral">{bot.memories.length} 条</span>
                </div>
                {bot.memories.map((rule, i) => (
                  <div key={i} className="rule-row">
                    <span>{rule}</span>
                  </div>
                ))}
                <div className="rule-input-row">
                  <input
                    className="field-input"
                    type="text"
                    value={memoryDraft}
                    onChange={(e) => setMemoryDraft(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && commitMemory()}
                    placeholder="输入新规则，回车添加"
                  />
                  <button className="btn-obsidian" type="button" onClick={commitMemory}>
                    添加
                  </button>
                </div>
              </div>
            )}

            {subTab === 'schedule' && (
              <div className="mori-card">
                <div className="mori-card-head">
                  <h3>定时任务</h3>
                  <span className="tag neutral">{bot.crons.length} 项</span>
                </div>
                {bot.crons.length > 0 ? (
                  bot.crons.map((c, i) => (
                    <div key={c.title} className="rule-row">
                      <div>
                        <strong style={{ display: 'block', fontSize: 13.5 }}>{c.title}</strong>
                        <small style={{ color: 'var(--ink-3)', fontSize: 12 }}>{c.schedule}</small>
                      </div>
                      <button
                        type="button"
                        className={`switch ${c.on ? 'on' : ''}`}
                        aria-label={c.title}
                        onClick={() => toggleBotCron(bot.id, i)}
                      />
                    </div>
                  ))
                ) : (
                  <div className="rule-row">
                    <span style={{ color: 'var(--ink-3)' }}>暂无定时任务</span>
                  </div>
                )}
              </div>
            )}

            {subTab === 'perms' && (
              <>
                <div className="mori-card">
                  <div className="mori-card-head">
                    <h3>工作目录</h3>
                  </div>
                  <div className="perm-row">
                    <span>主工作目录</span>
                    <code>{bot.perms.cwd}</code>
                  </div>
                </div>
                <div className="mori-card">
                  <div className="mori-card-head">
                    <h3>运行设置与职责边界</h3>
                  </div>
                  <div className="perm-row">
                    <span>文件权限</span>
                    <span className="tag pine">{bot.perms.access}</span>
                  </div>
                  <div className="perm-row">
                    <span>自动读取上下文</span>
                    <span className={`tag ${bot.perms.autoRead ? 'pine' : 'neutral'}`}>
                      {bot.perms.autoRead ? '已开启' : '关闭'}
                    </span>
                  </div>
                  <div className="perm-row">
                    <span>写入 / 分支变更前审批</span>
                    <span className={`tag ${bot.perms.confirmWrite ? 'warn' : 'neutral'}`}>
                      {bot.perms.confirmWrite ? '需待办箱同意' : '自动执行'}
                    </span>
                  </div>
                </div>
                <div className="mori-card">
                  <div className="mori-card-head">
                    <h3>跨电脑授权</h3>
                  </div>
                  {bot.perms.hosts.map((h) => (
                    <div key={h.name} className="perm-row">
                      <strong>{h.name}</strong>
                      <span className={`tag ${h.cls}`}>{h.badge}</span>
                    </div>
                  ))}
                </div>
                <div className="mori-card">
                  <div className="mori-card-head">
                    <h3>执行器与通信解耦</h3>
                    <span className={`tag ${bot.detached ? 'neutral' : 'pine'}`}>
                      {bot.detached ? '已解绑' : '已绑定'}
                    </span>
                  </div>
                  <div className="perm-row">
                    <span>独立通信账号</span>
                    <code>{bot.accountId || bot.id}</code>
                  </div>
                  {!bot.detached && (
                    <button
                      className="btn-danger-soft"
                      type="button"
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => void unbindBotExecutor(bot.id)}
                    >
                      解绑执行器（保留通信与历史）
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
};
