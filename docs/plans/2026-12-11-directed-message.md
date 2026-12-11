# 私聊指令限定群发言实现计划

**目标：** 主人明确交代群内问候、询问进展或指定正文时直接执行，保留资料披露与撤回边界。

**架构：** msg_send 增加 instructionId，宿主只接受本轮真实主人私聊输入。独立临时表达上下文只读取该输入和加入群的公开目录，不读取前台草稿、记忆、历史或附件。独立表达生成的固定正文和目标作为本次授权，使用现有来源 invalidationRefs 保留指令撤回和版本依赖，再进入现有 outbox/flush/通信许可链路。

**技术：** TypeScript、Bun、SQLite，复用 RuntimeClient 和 SourcePolicy。

1. 在 test/bot-directed-message.test.ts 增加真实 Router 工具调用回归：明确指令成功、私密历史与前台草稿不进入独立上下文；先运行并确认功能缺失失败。
2. 在 messaging-tools.ts 增加指令入口说明与参数；在 directed-message.ts 定义隔离表达工具与规则；service.ts 验证输入身份、生成固定正文、创建受限来源后调用既有 messagingSend。
3. 增加目标不清、引用资料不是指令、非主人/Worker伪造、附件、撤回、成员变化、发送重试、并发幂等与重启回归。独立表达失败不得入队。
4. 执行新测试、既有 messaging/source/sharing/result 定向测试与 typecheck，审查差异和无新增注释。
5. 本地提交，同步 ce-without-jupyter 并验证；隔离路径构建，编写交接说明。不得替换或重启运行 CE，不推远端、不发群消息。本次不改 App。
