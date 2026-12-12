# CE 服务仓库更新与双分支验证流程

- 对象：CE 服务仓库的功能更新
- 目标：完成代码更新与提交，验证主 CE 新能力，再将已验证能力加入 CE without Jupyter 分支。
- 适用条件：此工作区的主 CE 与 ce-new 并存；每次执行前复核实际服务、入口、HOME、分支及依赖，不能将旧路径当作不变事实。
- 范围：当前 Linux x64 本机开发/运行环境；不泛化为所有 CE 安装方式。

## 操作步骤

1. 核对主工作树和 ce-new 工作树的真实分支、当前提交与未提交改动，确认本次预期更新范围。脚本构建当前工作树，包含未提交的源码修改；保留需要随本次部署生效的修改。按任务授权完成代码更新、适用测试及提交；更新重启脚本本身不执行 pull、合并、提交或跨分支同步。
2. 区分运行环境：主 `ce` 是 `ce-server-repo/dist/ce-linux-x64`，由 `ce-daemon.service` 管理并复用现有 Jupyter；`ce-new` 包装器直接运行 `.task-native-pty/src/cli/main.ts`，分支为 `ce-without-jupyter`，HOME 为 `.task-ce-new-home`。两套实例均可独立承载数字人；此脚本只更新主 CE，保护 ce-new 的进程与连接，不更新或重启 ce-new。
3. 从工作区运行 `python3 ce-server-repo/scripts/update-local-ce.py --dry-run` 预检；确认主服务 launcher、真实进程/cgroup/产物和两套 HOME，避免以当前会话 HOME 误定位主服务。需要更新时运行同一脚本 `--apply`；仅需构建验证用 `--build-only`，仅需只读运行验证用 `--check-only`。
4. 本机只构建 Linux x64，沿用仓库构建入口和 package.json 版本注入。先构建到仓库暂存、校验并复核服务身份，成功后才备份/原子替换产物，精准重启指定 systemd unit。失败必须返回非零；已替换后的失败先核实现状，不盲目再次重启。
5. 校验实际运行 exe 与本次产物 SHA256 一致、控制接口版本正确、中继连接恢复、Jupyter 健康，以及 ce-new PID/启动 ticks/参数/cgroup 未变且连接正常。再单独验证新增业务能力；服务健康不能代替功能验证。
6. 新能力验证通过后，再按任务授权将通过验证的能力加入 CE without Jupyter 分支，并执行该分支适用的验证。未验证完成前不能将同步或整个功能交付视为完成。

## 可复用陷阱

- 当前会话的 HOME 可能属于 ce-new，`Path.home()`/`~/.ce/daemon.json` 不一定指向主 CE；应从已核实的 launcher 和运行进程确定目标。
- 同名命令与源码分支不等于运行产物：主 CE 用编译产物，ce-new 用另一个 worktree 的 TS 入口。先核实 exe、argv、cwd、cgroup 和状态文件，不能按进程名批量停止。
- `scripts/build-binaries.sh` 固定遍历多个平台，本机更新若直接运行会在 native 构建结束后继续下载跨平台运行时；应只构建本机目标，并限制临时文件和缓存写入仓库范围。
- 修改 Linux 产物后需刷新校验清单；其他平台旧文件哈希正确不表示它们也已更新，不能据此宣称完成多平台发布。
- 不直接运行新二进制猜测 `--version` 支持情况，避免意外启动控制台或第二个 daemon。用静态产物检查及重启后的控制接口确认版本。
- 控制接口完整响应含 PIN/连接码，launcher 配置含 token/env；只提取必要健康字段，不输出或附送原始内容。
- ce 的新增能力尚未验证通过时，不能把向 CE without Jupyter 的同步视为完成。

## 历史验证依据与边界（2026-12-11）

以下记录仅对应 2026-12-11 的验证，不描述后续部署状态。

- 此前任务实际完成主 CE 本机构建与 `systemctl restart ce-daemon.service`，验证运行 exe/产物哈希、控制版本、中继连接和 Jupyter HTTP 200，ce-new 保持不变。
- 当日真实预检、只读健康检查和 native build-only 通过；脚本隔离测试验证失败阻断、精准 unit、备份/清单和健康校验分支。
- 当日为固化流程未再次执行真实 apply；当时未完成手机端完整流程、新增业务能力验证或当轮跨分支同步，不将这些未完成项记为验证结果。

相关文件：`scripts/update-local-ce.py`、`scripts/test_update_local_ce.py`、`docs/local-ce-update.md`。
