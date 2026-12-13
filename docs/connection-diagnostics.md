**CE without Jupyter 连接检查与诊断日志，2026-12-13**

本轮确认主连接存在握手/注册阶段可无限等待的缺口，已补15秒期限；同时补齐持久连接诊断日志。现有日志不足以认定用户某台机器偶发断线的具体根因，以下区分代码事实和待验证风险。本轮修改仅在源码工作树，未部署、构建或重启在线服务。

**核实对象与实际链路**

- 工作树：`ce-server-repo/.task-native-pty`，分支`ce-without-jupyter`，基准HEAD `5f436362c616fdfe4f418ab278eb8a0ea549188d`；开始检查时干净。本轮远端只读查询HEAD为`ef8e1d82ffe94142aed0103301c5d2d872e4d10c`，不可把远端旧版本当本地源码。
- 检查时CE new：PID2230304，2026-12-13 11:58:23启动，Bun直接运行该工作树`src/cli/main.ts --daemon`；HOME为工作区内`.task-ce-new-home`。修改前所查入口、心跳、远程通道、PTY及远程Shell源码mtime/ctime均早于启动；没有热重载参数。不能用Bun可执行文件哈希代表业务版本。
- 实际终端路径：App或发起端CE → WebSocket中继 → 被控端CE → 本地IPC → 独立pty-host → Linux/macOS PTY或Windows ConPTY → Shell。此路径不依赖SSH或Jupyter，源码中仍有部分旧注释。
- 本机中继由主工作树的`ce-relay.service`运行，PID3797454；不是目标分支新启动的中继。本轮审查前两工作树`src/relay/server.ts`、`hub.ts`逐字相同；这不等于证明长期运行的中继进程已加载此刻全部磁盘源码。

**现有看门狗和恢复边界**

| 层级 | 检测与参数 | 恢复与边界 |
| --- | --- | --- |
| CE到中继 | `heartbeat.ts`每30秒ping，收到pong归零；已有2次未答时下一tick terminate | 正常调度下失联约60–90秒发现；close后2/4/8/16/30秒退避，注册成功重置2秒。睡眠和事件循环阻塞期间不保证墙钟时限 |
| 中继到每条WS | `relay/server.ts`同样默认30秒/2次，超时terminate | 通知其他端cliLeft/phoneLeft；检测的是该段WS，不能证明Shell命令可用 |
| 数字人远程通道 | `remote-peer.ts`连接15秒、握手确认RPC15秒；同样有到中继的WS心跳 | 中继可回pong而目标业务仍可无响应；收到offline/closed后旧命令结果未知。`remote-shell.ts`下次开会话会先清理旧终端，不会无损续跑或自动重放命令 |
| PTY | `pty-client.ts`默认连接预算5秒、请求10秒；退出事件直推，`main.ts`每60秒对账 | PID活着不代表IPC或PTY健康。请求超时不重启卡死宿主；连接预算也未覆盖单次socket connect永久不返回的情形 |
| 进程监督 | 仓库有`scripts/watchdog.sh`，预期每分钟HTTP探测，连续3次失败重启relay；systemd可在退出后重拉 | 本机`ce-relay-watchdog.timer`无FragmentPath且inactive，`WatchdogUSec=0`；中继Restart=always、主CE Restart=on-failure，均不等于业务看门狗。未确认所有其他机器的部署 |

补充检查到本地App源码的`MachineRecoveryMonitor`：约6秒一轮、2.5秒listTerminals探活，首次失败触发重连，15秒后显示离线但继续恢复；原生Android另有30秒WS ping。未核实用户安装APK版本，因此不把该源码行为当作已部署事实。

**按影响排序的发现**

1. **P1，已证实并修复：建立/注册可能永久卡住。** 原`src/cli/main.ts`未设握手/注册期限，`src/cli/heartbeat.ts:34`明确跳过CONNECTING；WS已开但不发registered时，协议pong也无法证明注册成功。新增`src/cli/relay-registration.ts:6`从尝试开始计时15秒，`main.ts:1727`接入，未完成则终止并交既有退避重连；成功/关闭撤销计时器，停止期间不再新建连接。隔离真实daemon已复现并验证恢复。
2. **P2，已证实的健康语义缺口，保留行为并补日志。** `src/cli/main.ts:1276`的listTerminals在PTY读取重试仍失败时退化为空列表，`main.ts:1323`最终仍可返回`ok:true`。这会把“PTY不可用”与“没有终端”混淆；新增`pty.list_unavailable`记录，建议后续改为结构化degraded状态，探活分别确认CE与PTY。`src/cli/pty-client.ts:173`的单次socket连接未单独设期限，也不受外层预算严格约束。
3. **P2，已证实的恢复边界。** `src/cli/bot-runtime/remote-shell.ts:157`连接中断后结束旧会话，`:366`下一次open清理重建。连接恢复不等于原命令已停止或结果可恢复。此次记录会话、操作编号及命令是否进行中，不自动重试可能产生副作用的命令。
4. **P2，条件风险。** `src/relay/hub.ts:277`与`:319`同cid或同phoneId新连接会替换旧路由，旧WS可能仍可ping/pong；复制identity或跨实例复用授权时可能表现为“连接活着、业务无响应”。同一运行时有远程授权占用保护（`src/cli/bot-runtime/service.ts:2942`），不能据此断言本次发生了并发抢占。
5. **P2，容量与流控风险。** PTY历史环有512KiB上限，但`src/cli/pty-host.ts:144`的IPC write未处理背压，WS send未检查bufferedAmount；`src/relay/hub.ts:423`与`:445`的cliBuffer/phoneBuffer没有字节上限，定向缓冲仅按500条限制（`:63`）。大量输出或长期离线可能积压；没有运行证据证明本次发生OOM或因此断线。

**本轮日志设计**

默认目录是运行账号的`~/.ce/diagnostics/`；Windows为`%USERPROFILE%\.ce\diagnostics\`。CE new加载后对应：

`ce-server-repo/.task-ce-new-home/.ce/diagnostics/`

| 文件 | 内容 |
| --- | --- |
| `connections-ce.jsonl` | CE到中继、配对、远程授权通道、PTY客户端与远程会话状态 |
| `connections-pty-host.jsonl` | 独立PTY宿主启动、就绪、退出 |
| `connections-relay.jsonl` | 中继端注册、接入、拒绝、心跳判死、错误与关闭；须中继也部署此次源码后才生成 |

每组固定“当前文件+`.1`至`.4`归档”，单文件5MiB，总计最多约25MiB；三组都运行时诊断日志合计约75MiB。满后淘汰最旧归档，不按启动次数新建日志。超大字符串截断，超大整条记录保留关联摘要，不能突破单文件限制。每组件仅一个固定启动元数据文件和至多一个固定临时文件，正常写完清除临时文件；强制退出也不会按runId留下无限文件。

事件含UTC ISO时间、机器标识、PID、启动时间、runId、序号和连接编号；新启动记录previousRunId。包含握手/注册、WS打开/关闭码/原因、错误、超时、重连延迟、远端离线、PTY超时、会话结果未知和监督环境标识。启动、断线、错误等关键事件同步append并fsync，普通ping/pong不逐条写，写入失败每30秒最多告警一次且不让连接逻辑抛错。监督标识来自环境，不冒充已核实的外部监督状态。

新结构化日志不保存消息正文、命令、PIN、票据、token、密钥或完整带参数URL；错误/关闭原因再做脱敏与长度限制。日志文件创建权限0600、目录0700；Windows访问权限仍受运行账号及父目录ACL约束。

重启继续追加同一文件集，不主动清空最近历史。SIGKILL或断电不保证有退出事件，下一次启动仍可关联上一run；有限容量会正常淘汰最早历史，应在下次故障后及时取证。旧`ce.log`、`relay.log`不由本模块改写或迁移，新策略只管理上述诊断文件。

**现有运行证据与归因限制**

- 主工作树`relay.log`第10791、10793、10795行分别有12月13日03:27:21、03:34:59、10:03:58“心跳判死”。旧记录缺cid/sid/角色/关闭原因，不能定位到用户指定机器，也不能区分App端和机器端。
- 当前CE new stdout日志位于`.task-local-ce-new-update/restart-no-turn-cap-20261213-24106c1/daemon.log`；读取时有多次手机离开/重新配对，未见CE到中继断开、心跳超时或中继错误。日志无逐条时间戳，不能据此推导具体网络原因。
- 没有目标机器和故障时间，也未读取Windows端故障日志。休眠、网络切换、代理空闲超时、输出阻塞、宿主挂死等目前均为待日志验证的假设。

**验证**

隔离HOME、工作目录和临时目录均在授权工作区；仅连接127.0.0.1测试中继，没有主动断开生产连接。

- 原新增测试先失败，补实现后通过；CONNECTING和OPEN但未注册均受期限约束，成功/关闭正确撤销计时器。
- 独立daemon真实接本地中继：1012关闭码与原因落盘，记录2秒退避并重新注册；SIGINT后再启动，旧日志前缀保留、previousRunId正确、旧ce.log标记保留。
- 实际15秒不回registered后，终止旧连接并自动重连成功。
- 两个独立进程跨重启做小阈值轮转：固定5文件、总容量不超阈值、最旧记录淘汰、超大记录变摘要、没有按启动新增元数据；另验证凭证脱敏和不可写目录降级。
- 中继侧真实沉默WS触发心跳判死，日志含机器cid及一致的连接编号，关闭与注册可关联。
- 连接、PTY、远程任务等13个测试文件共104项通过；TypeScript检查通过。未做Windows真机断线复现，未构建发布包。

上线条件：源码实例需重启后加载；编译版CE需先构建分发并重启；中继端日志还需同步此分支修改至实际中继部署。此次没有执行这些上线步骤。

收尾核对：CE new/PTY宿主/中继/主CE仍分别为PID2230304/2230332/3797454/2228439，启动标识未变；真实CE new的诊断目录尚未生成，与“尚未加载本轮修改”一致。
