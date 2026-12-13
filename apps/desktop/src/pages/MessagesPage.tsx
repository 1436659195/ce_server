import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ALL_FELT_SRCS, TODO_INBOX_AVATAR } from '@/data/avatars';
import { useDesktop } from '@/state/DesktopContext';
import type { GroupAttachmentV2 } from '@/bridge/attachments/blobProtocol';
import { ATTACHMENT_MAX_BYTES, IMAGE_MAX_BYTES } from '@/bridge/attachments/vaultTransport';
import type { EngineKind, ThreadFilter } from '@/types/mori';
import {
  ArrowUpIcon,
  AtIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  ContactsTabIcon,
  DocIcon,
  ImageIcon,
  InboxIcon,
  LaptopIcon,
  LockIcon,
  MoreIcon,
  PaperclipIcon,
  PlusIcon,
  SearchIcon,
  UserPlusIcon,
} from '@/components/Icons';

function engineTagCls(engine: EngineKind): 'group' | 'indigo' | 'neutral' {
  if (engine === 'Claude Code') return 'group';
  if (engine === 'Codex') return 'indigo';
  return 'neutral';
}

function renderMentionText(text: string): React.ReactNode {
  const parts = text.split(/(@[\u4e00-\u9fa5A-Za-z0-9_]+)/g);
  return parts.map((part, idx) =>
    part.startsWith('@') ? (
      <span key={idx} className="mention">
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}

function formatAttachmentSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** \u6d88\u606f\u6c14\u6ce1\u91cc\u7684\u52a0\u5bc6\u9644\u4ef6\uff1a\u70b9\u51fb\u7ecf vault \u8bfb\u53d6\u3001\u6821\u9a8c hash \u5e76\u89e3\u5bc6\u540e\u4e0b\u8f7d */
function renderAttachments(
  m: { attachments?: Array<{ name: string; mime: string; size: number; manifest: GroupAttachmentV2 }> },
  onDownload?: (manifest: GroupAttachmentV2) => void,
  downloading?: boolean,
): React.ReactNode {
  if (!m.attachments?.length) return null;
  return m.attachments.map((att, idx) => (
    <button
      key={`${att.manifest.cipherHash}:${idx}`}
      className="attach-download"
      type="button"
      disabled={downloading}
      onClick={() => onDownload?.(att.manifest)}
    >
      <DocIcon size={14} />
      <span className="attach-name">{att.name}</span>
      <small>{formatAttachmentSize(att.size)}{downloading ? ' \u00b7 \u4e0b\u8f7d\u4e2d\u2026' : ' \u00b7 \u70b9\u51fb\u4e0b\u8f7d'}</small>
    </button>
  ));
}

export const MessagesPage: React.FC = () => {
  const {
    threads,
    activeThreadId,
    setActiveThreadId,
    sendMessage,
    sendFileMessage,
    downloadMessageAttachment,
    revokeMessage,
    inviteBotToGroup,
    upgradeRoomStorage,
    enableSignedMessaging,
    todos,
    decideTodo,
    bots,
    getBot,
    openBotDossier,
    openModal,
    openDocPreview,
    showToast,
  } = useDesktop();

  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<ThreadFilter>('all');
  const [plusOpen, setPlusOpen] = useState(false);
  const [workExpanded, setWorkExpanded] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [groupDrawerOpen, setGroupDrawerOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [pendingFile, setPendingFile] = useState<{ file: File; progress: number; opKey: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [downloadingAttach, setDownloadingAttach] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const cancelUploadRef = useRef(false);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const pendingTodos = useMemo(() => todos.filter((t) => t.status === 'pending'), [todos]);

  const visibleThreads = useMemo(() => {
    const q = search.trim().toLowerCase();
    return threads.filter((t) => {
      const bot = t.type === 'dm' && t.botId ? getBot(t.botId) : undefined;
      const working = t.type === 'group' ? Boolean(t.working) : Boolean(bot?.working);
      const displayName = t.type === 'group' ? t.name ?? '' : bot?.name ?? t.name ?? '';
      if (filter === 'working' && !working) return false;
      if (filter === 'group' && t.type !== 'group') return false;
      if (q && !displayName.toLowerCase().includes(q) && !t.previewText.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [filter, getBot, search, threads]);

  const activeChat = useMemo(
    () => (activeThreadId === 'todo-inbox' ? null : threads.find((t) => t.id === activeThreadId) ?? threads[0] ?? null),
    [activeThreadId, threads],
  );

  const activeDmBot = activeChat && activeChat.type === 'dm' && activeChat.botId ? getBot(activeChat.botId) : undefined;

  useEffect(() => {
    if (streamRef.current) {
      streamRef.current.scrollTop = streamRef.current.scrollHeight;
    }
  }, [activeChat?.id, activeChat?.messages.length]);

  useEffect(() => {
    const closePopovers = () => {
      setPlusOpen(false);
      setMentionOpen(false);
    };
    document.addEventListener('click', closePopovers);
    return () => document.removeEventListener('click', closePopovers);
  }, []);

  const handleSend = () => {
    if (!activeChat || sending) return;
    if (!draft.trim() && !pendingFile) return;
    const text = draft;
    const file = pendingFile?.file;
    const opKey = pendingFile?.opKey;
    setMentionOpen(false);
    if (!file) {
      setDraft('');
      void sendMessage(activeChat.id, text);
      return;
    }
    // 附件：盲传密文 → 随加密消息发 manifest → 成功后才清空输入；失败保留原 opKey 重试
    setSending(true);
    setSendError(null);
    cancelUploadRef.current = false;
    void sendFileMessage(activeChat.id, text, file, {
      opKey,
      onProgress: (ratio) => setPendingFile((prev) => (prev ? { ...prev, progress: ratio } : prev)),
      cancelled: () => cancelUploadRef.current,
    })
      .then(() => {
        setDraft('');
        setPendingFile(null);
      })
      .catch((e) => setSendError((e as Error).message || '发送失败，可点击重试'))
      .finally(() => setSending(false));
  };

  const handleDownload = (manifest: GroupAttachmentV2) => {
    if (!activeChat || downloadingAttach) return;
    setDownloadingAttach(true);
    void downloadMessageAttachment(activeChat.id, manifest)
      .then(() => showToast('附件已下载'))
      .catch((e) => showToast((e as Error).message || '附件下载失败'))
      .finally(() => setDownloadingAttach(false));
  };

  const pickPendingFile = (kind: 'file' | 'image') => {
    if (!activeChat || sending) return;
    (kind === 'image' ? imageInputRef : fileInputRef).current?.click();
  };

  const onPickFile = (kind: 'file' | 'image') => (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > ATTACHMENT_MAX_BYTES) {
      showToast('每个附件最多 10 MiB');
      return;
    }
    if (kind === 'image' && (file.type || '').startsWith('image/') && file.size > IMAGE_MAX_BYTES) {
      showToast('用于识图的图片最多 4 MiB');
      return;
    }
    setSendError(null);
    setPendingFile({ file, progress: 0, opKey: crypto.randomUUID() });
  };

  return (
    <div className="page-host">
      {/* Left Conversation Sidebar */}
      <section className="sidebar" id="pane-list" aria-label="会话列表">
        <div className="sidebar-head">
          <h1 className="sidebar-title">消息</h1>
          <div className="top-actions">
            <button className="lock-chip" type="button" onClick={() => showToast('端到端加密已开启')}>
              <LockIcon size={11} />
              <span>已加密</span>
            </button>
            <button
              className="circle-icon-btn filled"
              type="button"
              aria-label="新建"
              onClick={(e) => {
                e.stopPropagation();
                setPlusOpen((v) => !v);
              }}
            >
              <PlusIcon size={17} />
            </button>
          </div>
        </div>

        {plusOpen && (
          <div className="plus-menu" onClick={(e) => e.stopPropagation()}>
            <button
              className="plus-item"
              type="button"
              onClick={() => {
                setPlusOpen(false);
                openModal('group');
              }}
            >
              <ContactsTabIcon size={15} />
              <span>发起协作群</span>
            </button>
            <button
              className="plus-item"
              type="button"
              onClick={() => {
                setPlusOpen(false);
                openModal('bot');
              }}
            >
              <UserPlusIcon size={15} />
              <span>新建数字人</span>
            </button>
            <button
              className="plus-item"
              type="button"
              onClick={() => {
                setPlusOpen(false);
                openModal('machine');
              }}
            >
              <LaptopIcon size={15} />
              <span>添加电脑</span>
            </button>
          </div>
        )}

        <div className="inbox-controls">
          <label className="search-pill">
            <SearchIcon />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索联系人、群聊或文件"
              autoComplete="off"
            />
          </label>
          <div className="filter-pills">
            {(
              [
                ['all', '全部'],
                ['working', '办公中'],
                ['group', '协作群'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`f-pill ${filter === key ? 'active' : ''}`}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="thread-list">
          {filter === 'all' && !search.trim() && (
            <button
              type="button"
              className={`todo-entry ${activeThreadId === 'todo-inbox' ? 'active' : ''}`}
              onClick={() => {
                setActiveThreadId('todo-inbox');
                setGroupDrawerOpen(false);
              }}
            >
              <span className="av-wrap">
                <span className="av-felt">
                  <img src={TODO_INBOX_AVATAR} alt="待办箱" />
                </span>
              </span>
              <span className="row-main">
                <span className="row-top">
                  <span className="row-name-wrap">
                    <span className="row-name">待办箱</span>
                    {pendingTodos.length > 0 ? (
                      <span className="tag warn">{pendingTodos.length} 项待同意</span>
                    ) : (
                      <span className="tag group">已清空</span>
                    )}
                  </span>
                </span>
                <span className="row-bottom">
                  <span className="row-preview">
                    {pendingTodos.length > 0 ? (
                      <>
                        <span className="hl-warn">[{pendingTodos[0].botName || '数字人'}]</span>
                        {pendingTodos[0].title}
                      </>
                    ) : (
                      '暂无待审批请求'
                    )}
                  </span>
                  {pendingTodos.length > 0 && <span className="unread amber">{pendingTodos.length}</span>}
                </span>
              </span>
            </button>
          )}

          {visibleThreads.map((t) => {
            const isGroup = t.type === 'group';
            const dmBot = !isGroup && t.botId ? getBot(t.botId) : undefined;
            const title = isGroup ? t.name ?? '' : dmBot?.name ?? t.name ?? '数字人';
            const working = isGroup ? Boolean(t.working) : Boolean(dmBot?.working);
            const tag = isGroup ? t.tag : dmBot?.working ? { text: '办公中', cls: 'indigo' as const } : undefined;
            const groupAvatars = isGroup
              ? (t.memberIds ?? [])
                  .slice(0, 4)
                  .map((id, i) => getBot(id)?.avatar ?? ALL_FELT_SRCS[i % ALL_FELT_SRCS.length])
              : [];

            return (
              <button
                key={t.id}
                type="button"
                className={`chat-row ${activeThreadId === t.id ? 'active' : ''}`}
                onClick={() => {
                  setActiveThreadId(t.id);
                  setGroupDrawerOpen(false);
                }}
              >
                <span className="av-wrap">
                  {isGroup ? (
                    <span className="av-group-grid">
                      {(groupAvatars.length > 0 ? groupAvatars : [ALL_FELT_SRCS[0]]).map((src, i) => (
                        <img key={i} src={src} alt="" />
                      ))}
                    </span>
                  ) : (
                    <span className="av-felt">
                      <img src={dmBot?.avatar ?? ALL_FELT_SRCS[0]} alt={title} />
                    </span>
                  )}
                  {working && <span className="av-dot" />}
                </span>
                <span className="row-main">
                  <span className="row-top">
                    <span className="row-name-wrap">
                      <span className="row-name">{title}</span>
                      {tag && <span className={`tag ${tag.cls}`}>{tag.text}</span>}
                    </span>
                    <span className="row-time">{t.time}</span>
                  </span>
                  <span className="row-bottom">
                    <span className="row-preview">
                      {t.previewPrefix && (
                        <span className={t.previewPrefix.tone === 'warn' ? 'hl-warn' : 'hl-pine'}>
                          {t.previewPrefix.text}
                        </span>
                      )}
                      {t.previewText || '端到端加密会话'}
                    </span>
                    {t.unread > 0 && <span className="unread">{t.unread}</span>}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Right Chat / Todo Stage */}
      <main className="chat-stage">
        {activeThreadId === 'todo-inbox' ? (
          <>
            <div className="pachat-header">
              <div className="pachat-title-group">
                <span className="av-felt sm">
                  <img src={TODO_INBOX_AVATAR} alt="待办箱" />
                </span>
                <div className="pachat-title">
                  <strong>待办箱</strong>
                  <small>{pendingTodos.length > 0 ? `${pendingTodos.length} 项待同意` : '全部已处理'}</small>
                </div>
              </div>
            </div>
            <div className="todo-stage">
              <div className="todo-stage-inner">
                {todos.length === 0 ? (
                  <div className="mori-empty-stage">
                    <span className="av-felt lg">
                      <img src={TODO_INBOX_AVATAR} alt="待办箱" />
                    </span>
                    <strong>暂无待办审批</strong>
                  </div>
                ) : (
                  todos.map((t) => {
                    const bot = getBot(t.botId);
                    const botName = bot?.name ?? t.botName ?? '数字人';
                    const botAvatar = bot?.avatar ?? ALL_FELT_SRCS[0];
                    return (
                      <div key={t.id} className={`todo-card ${t.status === 'approved' ? 'done' : ''}`}>
                        <div className="todo-source-row">
                          <span className="todo-source-pill">
                            <span className="av-felt xs">
                              <img src={botAvatar} alt={botName} />
                            </span>
                            <span>
                              {botName} · {t.source}
                            </span>
                          </span>
                          {t.status === 'approved' ? (
                            <span className="tag group">已同意</span>
                          ) : t.status === 'rejected' ? (
                            <span className="tag neutral">已拒绝</span>
                          ) : (
                            <span className="tag warn">待同意</span>
                          )}
                        </div>
                        <h4>{t.title}</h4>
                        <div className="kv-box">
                          {t.kv.map(([k, v]) => (
                            <div key={k} className="kv-row">
                              <span>{k}</span>
                              <strong>{v}</strong>
                            </div>
                          ))}
                        </div>
                        {t.status === 'pending' && (
                          <div className="todo-btns">
                            <button
                              className="btn-reject"
                              type="button"
                              onClick={() => void decideTodo(t.id, 'rejected')}
                            >
                              拒绝
                            </button>
                            <button
                              className="btn-approve"
                              type="button"
                              onClick={() => void decideTodo(t.id, 'approved')}
                            >
                              同意执行
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </>
        ) : activeChat ? (
          <>
            <div className="pachat-header">
              <div className="pachat-title-group">
                <div className="pachat-title">
                  <strong>
                    {activeChat.type === 'group' ? activeChat.name : activeDmBot?.name ?? activeChat.name ?? '数字人'}
                  </strong>
                  <small>
                    {activeChat.type === 'group'
                      ? `${(activeChat.memberIds ?? []).length} 位数字人 · 1 人`
                      : activeDmBot
                        ? `${activeDmBot.engine} · ${activeDmBot.machine}`
                        : '端到端加密对话'}
                  </small>
                </div>
              </div>
              <div className="header-right">
                {activeChat.type === 'group' ? (
                  <button
                    className="me-chip"
                    type="button"
                    onClick={() => setGroupDrawerOpen((v) => !v)}
                  >
                    <span className="me-chip-dot">{(activeChat.memberIds ?? []).length}</span>
                    <span>群设置</span>
                  </button>
                ) : activeDmBot ? (
                  <button
                    className="me-chip"
                    type="button"
                    onClick={() => openBotDossier(activeDmBot.id)}
                  >
                    <span className="av-felt xs">
                      <img src={activeDmBot.avatar} alt="" />
                    </span>
                    <span>档案</span>
                  </button>
                ) : null}
                <button
                  className="circle-icon-btn"
                  type="button"
                  aria-label="更多"
                  onClick={() =>
                    activeChat.type === 'group'
                      ? setGroupDrawerOpen((v) => !v)
                      : activeDmBot && openBotDossier(activeDmBot.id)
                  }
                >
                  <MoreIcon />
                </button>
              </div>
            </div>

            {activeChat.progress && (
              <div className="work-strip-container">
                <div className="work-strip">
                  <button
                    className="work-strip-head"
                    type="button"
                    onClick={() => setWorkExpanded((v) => !v)}
                  >
                    <span className="work-strip-left">
                      <span className="work-pulse" />
                      <strong>群共享进展</strong>
                      <span>{activeChat.progress.summary}</span>
                    </span>
                    <span className="work-toggle-pill">
                      <span>{workExpanded ? '收起' : '展开'}</span>
                      <ChevronDownIcon
                        style={{
                          transform: workExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                          transition: 'transform 0.2s ease',
                        }}
                      />
                    </span>
                  </button>
                  {workExpanded && (
                    <div className="work-strip-body">
                      {activeChat.progress.tasks.map((task) => (
                        <div key={task.title} className="task-slot">
                          <div className="task-slot-top">
                            <strong>
                              {task.owner} · {task.title}
                            </strong>
                            <span>{task.pct}%</span>
                          </div>
                          <div className="prog">
                            <i style={{ width: `${task.pct}%` }} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            <div className="msg-stream" ref={streamRef}>
              <div className="msg-stream-inner">
                {activeChat.messages.map((m) => {
                  if (m.type === 'sep') {
                    return (
                      <div key={m.id} className="day-sep">
                        {m.text}
                      </div>
                    );
                  }
                  if (m.side === 'self') {
                    return (
                      <div key={m.id} className="p-msg self">
                        <div className="self-avatar">我</div>
                        <div className="p-msg-col">
                          <div className="p-byline">
                            {!m.revoked && (
                              <button
                                type="button"
                                style={{
                                  border: 'none',
                                  background: 'transparent',
                                  color: 'var(--ink-3)',
                                  fontSize: 11,
                                  cursor: 'pointer',
                                  padding: 0,
                                }}
                                onClick={() => void revokeMessage(activeChat.id, m.id)}
                              >
                                撤回
                              </button>
                            )}
                            <span className="p-time">{m.time}</span>
                          </div>
                          <div className="p-bubble-row">
                            <div
                              className="p-bubble"
                              style={m.revoked ? { opacity: 0.65, fontStyle: 'italic' } : undefined}
                            >
                              {renderMentionText(m.text ?? '')}
                              {renderAttachments(m, handleDownload, downloadingAttach)}
                            </div>
                            {m.read && !m.revoked && (
                              <span className="receipt-ring" title="已读">
                                <CheckIcon size={8} />
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  }

                  const bot = m.botId ? getBot(m.botId) : undefined;
                  const peerName = bot?.name ?? m.fromName ?? '数字人';
                  const peerAvatar = bot?.avatar ?? ALL_FELT_SRCS[0];
                  const todoRef = m.todoId ? todos.find((t) => t.id === m.todoId) : undefined;
                  return (
                    <div key={m.id} className={`p-msg peer ${m.continuation ? 'continuation' : ''}`}>
                      {m.continuation ? (
                        <span className="p-avatar-spacer" />
                      ) : (
                        <span
                          className="av-felt sm"
                          style={{ cursor: bot ? 'pointer' : 'default' }}
                          onClick={() => bot && openBotDossier(bot.id)}
                        >
                          <img src={peerAvatar} alt={peerName} />
                        </span>
                      )}
                      <div className="p-msg-col">
                        {!m.continuation && (
                          <div className="p-byline">
                            <span className="p-author">{peerName}</span>
                            {bot && <span className={`tag ${engineTagCls(bot.engine)}`}>{bot.engine}</span>}
                            <span className="p-time">{m.time}</span>
                          </div>
                        )}
                        {(m.text || m.attachments?.length) && (
                          <div className="p-bubble-row">
                            <div className="p-bubble">
                              {renderMentionText(m.text ?? '')}
                              {renderAttachments(m, handleDownload, downloadingAttach)}
                            </div>
                          </div>
                        )}
                        {m.doc && (
                          <button
                            className="doc-card"
                            type="button"
                            onClick={() => openDocPreview(m.doc!)}
                          >
                            <div className="doc-card-top">
                              <span className="doc-ico">
                                <DocIcon size={18} />
                              </span>
                              <span className="doc-meta">
                                <strong>{m.doc.title}</strong>
                                <small>{m.doc.meta}</small>
                              </span>
                            </div>
                            <div className="doc-foot">
                              <span>查看交付物</span>
                              <ChevronRightIcon size={14} />
                            </div>
                          </button>
                        )}
                        {todoRef && (
                          <button
                            className={`todo-ref-chip ${todoRef.status === 'approved' ? 'done' : ''}`}
                            type="button"
                            onClick={() => setActiveThreadId('todo-inbox')}
                          >
                            {todoRef.status === 'approved' ? <CheckIcon size={13} /> : <InboxIcon size={13} />}
                            <span>
                              {todoRef.status === 'approved' ? '已同意 · ' : '待办审批 · '}
                              {todoRef.title}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="composer-wrap">
              <div className="composer-inner">
                {mentionOpen && bots.length > 0 && (
                  <div className="mention-pop" onClick={(e) => e.stopPropagation()}>
                    {(activeChat.type === 'group'
                      ? (activeChat.memberIds ?? [])
                          .map((id) => getBot(id))
                          .filter((b): b is NonNullable<typeof b> => Boolean(b))
                      : bots
                    ).map((b) => (
                      <button
                        key={b.id}
                        className="mention-opt"
                        type="button"
                        onClick={() => {
                          setDraft((v) => `${v}@${b.name} `);
                          setMentionOpen(false);
                          inputRef.current?.focus();
                        }}
                      >
                        <span className="av-felt xs">
                          <img src={b.avatar} alt={b.name} />
                        </span>
                        <strong>{b.name}</strong>
                        <span>{b.engine}</span>
                      </button>
                    ))}
                  </div>
                )}

                <div className="composer-card">
                  <textarea
                    ref={inputRef}
                    className="composer-input"
                    rows={1}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleSend();
                      }
                    }}
                    placeholder={
                      activeChat.type === 'group'
                        ? '发消息，或 @助手 协作...'
                        : `发消息给 ${activeDmBot?.name ?? activeChat.name ?? '数字人'}...`
                    }
                  />
                  <input
                    ref={fileInputRef}
                    type="file"
                    style={{ display: 'none' }}
                    onChange={onPickFile('file')}
                  />
                  <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={onPickFile('image')}
                  />
                  {pendingFile && (
                    <div className={`attach-chip ${sendError ? 'error' : ''}`} data-role="pending-attachment">
                      <DocIcon size={14} />
                      <div className="attach-chip-text">
                        <strong>{pendingFile.file.name}</strong>
                        <small>
                          {sendError ??
                            (sending
                              ? `加密上传中 ${Math.round(pendingFile.progress * 100)}%…`
                              : `待发送 · ${formatAttachmentSize(pendingFile.file.size)}`)}
                        </small>
                      </div>
                      {sendError ? (
                        <>
                          <button className="btn-outline attach-chip-retry" type="button" onClick={handleSend}>
                            重试
                          </button>
                          <button
                            className="circle-icon-btn"
                            type="button"
                            title="移除附件"
                            aria-label="移除附件"
                            onClick={() => {
                              setPendingFile(null);
                              setSendError(null);
                            }}
                          >
                            <CloseIcon size={13} />
                          </button>
                        </>
                      ) : (
                        <button
                          className="circle-icon-btn"
                          type="button"
                          title={sending ? '取消发送' : '移除附件'}
                          aria-label={sending ? '取消发送' : '移除附件'}
                          onClick={() => {
                            cancelUploadRef.current = true;
                            setPendingFile(null);
                            setSendError(null);
                          }}
                        >
                          <CloseIcon size={13} />
                        </button>
                      )}
                    </div>
                  )}
                  <div className="composer-bar">
                    <div className="composer-tools">
                      <button className="tool-icon" type="button" title="附件" onClick={() => pickPendingFile('file')}>
                        <PaperclipIcon />
                      </button>
                      <button className="tool-icon" type="button" title="图片" onClick={() => pickPendingFile('image')}>
                        <ImageIcon />
                      </button>
                      <button
                        className="tool-icon"
                        type="button"
                        title="提及数字人"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMentionOpen((v) => !v);
                        }}
                      >
                        <AtIcon />
                      </button>
                    </div>
                    <button
                      className="send-circle"
                      type="button"
                      aria-label="发送"
                      disabled={sending}
                      onClick={handleSend}
                    >
                      <ArrowUpIcon />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {activeChat.type === 'group' && groupDrawerOpen && (
              <aside className="drawer-panel">
                <div className="drawer-head">
                  <strong>群设置</strong>
                  <button
                    className="circle-icon-btn"
                    type="button"
                    aria-label="关闭"
                    onClick={() => setGroupDrawerOpen(false)}
                  >
                    <CloseIcon />
                  </button>
                </div>
                <div className="drawer-body">
                  <div>
                    <div className="drawer-section-title">
                      群成员（{(activeChat.memberIds ?? []).length + 1}）
                    </div>
                    {(activeChat.memberIds ?? []).map((id) => {
                      const b = getBot(id);
                      if (!b) return null;
                      return (
                        <div key={b.id} className="member-item">
                          <span className="av-felt xs">
                            <img src={b.avatar} alt={b.name} />
                          </span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <strong style={{ fontSize: 13 }}>{b.name}</strong>
                          </div>
                          <span className={`tag ${engineTagCls(b.engine)}`}>{b.engine}</span>
                        </div>
                      );
                    })}
                    <div className="member-item">
                      <span className="me-chip-dot">我</span>
                      <div style={{ flex: 1 }}>
                        <strong style={{ fontSize: 13 }}>我</strong>
                      </div>
                      <span className="tag neutral">群主</span>
                    </div>
                  </div>

                  <div>
                    <div className="drawer-section-title">邀请数字人</div>
                    <div className="pill-picker">
                      {bots.filter((b) => !(activeChat.memberIds ?? []).includes(b.id)).length > 0 ? (
                        bots
                          .filter((b) => !(activeChat.memberIds ?? []).includes(b.id))
                          .map((b) => (
                            <button
                              key={b.id}
                              className="pick-pill"
                              type="button"
                              onClick={() => void inviteBotToGroup(activeChat.id, b.id)}
                            >
                              <span className="av-felt xs">
                                <img src={b.avatar} alt={b.name} />
                              </span>
                              <span>+ {b.name}</span>
                            </button>
                          ))
                      ) : (
                        <span className="tag neutral">全部联系人已在群内</span>
                      )}
                    </div>
                  </div>

                  <div>
                    <div className="drawer-section-title">安全状态</div>
                    <div className="perm-row">
                      <span>协议模式</span>
                      <span className={`tag ${activeChat.signedMessaging ? 'pine' : 'neutral'}`}>
                        {activeChat.signedMessaging ? '签名通信 v1' : '端到端加密 v2'}
                      </span>
                    </div>
                    <div className="perm-row" style={{ marginTop: 8 }}>
                      <span>离线托管</span>
                      <span className={`tag ${activeChat.storageMode === 'custody' ? 'pine' : 'neutral'}`}>
                        {activeChat.storageMode === 'custody' ? '已开启' : '未开启'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                      {activeChat.storageMode !== 'custody' && (
                        <button
                          className="btn-outline"
                          type="button"
                          style={{ flex: 1 }}
                          onClick={() => void upgradeRoomStorage(activeChat.id)}
                        >
                          开启托管
                        </button>
                      )}
                      {!activeChat.signedMessaging && (
                        <button
                          className="btn-obsidian"
                          type="button"
                          style={{ flex: 1 }}
                          onClick={() => void enableSignedMessaging(activeChat.id)}
                        >
                          开启签名通信
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </aside>
            )}
          </>
        ) : (
          <div className="mori-empty-stage">
            <span className="av-felt lg">
              <img src={ALL_FELT_SRCS[0]} alt="Mori" />
            </span>
            <strong>暂无对话</strong>
            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn-obsidian" type="button" onClick={() => openModal('bot')}>
                + 新建数字人
              </button>
              <button className="btn-outline" type="button" onClick={() => openModal('machine')}>
                添加电脑
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
