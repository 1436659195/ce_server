import React, { useEffect, useMemo, useState } from 'react';
import { useDesktop } from '@/state/DesktopContext';
import type { BotPermissionMode, BotPermissionsInfo } from '@/types/mori';

const OP_LABELS: Array<{ key: keyof Pick<BotPermissionsInfo, 'read' | 'create' | 'edit' | 'delete' | 'execute'>; label: string; hint: string }> = [
  { key: 'read', label: '读取文件', hint: '查看工作目录内的文件内容' },
  { key: 'create', label: '新建文件', hint: '创建新文件' },
  { key: 'edit', label: '修改文件', hint: '改动已有文件内容' },
  { key: 'delete', label: '删除文件', hint: '删除工作目录内的文件' },
  { key: 'execute', label: '执行命令', hint: '在终端运行命令' },
];

const MODE_LABELS: Record<BotPermissionMode, string> = { deny: '禁止', ask: '每次询问', allow: '允许' };
const COMMANDER_LABELS: Record<BotPermissionsInfo['commanders'], string> = {
  owner: '仅创建者',
  members: '本群全部成员',
  selected: '指定成员',
};

/**
 * 数字人权限面板（联系人 → 资料 → 权限）：
 * - 读取 chat.botPolicy；仅 canManage（创建者）可编辑；
 * - 五项操作 deny/ask/allow + 指挥者范围；目录单独走 chat.botDirectory，不混入权限写入；
 * - workerAccessMode=full-access 时服务端把操作权限规范化为全权限：如实展示真实能力，
 *   开关置灰并说明，避免造成“已限制执行”的错觉。
 */
export const BotPolicyPanel: React.FC<{ botId: string }> = ({ botId }) => {
  const { getBot, botPolicyMap, loadBotPolicy, saveBotPolicy, changeBotDirectory } = useDesktop();
  const bot = getBot(botId);
  const policy = botPolicyMap[botId] ?? null;

  const [draft, setDraft] = useState<BotPermissionsInfo | null>(null);
  const [dirDraft, setDirDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void loadBotPolicy(botId);
  }, [botId, loadBotPolicy]);

  // 服务端策略到达/变化时重置本地草稿（保存后以服务端返回为准）
  useEffect(() => {
    setDraft(policy ? { ...policy.permissions, allowedPhoneIds: [...policy.permissions.allowedPhoneIds] } : null);
    setDirDraft(policy?.workDirectory?.path ?? policy?.permissions.directory ?? '');
  }, [policy]);

  const fullAccess = policy?.workerAccessMode === 'full-access';
  const canEdit = Boolean(policy?.canManage) && !fullAccess && !saving;
  const dirty = useMemo(
    () => Boolean(policy && draft && JSON.stringify(draft) !== JSON.stringify(policy.permissions)),
    [policy, draft],
  );

  if (!bot) return null;
  if (!policy) {
    return (
      <div className="mori-card">
        <div className="rule-row">
          <span style={{ color: 'var(--ink-3)' }}>正在读取权限信息…</span>
        </div>
      </div>
    );
  }

  const setMode = (key: 'read' | 'create' | 'edit' | 'delete' | 'execute', mode: BotPermissionMode) => {
    setDraft((prev) => (prev ? { ...prev, [key]: mode } : prev));
  };

  const togglePerson = (phoneId: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const has = prev.allowedPhoneIds.includes(phoneId);
      return {
        ...prev,
        allowedPhoneIds: has ? prev.allowedPhoneIds.filter((id) => id !== phoneId) : [...prev.allowedPhoneIds, phoneId],
      };
    });
  };

  const commitPolicy = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      await saveBotPolicy(botId, draft);
    } finally {
      setSaving(false);
    }
  };

  const commitDirectory = async () => {
    const dir = dirDraft.trim();
    if (!dir) return;
    setSaving(true);
    try {
      await changeBotDirectory(botId, dir);
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <div className="mori-card">
        <div className="mori-card-head">
          <h3>工作目录</h3>
          {policy.workDirectory ? <span className="tag neutral">独立数字人</span> : null}
        </div>
        <div className="perm-row">
          <span>当前目录</span>
          <code>{policy.workDirectory?.cwd ?? bot.perms.cwd}</code>
        </div>
        {policy.workDirectory && policy.canManage ? (
          <div className="rule-input-row">
            <input
              className="field-input"
              type="text"
              value={dirDraft}
              onChange={(e) => setDirDraft(e.target.value)}
              placeholder="设备内的绝对路径，如 /projects/demo"
            />
            <button className="btn-obsidian" type="button" disabled={saving || dirDraft.trim() === (policy.workDirectory?.path ?? '')} onClick={() => void commitDirectory()}>
              更新目录
            </button>
          </div>
        ) : (
          <div className="rule-row">
            <small style={{ color: 'var(--ink-3)' }}>
              {policy.canManage ? '该数字人不支持在此修改目录' : '仅创建者可以修改工作目录'}
            </small>
          </div>
        )}
      </div>

      <div className="mori-card">
        <div className="mori-card-head">
          <h3>操作权限</h3>
          <span className={`tag ${policy.canManage ? 'pine' : 'neutral'}`}>{policy.canManage ? '可管理' : '仅查看'}</span>
        </div>

        {fullAccess ? (
          <div className="rule-row">
            <small style={{ color: 'var(--amber)', lineHeight: 1.5 }}>
              该数字人当前以「本机全权限模式」运行：原生文件工具、终端与网络均可用，下列细分开关不构成限制。
              如需收紧，请先把运行模式切回受控模式再调整。
            </small>
          </div>
        ) : null}

        {OP_LABELS.map(({ key, label, hint }) => (
          <div key={key} className="perm-row">
            <span title={hint}>
              {label}
              <small style={{ display: 'block', color: 'var(--ink-3)', fontSize: 11.5 }}>{hint}</small>
            </span>
            {fullAccess ? (
              <span className="tag pine">允许（全权限模式）</span>
            ) : (
              <div className="seg-group" role="radiogroup" aria-label={label}>
                {(['deny', 'ask', 'allow'] as BotPermissionMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={draft?.[key] === mode}
                    className={`seg-opt ${draft?.[key] === mode ? (mode === 'allow' ? 'on pine' : 'on') : ''}`}
                    disabled={!canEdit}
                    onClick={() => setMode(key, mode)}
                  >
                    {MODE_LABELS[mode]}
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}

        <div className="perm-row">
          <span>
            谁能指挥它
            <small style={{ display: 'block', color: 'var(--ink-3)', fontSize: 11.5 }}>决定哪些人可以给数字人下指令</small>
          </span>
          {fullAccess ? (
            <span className="tag pine">{COMMANDER_LABELS[draft?.commanders ?? 'owner']}</span>
          ) : (
            <div className="seg-group" role="radiogroup" aria-label="谁能指挥它">
              {(Object.keys(COMMANDER_LABELS) as Array<BotPermissionsInfo['commanders']>).map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={draft?.commanders === c}
                  className={`seg-opt ${draft?.commanders === c ? 'on' : ''}`}
                  disabled={!canEdit}
                  onClick={() => setDraft((prev) => (prev ? { ...prev, commanders: c } : prev))}
                >
                  {COMMANDER_LABELS[c]}
                </button>
              ))}
            </div>
          )}
        </div>

        {draft?.commanders === 'selected' && !fullAccess ? (
          <div className="rule-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
            {policy.people.length === 0 ? (
              <small style={{ color: 'var(--ink-3)' }}>暂无可选成员</small>
            ) : (
              policy.people.map((p) => (
                <label key={p.phoneId} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
                  <input
                    type="checkbox"
                    checked={draft.allowedPhoneIds.includes(p.phoneId)}
                    disabled={!canEdit}
                    onChange={() => togglePerson(p.phoneId)}
                  />
                  {p.name || p.phoneId}
                </label>
              ))
            )}
          </div>
        ) : null}

        <div className="perm-row">
          <span>
            受控命令沙箱
            <small style={{ display: 'block', color: 'var(--ink-3)', fontSize: 11.5 }}>这台电脑是否支持对执行命令做受控限制</small>
          </span>
          <span className={`tag ${policy.commandSandbox ? 'pine' : 'neutral'}`}>{policy.commandSandbox ? '支持' : '本机不支持'}</span>
        </div>

        {!fullAccess && policy.canManage ? (
          <div className="rule-row">
            <small style={{ color: 'var(--ink-3)' }}>
              开启「执行命令」后，其余文件操作不能设为禁止；保存以服务端校验结果为准。
            </small>
            <button className="btn-obsidian" type="button" disabled={!canEdit || !dirty} onClick={() => void commitPolicy()}>
              {saving ? '保存中…' : '保存权限'}
            </button>
          </div>
        ) : null}
      </div>
    </>
  );
};
