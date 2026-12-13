import type { CeDaemonState, CeServiceStatus } from '@/types/mori';

/**
 * 后台服务启动状态 → 界面提示的纯映射。
 * 文案集中在这里，保证「启动失败 / 启动超时 / 连不上中继 / 服务未运行」互相区分、
 * 通俗不带黑话，且正常路径（running + 中继已连）恒为 null，不误报。
 */
export type ServiceNoticeKind = 'starting' | 'start-failed' | 'timeout' | 'relay' | 'down';

export interface ServiceNotice {
  kind: ServiceNoticeKind;
  title: string;
  detail?: string;
  retryable: boolean;
  /** severe=true 用红色警示样式；mild 信息性提示 */
  severe: boolean;
}

/** 中继连续失败的探测次数阈值：2.5s 轮询 × 3 ≈ 7.5s，慢启动/中继慢连不误报 */
export const RELAY_FAIL_POLLS = 3;

export function deriveServiceNotice(
  daemon: CeDaemonState | null,
  status: CeServiceStatus | null,
  relayFailPolls: number,
  userStopped: boolean,
): ServiceNotice | null {
  if (!daemon) return null; // 首次探测尚未完成，不提示（防闪现）

  if (daemon.running) {
    if (daemon.wsConnected === false && relayFailPolls >= RELAY_FAIL_POLLS) {
      return {
        kind: 'relay',
        title: '本机后台服务已启动，但暂时连不上中继服务器',
        detail: '服务本身正常，消息收发依赖中继服务器。可检查本机网络后重启服务重试。',
        retryable: true,
        severe: false,
      };
    }
    return null; // 服务运行中（中继慢连或状态未知都不打扰）
  }

  // —— 服务未运行 ——
  // 用户主动停止：不提示，除非随后出现了真实的失败/超时状态
  if (userStopped && status?.phase !== 'start-failed' && status?.phase !== 'timeout') {
    return null;
  }
  if (status?.phase === 'start-failed') {
    return {
      kind: 'start-failed',
      title: '本机后台服务没启动成功',
      detail: status.detail ?? daemon.error ?? 'Mori 的本机服务进程未能启动，列表与消息不会刷新。可点击「重试启动」再试一次。',
      retryable: true,
      severe: true,
    };
  }
  if (status?.phase === 'timeout') {
    return {
      kind: 'timeout',
      title: '本机后台服务启动超时',
      detail: status.detail ?? daemon.error ?? '等待较久仍未就绪。首次启动可能较慢，可稍后点击「重试启动」。',
      retryable: true,
      severe: true,
    };
  }
  if (status?.phase === 'starting') {
    return {
      kind: 'starting',
      title: '正在启动本机后台服务…',
      detail: '首次启动可能需要一点时间，请稍候。',
      retryable: false,
      severe: false,
    };
  }
  // 没有任何启动跟踪状态（状态接口尚未返回 / 浏览器 dev 模式）：按“服务未运行”通用提示
  return {
    kind: 'down',
    title: '本机后台服务未运行',
    detail: daemon.error ?? 'Mori 依赖本机后台服务读取数据。点击「重试启动」可尝试重新启动。',
    retryable: true,
    severe: true,
  };
}
