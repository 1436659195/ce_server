# 群共享进展终态同步 Implementation Plan

**Goal:** 将已公开任务的真实状态同步到群，私聊补充不泄漏，修复现有陈旧记录。

**Architecture:** CE 保留原有任务执行授权检查。跨窗口输入后仅基于已发布活动更新状态，沿用原公开标题、摘要、来源；不导出新私聊问题、结果或摘要。APP沿既有活动revision投影刷新。

**Tech Stack:** TypeScript、Bun、SQLite、现有签名IM活动事件。

1. 在 `test/bot-human-group-runtime.test.ts` 先复现公开任务收到私聊后无法发布completed/cancelled、重连恢复以及stopping/recovering误报cancelled；运行观察失败。
2. 修改 `src/cli/bot-runtime/service.ts`：跨窗口只更新已公开记录状态；私聊正文继续隔离；停止/恢复过渡期保留非终态；重连后按持久化真实任务补同步。
3. 使用真实GroupBlackboardService/Store与APP投影验证完成、取消、离线重试、SQLite重开、加密缓存恢复、历史乱序，确认不复活旧running。
4. 运行CE和APP定向回归与类型检查，核对仅本次diff，保留历史未提交群治理修改。
5. 备份并构建开发机CE，采用既有独立launcher与空闲重启流程；同步本地ce-without-jupyter，禁止推送/生产部署。实际共享活动通过正常签名发布修正，不改真实任务状态、不清空历史。
6. 输出身份映射、根因、校验结果及尚待手机实测限制。

本工单已授权自主修复，直接逐项实施，不增加审批或派生任务。
