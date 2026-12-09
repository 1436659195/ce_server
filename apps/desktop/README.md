# Mori Desktop (Windows · Tauri v2)

Mori 桌面客户端独立工程：**Tauri v2 + React 18 + TypeScript + Vite 5 + 内嵌 `ce` 本地服务 Sidecar**。

## 页面结构

- **消息（默认首页）**：纯粹的数字人 IM（`待办箱` 审批、协作群 2×2 悬浮毛毡头像、`群共享进展`、Mori V3 气泡与两行悬浮输入栏）。
- **联系人**：数字人列表与完整档案（12 枚毛毡形象热替换、任务、记忆、定时、权限）。
- **工作台（VS Code 布局）**：左侧文件树 + 底部两行浓缩卡片（第一行 `CPU · 内存 · 磁盘`，第二行电脑选择器上拉框），右侧顶部统一文件/终端 Tab 栏与可交互终端/代码视图。
- **电脑与服务**：连接本地 `ce` 守护进程（`~/.ce/daemon.json` → `http://127.0.0.1:<port>/control/*`），支持重启（终端不断）、完全停止/启动、查看同工作区设备、二次扫码添加远程电脑、锁定与退出。
- **解锁页**：展示本机实时配对二维码与 6 位 PIN，手机扫码解锁后自动进入工作区。

## 本地开发与预览

```bash
cd mori-desktop
npm install
node scripts/sync-assets.mjs
# 可选：指定自定义 CE_HOME 联调运行中的 ce-new 服务
# CE_HOME=/path/to/.ce npm run dev
npm run dev
```

## 类型检查、测试与前端构建

```bash
npm run typecheck
npm test
npm run build
```

## Windows 安装包打包（NSIS `.exe` / `.msi`）

在 Windows 机器（已装 Rust + Node 20 + Bun）上执行：

```powershell
npm ci
node scripts/sync-assets.mjs
node scripts/prepare-sidecar.mjs
# 生成 Windows 图标（或使用 npx tauri icon public/mori-icon-512.png）
npx tauri icon public/mori-icon-512.png
npm run tauri:build
```

也可直接推送 tag `v*` 触发 `.github/workflows/build-windows.yml` 在 `windows-latest` 自动构建并上传安装包。
