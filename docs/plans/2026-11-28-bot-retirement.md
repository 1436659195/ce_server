# 数字人注销流程实施与验收

**Goal:** 取消数字人资料中的删除联系人入口，补全创建者注销流程及旧版本运行状态清理。

**Architecture:** ChatHub 的持久 retirement 标记是注销权威状态。Runtime 在注销时同步退出 router-worker 模式并等待现有停机流程完成；退群完成后才确认注销成功。保留历史、记忆、经验和项目文件。外部数字人仅撤销接入码及聊天接入，不承诺停止提供方进程。

**Tech Stack:** TypeScript、Bun、SQLite、React、Vitest。

## 1. 确定注销语义

- 仅经认证的创建者可注销本机数字人。
- 先持久化停止标记、禁用后台运行和撤销工具权限，再等待任务停止及在途入群结束，最后退出所有聊天。
- 停机或退群失败保留注销状态；提示重试，仅成功完成后从联系人列表隐藏。
- 注销后禁止接单、重新入群、初始化、修改权限和启用运行模式；旧名称保留停止标记。
- 启动时按持久注销标记禁用旧运行项并清理残留任务。逐数字人隔离失败，不能因一个清理错误终止 CE。

## 2. 后端回归与最小修复

Files: `test/bot-runtime-rpc.test.ts`, `src/cli/chat.ts`, `src/cli/bot-runtime/service.ts`, `src/cli/main.ts`。

1. 增加真实 ChatHub + Runtime 回归：注销移出 enabledBots、保留历史与记忆、等待停机、停机失败可重试、启动时兼容遗留状态。
2. `bun test test/bot-runtime-rpc.test.ts`，确认新增用例因原逻辑不完整而失败。
3. Runtime 增加专用 `retireBot`：同步持久化 legacy 模式并递增配置版本，复用 stopBot 清理任务、事件及待发回复。不要把一般权限变更改成永久禁用。
4. ChatHub 注销等待停机；attachBotRuntime 清理历史注销项并隔离失败，main 等待挂载完成。
5. `bun run typecheck`；`bun test test/bot-*.test.ts`，验证全部数字人回归。

## 3. 页面入口

Files: `../ce-platform-social/src/social/messages/BotProfileSheet.tsx`, `../ce-platform-social/src/social/messages/__tests__/BotProfileSheet.test.tsx`。

1. 更新已有资料页测试：删除入口不存在，注销确认、失败重试和创建者权限仍生效。
2. `bun run test -- src/social/messages/__tests__/BotProfileSheet.test.tsx`，确认测试在旧页面失败。
3. 移除删除按钮、hide 确认分支及该页面导入，更新本机注销说明，保留旧隐藏联系人的恢复兼容。
4. 跑资料页、联系人和注销 provider 相关用例，执行 typecheck、相关文件 lint 和构建。

## 4. 交付边界

只修改源码和测试，不操作真实数字人的注销、不清除用户数据。本次验收使用临时测试状态；记录部署与 APP 更新是否实际执行，不能把源码完成当成手机已更新。

## 5. 本次验证结果

- 新增 5 项后端回归，在旧实现分别复现：运行名单残留、未等待停机、停机失败误报成功、历史状态未清理、启动清理缺失。
- 后端 `bun run typecheck` 通过；`bun test test/bot-*.test.ts`：590 pass / 0 fail，42 个文件。
- 前端资料页、联系人、外部数字人、注销 provider 和添加页相关用例：46 pass / 0 fail。
- 前端 `bun run build` 通过，包含 TypeScript 检查、完整 src lint 和 Vite 生产构建；存在既有的大包体积提示。
- 未重新部署 CE，也未打包或安装手机 APK；现网与真实数字人状态未改动。
