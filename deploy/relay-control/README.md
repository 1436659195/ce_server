# Relay 共识控制存储

CE 客户端仍只有一个守护进程。私有 Relay 池在启用多中继强一致模式时连接同一 rqlite 控制集群；本目录不自动安装、启动或迁移真实服务。

## 固定依赖与信任边界

- 固定版本：rqlite **v10.8.1**，Linux amd64，MIT。官方包、URL、SHA256 见 [release-lock.json](release-lock.json)。升级必须重新运行真实集群测试，不能只改版本字符串。
- 校验：`sha256sum rqlite-v10.8.1-linux-amd64.tar.gz`，必须等于锁文件中的值，再解包到单独版本目录。测试程序用 `CE_RQLITED_BIN` 指向验证后的 `rqlited`，不要求系统安装。
- 所有控制写使用 `/db/request?transaction&level=strong`，查询使用 `/db/query?level=strong`；不启用 queued writes、不请求 `weak`/`none`，控制服务失败时不回退本机计数。
- 官方说明 `linearizable` 读在包含 read replicas 时有特定 Raft 实现限制，因此此实现选经 Raft 日志的 **strong** 读。它提供本方案需要的线性一致性，代价是更多日志与磁盘操作。
- HTTP/Raft 只绑定私有网络，生产启用 TLS、节点证书校验与 API Basic auth。`RqliteControlStore` 拒绝远程明文 HTTP，仅放行本机测试地址。Basic凭据从0600文件读取，不放URL或源码。
- Raft index/控制索引不是密码学多数证明；客户端通过已认证的 Relay 控制接口验证已提交状态。本实现容忍节点故障与网络分区，不保证多数节点恶意时安全。

## Relay 接入

守护进程启动时调用 `configuredMessagingControl()`。环境配置：

```text
CE_RELAY_CONTROL_URLS=["https://control-a.internal:4001","https://control-b.internal:4001","https://control-c.internal:4001"]
CE_RELAY_CONTROL_AUTH_FILE=/etc/ce-relay/control-client.auth
```

凭据文件内容为 `user:password`，权限0600。设置URL却无法初始化控制服务时，启动失败；不能降级为各Relay独立20条。

将返回的 `MessagingControl` 注入 Relay 的消息/托管网关：

1. 手机/设备身份和房间权限由现有认证连接解析，不采用请求自报的owner。
2. 全离线文字使用 `await control.accept(ownerId,envelope)`；成功回执之前文字密文及其slot在同一事务经多数持久提交。其余Relay读取同一状态。
3. `pending(ownerId,roomId)` 用于向获授权自有设备重放密文。非成员托管不会获得群钥。
4. 验证设备当前会话、owner归属、custodyReady和指定digest后，再调 `ackCustody(ownerId,ack)`。只凭模型已读或设备上线不能释放。
5. `createRoom/commitRoom` 接受稳定opId、expectedVersion及下一状态；上层必须先校验成员/角色/签名和新epoch是否合法。相同opId不得更换含义，版本冲突需重新读取并重新决策。

`ControlStore` 的SQL批次是内部实现端口：mutation必须由持久幂等身份保护。响应丢失后可重投相同批次；不得通过此端口提交无幂等保护的“余额+1”之类语句。

本地 `LocalSqliteControlStore` 用于M1单节点和测试，提供同一事务模型，**没有节点故障接管保证**。现有设备在线心跳仍由托管网关认证；跨Relay成员/设备控制变更必须共用这一个逻辑控制域。

## 部署拓扑

- 1投票节点：本地持久提交，无Relay故障接管。
- 2投票节点：任一节点不可达时不能写；不宣称自动接管。
- 3投票节点：多数可达时接管；失去多数时新控制/离线配额失败，客户端保持pending。
- 其余Relay地址可为数据入口，不必一地址一投票节点。每个控制节点使用独立故障域及独立磁盘。

[rqlite.service](rqlite.service) 是待按机器地址及证书配置的systemd模板。首次三节点引导使用同一私有 **Raft host:port** 列表（`RQLITE_JOIN_ADDRS`，不带 `http://`）和 `bootstrap-expect=3`。`RQLITE_JOIN_USER` 必须对应认证文件中获授权加入集群的账号。之后按rqlite操作规范增减投票节点；不要在故障时清空旧data目录强制重新引导。证书、账号及设备owner授权由部署方配置，模板不生成占位密码。

## 验证

在隔离临时目录、随机本机端口运行，测试结束停止全部子进程并删除临时数据：

```bash
bun test test/messenger-control.test.ts
CE_RQLITED_BIN=/absolute/path/to/verified/rqlited bun test test/messenger-relay-failover.test.ts test/messenger-quota-partition.test.ts
```

未提供验证过的binary时，真实集群测试明确skip，不能用该次结果宣称M3已验收。测试包含：并发第20/21条、已确认正文随主节点故障恢复、单个旧主失去多数不能读写、二投票节点失去一个拒绝配额、提交结果未知的幂等重试。

## 缓存与日志保留

活动 `control_offline_events` 每(owner,room)不超过20个小文字密文。custody确认后事务置released并清空envelope，仅留digest/幂等身份；文件字节完全不进入控制数据库。

删除行内正文不等于立即从Raft历史、SQLite旧页或备份物理抹除。部署要配置并验证rqlite快照/日志压缩和备份有效期；使用本方案的密文缓存不得顺便开放无限历史查询。禁止手动改变rqlite管理的WAL/journal/synchronous参数。压缩与灾难恢复策略须在投产验收中用实际版本演练，原始密文的物理清除依赖日志及备份保留策略。
