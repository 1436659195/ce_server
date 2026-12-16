import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createRelayServer } from './server'
import { startWatchdog } from '../shared/watchdog'
import { Hub, deriveStateKey } from './hub'
import { configuredMessagingControl } from './messaging/control'
import { connectionEvent, connectionError, startConnectionDiagnostics } from '../shared/connection-diagnostics'

startConnectionDiagnostics({ component: 'relay' })

// 日志统一带本地时间戳:relay.log 原先无时间戳,故障窗口只能靠文件 mtime 猜(9-19 事故排查痛点)。
const ts = (): string => {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}
for (const m of ['log', 'warn', 'error'] as const) {
  const orig = console[m].bind(console)
  console[m] = (...args: unknown[]) => orig(`[${ts()}]`, ...args)
}

// 静态下载文件路径(中继以 bun 脚本模式跑,import.meta.url 解析正常;src/relay/ → dist|scripts/)。
const here = fileURLToPath(new URL('.', import.meta.url))

// 端口:--port=NNNN 或 RELAY_PORT 环境变量,默认 8606
const portArg = process.argv.find((a) => a.startsWith('--port='))
const port = portArg
  ? Number(portArg.split('=')[1])
  : Number(process.env.RELAY_PORT ?? 8606)

const tlsCert =
  process.argv.find((a) => a.startsWith('--tls-cert='))?.split('=')[1] ?? process.env.RELAY_TLS_CERT
const tlsKey =
  process.argv.find((a) => a.startsWith('--tls-key='))?.split('=')[1] ?? process.env.RELAY_TLS_KEY
// 绑定网卡:--host= 或 RELAY_BIND;都不配 → 不传 host(Node 默认 0.0.0.0,向后兼容)。
// 上反代(Caddy/nginx + TLS)时配 127.0.0.1,使明文 :port 仅本机可达,不对公网暴露(纵深防御)。
const bindHost =
  process.argv.find((a) => a.startsWith('--host='))?.split('=')[1] ?? process.env.RELAY_BIND
// 对外中继地址(--public-url 或 RELAY_PUBLIC_URL):install 脚本注入用它,防 Host 头伪造。不配则回退请求 Host。
const publicUrl =
  process.argv.find((a) => a.startsWith('--public-url='))?.split('=')[1] ?? process.env.RELAY_PUBLIC_URL

// cid→sid/token 持久映射文件:中继重启后 ce 重连仍复用同一 sid(手机配对码长期有效)。
// --state=<path> 可覆盖,默认 ./relay-state.json。
const statePath =
  process.argv.find((a) => a.startsWith('--state='))?.split('=')[1] ??
  join(process.cwd(), 'relay-state.json')
// state 加密密钥(RELAY_STATE_KEY):有则 AES-256-GCM 加密落盘 token,无则明文(降级 + 告警)。
const stateKey = process.env.RELAY_STATE_KEY ? deriveStateKey(process.env.RELAY_STATE_KEY) : null
if (!stateKey) {
  console.warn('[relay] ⚠ 未设 RELAY_STATE_KEY,relay-state.json 明文存 token(生产建议设)')
}
const control = await configuredMessagingControl()
const hub = new Hub(statePath, 1000, stateKey, join(dirname(statePath), 'groups-state.json'),control)
const federationFile = process.env.CE_RELAY_FEDERATION_FILE
if (federationFile) {
  const reload = () => hub.configureFederation(JSON.parse(readFileSync(federationFile, 'utf8')))
  reload()
  process.on('SIGHUP', () => {
    try {
      reload()
      console.log('[relay] federation configuration reloaded')
    } catch {
      console.warn('[relay] federation reload failed, keeping current configuration')
    }
  })
}
// --rotate:一次性维护,重置所有 token 后退出(手机需重新扫码)。
if (process.argv.includes('--rotate')) {
  hub.rotateTokens()
  console.log('[relay] 所有 token 已轮换,手机需重新扫码配对')
  process.exit(0)
}
const { server, close } = createRelayServer(hub, {
  cert: tlsCert && tlsKey ? tlsCert : undefined,
  key: tlsCert && tlsKey ? tlsKey : undefined,
  ceExePath: join(here, '..', '..', 'dist', 'ce-windows-x64.exe'),
  installScriptPath: join(here, '..', '..', 'scripts', 'install.ps1'),
  ceLinuxX64Path: join(here, '..', '..', 'dist', 'ce-linux-x64'),
  ceLinuxArm64Path: join(here, '..', '..', 'dist', 'ce-linux-arm64'),
  ceDarwinX64Path: join(here, '..', '..', 'dist', 'ce-darwin-x64'),
  ceDarwinArm64Path: join(here, '..', '..', 'dist', 'ce-darwin-arm64'),
  sha256Path: join(here, '..', '..', 'dist', 'sha256.txt'),
  installShPath: join(here, '..', '..', 'scripts', 'install.sh'),
  lanPyPath: join(here, '..', '..', 'scripts', 'lan.py'),
  // 插件工坊分发(2026-10-09 起改读 workshop-release/ 入库目录:文件由 ce-platform 打包脚本自动
  //   同步进来并 commit/push —— 中继 git pull 即上架,不再依赖「从开发机手动传文件」;缺文件 404)
  workshopScaffoldPath: join(here, '..', '..', 'workshop-release', 'scaffold.tgz'),
  workshopScaffoldSha256Path: join(here, '..', '..', 'workshop-release', 'scaffold.tgz.sha256'),
  workshopIndexPath: join(here, '..', '..', 'workshop-release', 'index.json'),
  // 雇佣网关访客页(2026-11-20):模板 + 内嵌 tweetnacl 浏览器版(缺一则 /hire 404)
  hirePagePath: join(here, '..', '..', 'scripts', 'hire-page.html'),
  hireNaclPath: join(here, '..', '..', 'node_modules', 'tweetnacl', 'nacl-fast.min.js'),
  // 外部 agent 网关(2026-11-20 2-2):客户端源码(拼装内嵌 nacl)+ 行为手册 + 接入手册
  guestClientPath: join(here, '..', '..', 'scripts', 'ce-guest-client.mjs'),
  guestSkillPath: join(here, '..', '..', 'scripts', 'guest-skill.md'),
  guestInstallPath: join(here, '..', '..', 'scripts', 'guest-install.md'),
  publicUrl,
})
server.on('listening', () => connectionEvent('relay.listening', { port, tls: !!tlsCert, heartbeatIntervalMs: 30_000, maxMissed: 2 }, true))
startWatchdog(() => server.listening)
if (bindHost) {
  server.listen(port, bindHost, () => {
    console.log(`[relay] listening on ${bindHost}:${port}${tlsCert ? ' (wss/TLS)' : ' (ws)'}`)
  })
} else {
  server.listen(port, () => {
    console.log(`[relay] listening on :${port}${tlsCert ? ' (wss/TLS)' : ' (ws)'}`)
  })
}

// 优雅退出(SIGINT 手动 Ctrl+C;SIGTERM 是 systemd/docker 停服务发的信号,原先没接会变强杀)
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    connectionEvent('run.stopping', { signal: sig }, true)
    close().then(() => process.exit(0))
  })
}

// 兜底①:Promise 漏接(最常见的「小意外带崩全场」源)→ 记日志,不退出,保住在用连接。
process.on('unhandledRejection', (reason) => {
  connectionEvent('run.unhandled_rejection', connectionError(reason), true)
  console.error('[relay] ⚠ unhandledRejection(已兜底,不退出):', reason)
})

// 兜底②:未捕获异常 → 进程状态可能已损坏,记日志后优雅退出,交 systemd 拉起(hub 源头已 try/catch,
// 能到这里属罕见漏网;继续跑有数据错乱风险,故退出而非硬扛)。
process.on('uncaughtException', (err) => {
  connectionEvent('run.uncaught_exception', connectionError(err), true)
  console.error('[relay] ✗ uncaughtException(将退出,由 systemd 拉起):', err)
  close().finally(() => process.exit(1))
})
