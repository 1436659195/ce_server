# 远程主机 CE 同步到 0742d2c 实际执行的命令（2026-11-28 23:09–23:10）

来源：卷宗 case_29c68c11 工单 task_18149e22 中经 `remote_run` 下发的原始命令串。本文档只做整理，未重新执行任何命令。

## 先说清：没有"从中继拉二进制"的命令

这次流程里二进制**不是从中继 /dl/ 下载的**，而是在远程主机上 `git pull` 源码后本地构建出来的。中继只负责把命令从本机下发到远程主机。

如果以后想从中继 /dl/ 直接拉二进制（**本次未用这种方式**，且中继 /dl/ 上的包也没有随这次构建更新），对应写法是：

```sh
curl -fsSL https://ce.coding-everywhere.xyz/dl/ce-linux-x64 -o ce-linux-x64
# 其余平台：/dl/ce-linux-arm64  /dl/ce-darwin-x64  /dl/ce-darwin-arm64  /dl/ce-windows-x64.exe
# 校验：curl -fsSL https://ce.coding-everywhere.xyz/dl/sha256.txt
```

## 执行方式

- 所有远程步骤均通过本机 ce 的远程通道工具 `remote_run` 下发，目标 computerId=`grant_de7056b31a53`（"ce服务维护@个人服务器"），命令在授权目录 `/root/ce_server` 下的 shell 中执行。
- 本机侧只跑了只读的 `git fetch` / `git rev-parse` 核对，**没有 push**（当时 origin/feat/bot-runtime 已是 0742d2c）。

---

## 0) 本机只读核对（本机执行）

```sh
git fetch -q origin; echo HEAD=$(git rev-parse --short HEAD) origin=$(git rev-parse --short origin/feat/bot-runtime); git log -1 --format='%h %ci %s'; echo "ahead=$(git rev-list --count origin/feat/bot-runtime..HEAD) behind=$(git rev-list --count HEAD..origin/feat/bot-runtime)"; echo "modified=$(git status --porcelain | grep -c '^ M') untracked=$(git status --porcelain | grep -c '^??')"; P=$(grep -o '"pid":[0-9]*' ~/.ce/daemon.json | grep -o '[0-9]*'); echo local_pid=$P; ps -o pid,lstart -p $P | tail -1; sha256sum /proc/$P/exe | cut -c1-16; grep -o '"version":"[^"]*"' ~/.ce/daemon.json
```

## 1) 拉取（远程执行，一条 remote_run）

没有显式写分支名；`git pull --ff-only` 作用于远程当前已检出的 feat/bot-runtime（跟踪 origin/feat/bot-runtime）。拉取和 `bun install --frozen-lockfile` 合在同一条里：

```sh
cd /root/ce_server && git pull --ff-only 2>&1 | tail -3 && echo HEAD=$(git rev-parse --short HEAD) && echo dirty=$(git status --porcelain | wc -l) && bun install --frozen-lockfile 2>&1 | tail -2; echo INSTALL_EXIT=$?
```

结果：dc1d452 → 0742d2c，工作区干净，148 包无变化，INSTALL_EXIT=0。

## 2) 构建 + 打包 5 个二进制包（远程执行，一条 remote_run）

"构建"和"打包"是同一步：`scripts/build-binaries.sh` 本身就是对 5 个目标循环 `bun build --compile` 并生成 sha256 清单。

```sh
cd /root/ce_server && sh scripts/build-binaries.sh > /tmp/ce-build-0742d2c.log 2>&1; echo BUILD_EXIT=$?; tail -3 /tmp/ce-build-0742d2c.log; cat dist/sha256.txt | cut -c1-12,65-
```

`scripts/build-binaries.sh` 内部实际执行的命令（版本号从 package.json 提取后用 `--define` 注入）：

```sh
bun build src/cli/main.ts --compile --target=bun-linux-x64     --outfile=dist/ce-linux-x64      --define CE_VERSION="v0.1.0-directory-approval"
bun build src/cli/main.ts --compile --target=bun-linux-arm64   --outfile=dist/ce-linux-arm64    --define CE_VERSION="v0.1.0-directory-approval"
bun build src/cli/main.ts --compile --target=bun-darwin-x64    --outfile=dist/ce-darwin-x64     --define CE_VERSION="v0.1.0-directory-approval"
bun build src/cli/main.ts --compile --target=bun-darwin-arm64  --outfile=dist/ce-darwin-arm64   --define CE_VERSION="v0.1.0-directory-approval"
bun build src/cli/main.ts --compile --target=bun-windows-x64   --outfile=dist/ce-windows-x64.exe --define CE_VERSION="v0.1.0-directory-approval"
( cd dist && sha256sum ce-linux-x64 ce-linux-arm64 ce-darwin-x64 ce-darwin-arm64 ce-windows-x64.exe ) > dist/sha256.txt
```

构建结果（11-28 23:09:16–23:09:26，sha256 前 12 位）：

| 文件 | 大小 | sha256 |
|---|---|---|
| ce-linux-x64 | 93M | 13fa7629df1f |
| ce-linux-arm64 | 92M | 3411abfa88f1 |
| ce-darwin-x64 | 69M | e23c8f5e3160 |
| ce-darwin-arm64 | 64M | 0b5ccf4ddc31 |
| ce-windows-x64.exe | 97M | 5fcde0021440 |

## 3) 备份旧二进制 + 替换重启（远程执行，一条 remote_run）

```sh
cd /root/ce_server && cp -p /usr/local/bin/ce dist/deploy/backup/ce-linux-x64.dc1d452 && sha256sum dist/deploy/backup/ce-linux-x64.dc1d452 | cut -c1-16 && (setsid nohup sh dist/deploy/swap-restart3.sh dc1d452 > dist/deploy/swap-restart-0742d2c.log 2>&1 < /dev/null &) ; sleep 1; echo launched
```

说明：
- 先把当前运行的旧二进制（dc1d452 构建，c8bf4f48…）备份到 `dist/deploy/backup/ce-linux-x64.dc1d452`。
- `swap-restart3.sh` 的参数 `dc1d452` = 回滚用的备份文件后缀（脚本内回滚取 `dist/deploy/backup/ce-linux-x64.<参数>`）。
- 用 `setsid nohup … &` 是因为重启会断开远程通道，脚本必须脱离会话在后台跑完；日志写到 `dist/deploy/swap-restart-0742d2c.log`。
- `swap-restart3.sh` 是 11-27 就放在远程 `dist/deploy/` 下的脚本，这次没有改动它。它做的事：
  1. `cp -p dist/ce-linux-x64 /usr/local/bin/ce.new && chmod 755 && mv -f`（原子替换）
  2. `curl 127.0.0.1:<daemon.json 里的端口>/control/restart`
  3. 每 3s 轮询多信号：新 pid ≠ 旧 pid、`/proc/<pid>/exe` 哈希 = 新包哈希、48731 单例端口在监听、`/control/state` 返回 running:true；最多 40 次
  4. 失败则用备份回滚并再次 restart

脚本日志（事后读取）：
```
old pid=616847 port=46331 newhash=13fa7629df1fc3e827fe90182d4eadf83060a0e62e26d618939b821f86df9888
restart_http=200
t+7s pid=624262 port= lock48731=1 state=
t+11s pid=624262 port=33819 lock48731=1 state={"running":true,"pid":624262,...}
RESULT=OK
```

## 4) 重启后核实（远程执行，重连后一条 remote_run，只读）

```sh
cd /root/ce_server && cat dist/deploy/swap-restart-0742d2c.log | cut -c1-200; echo ---; P=$(grep -o '"pid":[0-9]*' ~/.ce/daemon.json | grep -o '[0-9]*'); ps -o pid,lstart,cmd -p $P; sha256sum /proc/$P/exe /usr/local/bin/ce dist/ce-linux-x64 | cut -c1-16; grep ce-linux-x64 dist/sha256.txt | cut -c1-16; PORT=$(grep -o '"port":[0-9]*' ~/.ce/daemon.json | grep -o '[0-9]*'); echo port=$PORT; ss -ltn | grep -E ":$PORT |:48731 "; curl -s -m5 127.0.0.1:$PORT/control/state | grep -o '"running":[a-z]*\|"wsConnected":[a-z]*\|"version":"[^"]*"\|"jupyter":"[^"]*"'; echo; pgrep -a ce | grep -v rcu; git rev-parse --short HEAD; date '+%F %T'
```

核实结果（11-29 00:54）：pid 624262，23:11:21 启动，`/proc/exe` = `/usr/local/bin/ce` = `dist/ce-linux-x64` = `sha256.txt` = 13fa7629df1fc3e8…，控制端口 33819 + 单例锁 48731，running:true、wsConnected:true。
