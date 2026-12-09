import type { ChatThread, DigitalPerson, MachineNode, PairedDevice, TodoItem } from '@/types/mori';

export function createInitialLocalMachine(): MachineNode {
  return {
    id: 'win-studio',
    name: 'Win-Studio',
    kind: 'local',
    shell: 'PowerShell 7',
    conn: '127.0.0.1:32841',
    defaultDir: 'D:\\workspace\\mori-desktop',
    metrics: { cpu: 14, mem: 41, disk: 52 },
    terminals: [
      {
        id: 1,
        name: '',
        cwd: 'D:\\workspace\\mori-desktop',
        lines: [
          { cls: 't-dim', text: 'Mori PTY Host v2 · ConPTY direct session (#1)' },
          { cls: 't-cmd', text: 'PS D:\\workspace\\mori-desktop> bun run dev' },
          { cls: 't-pine', text: '✓ local daemon connected on 127.0.0.1:32841 (E2E ready)' },
          { cls: 't-blue', text: '  ➜ Local:   http://127.0.0.1:1420/' },
          { cls: 't-dim', text: '  ➜ Shared workspace bound · 3 devices online' },
        ],
      },
      {
        id: 2,
        name: '',
        cwd: 'D:\\workspace\\mori-desktop',
        lines: [
          { cls: 't-cmd', text: 'PS D:\\workspace\\mori-desktop> git status -sb' },
          { cls: 't-pine', text: '## main...origin/main' },
          { cls: 't-dim', text: 'nothing to commit, working tree clean' },
        ],
      },
      {
        id: 3,
        name: '',
        cwd: 'D:\\workspace\\ce-server',
        lines: [
          { cls: 't-cmd', text: 'PS D:\\workspace\\ce-server> bun test' },
          { cls: 't-pine', text: ' 468 pass   0 fail   [1.42s]' },
        ],
      },
    ],
    files: [
      {
        folder: 'src',
        open: true,
        items: [
          {
            path: 'src/main.tsx',
            name: 'main.tsx',
            lang: 'TypeScript',
            size: '1.2 KB',
            content:
              'import React from "react";\nimport ReactDOM from "react-dom/client";\nimport { App } from "./App";\nimport "./styles/mori-desktop.css";\n\nReactDOM.createRoot(document.getElementById("root")!).render(\n  <React.StrictMode>\n    <App />\n  </React.StrictMode>,\n);\n',
          },
          {
            path: 'src/bridge/localCeBridge.ts',
            name: 'localCeBridge.ts',
            lang: 'TypeScript',
            size: '3.4 KB',
            content:
              'export async function fetchLocalDaemonState() {\n  const res = await fetch("/api/ce/state");\n  return res.json();\n}\n\nexport async function restartLocalService() {\n  return fetch("/api/ce/restart", { method: "POST" });\n}\n',
          },
        ],
      },
      {
        folder: 'src-tauri',
        open: true,
        items: [
          {
            path: 'src-tauri/src/lib.rs',
            name: 'lib.rs',
            lang: 'Rust',
            size: '5.1 KB',
            content:
              '#[tauri::command]\nfn ce_get_state() -> Result<serde_json::Value, String> {\n    ce_http_get("/state")\n}\n\n#[tauri::command]\nfn ce_restart() -> Result<serde_json::Value, String> {\n    ce_http_post("/restart", None)\n}\n',
          },
          {
            path: 'src-tauri/tauri.conf.json',
            name: 'tauri.conf.json',
            lang: 'JSON',
            size: '1.5 KB',
            content:
              '{\n  "productName": "Mori",\n  "identifier": "com.mori.desktop",\n  "bundle": {\n    "externalBin": ["binaries/ce"]\n  }\n}\n',
          },
        ],
      },
    ],
  };
}

export const REMOTE_MACHINE_CATALOG: MachineNode[] = [
  {
    id: 'aliyun-l20',
    name: '阿里云 L20',
    kind: 'remote',
    shell: 'zsh',
    conn: 'E2E 隧道 · 18ms',
    spec: 'Ubuntu 22.04 · 2×L20 GPU',
    defaultDir: '/data/AI-project/mori',
    metrics: { cpu: 36, mem: 58, disk: 47 },
    terminals: [
      {
        id: 1,
        name: '',
        cwd: '/data/AI-project/mori',
        lines: [
          { cls: 't-dim', text: 'E2E tunnel established · shared workspace synced' },
          { cls: 't-cmd', text: 'root@aliyun-l20:/data/AI-project/mori$ nvidia-smi --query-gpu=name,utilization.gpu --format=csv' },
          { cls: 't-pine', text: 'NVIDIA L20, 34 %' },
          { cls: 't-pine', text: 'NVIDIA L20, 28 %' },
        ],
      },
      {
        id: 2,
        name: '',
        cwd: '/data/bench/2026-12-release',
        lines: [
          { cls: 't-cmd', text: 'root@aliyun-l20:/data/bench/2026-12-release$ ls -lh' },
          { cls: 't-blue', text: 'summary.json   p99-latency.csv   reconnect-468.log' },
        ],
      },
    ],
    files: [
      {
        folder: 'bench',
        open: true,
        items: [
          {
            path: 'bench/summary.json',
            name: 'summary.json',
            lang: 'JSON',
            size: '4.2 KB',
            content:
              '{\n  "suite": "v3-reconnect-468",\n  "passed": 468,\n  "failed": 0,\n  "p99Ms": 18.4,\n  "ptyKeepAliveOnRestart": true\n}\n',
          },
          {
            path: 'bench/run.sh',
            name: 'run.sh',
            lang: 'Shell',
            size: '1.1 KB',
            content: '#!/usr/bin/env bash\nset -euo pipefail\nbun test test/reconnect.test.ts\n',
          },
        ],
      },
    ],
  },
  {
    id: 'mac-studio',
    name: 'Mac Studio',
    kind: 'remote',
    shell: 'zsh',
    conn: 'E2E 隧道 · 12ms',
    spec: 'macOS 15 · M2 Ultra',
    defaultDir: '~/Projects/mori-app',
    metrics: { cpu: 19, mem: 44, disk: 61 },
    terminals: [
      {
        id: 1,
        name: '',
        cwd: '~/Projects/mori-app',
        lines: [
          { cls: 't-cmd', text: 'mori@mac-studio:~/Projects/mori-app$ bun run typecheck' },
          { cls: 't-pine', text: '✓ tsc --noEmit passed (0 errors)' },
        ],
      },
    ],
    files: [
      {
        folder: 'src',
        open: true,
        items: [
          {
            path: 'src/theme.ts',
            name: 'theme.ts',
            lang: 'TypeScript',
            size: '1.8 KB',
            content:
              'export const MORI_TOKENS = {\n  pine: "#24634E",\n  pineSoft: "#E5F3EC",\n  canvas: "#F6F7F6",\n  obsidian: "#1B1F1D",\n};\n',
          },
        ],
      },
    ],
  },
  {
    id: 'gpu-4090',
    name: 'GPU-4090',
    kind: 'remote',
    shell: 'bash',
    conn: 'E2E 隧道 · 24ms',
    spec: 'Ubuntu 24.04 · RTX 4090',
    defaultDir: '/srv/inference',
    metrics: { cpu: 27, mem: 63, disk: 39 },
    terminals: [
      {
        id: 1,
        name: '',
        cwd: '/srv/inference',
        lines: [
          { cls: 't-cmd', text: 'ops@gpu-4090:/srv/inference$ uptime' },
          { cls: 't-pine', text: 'up 18 days,  4:12,  load average: 0.48, 0.52, 0.49' },
        ],
      },
    ],
    files: [
      {
        folder: 'config',
        open: true,
        items: [
          {
            path: 'config/model.yaml',
            name: 'model.yaml',
            lang: 'YAML',
            size: '0.9 KB',
            content: 'workers: 4\nprecision: bf16\nkeep_alive: true\n',
          },
        ],
      },
    ],
  },
];

export function createInitialPairedDevices(): PairedDevice[] {
  return [
    { id: 'iphone', name: 'iPhone 16 Pro', role: '主手机', roleCls: 'pine', detail: '端到端密钥持有者 · 在线', removable: false },
    { id: 'win', name: 'Win-Studio', role: '当前电脑', roleCls: 'neutral', detail: '本机直连 · Windows 11', removable: false },
    { id: 'ipad', name: 'iPad Pro', role: '平板端', roleCls: 'neutral', detail: '上次活跃 12 分钟前 · 在线', removable: true },
  ];
}

export function createInitialBots(): DigitalPerson[] {
  return [
    {
      id: 'xiaowei',
      name: '小微',
      engine: 'Claude Code',
      avatar: '/avatars/felt-01.webp',
      machine: 'Win-Studio',
      working: true,
      role: '负责版本节奏统筹、晨间汇总与发布检查清单梳理',
      kpis: { tokens: '182.4k', tasks: '24', cost: '¥3.1' },
      deliverables: [
        { title: 'V3 桌面版发布检查清单.md', meta: '今天 09:33 · Win-Studio', status: '已完成', cls: 'pine' },
        { title: '多机共享工作区协议评审纪要', meta: '昨天 21:10 · Win-Studio', status: '已完成', cls: 'pine' },
      ],
      memories: [
        '每天 08:30 发送精简早报，先列完成项再列今日重点',
        '对外更新日志保持简洁客观，避免技术黑话',
      ],
      crons: [
        { title: '每日工作区早报汇总', schedule: '每天 08:30', on: true },
        { title: '每周版本健康复盘', schedule: '每周五 18:00', on: true },
      ],
      perms: {
        cwd: 'D:\\workspace\\mori-desktop',
        access: '读写',
        autoRead: true,
        confirmWrite: false,
        hosts: [{ name: 'Win-Studio', badge: '主工作机', cls: 'pine' }],
      },
    },
    {
      id: 'xiaohei',
      name: '小黑',
      engine: 'Claude Code',
      avatar: '/avatars/felt-02.webp',
      machine: 'Win-Studio',
      working: true,
      role: '负责核心回归测试、PTY 断线重连压测与 Windows 打包脚本',
      kpis: { tokens: '264.8k', tasks: '38', cost: '¥4.6' },
      deliverables: [
        { title: '468 项全量回归与重连压测报告', meta: '今天 09:22 · Win-Studio', status: '进行中', cls: 'indigo' },
        { title: 'ConPTY 原生会话热重启验证', meta: '昨天 17:45 · Win-Studio', status: '已完成', cls: 'pine' },
      ],
      memories: [
        '执行分支切换或发布构建前，必须先通过待办箱申请确认',
        '保留最近 5 个历史二进制备份，自动清理更早归档',
      ],
      crons: [{ title: '夜间全量回归测试', schedule: '每天 02:00', on: true }],
      perms: {
        cwd: 'D:\\workspace\\ce-server',
        access: '读写 + 终端',
        autoRead: true,
        confirmWrite: true,
        hosts: [{ name: 'Win-Studio', badge: '主工作机', cls: 'pine' }],
      },
    },
    {
      id: 'acheng',
      name: '阿橙',
      engine: 'Codex',
      avatar: '/avatars/felt-03.webp',
      machine: '阿里云 L20',
      working: false,
      role: '负责压测数据对比、日志归档与磁盘空间巡检',
      kpis: { tokens: '96.2k', tasks: '15', cost: '¥1.4' },
      deliverables: [
        { title: '12 月压测指标横向对比表', meta: '今天 09:38 · 阿里云 L20', status: '待审批', cls: 'neutral' },
      ],
      memories: ['清理超过 1 GB 的临时目录前，必须发待办审批'],
      crons: [{ title: '压测目录空间巡检', schedule: '每周一 10:00', on: false }],
      perms: {
        cwd: '/data/bench',
        access: '只读',
        autoRead: true,
        confirmWrite: true,
        hosts: [{ name: '阿里云 L20', badge: '主工作机', cls: 'pine' }],
      },
    },
    {
      id: 'xiaobai',
      name: '小白',
      engine: 'Gemini',
      avatar: '/avatars/felt-04.webp',
      machine: 'Win-Studio',
      working: false,
      role: '负责文档润色、协议条款核对与对外发布日志整理',
      kpis: { tokens: '71.5k', tasks: '19', cost: '¥0.9' },
      deliverables: [
        { title: '合作协议关键条款修改建议（2 处）', meta: '昨天 19:14 · Win-Studio', status: '已完成', cls: 'pine' },
      ],
      memories: ['重点风险条款用编号列出并附替代措辞'],
      crons: [],
      perms: {
        cwd: 'D:\\workspace\\docs',
        access: '读写',
        autoRead: true,
        confirmWrite: false,
        hosts: [{ name: 'Win-Studio', badge: '主工作机', cls: 'pine' }],
      },
    },
    {
      id: 'ip',
      name: 'ip维护',
      engine: 'Claude Code',
      avatar: '/avatars/felt-07.webp',
      machine: '阿里云 L20',
      working: true,
      role: '负责节点健康度与出口纯净度监测，异常实时上报',
      kpis: { tokens: '122.5k', tasks: '31', cost: '¥2.0' },
      deliverables: [
        { title: '每日出口纯净度与时区一致性巡检', meta: '昨天 00:12 · 阿里云 L20', status: '已完成', cls: 'pine' },
      ],
      memories: ['检测出代理/机房风险标记立即标红汇报'],
      crons: [{ title: '每日出口纯净度巡检', schedule: '每天 00:06', on: true }],
      perms: {
        cwd: '/data/AI-project/net-monitor',
        access: '读写 + 终端',
        autoRead: true,
        confirmWrite: false,
        hosts: [{ name: '阿里云 L20', badge: '主工作机', cls: 'pine' }],
      },
    },
    {
      id: 'shencha',
      name: '代码审查',
      engine: 'Gemini',
      avatar: '/avatars/felt-06.webp',
      machine: 'Mac Studio',
      working: false,
      role: '负责 PR 静态审查、权限边界校验与安全审计',
      kpis: { tokens: '88.0k', tasks: '22', cost: '¥1.1' },
      deliverables: [
        { title: 'PR #42 安全与竞态复核结论', meta: '周一 16:40 · Mac Studio', status: '已完成', cls: 'pine' },
      ],
      memories: ['优先拦截跨工作区越权与明文密钥落盘'],
      crons: [],
      perms: {
        cwd: '~/Projects/mori-app',
        access: '只读',
        autoRead: true,
        confirmWrite: true,
        hosts: [{ name: 'Mac Studio', badge: '主工作机', cls: 'pine' }],
      },
    },
  ];
}

export function createInitialTodos(): TodoItem[] {
  return [
    {
      id: 't1',
      botId: 'acheng',
      source: '项目发布群',
      title: '读取阿里云 L20 压测报告目录',
      kv: [
        ['目标电脑', '阿里云 L20'],
        ['访问路径', '/data/bench/2026-12-release'],
        ['权限级别', '只读'],
      ],
      status: 'pending',
    },
    {
      id: 't2',
      botId: 'xiaohei',
      source: '小黑',
      title: '切换生产分支并触发构建脚本',
      kv: [
        ['目标电脑', '本机 · Win-Studio'],
        ['执行命令', 'bun run build:win'],
        ['预计耗时', '约 40 秒'],
      ],
      status: 'pending',
    },
  ];
}

export function createInitialThreads(): ChatThread[] {
  return [
    {
      id: 'group-release',
      type: 'group',
      name: '项目发布群',
      tag: { text: '协作群', cls: 'group' },
      time: '09:39',
      previewText: '阿橙：压测数据申请已发到待办箱，同意后我立刻出图',
      unread: 0,
      working: true,
      memberIds: ['xiaowei', 'xiaohei', 'acheng', 'xiaobai'],
      progress: {
        summary: '小黑 · 压测回归 78%',
        tasks: [
          { owner: '小黑', title: '全量回归与多机握手校验', pct: 78 },
          { owner: '阿橙', title: '汇总压测指标与发布摘要', pct: 45 },
        ],
      },
      messages: [
        { id: 'sep-1', type: 'sep', text: '今天 09:32' },
        {
          id: 'm1',
          side: 'self',
          time: '09:32',
          text: '@所有人 今天要发 V3 桌面版，大家按分工同步一下进度，有事都在群里说。',
          read: true,
        },
        {
          id: 'm2',
          side: 'peer',
          botId: 'xiaowei',
          time: '09:33',
          text: '收到。昨晚 3 项架构调整已经全部合入，今晚发布清单和风险项我整理好了。',
        },
        {
          id: 'm3',
          side: 'peer',
          botId: 'xiaowei',
          continuation: true,
          time: '09:33',
          doc: {
            title: 'V3 桌面版发布检查清单.md',
            meta: '24 KB · 已同步至共享工作区',
            bodyHtml:
              '<strong>V3 桌面版发布检查清单</strong><ul><li>多机端到端握手与断线重连 468 项测试全部通过</li><li>本机 PTY Host 重启保持全部终端在线</li><li>联系人档案形象热更新与待办箱审批联动完成</li><li>待完成：阿里云 L20 压测对比图与对外更新日志</li></ul>',
          },
        },
        {
          id: 'm4',
          side: 'peer',
          botId: 'xiaohei',
          time: '09:35',
          text: '明白。468 项自动化测试已通过，正在跑最后一轮多机重连压测，预计 5 分钟完成。',
        },
        {
          id: 'm5',
          side: 'peer',
          botId: 'acheng',
          time: '09:38',
          text: '收到，我在。需要读取一下阿里云 L20 上的旧压测数据做对比，权限申请已发到你的待办箱。',
          todoId: 't1',
        },
        {
          id: 'm6',
          side: 'peer',
          botId: 'xiaobai',
          time: '09:39',
          text: '好的，等阿橙对比数据出来，我直接汇总成对外更新日志发在群里。',
        },
      ],
    },
    {
      id: 'dm-xiaowei',
      type: 'dm',
      botId: 'xiaowei',
      time: '08:30',
      previewPrefix: { text: '[早报]', tone: 'pine' },
      previewText: '昨晚 3 件事已办完，帮你排好今天 2 项重点',
      unread: 1,
      messages: [
        { id: 'sep-w', type: 'sep', text: '今天 08:30' },
        {
          id: 'w1',
          side: 'peer',
          botId: 'xiaowei',
          time: '08:30',
          text: '早安！昨晚交代的 3 件事已经全部办完：\n1. 多机共享工作区协议已验证通过\n2. 旧备份包已自动清理\n3. 今天的发布议程已排好',
        },
        { id: 'w2', side: 'self', time: '08:36', text: '不错，等会儿把发布清单同步到项目发布群。', read: true },
        { id: 'w3', side: 'peer', botId: 'xiaowei', time: '08:36', text: '好嘞，已经同步到群里了。' },
      ],
    },
    {
      id: 'dm-xiaohei',
      type: 'dm',
      botId: 'xiaohei',
      time: '09:22',
      previewPrefix: { text: '[正在办公中]', tone: 'pine' },
      previewText: '468 项测试全部通过，申请切到发布分支',
      unread: 1,
      messages: [
        { id: 'sep-h', type: 'sep', text: '今天 09:22' },
        {
          id: 'h1',
          side: 'peer',
          botId: 'xiaohei',
          time: '09:22',
          text: '468 项回归测试全部绿灯，申请切换生产分支并触发 Windows 打包脚本。',
          todoId: 't2',
        },
      ],
    },
    {
      id: 'dm-acheng',
      type: 'dm',
      botId: 'acheng',
      time: '09:35',
      previewPrefix: { text: '[待确认]', tone: 'warn' },
      previewText: '申请清理 11 月旧压测临时目录',
      unread: 0,
      messages: [
        { id: 'sep-a', type: 'sep', text: '今天 09:35' },
        { id: 'a1', side: 'peer', botId: 'acheng', time: '09:35', text: '11 月的旧压测临时目录占了 6.4 GB，需要我顺手清理吗？' },
      ],
    },
    {
      id: 'dm-xiaobai',
      type: 'dm',
      botId: 'xiaobai',
      time: '昨天',
      previewText: '合作协议关键条款已标出 2 处修改建议',
      unread: 0,
      messages: [
        { id: 'sep-b', type: 'sep', text: '昨天 19:14' },
        { id: 'b1', side: 'peer', botId: 'xiaobai', time: '19:14', text: '合作协议看完了，关键条款已经标出 2 处修改建议，直接打开卡片就能核对。' },
      ],
    },
    {
      id: 'dm-ip',
      type: 'dm',
      botId: 'ip',
      time: '昨天',
      previewText: '今日美区节点出口纯净度巡检已完成，无异常',
      unread: 0,
      messages: [
        { id: 'sep-i', type: 'sep', text: '昨天 00:12' },
        { id: 'i1', side: 'peer', botId: 'ip', time: '00:12', text: '今日例行巡检完成：出口地址稳定、时区一致、未触发任何风险库标记。' },
      ],
    },
    {
      id: 'dm-shencha',
      type: 'dm',
      botId: 'shencha',
      time: '周一',
      previewText: 'PR #42 无高危问题，已通过静态检查',
      unread: 0,
      messages: [
        { id: 'sep-s', type: 'sep', text: '周一 16:40' },
        { id: 's1', side: 'peer', botId: 'shencha', time: '16:40', text: 'PR #42 已复核完毕，无安全与竞态问题，可以合并。' },
      ],
    },
  ];
}
