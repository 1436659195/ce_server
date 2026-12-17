# Router 日志

本机数据目录的 `bot-runtime/router-detail.jsonl` 保存详细事件，默认路径为 `~/.ce/bot-runtime/router-detail.jsonl`。正常 Router 请求也会记录；每个事件立即落盘，可以在推理或工具尚未结束时检查已经提交的输入。`router-trace.jsonl` 继续保存每轮摘要，`router-diagnostics.jsonl` 保留异常诊断。

## 检查工具成功率

在 CE 源码目录运行下列命令。第二条可按数据目录、数字人和上线时间筛选，各选项均可省略。

```sh
bun scripts/bot-router-health.ts
bun scripts/bot-router-health.ts --dir ~/.ce --bot BOT_ID --since 2026-12-17T10:00:00+08:00
```

命令只读取本机最近两份轨迹摘要，输出统计值。`tools` 统计最近 100 次模型工具调用，每次重试单独计算。`firstDecision` 统计最近 100 个有决策调用的回合中，首次提交就成功的比例。宿主代交和被新消息取代的调用不计入分母。`superseded` 记录被取代的调用数，`dropped` 记录摘要截断的调用数和损坏的行数。样本不足 100 或有缺失时，`meets90` 为 `null`。工具成功只代表工具被正常调用，任务交付要另查 Worker 结果。

成功提交决策后，如果无需继续接话，宿主会主动停止多余生成。此时轮次可能显示 `interrupted`，以最终的 `finish.data.outcome=committed` 判断提交成功。

## 逐字核对

`request.data.instructions` 是本轮使用的完整系统指令，`request.data.tools` 是工具定义。`request.data.inputText` 保留传给运行适配器的原始输入文本，包括空白、顺序和转义；`request.data.input` 是同一输入的结构化视图。原文的字符数和 SHA-256 分别保存在 `instructionsChars` / `instructionsSha256`、`inputChars` / `inputSha256`。

这些内容记录应用交给模型运行适配器的输入。复用会话时，模型还具有该线程之前的上下文，需要按 `threadId` 串联历史事件；不能把本轮输入误当成新建空会话的全部历史。`sessionReused` 明确标记是否复用了会话。

凭据值会替换为脱敏标记，其他内容保留用于逐字对比。哈希对应脱敏前的原文，因此包含凭据时不能用脱敏后的文本直接验证原始哈希。超出日志上限的内容明确标记 `truncated`，不能据此宣称已记录完整原文。

## 事件

每行是一个 JSON 对象，带有 `id`（Router 轨迹编号）、`botId`、触发来源、输入编号、事件序号、`phase`、进程编号和时间。

| event | 内容 |
| --- | --- |
| request | 提示词、工具定义、原始输入、模型设置、会话及输入编号 |
| accepted | 运行适配器返回的线程和轮次编号 |
| tool_start | 工具开始执行，含参数和真实调用编号 |
| tool | 工具参数、返回值或错误、耗时、调用编号 |
| decision | 校验并提交的决定，包括完整回复及简短判断依据 |
| turn | 轮次状态、公开文本输出、用量和耗时 |
| nudge | 未提交有效决定后进入提醒重试阶段；其实际输入另记 request |
| failure | 轮次失败 |
| finish | 最终结果：committed、superseded 或 failed |

不采集模型的私有推理条目。`decision` 只记录模型通过业务工具明确提交的决定和简短依据。

## 查看

```sh
tail -f ~/.ce/bot-runtime/router-detail.jsonl
```

安装了 jq 时，可以按数字人或单次轨迹筛选：

```sh
jq 'select(.botId == "BOT_ID")' ~/.ce/bot-runtime/router-detail.jsonl
jq 'select(.id == "ROUTER_TRACE_ID")' ~/.ce/bot-runtime/router-detail.jsonl
jq -r 'select(.id == "ROUTER_TRACE_ID" and .event == "request") | .data.inputText' ~/.ce/bot-runtime/router-detail.jsonl
```

日志仅 CE 运行用户可读写（文件权限 `0600`），按 16 MiB 轮转，保留当前文件与一个 `.1` 备份。单事件最多 8 MiB，超限时保留截断标记及请求原字符数、哈希。删除数字人时一并清理其当前及轮转日志，保留其他数字人的记录。日志写入失败不会改变派工、消息交付或重试结果。

新增日志只覆盖启用后的对话，不能补还原先前未记录的完整输入。
