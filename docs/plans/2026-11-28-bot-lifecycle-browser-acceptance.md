# 数字人网页生命周期实测

2026-11-28，使用最新未提交源码、真实 Codex 模型，从网页完成创建、交互、注销。独立中继、Jupyter、CE 状态和 provider 目录运行在隔离环境；生产 CE 保持 PID 205777，连接中继正常。

## 网页操作及结果

1. 网页粘贴测试机器连接码、输入 PIN，连接成功。
2. 按六步入职表单创建“生命周期验收1128”，实际初始化 Router 和 Worker；进入私聊。
3. 发送聊天，得到正确暗号；偏好、暗号实际存入两条记忆。文件任务读取项目源文件、创建并核验结果；上传附件并收到首行内容；保存一条 30 分钟后的提醒。
4. 返回列表、刷新、重新进入，历史正常。资料页只有“注销数字员工”，无删除联系人按钮。
5. 首轮注销发现兼容问题；修复后在隔离 CE 重启时恢复清理，网页重试完成。继续检查发现临时线程日志漏记与注销后停留旧聊天页，均添加失败回归后修复。
6. 使用修复后的源码，重新从网页创建“生命周期复验1128”，再次完成真实聊天、两条记忆、一次性提醒、附件读取及项目文件创建。
7. 发起另一个任务：实际执行 `sleep 90`，等待结束才创建停止验收文件。确认任务处于 running，系统中存在测试 sleep 进程后，从私聊资料页确认注销。注销一次成功，自动返回消息列表；该进程已结束，停止验收文件没有产生。
8. 刷新网页并重启隔离 CE，再次检查：联系人、私聊、群钥和群注册均为空，无“同步消息”转圈或重试错误，数字人没有复活。

## 第二轮清理证据

- 注销前：3 条用户消息、2 个卷宗、2 个任务（一个完成、一个运行中）、2 次 Worker 执行、1 个上传附件、2 条记忆、1 个启用提醒，完整归属清单含 10 个 provider 会话。
- 注销后：按 bot_id 查询的全部业务表均为 0，包括 FTS、记忆事件和收据、自动事件；只有不含业务正文的删除屏障保留。
- 10 个会话在 provider 数据库各已知归属字段下的记录均为 0，包括日志、队列、线程历史、附件、目标和记忆。对应会话文件和 CE 专属目录均不存在。
- 解密读取隔离中继的持久文件，房间数与消息数均为 0。
- 项目文件逐一比对 SHA-256，源文件与已完成成果均保持不变。
- 隔离 CE 重启后再次执行同一残留审计，全部通过。

## 本轮修复

- `session-cleanup.ts` 适配真实 Codex 数据库的时间戳、队列版本和历史投影触发器，匹配完整 SQL；同名改写及未知触发器仍拒绝。队列条目先删，版本记录后删，避免触发器重新生成记录。
- `service.ts` 在模型轮次开始前持久记录入职探测、Router 和后台记忆的临时线程。临时线程虽然没有 transcript，仍会产生 provider 日志，必须纳入精确清理。
- 前端 `GroupChatPanel.tsx` 保留已打开资料页所需的数字人身份，直到注销完成回调执行；联系人先被移除时不会提前卸载资料页，成功后能正常退出私聊。

历史未记账的临时线程无法可靠追溯数字人归属，此次没有增加按项目目录猜测删除的逻辑。首轮隔离环境中暴露的旧残留随测试环境统一销毁，第二轮验证的是完整记账后的自动清理。网页实测覆盖 Codex 数字人，CC 通过既有适配器及新增初始化记账回归，未另做 CC 网页全流程。

## 回归及证据

- 后端完整 Bot、groups、relay、bridge：710 pass / 0 fail（49 个文件）。
- 本轮前端三个相关测试文件：24 项通过；前端生产构建通过（TypeScript、ESLint、Vite）。后端 TypeScript、两仓库 diff check 通过。
- [交互截图](../verification/bot-lifecycle-20261128/02-interaction.png)、[注销确认](../verification/bot-lifecycle-20261128/04-retire-confirm.png)、[运行中任务](../verification/bot-lifecycle-20261128/06-recheck-running.png)、[注销后列表](../verification/bot-lifecycle-20261128/07-retired-list.png)、[刷新与重启后](../verification/bot-lifecycle-20261128/08-refreshed-after-restart.png)。
- [注销前计数](../verification/bot-lifecycle-20261128/recheck-before.json)、[注销后审计](../verification/bot-lifecycle-20261128/recheck-after.json)、[中继审计](../verification/bot-lifecycle-20261128/relay-after.json)、[任务进程检查](../verification/bot-lifecycle-20261128/stopped-processes.json)、[浏览器状态](../verification/bot-lifecycle-20261128/browser-after.json)、[服务状态](../verification/bot-lifecycle-20261128/service-health.json)。证据不含 PIN、连接码、令牌或认证配置。

本次未提交、未部署生产，未操作真实数字人。测试进程已全部停止，测试子进程为 0，临时环境与认证副本已删除；生产 CE 仍为 PID 205777 且中继在线，见[测试环境清理结果](../verification/bot-lifecycle-20261128/cleanup.json)。
