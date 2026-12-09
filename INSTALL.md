# CE 安装说明(被控机端)

在被控电脑上一行命令装 CE,手机扫码即连。

## 一行安装

默认连本项目中继 `ce.coding-everywhere.xyz`(wss 加密)。

**Linux / macOS**(终端):
```sh
curl -fsSL https://ce.coding-everywhere.xyz/install.sh | sh
```

**Windows**(PowerShell):
```powershell
irm https://ce.coding-everywhere.xyz/install.ps1 | iex
```

> 自建中继把域名换成自己的;中继在 serve 安装脚本时已把地址注入,运营者通常给你一条可直接执行的完整命令。

## 装的过程(基本全自动)

1. 自动识别系统(Linux / macOS / Windows × x64 / arm64),下载对应 CE
2. 校验文件指纹(已是最新则跳过下载,免重复拉 ~90MB)
3. 装到 `/usr/local/bin/ce`(无权限则回退 `~/.local/bin/ce`;Windows 装 `%LOCALAPPDATA%\Programs\ce\ce.exe`)
4. **Windows 选盘**:列出本地盘(盘符 / 类型 / 剩余空间),回车默认 D:(没有则 C:);所选盘 = Jupyter 文件根(手机文件栏从它浏览),记入 `~/.ce/config.json` 的 `root`
5. 写配置 `~/.ce/config.json`(记中继地址)
6. 询问是否开机自启(可选;Linux 走 systemd user service)
7. 启动 CE

**Windows 换盘**:重跑安装命令重新选(回车保持原值);换了盘安装器会自动重启 CE 使其生效。选的盘后来被移除/换盘符,CE 启动时回退系统盘根并提示,不删配置。

## 启动后

CE 自动完成(零 Python / Jupyter 依赖):
- **初始化本地文件树**:以 `--workdir` / `~/.ce/config.json` 指定目录(缺省系统根)为工作根
- **拉起独立 `pty-host`**:常驻托管原生 PTY 终端与 512KB 原始 ANSI 环形缓冲(关 App 重开或重启/更新 CE 均可保留终端记录;控制台 `[x]` 停止时一并关闭全部终端)
- **连中继 → 打印二维码 + 连接码**

终端会出现一个二维码和一串连接码。**用手机 App 扫码**(或手动粘码)即完成配对,之后就能在手机上远程终端 / 文件 / CC。

## 前置要求

- 联网(出站 443 / WSS)
- 无需 Python 或 JupyterLab(仅使用管家 / CC / 数字人时需本机已登录对应 CLI)

## 支持平台

| 系统 | 架构 |
|---|---|
| Linux | x64 / arm64 |
| macOS | x64 / arm64 |
| Windows | x64 |

## 更新

重跑一行安装命令即可——指纹变了自动重下,没变跳过。

## 卸载

```sh
rm /usr/local/bin/ce        # 或 ~/.local/bin/ce
rm -rf ~/.ce                # 配置 + 身份 + 连接码
```
若当初装了开机自启,再停掉服务:
```sh
systemctl --user disable --now ce.service
```

## 常见问题

**Q: 重装后二维码没出来?**
CE 已在跑时,安装器会复用原 CE 的连接码(不重启)。看原 CE 窗口的二维码,或 `cat ~/.ce/connection-code.json`。

**Q: 选盘(Windows)是怎么生效的?**
Windows 安装器会把盘符写入 `~/.ce/config.json` 的 `root`,作为文件树浏览根目录。重跑安装命令可重新选盘。

**Q: 中继地址从哪来?**
问服务运营者 / 部署管理员。中继在 serve 安装脚本时已把地址注入,你通常拿到的是一条可直接执行的完整命令。

**Q: 防火墙 / 公司网络拦了怎么办?**
CE 走 WebSocket(wss,出站 443)连中继。若被拦,让网管放行到中继域名的出站 443。
