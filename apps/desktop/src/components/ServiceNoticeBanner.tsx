import React, { useEffect, useState } from 'react';
import { useDesktop } from '@/state/DesktopContext';

/**
 * 本机后台服务启动状态提示条：启动失败 / 超时 / 连不上中继时给出通俗原因与重试入口。
 * 绝对定位悬浮在标题栏下方，不改变三栏布局；一切正常（null）时完全不渲染。
 */
export const ServiceNoticeBanner: React.FC = () => {
  const { serviceNotice, retryServiceStart, restartService } = useDesktop();
  const [dismissedKind, setDismissedKind] = useState<string | null>(null);

  const kind = serviceNotice?.kind ?? null;
  useEffect(() => {
    // 提示类型变化（如失败→启动中→就绪）时重置手动关闭状态
    setDismissedKind(null);
  }, [kind]);

  if (!serviceNotice || dismissedKind === serviceNotice.kind) return null;
  const { title, detail, retryable, severe } = serviceNotice;

  const handleRetry = () => {
    if (serviceNotice.kind === 'relay') {
      // 服务本身活着：重启本机服务以重建中继连接（终端保持在线）
      void restartService();
      return;
    }
    void retryServiceStart();
  };

  return (
    <div className={`service-notice ${severe ? 'severe' : 'mild'}`} role="alert" data-kind={serviceNotice.kind}>
      <div className="service-notice-text">
        <strong>{title}</strong>
        {detail ? <small>{detail}</small> : null}
      </div>
      <div className="service-notice-actions">
        {retryable && (
          <button className="btn-outline service-notice-retry" type="button" onClick={handleRetry}>
            {serviceNotice.kind === 'relay' ? '重启服务重连' : '重试启动'}
          </button>
        )}
        {!severe && (
          <button
            className="circle-icon-btn service-notice-close"
            type="button"
            title="暂时关闭提示"
            aria-label="暂时关闭提示"
            onClick={() => setDismissedKind(serviceNotice.kind)}
          >
            ×
          </button>
        )}
      </div>
    </div>
  );
};
