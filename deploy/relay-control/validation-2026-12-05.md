# 隔离集群验证记录（2026-12-05）

依赖使用 release-lock.json 的官方 v10.8.1 Linux amd64 包；SHA256 实际复核为 `74071c12c41e7cbb83c844fcbcd2f1adde578bbb9549be0cf18c0a3616e8b4ea`。二进制输出：`rqlited v10.8.1 linux amd64 go1.27.4 sqlite3.54.1`。

实际三个进程、独立临时磁盘目录、随机loopback HTTP/Raft端口。验证使用真实 `/db/request` 与 `/db/query`，不使用模拟Raft。v10 的 `-join` 需要Raft `host:port`，不采用旧HTTP URL写法。真实JSON的零 `rows_affected` 会被省略，客户端已按零变化解析并有回归测试。

同机顺序提交100个小文字事件、分布五个房间，每房间20条：p50 4.33ms，p95 5.53ms，最大9.98ms；三个进程RSS分别38,616 / 37,344 / 36,172 KiB。这是本测试机器的同机持久写基线，不代表跨机网络、生产磁盘或并发吞吐SLA。复现：`CE_RQLITED_BIN=/path/to/verified/rqlited bun scripts/benchmark-relay-control.ts`。

运行环境未安装系统服务、未连接实际部署实例。TLS/证书、备份恢复、跨故障域网络延迟与快照保留仍需部署环境验收；systemd参数已对照本版本 `rqlited -h`，未执行真实部署。

实际测试结果：`CE_RQLITED_BIN=... bun test test/messenger-control.test.ts test/messenger-relay-failover.test.ts test/messenger-quota-partition.test.ts`：7通过、0失败、25断言。覆盖真实三节点故障后正文恢复、同事件幂等、三个入口并发20/21额度、少数旧主拒绝读写、二节点失一拒绝、服务端已提交但响应丢失后重试仍只占一格。
