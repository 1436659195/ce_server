# 群协作第二、三阶段验收记录（2026-12-06）

## 交付范围

依据 `ce-platform-social/docs/group-chat-collaboration-design.html` 的第二、三阶段，以及 [实施计划](../plans/2026-12-06-group-collaboration-phase23.md) 完成开发。操作入口和使用边界见 [使用说明](../group-collaboration-phase23.md)。第四阶段不在本轮范围内。

| 阶段 | 本轮实现 |
| --- | --- |
| 第二阶段 | 加密共享黑板四区、最多三个活动任务卡、能力名片、静默会审、机器和权限门禁、可办/部分可办/只读探路/不可办、主人确认、两轮讨论上限、明确协调者、依赖闭包、持久回执与重连恢复 |
| 第三阶段 | 对接普通 Runtime 任务及原权限和三个执行槽、跨宿主执行、租约和目标版本隔离、真实退出屏障、完成证明与交付重试、加密成果文件、独立只读异构复核、依赖释放、唯一协调者汇总、已验收公开经验反哺 |

通讯底座仅搬运通用加密应用正文和附件，不依赖数字人、模型或群协作状态机。内部应用消息不进入聊天气泡、普通未读、预览或模型聊天历史。signed 和 legacy 加密路径均支持；应用状态使用各自可信来源和持久投影恢复。

## 最终自动化验证

| 检查 | 命令/范围 | 最终结果 |
| --- | --- | --- |
| 后端全量 | `bun test`，181 文件 | 1669 通过，8 跳过，0 失败；8329 次断言；240.74 秒 |
| 后端协作联合 | service、store、encrypted、assets、runtime、work-store、model 七文件 | 88 通过，0 失败；499 次断言 |
| 后端类型 | `bunx tsc --noEmit` | 通过 |
| 前端完整脚本 | `npm test`，含通讯、工作台和群协作 | 160 通过，0 失败；857 次断言 |
| 前端协作复跑 | `npm run test:collaboration` | 33 通过，0 失败；240 次断言 |
| 前端生产构建 | `npm run build`（含类型检查） | 通过；保留既有大 chunk 提示 |
| 独立质量复审 | 最后一轮定向验证 | 77 通过，0 失败；347 次断言；无剩余已知重要问题 |

这些定向统计与全量统计有交集，不可相加作为独立测试数量。最终后端日志为 `.task-group-phase23/backend-final-green.log`；前端为 `frontend-final-regression.log`、`frontend-final-build.log`；联合为 `phase23-final-integration.log`。此前开发中的失败日志不是最终结论。

## 整链与界面验证

- 手机真实 GroupEngine → 真实 Relay Hub → CE MessengerEngine/协作 Service → 手机 Projector：signed、legacy 两条加密路径，共 2 项、143 次断言，纳入前端脚本。
- 两个独立 MessagingHost、独立数据库、真实 Hub、真实 Runtime 和 Bridge：两独占工作区分工，A 执行后 B 读取加密文件复核，再 B 执行由 A 复核，唯一协调者汇总，主人解密两个成果附件；覆盖消费者重启及不重复交付。共 2 项、121 次断言，纳入后端联合及全量。
- 旧目标迟到结果、撤回来源、权限和成员、等待依赖、租约过期、副作用未知、完成后传输失败、ACK 丢失及后台任务重试均有针对性覆盖。
- 浏览器合成场景检查 320×740、390×844：四区、多卡、部分确认、创建表单可用，无横向溢出。截图保存在 `.task-group-phase23/frontend/.tmp/phase23-mobile-{320,390}.png`。

整链中的模型和项目工具是确定性实现，两个宿主运行于同一物理主机；这验证真实通讯与 Runtime 接线，不代表真实付费模型或物理多机已验收。

## 可安装产物

- CE 版本：`0.1.0-v3-group-collaboration.20261206.1`。五平台产物位于 `ce-server-repo/dist/`：Linux x64/arm64、macOS x64/arm64、Windows x64；附 `sha256.txt`。交叉编译完成，五个校验和一致；未在其它操作系统实际运行。
- Android：`ce-platform-app-v3/releases/agent-net-v3-2026-12-06-group-collaboration.apk`，附 `.sha256`。包名 `app.codingeverywhere.appv3`，versionCode `28`，versionName `3.4.0-20261206-group-collaboration`；6,166,098 字节。
- APK SHA-256：`958f8ecf93b8d824634ef834311e2a65a720ea22e917f9be8d28d043bb161494`。
- Gradle 构建成功，v1/v2 验签成功，证书与 v27 一致，支持覆盖安装；ZIP CRC 完整，APK 内 65 个前端文件与已构建 dist 逐字节一致。旧包保留。

产物不等同于部署：本轮不重启 CE/Relay、不安装手机。使用本轮协作功能时，手机、参与协作的 CE 和 Relay 均需更新；Relay 需要新的应用密文大小限制。只替换手机不能启用完整协作链路。

## 剩余现场验收与限制

更新后，用真实模型、手机和不同机器验证：主人建卡→会审→确认→跨机执行和文件复核→统一汇总；然后检查断网重连、运行中修改/取消目标、真实操作系统权限、手机成果查看及原工作台常用操作。

复核工具直接支持文本、JSON 和图片；不可读取的格式会明确阻塞。公开摘要最多 4000 字，检查项最多 20 条且每条 500 字，超限时 Worker 收到可修正错误。没有符合条件的异构成员时，不宣称完成独立异构复核。测试中的 8 项跳过未计入已通过项。

源码通过隔离快照与 baseline SHA 检查集成，仅回写本轮变化；原有未提交修改保留。集成清单位于 `.task-group-phase23/integration-manifest.json`，原文件备份位于 `integration-backup/`；安装包和二进制另以原子文件替换交付。无生产数据迁移。
