import type { BotAutomationItem } from '@/types/mori';

/** 后端 AutomationSchedule 的前端形状（chat.botRuntime → automations[].schedule） */
export interface AutomationScheduleShape {
  kind?: string;
  at?: string;
  everyMs?: number;
  anchorMs?: number;
  expr?: string;
  timezone?: string;
  topic?: string;
  taskId?: string;
}

export interface RawAutomationItem {
  id: string;
  name: string;
  schedule?: AutomationScheduleShape;
  status?: string;
  revision: number;
  error?: string;
}

/** 把后端 schedule 结构翻成用户可读的一句话（不泄露技术黑话） */
export function describeAutomationSchedule(schedule?: AutomationScheduleShape): string {
  if (!schedule) return '周期运行';
  switch (schedule.kind) {
    case 'at':
      return schedule.at ? `定时：${schedule.at}` : '定时运行';
    case 'every': {
      const ms = schedule.everyMs ?? 0;
      if (ms % 3_600_000 === 0 && ms > 0) return `每 ${ms / 3_600_000} 小时`;
      if (ms % 60_000 === 0 && ms > 0) return `每 ${ms / 60_000} 分钟`;
      if (ms > 0) return `每 ${Math.round(ms / 1000)} 秒`;
      return '周期运行';
    }
    case 'cron':
      return schedule.expr ? `计划（${schedule.expr}${schedule.timezone ? ` · ${schedule.timezone}` : ''}）` : '计划任务';
    case 'event':
      return schedule.topic ? `事件触发：${schedule.topic}` : '事件触发';
    default:
      return '周期运行';
  }
}

/** chat.botRuntime 的 automations → 界面模型；保留 id/revision/status 供开关请求回传 */
export function mapAutomations(items?: RawAutomationItem[] | null): BotAutomationItem[] {
  return (items ?? []).map((a) => ({
    id: a.id,
    name: a.name,
    schedule: describeAutomationSchedule(a.schedule),
    status: a.status === 'enabled' ? 'enabled' : a.status === 'paused' ? 'paused' : 'completed',
    on: a.status === 'enabled',
    revision: a.revision,
    error: a.error,
  }));
}

export interface AutomationToggleItem {
  id: string;
  revision: number;
  enabled: boolean;
}

export interface AutomationToggleResult {
  ok: boolean;
  error?: string;
  automations?: RawAutomationItem[];
}

const REVISION_CONFLICT_HINT = '版本已变化';

/**
 * 定时开关的完整编排：提交 → 版本冲突时重取最新 revision 后用同一 requestId 重试一次
 * （同一逻辑请求保持同一 requestId；本地绝不只翻转开关冒充成功）。
 */
export async function toggleAutomationWithRetry(
  deps: {
    toggle: (item: AutomationToggleItem, requestId: string) => Promise<AutomationToggleResult>;
    fetchLatest: () => Promise<AutomationToggleItem[] | null>;
  },
  item: AutomationToggleItem,
  requestId: string,
): Promise<AutomationToggleResult & { conflictRetried?: boolean }> {
  const first = await deps.toggle(item, requestId);
  if (first.ok) return first;
  if (!(first.error ?? '').includes(REVISION_CONFLICT_HINT)) return first;
  // 版本冲突：重取最新 revision 再提交一次
  const latest = (await deps.fetchLatest())?.find((a) => a.id === item.id);
  if (!latest) return { ok: false, error: first.error ?? '定时任务状态已变化，请刷新后重试' };
  const second = await deps.toggle({ ...item, revision: latest.revision }, requestId);
  return second.ok ? { ...second, conflictRetried: true } : second;
}
