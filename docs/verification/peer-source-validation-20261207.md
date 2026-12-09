# Worker 启动超时的根因与验证

原先 12 条失败由 `bot-peer-service.test.ts` 的 11 条和 `bot-worker-slots.test.ts` 的 1 条组成。等待超时只是测试呈现，实际任务已被调度器停止。

## 根因

1. 测试构造的群消息没有当前要求的真实来源引用、作者信息和来源核验接口。普通群任务因此未通过 `groupObservationCurrent`，测试仍只等待 Worker 数量。
2. 补齐真实来源后，协作链路暴露出生产代码缺陷：`taskExecutionCurrent` 已验证协作请求和租约，又把宿主生成的协作来源记录当成普通 IM 消息验证。合成记录没有 IM 引用，合法协助任务被误停。

## 修复

- 测试按真实来源构造群消息，并使用具体身份、会话、纪元与消息引用核验；不增加等待时间、不关闭来源检查。调度后优先断言任务状态，使拒绝不再只显示为等待超时。
- 协作任务保留原租约、根任务和成员校验，另外检查协助端群会话、消息窗口以及合成来源的派生披露策略。
- 真实性核验追溯 `task.peer.rootSourceId` 的原人类消息，使用该消息所属 Bot 验证。同机任务使用根 Bot 的消息，跨机任务使用协助端本地收到的原消息，不伪造合成记录的作者或 IM 引用。
- 撤回、来源失效、群纪元改变、协作取消或披露许可失效后，已有 Worker 的后续工具操作仍被拒绝。

## 验证结果

下列测试使用临时 SQLite 和受控模型客户端，覆盖真实 Runtime 调度、任务和协作传输逻辑；没有调用生产模型、修改线上任务或重启 CE。

```sh
bun test test/bot-experience-flow.test.ts test/bot-router-contract.test.ts test/bot-experience-library.test.ts test/bot-experience.test.ts test/bot-worker-review.test.ts test/bot-claude-runtime.test.ts test/bot-router-outlet.test.ts test/bot-runtime-store.test.ts test/bot-router.test.ts test/bot-runtime.test.ts test/bot-automation-router.test.ts test/bot-group-runtime.test.ts test/bot-worker-slots.test.ts test/bot-peer-service.test.ts test/bot-worker-lifecycle.test.ts
```

305 通过、0 失败，1872 次断言。包含原先失败的全部用例，以及新增的缺少可信来源与跨机来源失效用例。

```sh
bun test test/bot-local-peer-source.test.ts
```

6 通过、0 失败，49 次断言，覆盖同机协作启动与五种来源／授权失效情况。

```sh
bun test test/bot-human-group-runtime.test.ts test/bot-peer.test.ts test/digital-person-messaging-bridge.test.ts test/bot-group-runtime.test.ts test/bot-group-members.test.ts
bun run typecheck
```

来源、群聊和通信桥接回归 79 通过、0 失败；类型检查通过。该组与上述大批次存在重叠，不重复计入 311 条专项测试总数。

生产修复前，补齐可信来源后的跨机首例仍因协助任务被拒绝而失败；修复后同一用例通过。

## 用户授权后的本机部署

已备份旧程序，构建并原子替换 Linux x64 二进制，再通过 `systemctl restart ce-daemon.service` 重启。新版本为 `v0.1.0-v3-experience-peer.20261207.1`，验收时 PID 为 `1519722`。

`daemon.json`、systemd MainPID 与 `/control/state.pid` 一致，`starting=false`、`running=true`、`wsConnected=true`。运行程序与磁盘新包 SHA-256 一致，确认仅一个 CE daemon。备份及部署回执位于 `dist/deploy/20261207-experience-peer/`；未改动托管启动参数。
