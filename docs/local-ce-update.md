# 本机 CE 更新与精准重启

在工作区 `/data/AI-project/personal_xm/coding_everywhere_v2` 中，常用命令是：

```sh
python3 ce-server-repo/scripts/update-local-ce.py --apply
```

脚本构建主工作树当前源码，包含未提交的源码修改，需要 root、已有 Bun 和 node_modules。调用前核对当前提交、未提交改动及预期更新范围，保留需要随本次部署生效的修改。不执行 git pull、合并、提交、分支切换或依赖安装。先完成代码审查及适用的功能测试；成功重启和连接健康不代表新增业务能力已经验证。

## 两套运行环境

| 对象 | 实际来源 | 运行状态与边界 |
| --- | --- | --- |
| `ce` | 主工作树 `ce-server-repo`，当前分支 `feat/bot-runtime`；`/usr/local/bin/ce` 链接到 `dist/ce-linux-x64` | `ce-daemon.service` 管理；当前由 `/root/.ce/supervision/20261128-completion/launch.py` 读取同目录 `process.json` 后 exec；HOME 为 `/root`，依赖现有 Jupyter |
| `ce-new` | 包装器执行 `.task-native-pty/src/cli/main.ts`，当前分支 `ce-without-jupyter` | 包装器设 HOME 为 `.task-ce-new-home`，状态在其 `.ce/`；更新主 CE 时保护其进程与连接 |

两套实例均可独立承载数字人。此脚本只更新主 `ce`，不更新或重启 `ce-new`。

脚本从指定 systemd unit 的 launcher 配置和 `/proc` 核实主服务 HOME、PID、启动 ticks、参数、exe、cwd 和 cgroup，不使用调用会话的 HOME 猜测主服务。若拓扑、启动方式或命令链接变化，预检失败，需先核实并调整脚本。请在 ce-new 或独立终端运行；自身处于主 CE cgroup 时会拒绝更新，避免重启中被一起终止。

## 运行模式

以下路径以仓库根目录 `ce-server-repo/` 为基准；脚本也可通过绝对路径从其他目录调用。

```sh
python3 scripts/update-local-ce.py               # 默认 dry-run：只读预检、展示计划
python3 scripts/update-local-ce.py --dry-run     # 同上
python3 scripts/update-local-ce.py --check-only  # 只读检查当前运行版本及健康
python3 scripts/update-local-ce.py --build-only  # 真实本机构建到暂存，不替换 dist、不重启
python3 scripts/update-local-ce.py --apply       # 构建、替换、重启、验证
```

`--check-only` 要求运行版本与当前 package.json 一致。dry-run 允许源码版本高于运行版本，但要求磁盘产物与正在运行的 exe 哈希一致。两者都不会创建构建目录或修改服务。脚本适用于已健康运行的本机 CE 更新；服务停止、连接异常或上次更新造成磁盘/运行产物不一致时会拒绝继续。

## 执行顺序与失败行为

1. 只读预检指定 unit 和 launcher，确认 `/usr/local/bin/ce`、主服务身份以及独立 ce-new 身份。两套控制接口均须 `wsConnected=true`，现有 Jupyter `/api/status` 须返回有效 HTTP 200。记录 ce-new 的 PID、启动 ticks、入口参数和 cgroup。
2. 在仓库内 `.task-local-ce-update/run-*` 暂存。复用 `scripts/build-binaries.sh` 的入口和版本注入方式，只执行 `bun build src/cli/main.ts --compile --target=bun-linux-x64 --outfile=<暂存产物> --define 'CE_VERSION="v<package.version>"'`。临时文件、Bun 缓存和构建日志都位于该暂存目录。构建有 180 秒上限，并校验 ELF 架构及嵌入版本；不会执行新产物来“查询版本”，以免误启动第二个服务。
3. 再次核实主服务/launcher、ce-new、版本和原磁盘产物未变化。备份旧二进制和旧清单，原子替换 `dist/ce-linux-x64`，刷新现有平台产物的 `dist/sha256.txt`。只重建本机产物，其他平台文件保留原内容；清单表示现有文件哈希，不表示所有平台都是同一版本，不能直接当多平台发布结果。
4. 只执行 `systemctl restart ce-daemon.service`。不使用按名称批量 kill，也不调用控制接口的 restart/update，不修改 systemd 配置或 HOME 内状态文件。
5. 最多在 `--timeout` 指定的重试窗口内等待（默认 60 秒，单次本机请求最多 3 秒；systemctl restart 最多 75 秒）。核实新进程身份、控制接口版本、运行 `/proc/<pid>/exe` 与磁盘 SHA256、中继连接、Jupyter HTTP 200，并确认 ce-new 身份未变、连接正常。到窗口边缘可能因正在进行的单次检查略有延迟。

同一脚本的构建/更新通过仓库内 flock 互斥。构建失败或更新前身份复核失败，会以非零状态退出，保持原 dist 和运行服务。若已替换后重启或健康检查失败，也返回非零，并标明“已替换”和备份位置；不会报告成功，也不会自动回滚或再次重启。

失败后先核实服务现状，保留暂存记录。目录中 `previous-ce-linux-x64`、`previous-sha256.txt`（原清单存在时）用于审阅后的人工恢复；不要直接覆盖正在运行的文件 inode，应先复制到 dist 内的新文件，再 rename 替换。确认恢复目标、ce-new 保护条件及影响后，才单独重启同一 unit 并重新验证。无自动清理，后续可按需要删除已确认不再使用的暂存目录。

脚本在内存中使用 launcher 的 Jupyter token，通过 Authorization 请求头认证；不打印启动参数、环境变量、完整控制响应、token、PIN 或连接码。不要把 `/control/state` 原文或 `process.json` 加入日志/附件。

## 历史验证记录（2026-12-11）

以下记录仅对应 2026-12-11 的验证，不描述后续部署状态。

- 真实运行 `--dry-run` 与 `--check-only`：主 CE PID `2932227`，版本 `v0.1.0-v3-directed-message.20261211.1`；运行 exe 与磁盘产物 SHA256 一致，中继已连接，Jupyter HTTP 200。
- 真实运行 `--build-only`：只构建 Linux x64，产物 ELF/版本检查通过，暂存 SHA256 为 `c0530ec8e72c2ee86076a982393273076b75e37eb1704a6eac1800173304679d`。未替换运行产物；不同构建路径等因素可能产生不同哈希，成功更新时以该次产物哈希为准。
- `python3 scripts/test_update_local_ce.py -v`：17 项隔离测试通过，覆盖构建失败/超时不重启、准确 unit、ce-new 变化阻断、运行哈希/版本/连接不符、健康超时、备份与校验清单、凭据错误脱敏等。测试临时目录均在仓库内，不调用真实 systemctl，不要求真实 root 身份。
- 当日未执行真实 `--apply`，未再次中断任一服务。真实重启步骤来自此前任务已经验证的 `systemctl restart ce-daemon.service` 流程；当时新脚本的替换与重启编排仅在隔离测试中验证。ce-new PID `2463716`、启动身份和连接保持正常。

当日未验证手机端完整操作流程或当次新增业务能力。重启成功后仍需按原开发流程验证新增能力，验证通过再按授权将能力同步到 `ce-without-jupyter`。
