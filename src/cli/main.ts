import { isMainThread } from 'node:worker_threads'
import { Controllers } from './controllers'
import { digitalPersonThread, runDigitalPersonThread } from './digital-person-thread'
/**
 * ce —— 跑在被控机的 CLI。编排:
 *   连接/拉起本地独立 pty-host + 初始化本地文件树 → 连中继(带持久 cid)注册会话 → 生成密钥+二维码 → 配对握手 → 桥接
 *
 * 持久化:ce 身份(cid + 密钥对)存 ~/.ce/identity.json,中继按 cid 复用 sid/token。
 *   → ce/中继重启后,手机存的配对码(cliPub + sid)仍有效、不必重扫;ce 断线自动重连中继
 *   (指数退避),独立 pty-host 托管的原生 PTY 终端与 ANSI 历史缓冲跨重启/更新不丢。
 *
 * 用法:ce --relay=ws://relay.yourserver[:port] [--workdir=目录]
 */
import WebSocket, { type RawData } from 'ws'
import { Heartbeat } from './heartbeat'
import { watchRelayRegistration } from './relay-registration'
import { startWatchdog } from '../shared/watchdog'
import { connectionEvent, connectionError, relayAddress, startConnectionDiagnostics } from '../shared/connection-diagnostics'
import { hostname, homedir } from 'node:os'
import { writeFileSync, mkdirSync, unlinkSync, readFileSync, readdirSync, chmodSync, renameSync, appendFileSync } from 'node:fs'
import { join, parse as parsePath } from 'node:path'
import { randomBytes, createHash, randomUUID } from 'node:crypto'
import { sharedSecret, seal, open } from '../shared/crypto'
import { encodeFrame, decodeFrame, FrameType, type Frame } from '../shared/frame'
import { handleRpc, listTerminalsRetry, toRemoteTerminals, type HostBackend, type RpcRequest, type RpcResponse } from './bridge'
import { createLocalFileBackend, resolveInRoot } from './local-files'
import { createHostMetricsSampler } from './host-metrics'
import { PtyHostClient } from './pty-client'
import { runPtyHostCli } from './pty-host'
import { runPreflight, type PreflightItem } from './preflight'
import { UploadSessions } from './uploads'
import { ButlerManager } from './butler'
import { AgentRunner } from './agent-runner'
import { ApprovalDispatcher } from './approval'
import { generateHooksConfig, handleHookBody } from './cc-hooks'
import { TermBuffers } from './term-buffers'
import { loadOrCreateIdentity } from './identity'
import { handleHttpProxy, type HttpProxyRequest } from './http-proxy'
import { TermRegistry, gateAttach, type AttachGate } from './term-registry'
import { RemoteGrants, cwdWithinGrant, grantHandshake, grantUsable, grantRpcAllowed, grantTerminalAllowed, grantTicket, normalizeLogical, resolveGrantDirectory, type RemoteGrant, type RemoteCollaborationScope } from './remote-grants'
import { sameCollaborationScope } from './remote-peer'
import { collaborationGrantScope } from './bot-runtime/collaboration'
import { executeGrantFileOperation, type GrantFileRequest } from './remote-provider'
import { CloseProbe } from './close-probe'
import {
  loadAuthorized,
  loadPaired,
  addAuthorized,
  authorizeDelegatedDevice,
  linkDeviceWorkspace,
  removeAuthorized,
  devicesInWorkspace,
  authorize,
  loadPin,
  savePin,
  WorkspaceLinkCodes,
  type DeviceKind,
  type PairingMode,
} from './pairing'
import { spawn, execFile } from 'node:child_process'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import { loadConfig, saveWorkdir } from './config'
import { resolveOsRoot, resolveWorkdir } from './paths'
import { runConsole } from './console'
import { installWorkshop, defaultWorkshopRoot, resolveWorkshopDir } from './workshop'
import { runBotToolBridge } from './bot-tools'
import { sampleHostMetrics } from './rpc-router'
import { runChatCli } from './chat-cli'
import { runMessageCli } from './msg-cli'
import { renderQr } from './qr'
import { rotateLogIfBig } from './log'
import { ManagedTerms } from './managed-terms'

const enc = new TextEncoder()
const dec = new TextDecoder()

/** ce 版本(build 时 --define CE_VERSION 注入;dev 直跑为 'dev')。控制台「查版本」用。 */
declare const CE_VERSION: string | undefined
// 兜底两道:未注入(undefined)→ dev;注入了但异常短(<=1 字符,如曾经的 "v")→ 也回退 dev。
const VERSION = typeof CE_VERSION !== 'undefined' && CE_VERSION.length > 1 ? CE_VERSION : 'dev'

/** daemon 单例锁端口(固定,本机独占):同一时刻只能一个 daemon bind = 机器级单例。
 *  进程死(正常/被杀/崩溃)内核自动回收端口 → 不用手动清,比文件锁可靠(文件锁崩溃留残留)。 */
const LOCK_PORT = 48731

function arg(name: string): string | undefined {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`))
  return found ? found.slice(name.length + 3) : undefined
}

/** 探测当前平台 binary 名后缀(linux/darwin/windows + x64/arm64),自更新下载对应文件用。 */
function detectPlatform(): string {
  const os = process.platform === 'win32' ? 'windows' : process.platform
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  return `${os}-${arch}`
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const unb64 = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64'))

/** 随机十六进制 id(老 hub 未注入 sourcePhoneId 时,握手生成匿名 phoneId 用)。 */
function randId(n = 8): string {
  return randomBytes(n).toString('hex')
}

/** 6 位数字配对 PIN(ce 启动生成一次;pin 模式下新手机首次连接需在 App 输入)。 */
function randomPin(): string {
  return String(Math.floor(Math.random() * 900000) + 100000)
}

const pExecFile = promisify(execFile)

/** 排障日志追加(~/.ce/ce.log,超限轮转)。写失败不致命。 */
function appendCeLog(text: string): void {
  try {
    const p = join(homedir(), '.ce', 'ce.log')
    rotateLogIfBig(p)
    appendFileSync(p, text + '\n')
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/** claude 候选路径表:PATH 解析到的 + 常见安装位(系统路径 / homebrew / 用户位 ~/.local/bin /
 *  nvm 每版本 bin)。systemd user service 的 PATH 常缺用户位(~/.local/bin / nvm)→ 光靠 PATH 会漏。 */
async function claudeCandidates(): Promise<string[]> {
  if (process.platform === 'win32') {
    // Windows 无 sh;探测时靠 shell:true 经 cmd PATHEXT 解析。固定候选带上 npm 全局位与
    // ~/.local/bin(PATH 缺它们时仍可探到)。
    const home = homedir()
    return ['claude', join(process.env.APPDATA ?? home, 'npm', 'claude.cmd'), join(home, '.local', 'bin', 'claude.exe')]
  }
  const out: string[] = []
  try {
    // command -v 按探测时 PATH 解析(探测用 PATH 已记 ce.log,排障可对照)
    const { stdout } = await pExecFile('sh', ['-c', 'command -v claude 2>/dev/null'])
    const p = stdout.trim().split('\n')[0]
    if (p) out.push(p)
  } catch {
    /* PATH 上无 claude */
  }
  const home = homedir()
  out.push('/usr/local/bin/claude', '/usr/bin/claude', '/opt/homebrew/bin/claude', join(home, '.local', 'bin', 'claude'))
  try {
    // nvm:~/.nvm/versions/node/<ver>/bin/claude;倒序(新版本优先)
    const versions = readdirSync(join(home, '.nvm', 'versions', 'node')).sort().reverse()
    for (const v of versions) out.push(join(home, '.nvm', 'versions', 'node', v, 'bin', 'claude'))
  } catch {
    /* 无 nvm */
  }
  return [...new Set(out)]
}

/** 探测一个能跑的 claude 二进制。机器上可能装多份(系统/nvm/npx),PATH 先解析到的可能是坏的
 *  "native binary not installed"。优先 --claude-bin 参数;否则按候选表逐个跑 --version 验证
 *  (stdout/stderr 合并判:含版本号 + 无 native binary 报错才算可用),用第一个好的。管家/CC 对话用它 spawn。
 *  ★ 不再用 GNU timeout 包裹(macOS 没有、Windows 无 sh;挂起防护交给 pExecFile 自带 timeout)。
 *  ★ 全失败 → 显式返回 null,走 butler_nocc / 提示 —— 绝不裸回 'claude' 假装能用(生产红线 C2,
 *    旧版曾静默假通过)。探测用 PATH + 各候选失败原因记 ~/.ce/ce.log(systemd user service 的
 *    PATH 探不到 ~/.local/bin/nvm,排障要能看到它)。 */
async function resolveClaudeBin(): Promise<string | null> {
  const explicit = arg('claude-bin')
  if (explicit) return explicit
  const isWin = process.platform === 'win32'
  const pathNote = `  PATH=${process.env.PATH ?? '(空)'}`
  appendCeLog(`[ce] claude 探测:PATH\n${pathNote}`)
  const fails: string[] = []
  for (const c of await claudeCandidates()) {
    try {
      // pExecFile 自带 8s timeout 防 npx-stub 触发安装挂起;win 经 shell(cmd)解析,unix 直跑绝对路径。
      const { stdout, stderr } = await pExecFile(c, ['--version'], {
        timeout: 8000,
        ...(isWin ? { shell: true, windowsHide: true } : {}),
      })
      const out = `${stdout}${stderr}`
      if (/\d+\.\d+\.\d+/.test(out) && !/native binary not installed/i.test(out)) {
        console.log(`[ce] 管家用 claude: ${c} (${out.trim().split('\n')[0]})`)
        appendCeLog(`[ce] claude 探测:命中 ${c}`)
        return c
      }
      fails.push(`  ${c}: --version 输出不合规(${out.trim().split('\n')[0] || '(空)'})`)
    } catch (e) {
      fails.push(`  ${c}: ${(e as Error).message}`)
    }
  }
  console.warn('[ce] 未找到能跑的 claude(候选 --version 全失败),管家/CC 对话不可用;装好 claude 后重启 ce,或 --claude-bin=<path> 指定')
  appendCeLog(`[ce] claude 探测:全候选失败(共 ${fails.length})\n${pathNote}\n${fails.join('\n')}`)
  return null
}

/**
 * 写 ~/.ce/cc-settings.json(Claude Code hooks 配置,指向 ce 本地 hook 端点)+ 打印启动指引。
 * ce **不 spawn claude**:CC 由用户在终端里起 —— 这样 CC 可被电脑开 Jupyter Lab 接管(同终端同 CC),
 * 与管家(ce 托管 Agent SDK)区分。ce 只提供 hooks 配置 + 审批/转发管道。
 */
function writeCcSettings(port: number): void {
  const url = `http://127.0.0.1:${port}/hook`
  const cfg = generateHooksConfig({ url })
  try {
    const ceDir = join(homedir(), '.ce')
    mkdirSync(ceDir, { recursive: true })
    writeFileSync(join(ceDir, 'cc-settings.json'), JSON.stringify(cfg, null, 2))
    console.log('[ce] 已生成 CC hooks 配置:~/.ce/cc-settings.json')
    console.log('[ce] 启动 CC 移动审查:在终端里跑  claude --settings ~/.ce/cc-settings.json')
    console.log('[ce]   (PreToolUse 写/执行类 → 手机审批;PostToolUse → 手机审查事件)')
  } catch {
    /* 写失败→忽略(用户可手抄 hooks 配置;审查功能可选,不影响终端/文件/管家) */
  }
}

async function main(): Promise<void> {
  const relayUrl = arg('relay') ?? loadConfig().relay
  if (!relayUrl) {
    console.error('用法:ce --relay=ws://relay.yourserver[:port] [--workdir=目录]')
    console.error('（或先运行一行安装器: curl -fsSL http://<relay>/install.sh | sh）')
    console.error('（Windows: irm http://<relay>/install.ps1 | iex）')
    process.exit(1)
  }
  const identity = loadOrCreateIdentity()
  const relayEndpoint = relayAddress(relayUrl)
  startConnectionDiagnostics({ component: 'ce', machineId: identity.cid, version: VERSION })
  connectionEvent('relay.configured', { relay: relayEndpoint, heartbeatIntervalMs: 30_000, maxMissed: 2, registrationTimeoutMs: 15_000, reconnectMinMs: 2000, reconnectMaxMs: 30_000 }, true)

  // 期望工作目录(Jupyter root_dir):--workdir > config.json 的 workdir > config.root(install.ps1
  // 选盘,默认有 D: 用 D:;盘没了 resolveOsRoot 回退 cwd 盘根并 warn)> cwd 盘根。
  // CLI --workdir 传入即落盘 config.json —— 开机自启(注册表 Run / systemd)不携带任何 CLI 参数,
  // 不落盘则重启即丢。无效目录区分来源:CLI(用户在场)→ 可行动报错退出;config 陈旧(目录被删/
  // 盘被拔)→ 大声警告后回退(仍有选盘根兜底)—— daemon 是手机的命脉,不能因陈旧配置变砖。
  const cfg = loadConfig()
  let desiredRoot: string
  const wd = resolveWorkdir(arg('workdir'), cfg.workdir)
  if ('invalid' in wd) {
    if (wd.origin === 'cli') {
      console.error(`[ce] --workdir 指向的目录无效:"${wd.invalid}"(不存在或不是文件夹),请检查路径后重试。`)
      console.error('     恢复默认(选盘根/宿主机根):去掉 --workdir 并删除 ~/.ce/config.json 里的 workdir 字段')
      process.exit(1)
    }
    console.error(`[ce] ~/.ce/config.json 里的 workdir "${wd.invalid}" 已不存在(目录被删/移动/盘被拔?),本次回退默认根目录,不影响连接;请更新或删除该字段`)
    desiredRoot = resolveOsRoot(cfg.root, parsePath(process.cwd()).root)
  } else if (wd.origin === 'default') {
    desiredRoot = resolveOsRoot(cfg.root, wd.dir) // 都没选 → 选盘根优先(Windows install.ps1 选盘)
  } else {
    desiredRoot = wd.dir
    if (wd.origin === 'cli') {
      if (!saveWorkdir(wd.dir)) console.error('[ce] 警告:工作目录写入 ~/.ce/config.json 失败,重启后将回退默认根目录')
      else console.log(`[ce] 已记住工作目录:${wd.dir}(~/.ce/config.json,重启后仍生效;不选则默认选盘根/宿主机根)`)
    }
  }

  // 尽早登记 daemon(pid + starting):让控制台立刻发现「daemon 已在启动」并耐心等就绪,
  // 而不是 12s 等不到就绪 daemon.json 就误报失败、还重复 spawn 多个 daemon。
  // (首次 resolveJupyter 要 pip install jupyterlab ~1-2 分钟,远超控制台原 12s 等待。)
  try {
    const ceDir0 = join(homedir(), '.ce')
    mkdirSync(ceDir0, { recursive: true })
    writeFileSync(join(ceDir0, 'daemon.json'), JSON.stringify({ pid: process.pid, port: null, starting: true, version: VERSION, startAt: Date.now() }))
    // starting 态的 daemon.json 随本进程退出清掉:此后任何退出路径(前置检查失败/装 Jupyter 被拒/
    // pip 失败/正常退出)都不留 stale starting 文件 —— 控制台读到只会误等「启动中」。就绪后
    // daemon.json 被重写为 starting:false,此 handler 读不到 starting → 不误删就绪态。
    process.on('exit', () => {
      try {
        const cur = JSON.parse(readFileSync(join(ceDir0, 'daemon.json'), 'utf8')) as { starting?: boolean }
        if (cur.starting) unlinkSync(join(ceDir0, 'daemon.json'))
      } catch { /* 无文件/读不了 → 没什么可清 */ }
    })
  } catch {
    /* 写失败不阻塞启动 */
  }

  const root = desiredRoot
  console.log(`[ce] 工作目录:${root}`)
  const localFiles = createLocalFileBackend(root)
  const ptyClient = new PtyHostClient()
  await ptyClient.ensureConnected()
  const ptyHealth = await ptyClient.health()
  console.log(`[ce] PTY 宿主已连接 pid=${ptyHealth.pid ?? '?'} 现役终端=${ptyHealth.terminalCount ?? 0}`)

  const hostBackend: HostBackend = {
    ...localFiles,
    createTerminal: async (cwd) => ptyClient.createTerminal(resolveInRoot(root, cwd)),
    listTerminals: () => ptyClient.listTerminals(),
  }

  // --insecure:容忍自签证书(bun 下 ws 的 rejectUnauthorized 不生效,改设环境变量)
  const insecure = process.argv.includes('--insecure')
  if (insecure) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

  // 持久身份:cid(机器标识)+ E2E 密钥对(存 ~/.ce/identity.json)。重启复用 →
  // 中继按 cid 复用 sid/token、手机存的 cliPub 长期有效,不必重扫。
  const cliPriv = identity.privateKey
  const cliPubB64 = b64(identity.publicKey)
  const controllers = new Controllers(join(homedir(), '.ce', 'mori-controllers.json'), cliPubB64)
  const cid = identity.cid

  // 大文件分段上传会话(root 内直接 node:fs 落盘;见 uploads.ts 头注)
  const uploads = new UploadSessions(root)
  const hostMetrics = createHostMetricsSampler(root)

  let ws: WebSocket | null = null
  // 多手机共连:每台手机一条独立 E2E 通道(phoneId → 派生 sharedKey + 显示名)。
  // 握手按 frame.sourcePhoneId(hub 注入)分通道;加密按 targetPhoneId、解密按 sourcePhoneId 寻路。
  const phoneKeys = new Map<string, { sharedKey: Uint8Array; name: string; owner?: string; grant?: { id: string; directory: string } }>()
  // 远程授权(其他电脑连接):另一台机器上的 ce 带着数字人,以 grant-<hex> 为编号连到本机,只能操作终端。
  // 凭证表落盘 ~/.ce/remote-grants.json;握手只认「密钥对本次临时公钥的 HMAC」,不带密钥明文。
  const remoteGrants = new RemoteGrants(join(homedir(), '.ce', 'remote-grants.json'))
  /** 该对端若带凭证,返回它登记的目录;undefined = 普通手机(全部接口)。 */
  const peerGrant = (peerId: string) => phoneKeys.get(peerId)?.grant
  const currentPeerGrant = (peerId: string) => {
    const marker = peerGrant(peerId)
    return marker ? remoteGrants.get(marker.id) : undefined
  }
  // 远程授权与普通手机均按一手机一工作区严格隔离，不跨工作区旁观。
  // 中继会话号与令牌:开远程授权时写进票据,对端凭它连到本机的会话。
  let relaySid = ''
  let relayJoinToken = ''
  // 握手认证:pin 模式下新手机首次连接须带正确 PIN 才入白名单,已授权 phoneId 重连放行;
  //   --pairing-mode=open 退回旧的「明文 phonePub 即配对」(过渡兼容)。白名单持久 ~/.ce/authorized-phones.json。
  // 2026-09-21:① 内存 Set 与磁盘同步(配对 add/踢出 delete —— 此前只写盘,同进程内新配对手机
  //   一重连(杀 app 重开)就被内存旧名单拒掉,真机"过段时间连不上必须重扫"主根因);
  //   ② PIN 持久 ~/.ce/pin.json(此前每次启动随机 → 白名单意外丢条目即"必须重扫")。
  const pairingMode = (arg('pairing-mode') ?? 'pin') as PairingMode
  const authorized = loadAuthorized()
  const deviceWorkspaceMap = new Map<string, string>()
  const workspaceLinkCodes = new WorkspaceLinkCodes()
  let localDesktopUnlock: {
    unlocked: true
    desktopId: string
    desktopName: string
    workspaceId: string
    unlockedBy: string
    unlockedAt: number
  } | null = null
  const syncPairedCache = () => {
    const list = loadPaired()
    authorized.clear()
    deviceWorkspaceMap.clear()
    for (const p of list) {
      authorized.add(p.id)
      deviceWorkspaceMap.set(p.id, p.workspaceId || p.id)
    }
    return list
  }
  syncPairedCache()
  /** 解析某设备所属工作区 ID:远程授权独立按 peerId 隔离;普通设备按共享 workspaceId 映射。 */
  const wsOf = (deviceId: string): string => (peerGrant(deviceId) ? deviceId : (deviceWorkspaceMap.get(phoneKeys.get(deviceId)?.owner ?? deviceId) ?? phoneKeys.get(deviceId)?.owner ?? deviceId))

  let currentPin = pairingMode === 'pin' ? (arg('pin') ?? loadPin() ?? randomPin()) : ''
  if (currentPin) savePin(currentPin) // 显式 --pin 也落盘:下次不带参启动沿用同一枚,手机记住的 PIN 不作废
  // 按工作区隔离:内部按 `${workspaceId}\0${localName}` 隔离,对外每工作区各自 1, 2, 3, 4... 独立编号。
  // 同一工作区内的多台设备(如两台手机 + Windows PC)共享同一套终端与 512KB 历史并实时镜像输出。
  const TERM_KEY_SEP = '\0'
  const termKey = (wsId: string, name: string): string => `${wsId}${TERM_KEY_SEP}${name}`
  const parseTermKey = (key: string): { wsId: string; name: string } | null => {
    const idx = key.indexOf(TERM_KEY_SEP)
    return idx > 0 ? { wsId: key.slice(0, idx), name: key.slice(idx + 1) } : null
  }
  const workspaceViewers = new Map<string, Set<string>>() // termKey(wsId, name) → 正在查看该终端的同工作区 deviceId 集
  const attachedTerms = new Set<string>() // 已向 pty-host 订阅实时流的 termKey
  const replayedFor = new Map<string, Set<string>>() // termKey → 本次连接内已回放过历史快照的 deviceId
  const inFlightAttach = new Map<string, Promise<void>>() // 并发 attach 去重(key: termKey\0deviceId)

  // managed 终端集落盘(~/.ce/managed-terminals.json):terms 是内存态,daemon 重启即空 →
  // listTerminals 全员 managed=false → 手机杀 app 重开不自动恢复(会话管理「清空」观感)。
  // 重启后由它合并标注;终端真没了(Jupyter 列表不含)由 listTerminals 顺手 prune。
  const managedTerms = new ManagedTerms(join(homedir(), '.ce', 'managed-terminals.json'))
  // 终端注册表落盘(~/.ce/terminal-registry.json):实例指纹(治编号复用错粘改名)+ 归属
  // (多端模型:游离=没人接管过,任何人可接;归属=只有属主能用,杀 app 仍在,软移除才释放)。
  // 由 60s 验活轮询 + listTerminals RPC 对账维护;中继不参与(零存储,只透传加密帧)。
  const termRegistry = new TermRegistry(join(homedir(), '.ce', 'terminal-registry.json'))
  // 终端输出环形缓冲:转发 TermOutput 时旁路 append(与 owner 无关);read_terminal 工具读它(ce 本地,不回程问手机)。
  const buffers = new TermBuffers(500)
  // AI 管家:每台手机一个 cc(stream-json,全 pipe 由 ce spawn),ce 桥接 ButlerStdin/ButlerOutput。
  // claudeBin:探测一个能跑的 claude(候选表 + --version 实测,见 resolveClaudeBin)。可能为 null
  //   (全候选失败)—— 管家/CC 对话此时显式走 nocc/提示路径,不再裸回 'claude' 假装能用。
  const claudeBin = await resolveClaudeBin()
  const butlers = new ButlerManager({
    onOutput: (sid, owner, chunk) => encryptThenSend(FrameType.ButlerOutput, chunk, { sid, targetPhoneId: owner }),
    onExit: (sid, owner, code) => {
      // code -2 = spawn/对话异常(含 ENOENT=claude 没装、ENOEXEC);127 = sh "command not found"。两者 → butler_nocc;其余 = 进程退出。
      const subtype = code === -2 || code === 127 ? 'butler_nocc' : 'butler_exit'
      encryptThenSend(
        FrameType.ButlerOutput,
        enc.encode(JSON.stringify({ type: 'system', subtype, code })),
        { sid, targetPhoneId: owner },
      )
    },
    // 终端工具依赖:list 只列【ce 经手的终端】(= 你 app 里开着的)= terms.keys()。
    //   不用 Jupyter 全量 /api/terminals——那会含机器上没在 app 开的终端,而那些 ce 没中继、读不到也发不了,
    //   列出来反而误导。terms 比 buffers 全:开了但还没喷输出的终端也在 terms 里(缓冲里没有)。
    //   read 走 buffers(输出缓冲),send 写 terminado stdin(复用 TermStdin 同款 ['stdin',text])。
    deps: {
      listTerminals: async () => [],
      readTerminal: () => '',
      send: async () => {},
    },
    depsForOwner: (owner) => {
      const wsId = wsOf(owner)
      return {
        listTerminals: async () => {
          try {
            return (await ptyClient.listTerminals(wsId)).map((t) => t.name)
          } catch {
            return []
          }
        },
        readTerminal: (name, n) => buffers.read(termKey(wsId, name), n),
        send: async (name, text) => { await ptyClient.write(name, text, wsId) },
      }
    },
    claudeBin,
  })
  // CC 对话 agent-runner(Agent SDK,「通用口子」):一机一个 cc 会话,跑在 ce 启动目录(= 用户项目)。
  // 与 butler 同源模式但独立(管家是终端监督,CC 对话是项目 coding;两者不共用 proc)。事件走 AgentEvent 帧。
  const agentRunner = new AgentRunner({
    onEvent: (owner, sid, event) =>
      encryptThenSend(FrameType.AgentEvent, enc.encode(JSON.stringify(event)), { sid, targetPhoneId: owner }),
    onExit: (sid, _owner, code) => console.log(`[ce:agent-runner] ${sid} 退出(code=${code})`),
    claudeBin,
    cwd: root, // jupyter root_dir(OS 路径):CC 对话 cwd 的 base,手机传的相对路径相对它拼
  })
  let qrPrinted = false
  const domain = digitalPersonThread({
    cid, identity, root, relayUrl, claudeBin,
    enabled: !process.argv.includes('--communication-only') && process.env.CE_DIGITAL_PEOPLE !== '0',
  }, {
    sid: () => relaySid,
    issue: (actor, proposal) => {
      if (!relayUrl || !relaySid || !relayJoinToken || proposal.scope.providerId !== relaySid || proposal.ownerPhoneId !== actor) throw new Error('本机提供端或主人身份未确认')
      const target = resolveGrantDirectory(root, proposal.scope.directory)
      if (!target.ok) throw new Error(target.error)
      const created = remoteGrants.createCollaboration({ label: '数字人任务协作', directory: target.directory, directoryAbs: target.abs, createdBy: actor, collaboration: collaborationGrantScope(proposal) }, { actorPhoneId: actor, ownerPhoneId: proposal.ownerPhoneId })
      return grantTicket(created, { relayUrl, sid: relaySid, cliPub: cliPubB64, token: relayJoinToken, platform: process.platform })
    },
    ticket: grantId => {
      const grant = remoteGrants.get(grantId)
      return grant?.collaboration && relaySid && relayJoinToken ? grantTicket(grant, { relayUrl, sid: relaySid, cliPub: cliPubB64, token: relayJoinToken, platform: process.platform }) : undefined
    },
    verify: ticket => {
      const grant = remoteGrants.get(ticket.grantId)
      if (!grantUsable(grant) || !grant.collaboration || ticket.sid !== relaySid || ticket.cliPub !== cliPubB64 || ticket.key !== grant.key || ticket.peerId !== grant.peerId || ticket.directory !== grant.directory || ticket.directoryAbs !== grant.directoryAbs || !ticket.collaboration || !sameCollaborationScope(ticket.collaboration, grant.collaboration)) throw new Error('本机协作票据已失效或范围不符')
      return { grantId: grant.id, peerId: grant.peerId, directory: grant.directory, directoryAbs: grant.directoryAbs, collaboration: grant.collaboration }
    },
    revoke: ticket => {
      const grant = remoteGrants.get(ticket.grantId)
      if (!grant?.collaboration || ticket.sid !== relaySid || ticket.cliPub !== cliPubB64 || ticket.key !== grant.key || ticket.peerId !== grant.peerId) throw new Error('本机协作撤销身份不符')
      remoteGrants.revoke(grant.id)
    },
    sendEnvelope: env => sendFrame({ type: FrameType.GroupFrame, payload: enc.encode(JSON.stringify(env)) }),
    rosterSessions: async () => {
      let terminals: Array<{ name: string; cwd?: string }> = []
      try {
        terminals = (await listTerminalsRetry(hostBackend)).map((t) => ({ name: t.name, cwd: t.cwd }))
      } catch {}
      return { terminals, agentSessions: agentRunner.sessions().map((s) => ({ sid: s.sid, cwd: s.cwd })) }
    },
    sessions: () => agentRunner.sessions(),
    writeStdin: (sid, text) => agentRunner.writeStdin(sid, text),
  }, authorized)
  const lost = controllers.recoveries().map(r => r.id)
  if (lost.length) void domain.recover('', lost, { op: 'freeze' })
  let shuttingDownRuntime = false
  let restartRequested = false
  let keepPtyOnExit = false
  let hookServerRef: { stop(): void } | null = null
  const stopRuntime = () => {
    if (shuttingDownRuntime) return
    shuttingDownRuntime = true
    connectionEvent('run.stopping', { restartRequested, keepPtyOnExit }, true)
    const finalize = async () => {
      try { hookServerRef?.stop() } catch { /* 已停 */ }
      try { unlinkSync(join(homedir(), '.ce', 'daemon.json')) } catch { /* 已不在 */ }
      // 停止([x]/SIGINT/SIGTERM)时连同 pty-host 与全部终端一起关闭;重启([r])与更新([u])只断 socket 保留终端。
      if (keepPtyOnExit) ptyClient.disconnect()
      else await ptyClient.shutdownHost()
      await domain.close().catch(error => console.warn('[ce:bot] 关闭数字人服务失败', error.message))
    }
    void finalize().finally(() => process.exit(restartRequested ? 75 : 0))
  }
  process.once('SIGINT', stopRuntime)
  process.once('SIGTERM', stopRuntime)
  let reconnectDelay = 2000
  let lastProgress = performance.now()
  const progressed = () => { lastProgress = performance.now() }
  startWatchdog(() => performance.now() - lastProgress < 75_000)

  // ── CC 移动审查楔子(M25 通用审批 + M26 CC hooks 本地接收器)───────────────────────
  // CC 跑在被控机终端里(非 ce 托管),ce 写 hooks 配置指向本地端点:
  //   PreToolUse(写/执行类)→ blocking 等手机审批;PostToolUse(全部)→ 即发事件给手机渲染。
  // 通用(dispatcher / AgentEvent / resolveApproval RPC)= agent 无关;CC 专属(hooks 配置/解析)= cc-hooks.ts。
  /** 广播一条 AgentEvent 给该 ce 上所有已配对手机。
   *  v1 审查楔子:事件/审批请求不定向单机 —— 该 ce 上所有授权手机都可见(多手机任一可审/批,先到先得)。 */
  function broadcastAgentEvent(plaintext: Uint8Array, sid?: string): void {
    for (const [phoneId, info] of phoneKeys) {
      if (info.grant) continue // 远程数字人不是人:不收审批卡和事件广播
      sendFrame({ type: FrameType.AgentEvent, sid, targetPhoneId: phoneId, payload: seal(info.sharedKey, plaintext) })
    }
  }
  const approvals = new ApprovalDispatcher({
    // 审批请求 → 包成 AgentEvent 广播(PreToolUse 事件 = 手机审批卡数据源:tool+input 即够渲染)。
    onPending: (req) =>
      broadcastAgentEvent(
        enc.encode(
          JSON.stringify({ kind: 'PreToolUse', reqId: req.reqId, terminalId: req.terminalId, tool: req.tool, input: req.input }),
        ),
      ),
    // resolved(手机决策 / 超时 / cancelAll)→ 广播通知,手机同步/清卡(多手机下他机卡也清)。
    onResolved: (reqId, resolved) =>
      broadcastAgentEvent(enc.encode(JSON.stringify({ kind: 'approval_resolved', reqId, resolved }))),
    // 55s < CC PreToolUse hook 默认 60s 超时:ce 先于 CC 结掉,手机卡不僵尸、hook 不被 CC 强杀成 block。
    timeoutMs: 55_000,
  })

  /** 系统托管时由 supervisor 拉起；独立运行保留 detached 重启。重启/更新保留 pty-host 与活跃终端。 */
  function restartDaemon(): void {
    keepPtyOnExit = true
    if (process.env.INVOCATION_ID || process.env.CE_SUPERVISED === '1') restartRequested = true
    else {
      const isDev = process.argv[1]?.endsWith('.ts') ?? false
      const extra = process.argv.slice(2)
      if (!extra.includes('--daemon')) extra.push('--daemon')
      const args = isDev ? [process.argv[1]!, ...extra] : extra
      spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd: process.cwd(), windowsHide: true }).unref()
    }
    setTimeout(() => process.kill(process.pid, 'SIGINT'), 50) // 先回 Response 再退
  }

  /** 自更新:比 sha256 → 下载 → 验签 → 替换 binary → 重启。失败不替换(回滚安全)。 */
  async function doUpdate(): Promise<{ ok: boolean; updated?: boolean; error?: string }> {
    if (!relayUrl) return { ok: false, error: '无 relay 配置(无法检查更新)' }
    const httpBase = relayUrl.replace(/^ws/, 'http')
    const binaryName = `ce-${detectPlatform()}${process.platform === 'win32' ? '.exe' : ''}`
    let remoteHash: string | undefined
    try {
      const txt = await (await fetch(`${httpBase}/dl/sha256.txt`)).text()
      remoteHash = txt.split('\n').find((l) => l.includes(binaryName))?.trim().split(/\s+/)[0]
    } catch {
      return { ok: false, error: '取远端 sha256.txt 失败(中继可达?)' }
    }
    if (!remoteHash) return { ok: false, error: `远端清单无 ${binaryName}` }
    const localHash = createHash('sha256').update(readFileSync(process.execPath)).digest('hex')
    if (localHash === remoteHash) return { ok: true, updated: false }
    const buf = new Uint8Array(await (await fetch(`${httpBase}/dl/${binaryName}`)).arrayBuffer())
    if (createHash('sha256').update(buf).digest('hex') !== remoteHash) {
      return { ok: false, error: '下载内容 sha256 不符(疑似篡改),已中止替换' }
    }
    const target = process.execPath
    const tmp = `${target}.new`
    writeFileSync(tmp, buf)
    chmodSync(tmp, 0o755)
    try {
      renameSync(tmp, target)
    } catch {
      // Windows:运行中 exe 不可直接覆盖 → 先移走旧的
      try { renameSync(target, `${target}.old`) } catch { /* 无旧 */ }
      renameSync(tmp, target)
    }
    restartDaemon()
    return { ok: true, updated: true }
  }

  /** /control/* 控制台 API(只本机 127.0.0.1)。复用 main 闭包状态,零重构。 */
  async function controlRoute(req: Request, url: URL): Promise<Response> {
    const json = (o: unknown, status = 200) =>
      new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
    const path = url.pathname
    try {
      if (path === '/control/state') {
        // 连接码:daemon 注册中继成功后 printQr 落盘 ~/.ce/connection-code.json;尚未注册则 null(控制台提示稍后再试)
        let connectionCode: string | null = null
        try {
          connectionCode = readFileSync(join(homedir(), '.ce', 'connection-code.json'), 'utf8')
        } catch { /* 文件还没写 */ }
        return json({
          running: true, pid: process.pid, version: VERSION, messagingReady: domain.ready,
          relay: relayUrl, workdir: root,
          ptyHost: await ptyClient.health(),
          pairingMode,
          pin: currentPin,
          recoveries: controllers.recoveries(),
          phones: [...phoneKeys.entries()].filter(([, v]) => !v.grant).map(([id, v]) => ({ id, name: v.name, workspaceId: wsOf(id) })),
          paired: syncPairedCache(),
          localDesktop: localDesktopUnlock,
          wsConnected: ws?.readyState === WebSocket.OPEN,
          connectionCode,
        })
      }
      if (path === '/control/stop') {
        setTimeout(() => process.kill(process.pid, 'SIGINT'), 50) // 先回 Response,再优雅退出
        return json({ ok: true })
      }
      if (path === '/control/restart') {
        restartDaemon()
        return json({ ok: true })
      }
      if (path === '/control/update') {
        return json(await doUpdate())
      }
      if (path === '/control/pin' && req.method === 'POST') {
        const { pin } = await req.json() as { pin?: string }
        if (!pin || !/^\d{6}$/.test(pin)) return json({ ok: false, error: 'PIN 须 6 位数字' }, 400)
        currentPin = pin
        savePin(pin) // 2026-09-21:改 PIN 也落盘(此前只在内存,重启即回旧值,用户以为改了)
        return json({ ok: true, pin: currentPin })
      }
      if (path === '/control/recover' && req.method === 'POST') {
        if (req.headers.get('origin') || !req.headers.get('content-type')?.startsWith('application/json')) return json({ ok: false }, 403)
        const { from, to } = await req.json() as { from: string; to: string }
        if (!authorized.has(to)) return json({ ok: false, error: '请先配对新手机' }, 400)
        controllers.permit(from, to)
        return json({ ok: true })
      }
      if (path === '/control/unpair' && req.method === 'POST') {
        const { phoneId, lost } = await req.json() as { phoneId?: string; lost?: boolean }
        if (!phoneId) return json({ ok: false, error: '缺 phoneId' }, 400)
        if (lost) {
          if (!authorized.has(phoneId) || req.headers.get('origin')) return json({ ok: false, error: '请在本机选择已配对手机' }, 403)
          controllers.detach(phoneId)
          if (currentPin) savePin(currentPin = randomPin())
        }
        disconnectControllers(phoneId, true)
        if (lost) {
          const frozen = await domain.recover('', [phoneId], { op: 'freeze' })
          if (!frozen.ok) return json(frozen, 500)
        }
        await revokePairedDevice(phoneId)
        return json({ ok: true, paired: syncPairedCache() })
      }
      if (path === '/control/link-workspace' && req.method === 'POST') {
        const { deviceId, targetWorkspaceId } = await req.json() as { deviceId?: string; targetWorkspaceId?: string }
        if (!deviceId || !targetWorkspaceId) return json({ ok: false, error: '缺 deviceId 或 targetWorkspaceId' }, 400)
        const updated = linkDeviceWorkspace(deviceId, targetWorkspaceId)
        if (!updated) return json({ ok: false, error: '设备不在已配对名单中' }, 404)
        const paired = syncPairedCache()
        for (const viewers of workspaceViewers.values()) viewers.delete(deviceId)
        for (const replayed of replayedFor.values()) replayed.delete(deviceId)
        console.log(`[ce] 工作区关联: device=${deviceId} → workspace=${targetWorkspaceId}`)
        return json({ ok: true, device: updated, paired })
      }
      if (path === '/control/logs') {
        const n = Number(url.searchParams.get('n') ?? 80)
        try {
          const lines = readFileSync(join(homedir(), '.ce', 'ce.log'), 'utf8').split('\n').slice(-n).join('\n')
          return json({ ok: true, lines })
        } catch {
          return json({ ok: true, lines: '(暂无日志文件)' })
        }
      }
      if (path === '/control/doctor') {
        return json({
          relay: { url: relayUrl, connected: ws?.readyState === WebSocket.OPEN },
          workdir: root,
          ptyHost: await ptyClient.health(),
          claude: claudeBin,
          config: loadConfig(),
        })
      }
      return json({ error: 'not found' }, 404)
    } catch (e) {
      return json({ error: (e as Error).message }, 500)
    }
  }

  // CC hooks 本地接收器:Bun.serve 监听空闲端口,curl POST /hook → handleHookBody。
  // listen(0) 让 OS 分配端口(避免固定端口被占),拿到实际端口后写进 hooks 配置;只听 127.0.0.1(hook
  // 命令在本机跑,审批端点绝不应对外暴露)。启动失败不致命:审查功能不可用,终端/文件/管家照常。
  try {
    const hookServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req, server) {
        const url = new URL(req.url)
        if (url.pathname === '/control/update') server.timeout(req, 180)
        if (url.pathname.startsWith('/control/')) return controlRoute(req, url)
        if (url.pathname.startsWith('/msg/v1/') || url.pathname === '/bot/tool') return domain.http(req)
        if (url.pathname === '/chat/op' && req.method === 'POST') {
          // ce chat 薄 CLI 入口(仅 127.0.0.1 可达,与 /hook 同一收口):参数形状见 chat.ts localOp
          try {
            const body = (await req.json()) as { agent?: string; op: string } & Record<string, unknown>
            const r = await domain.local(body)
            return new Response(JSON.stringify(r), { headers: { 'content-type': 'application/json' } })
          } catch (e) {
            return new Response(JSON.stringify({ ok: false, error: (e as Error).message }), { status: 400, headers: { 'content-type': 'application/json' } })
          }
        }
        if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
        const raw = await req.text()
        // PreToolUse → approvals.request 阻塞 55s 等手机 → 回 permissionDecision;
        // 其余 → 广播 AgentEvent 即发 → 回空放行。非法 body → 回空(绝不卡 CC)。
        const resp = await handleHookBody(raw, {
          requestApproval: (ev) => approvals.request(undefined, ev.tool ?? 'unknown', ev.input ?? {}),
          emitEvent: (ev) =>
            broadcastAgentEvent(
              enc.encode(
                JSON.stringify({ kind: ev.hook, tool: ev.tool, input: ev.input, sessionId: ev.sessionId, cwd: ev.cwd }),
              ),
            ),
        })
        return new Response(JSON.stringify(resp), { headers: { 'content-type': 'application/json' } })
      },
    })
    hookServerRef = hookServer
    const hookPort = hookServer.port
    if (hookPort !== undefined) {
      domain.endpoint(`http://127.0.0.1:${hookPort}/bot/tool`)
      console.log(`[ce] CC hooks 接收器监听 127.0.0.1:${hookPort}(PreToolUse 审批 / PostToolUse 转发)`)
      writeCcSettings(hookPort)
      // 记 daemon 元信息:控制台据此发现并连上控制端点;退出时清理(避免留 stale 指向)。
      try {
        const ceDir = join(homedir(), '.ce')
        mkdirSync(ceDir, { recursive: true })
        writeFileSync(join(ceDir, 'daemon.json'), JSON.stringify({ port: hookPort, pid: process.pid, starting: false, version: VERSION, startAt: Date.now() }))
      } catch { /* 写失败→控制台发现不了,不致命 */ }
    }
  } catch (e) {
    console.warn('[ce] CC hooks 接收器启动失败(审查功能不可用,终端/文件/管家不受影响):', (e as Error).message)
  }

  function disconnectControllers(owner: string, all = false) {
    for (const [id, peer] of phoneKeys) if (peer.owner === owner && (all || !controllers.active(owner, id))) {
      phoneKeys.delete(id)
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'mori-route', id, owner: null }))
    }
  }

  function sendFrame(f: Frame): void {
    ws?.send(dec.decode(encodeFrame(f)))
  }
  function encryptThenSend(
    type: FrameType,
    plaintext: Uint8Array,
    opts: { sid?: string; reqId?: string; targetPhoneId: string }
  ): void {
    // 多 phone:按 targetPhoneId 取该 phone 的 E2E key 加密;无该 phone(已离开/未配对)→ 不发
    const sk = phoneKeys.get(opts.targetPhoneId)?.sharedKey
    if (!sk) return
    sendFrame({
      type,
      sid: opts.sid,
      reqId: opts.reqId,
      targetPhoneId: opts.targetPhoneId,
      payload: seal(sk, plaintext),
    })
  }

  /** race loser 通知:两手机近乎同时接管同一空闲终端,先到先得裁决后,给落败方(loserPhoneId)
   *  发一条加密 Control{op:'attachDenied'},载占用者显示名(竞争胜者或持久属主)。loser 收到后
   *  本地回滚会话 + 提示用户。用 loser 自己的 sharedKey 加密 + targetPhoneId 路由(中继据此寻路)。 */
  function denyAttach(name: string, loserPhoneId: string, occupiedByName: string): void {
    encryptThenSend(
      FrameType.Control,
      enc.encode(
        JSON.stringify({
          op: 'attachDenied',
          name,
          occupiedBy: occupiedByName,
        })
      ),
      { targetPhoneId: loserPhoneId }
    )
  }

  /** 终端死亡通知:Control{op:'termGone'}。手机据此把对应 tab 标死(死面板)+ 清该编号的
   *  持久改名/类型(实例没了,编号可能被新终端复用,不许错粘)。 */
  function shareControl(k: string, name: string, source: string) {
    for (const id of phoneKeys.keys()) {
      if (id !== source && wsOf(id) === wsOf(source)) offerControl(k, name, id)
    }
  }

  function offerControl(k: string, name: string, device: string) {
    if (termRegistry.ownerOf(k)?.id !== wsOf(device)) return
    const control = termRegistry.control(k, device)
    if (control) encryptThenSend(FrameType.Control, enc.encode(JSON.stringify({
      op: 'termControl', name, finger: termRegistry.fingerOf(k), control,
    })), { targetPhoneId: device })
  }

  function canDrive(k: string, name: string, device: string) {
    const control = termRegistry.control(k, device)
    if (!control || control.holder === 'here') return true
    offerControl(k, name, device)
    return false
  }

  function sendTermGone(name: string, phoneId: string): void {
    encryptThenSend(
      FrameType.Control,
      enc.encode(JSON.stringify({ op: 'termGone', name })),
      { targetPhoneId: phoneId }
    )
  }

  /** 通知某工作区内所有在线设备某终端已死亡(不跨工作区广播)。 */
  function sendTermGoneToWorkspace(wsId: string, name: string): void {
    for (const deviceId of phoneKeys.keys()) {
      if (wsOf(deviceId) === wsId) sendTermGone(name, deviceId)
    }
  }

  /** 移除某已配对设备:若该工作区还有其他共享设备则保活终端;若为工作区最后一台设备则清理终端。 */
  async function revokePairedDevice(deviceId: string): Promise<void> {
    disconnectControllers(deviceId, true)
    const { workspaceId, remainingInWorkspace } = removeAuthorized(deviceId)
    syncPairedCache()
    phoneKeys.delete(deviceId)
    for (const viewers of workspaceViewers.values()) viewers.delete(deviceId)
    for (const replayed of replayedFor.values()) replayed.delete(deviceId)
    if (localDesktopUnlock?.desktopId === deviceId) localDesktopUnlock = null
    if (remainingInWorkspace === 0) {
      await ptyClient.killWorkspace(workspaceId).catch(() => {})
      const prefix = `${workspaceId}${TERM_KEY_SEP}`
      for (const k of [...attachedTerms]) if (k.startsWith(prefix)) attachedTerms.delete(k)
      for (const k of [...replayedFor.keys()]) if (k.startsWith(prefix)) replayedFor.delete(k)
      for (const k of [...workspaceViewers.keys()]) if (k.startsWith(prefix)) workspaceViewers.delete(k)
      for (const k of [...managedTerms.values()]) if (k.startsWith(prefix)) managedTerms.remove(k)
      const removed = termRegistry.namesOwnedBy(workspaceId)
      for (const k of removed) termRegistry.remove(k)
      if (removed.length > 0) console.log(`[ce] 解绑 ${deviceId}:工作区已无剩余设备,清理终端 ${removed.length} 个`)
    } else {
      console.log(`[ce] 解绑 ${deviceId}:工作区 ${workspaceId} 仍有 ${remainingInWorkspace} 台设备,终端保持运行`)
    }
  }

  /** 登记同工作区设备为当前终端在线查看者(同工作区多设备无感镜像接力,不互报抢占)。 */
  async function driveTerminal(wsId: string, name: string, id: string) {
    const k = termKey(wsId, name)
    if (!canDrive(k, name, id)) return false
    const owner = termRegistry.ownerOf(k)
    if (owner && !owner.driver) termRegistry.setOwner(k, { ...owner, driver: id })
    joinTermViewer(wsId, name, id)
    await ensureTermAttached(wsId, name, id)
    return workspaceViewers.get(k)?.has(id) && phoneKeys.has(id) && wsOf(id) === wsId
  }

  function joinTermViewer(wsId: string, name: string, deviceId: string): void {
    const k = termKey(wsId, name)
    let set = workspaceViewers.get(k)
    if (!set) workspaceViewers.set(k, (set = new Set()))
    set.add(deviceId)
    if (!termRegistry.ownerOf(k)) {
      termRegistry.setOwner(k, { id: wsId, driver: deviceId, name: phoneKeys.get(deviceId)?.name ?? '' })
    }
  }

  /** 现拉一次 pty-host live 列表并按工作区键 observe。 */
  async function refreshRegistry(): Promise<void> {
    try {
      const live = await ptyClient.listTerminals()
      const keys = live.map((t) => termKey(t.workspaceId ?? 'default', t.name))
      termRegistry.observe(keys)
      for (const t of live) {
        const wsId = t.workspaceId ?? 'default'
        const k = termKey(wsId, t.name)
        if (!termRegistry.ownerOf(k)) {
          termRegistry.setOwner(k, { id: wsId, name: phoneKeys.get(wsId)?.name ?? '' })
        }
      }
    } catch {
      /* pty-host 不可达:维持旧对账结果 */
    }
  }

  /** 终端输出寻路:实时镜像给同一工作区内所有在线查看设备(不同工作区 100% 隔离不可见)。 */
  function sendTermOutput(wsId: string, name: string, out: string): void {
    const k = termKey(wsId, name)
    const viewers = workspaceViewers.get(k)
    if (!viewers || viewers.size === 0) return
    const encoded = enc.encode(out)
    for (const deviceId of viewers) {
      if (wsOf(deviceId) === wsId && phoneKeys.has(deviceId)) {
        encryptThenSend(FrameType.TermOutput, encoded, { sid: name, targetPhoneId: deviceId })
      }
    }
  }
  /** 硬删某个工作区内的原生 PTY 终端:通知 pty-host 杀进程并等待退出确认、出册。cc 会话不走这里。 */
  async function destroyTerminal(wsId: string, name: string): Promise<void> {
    const k = termKey(wsId, name)
    expectedCloses.add(k)
    try { await ptyClient.deleteTerminal(name, wsId) }
    catch (error) { expectedCloses.delete(k); throw error }
    attachedTerms.delete(k)
    replayedFor.delete(k)
    workspaceViewers.delete(k)
    termRegistry.remove(k)
    managedTerms.remove(k)
  }
  /**
   * 接上某终端前的统一裁决(resize 与 stdin 共用):
   * 按工作区(wsOf(srcPhone))严格校验:同工作区多设备全部放行,不同工作区不可接管也不可观看。
   */
  async function judgeAttach(name: string, srcPhone: string, presentedFinger?: string): Promise<AttachGate> {
    const wsId = wsOf(srcPhone)
    const k = termKey(wsId, name)
    let owner = termRegistry.ownerOf(k)
    if (peerGrant(srcPhone) && (!grantUsable(currentPeerGrant(srcPhone)) || !grantTerminalAllowed(owner, srcPhone, name, currentPeerGrant(srcPhone)))) {
      return { verdict: 'denied', occupiedBy: owner?.name ?? '' }
    }
    const input = { owner, finger: termRegistry.fingerOf(k), presentedFinger, phoneId: wsId, agentOwned: false }
    let gate = gateAttach(input)
    if (gate.verdict === 'unknown') {
      await refreshRegistry()
      owner = termRegistry.ownerOf(k)
      gate = gateAttach({ ...input, owner, finger: termRegistry.fingerOf(k) })
    }
    return gate
  }
  /** 撤销远程授权:通知对端、关它的工作区终端、清通道。 */
  async function revokeGrant(grant: RemoteGrant): Promise<void> {
    remoteGrants.revoke(grant.id)
    encryptThenSend(FrameType.Control, enc.encode(JSON.stringify({ op: 'grantRevoked', grantId: grant.id })), { targetPhoneId: grant.peerId })
    await ptyClient.killWorkspace(grant.peerId).catch(() => {})
    for (const k of termRegistry.namesOwnedBy(grant.peerId)) {
      const parsed = parseTermKey(k)
      if (parsed) await destroyTerminal(parsed.wsId, parsed.name).catch(() => {})
      else termRegistry.remove(k)
    }
    phoneKeys.delete(grant.peerId)
    termRegistry.releaseAllOf(grant.peerId)
  }

  // ── 终端对账(验活):pty-host 退出事件毫秒级直推 + 60s 轮询兜底 ───────────────────
  let reconcileBusy = false
  async function reconcileTerminals(): Promise<void> {
    if (shuttingDownRuntime || reconcileBusy) return
    reconcileBusy = true
    try {
      const live = await ptyClient.listTerminals()
      const keys = live.map((t) => termKey(t.workspaceId ?? 'default', t.name))
      const died = termRegistry.observe(keys)
      for (const t of live) {
        const wsId = t.workspaceId ?? 'default'
        const k = termKey(wsId, t.name)
        if (!termRegistry.ownerOf(k)) {
          termRegistry.setOwner(k, { id: wsId, name: phoneKeys.get(wsId)?.name ?? '' })
        }
      }
      managedTerms.prune(keys)
      for (const k of died) {
        attachedTerms.delete(k)
        replayedFor.delete(k)
        workspaceViewers.delete(k)
        const parsed = parseTermKey(k)
        if (parsed) {
          console.log(`[ce] 终端死亡 ws=${parsed.wsId} name=${parsed.name} → 通知工作区 termGone`)
          sendTermGoneToWorkspace(parsed.wsId, parsed.name)
        }
      }
    } catch {
      /* 本轮跳过 */
    } finally {
      reconcileBusy = false
    }
  }
  setInterval(() => void reconcileTerminals(), 60_000)
  setTimeout(() => void reconcileTerminals(), 5_000)
  const expectedCloses = new Set<string>()
  const closeProbe = new CloseProbe(() => reconcileTerminals())

  // 订阅 pty-host 推送的实时输出与退出事件(按 workspaceId 严格隔离路由)
  ptyClient.onOutput((name, chunk, wsId) => {
    const k = termKey(wsId, name)
    buffers.append(k, chunk)
    sendTermOutput(wsId, name, chunk.toString('utf8'))
  })
  ptyClient.onExit((name, _code, wsId) => {
    const k = termKey(wsId, name)
    attachedTerms.delete(k)
    replayedFor.delete(k)
    workspaceViewers.delete(k)
    if (expectedCloses.delete(k)) return
    if (termRegistry.fingerOf(k)) {
      termRegistry.remove(k)
      managedTerms.remove(k)
      console.log(`[ce] 终端退出 ws=${wsId} name=${name} → 通知工作区 termGone`)
      sendTermGoneToWorkspace(wsId, name)
    } else {
      closeProbe.trigger()
    }
  })
  ptyClient.onDisconnect(() => {
    attachedTerms.clear()
    replayedFor.clear()
    closeProbe.trigger()
  })

  /**
   * 订阅 pty-host 终端并在本次连接内为当前设备 deviceId 精确回放一次原始 ANSI 历史快照:
   * - 同工作区多台设备(如手机 + PC)各自首次打开终端时都会独立获得完整 512KB 历史回放;
   * - 同连接内连续 resize / stdin 不重复回放。
   */
  async function ensureTermAttached(wsId: string, name: string, deviceId: string): Promise<void> {
    const k = termKey(wsId, name)
    const alreadyReplayed = replayedFor.get(k)?.has(deviceId) ?? false
    if (attachedTerms.has(k) && alreadyReplayed) return
    const reqKey = `${k}${TERM_KEY_SEP}${deviceId}`
    const existing = inFlightAttach.get(reqKey)
    if (existing) return existing
    const task = (async () => {
      const snapshot = await ptyClient.attach(name, wsId)
      if (!workspaceViewers.get(k)?.has(deviceId)) return
      attachedTerms.add(k)
      managedTerms.add(k)
      let set = replayedFor.get(k)
      if (!set) replayedFor.set(k, (set = new Set()))
      set.add(deviceId)
      if (snapshot.byteLength > 0) {
        if (!buffers.read(k, 1)) buffers.append(k, snapshot)
        encryptThenSend(FrameType.TermOutput, snapshot, { sid: name, targetPhoneId: deviceId })
      }
    })()
      .catch((e) => {
        console.error(`[ce] 终端 attach 失败 ws=${wsId} name=${name}:`, (e as Error).message)
      })
      .finally(() => {
        inFlightAttach.delete(reqKey)
      })
    inFlightAttach.set(reqKey, task)
    return task
  }

  function printQr(sid: string, relayToken: string): void {
    const qrPayload = JSON.stringify({
      r: relayUrl,
      s: sid,
      k: cliPubB64,
      t: relayToken,
      n: hostname(),
      p: process.platform,
    })
    // 落盘连接码:install.ps1 检测到 ce 已在跑时读此文件复用打印(不必重启 ce)
    try {
      const ceDir = join(homedir(), '.ce')
      mkdirSync(ceDir, { recursive: true })
      writeFileSync(join(ceDir, 'connection-code.json'), qrPayload)
    } catch {
      /* 写失败→忽略(install.ps1 退化为提示原窗口) */
    }
    // 半块字符紧凑渲染(抽到 qr.ts:2 module 行合并 1 行、1 字符/module;控制台 [c] 也复用同一渲染)
    try {
      console.log('\n' + renderQr(qrPayload))
      console.log('用 App 扫码连接(或下方连接码粘码)')
    } catch {
      /* 渲染失败→只给连接码 */
    }
    console.log('连接码(手动粘贴): ' + qrPayload + '\n')
    if (pairingMode === 'pin') console.log(`[ce] 配对 PIN(新手机首次连接在 App 输入): ${currentPin}\n`)
  }

  // 在已注册的 ws 上接主消息循环(握手 + rpc + stdin + resize)。
  // pending:'registered' 之前到达的帧(中继 register 时立刻补发的 cliBuffer —— 旧版中继会先于
  // 'registered' 发出,曾被 connect() 的临时处理器静默丢弃 = 掉线后探活全失败的根因)。
  // 现临时处理器把它们缓冲到此处,挂好正式处理器后按序补处理(双端容错:无论中继补发早晚都不丢)。
  function wireBridge(curWs: WebSocket, pending: RawData[] = [], connectionId?: string): void {
    const onMessage = async (raw: RawData): Promise<void> => {
      let frame: Frame
      try {
        frame = decodeFrame(raw as Uint8Array)
      } catch {
        // 非 Frame 帧:可能是 hub 的明文控制通知 phoneLeft(hub 生成、非加密帧,缺 payload
        // 致 decodeFrame 抛错)。识别后清该 phone 的 E2E 通道 + 其占用终端(Task 4 terminalOwner)。
        try {
          const notice = JSON.parse(dec.decode(raw as Uint8Array)) as { type?: string; phoneId?: string }
          if (notice.type === 'phoneLeft' && notice.phoneId) {
            connectionEvent('peer.left', { connectionId, peerId: notice.phoneId, remote: !!peerGrant(notice.phoneId) }, true)
            // 【保留 phoneKeys(sharedKey)】:让 ce 在手机离线期间仍能加密推 AgentEvent 帧 → 中继 per-phone
            //   缓冲 → 手机重连补发(治「锁屏丢回复」)。sharedKey 配对时建立、持久,重连复用同一把,保留无安全风险
            //   (中继零信任只转密文、不解密)。重连握手时 phoneKeys 被同 key 覆盖,无残留。
            for (const viewers of workspaceViewers.values()) viewers.delete(notice.phoneId) // 在线查看关系随连接重置(不影响同工作区其他设备)
            for (const replayed of replayedFor.values()) replayed.delete(notice.phoneId) // 重连重开 App 时重新回放历史快照
            // 【不杀管家/agent】。手机瞬时断连(后台/切应用致 WS 冻结重连)极常见,此时杀进程会让重连后接到
            //   已死 sid → 发消息无响应。留活,重连后续接同一会话。「移除服务器不回来」→ 6h 回收计时兜底(重连取消)。
            if (peerGrant(notice.phoneId)) {
              // 远程数字人断线:它重连后会重新接上自己的终端(持久归属还在),没有管家/agent 要记账
              console.log(`[ce] 远程数字人离开 peer=${notice.phoneId}`)
            } else {
              butlers.markPhoneLeft(notice.phoneId)
              agentRunner.markPhoneLeft(notice.phoneId)
              console.log(`[ce] 手机离开 phoneId=${notice.phoneId},终端占用已清(管家/agent 留活,sharedKey 保留供中继缓冲补发,6h 不归则回收)`)
            }
          }
        } catch {
          /* 真正的非法帧 → 忽略 */
        }
        return
      }

      // 多 phone:按 frame.sourcePhoneId(hub 注入)查该 phone 的 E2E 通道。
      const srcPhone = frame.sourcePhoneId
      const knownKey = srcPhone ? phoneKeys.get(srcPhone)?.sharedKey : undefined

      // 群聊帧(GroupFrame=9):信封明文(relay 解析路由),不经 phone E2E 通道 ——
      // 必须在 srcPhone 守卫前分流(pending 补发帧也走这里,顺序天然正确)。
      if (frame.type === FrameType.GroupFrame) {
        if (srcPhone && peerGrant(srcPhone)) return // 远程数字人只开终端,不能投群聊帧
        try {
          domain.envelope(JSON.parse(dec.decode(frame.payload)))
        } catch {
          /* 非法信封 → 忽略(不拖垮连接) */
        }
        return
      }

      // Control 帧:可能是握手 phonePub(明文,手机每次连入/重连都发)或 resize(密文)。
      // 多 phone 下:已配对的 phone 发的 resize 用其 key 解密;未配对/解密失败 → 当握手。
      // 手机每次重连用新公钥 → 必须每次 phonePub 重新派生 sharedKey 并 set 进 phoneKeys
      // (按 phoneId 分通道,不覆盖其它 phone —— 这是「多 E2E」与旧单 sharedKey 的核心区别)。
      if (frame.type === FrameType.Control) {
        if (knownKey && srcPhone) {
          // 先按密文解密(resize 等控制帧是密文)
          try {
            const decrypted = open(knownKey, frame.payload)
            const msg = JSON.parse(dec.decode(decrypted)) as {
              op?: string
              rows?: number
              cols?: number
              finger?: string // 手机自称的实例指纹(旧手机不带 → 跳过指纹校验)
            }
            if (
              msg.op === 'resize' &&
              frame.sid &&
              typeof msg.rows === 'number' &&
              typeof msg.cols === 'number'
            ) {
              // 接管门禁(归属 + 验活):① 别人的归属终端 → attachDenied(防抢);
              // ② 指纹不符 / 不在册(刷新后仍不在)= 终端已死或被同名重建 → termGone,
              //    不 ensureTerm(治「+ 面板陈列表接管死终端变白屏」)。
              const gate = await judgeAttach(frame.sid, srcPhone, msg.finger)
              if (gate.verdict === 'denied') {
                denyAttach(frame.sid, srcPhone, gate.occupiedBy)
              } else if (gate.verdict === 'gone' || gate.verdict === 'unknown') {
                sendTermGone(frame.sid, srcPhone)
              } else {
                const wsId = wsOf(srcPhone)
                if (!await driveTerminal(wsId, frame.sid, srcPhone)) return
                await ptyClient.resize(frame.sid, msg.cols, msg.rows, wsId).catch(() => {})
              }
            }
            return
          } catch {
            /* 解密失败 → 落到下面当握手 phonePub 处理 */
          }
        }
        // 当作握手 phonePub(明文):{ k, n?, pin?, g? } 或兼容老格式(纯 b64 公钥,无 pin)
        try {
          const text = dec.decode(frame.payload).trim()
          let phonePubB64 = ''
          let name = ''
          let framePin: string | undefined
          let account: string | undefined
          let grantClaim: unknown
          if (text.startsWith('{')) {
            const obj = JSON.parse(text) as { k?: string; n?: string; pin?: string; g?: unknown; account?: string }
            if (!obj.k || typeof obj.k !== 'string') throw new Error('handshake json missing k')
            phonePubB64 = obj.k
            name = obj.n ?? ''
            framePin = obj.pin
            grantClaim = obj.g
            account = obj.account
          } else {
            phonePubB64 = text // 老格式:纯 b64 公钥
          }
          const phoneId = srcPhone ?? `anon-${randId(8)}`
          // 远程授权握手(其他电脑连接):对端编号登记过凭证、或这次带了凭证 → 只认凭证,
          // 不回落白名单 / PIN / 免配对。证明 = 凭证密钥对本次临时公钥的 HMAC(不带密钥明文)。
          const verdict = grantHandshake({ grants: remoteGrants.list(), phoneId, claim: grantClaim, phonePubB64 })
          if (verdict.kind === 'admit') {
            // 名字只取凭证里的标签,不采信对端自报的 n;不进白名单,不是「手机」。
            phoneKeys.set(phoneId, { sharedKey: sharedSecret(cliPriv, unb64(phonePubB64)), name: verdict.grant.label, grant: { id: verdict.grant.id, directory: verdict.grant.directory } })
            connectionEvent('peer.authenticated', { connectionId, peerId: phoneId, remote: true })
            remoteGrants.touch(verdict.grant.id, Date.now())
            console.log(`[ce] 远程授权接入 peer=${phoneId} label=${verdict.grant.label}`)
            return
          }
          if (verdict.kind === 'reject') {
            connectionEvent('peer.rejected', { connectionId, peerId: phoneId, reason: 'grant_invalid' }, true)
            phoneKeys.delete(phoneId) // 不留旧通道
            if (srcPhone) sendFrame({ type: FrameType.PairReject, targetPhoneId: srcPhone, payload: enc.encode(JSON.stringify({ reason: 'grant_invalid' })) })
            console.log(`[ce] 拒绝远程授权握手 phoneId=${phoneId}`)
            return
          }
          // 认证门禁:open 模式直放;pin 模式下白名单内 phoneId 放行,否则需正确 PIN 首次配对。
          const sharedKey = sharedSecret(cliPriv, unb64(phonePubB64))
          const claim = account ? JSON.parse(dec.decode(open(sharedKey, unb64(account)))) : undefined
          const auth = authorize({ mode: pairingMode, phoneId, authorized, pin: claim?.pin ?? framePin, currentPin })
          const owner = controllers.authenticate(phoneId, phonePubB64, claim, auth.allow)
          if (!owner || owner !== phoneId && !authorized.has(owner)) {
            phoneKeys.delete(phoneId)
            connectionEvent('peer.rejected', { connectionId, peerId: phoneId, reason: auth.denyReason }, true)
            // 拒绝必回因(2026-09-21:此前静默丢帧,手机只能 15s 超时、无从分辨)。
            // 明文:握手未成无共享密钥;载荷只有粗粒度原因,不含任何秘密。旧手机端不识
            // PairReject 编号 → 安全降级为原超时行为。
            console.log(`[ce] 拒绝配对 phoneId=${phoneId}(${auth.denyReason})`)
            if (srcPhone) {
              sendFrame({
                type: FrameType.PairReject,
                targetPhoneId: srcPhone,
                payload: enc.encode(JSON.stringify({ reason: auth.denyReason })),
              })
            }
            return
          }
          if (owner === phoneId && (auth.pair || claim && !authorized.has(owner))) {
            addAuthorized(phoneId, name)
            syncPairedCache()
          } else if (owner === phoneId && name) {
            // 白名单命中也刷新名字(手机端改名由此传播到落盘,保留原 workspaceId)
            addAuthorized(phoneId, name)
            syncPairedCache()
          }
          disconnectControllers(owner)
          phoneKeys.set(phoneId, { sharedKey, name, owner })
          if (claim) ws?.send(JSON.stringify({ type: 'mori-route', id: phoneId, owner }))
          connectionEvent('peer.authenticated', { connectionId, peerId: phoneId, remote: false })
          domain.authorize(owner)
          butlers.markPhoneBack(phoneId) // 手机(重)连 → 取消其孤儿回收计时(管家续用、保留上下文)
          agentRunner.markPhoneBack(phoneId)
          // 审批卡断线加固(甲方案):手机重连 → 把该 phone 的 pending approval-request 经
          //   agentEvents 流补发(手机 tunnel 晚订阅缓冲兜底 race + 插件 reducer 幂等去重)。
          agentRunner.replayPendingApprovals(phoneId)
          console.log(`[ce] 手机配对 phoneId=${phoneId}${name ? ` name=${name}` : ''}${auth.pair ? '(新配对)' : '(白名单)'},E2E 通道建立`)
        } catch {
          /* 非法帧 */
        }
        return
      }

      // RPCReq / TermStdin:必须已握手 + 密文。按 frame.sourcePhoneId 查该 phone 的 E2E key 解密;
      // 查不到(未配对 / 老 hub 未注入 sourcePhoneId)→ 丢弃。knownKey 存在 ⇒ srcPhone 必非空。
      if (!knownKey || !srcPhone) return
      let plaintext: Uint8Array
      try {
        plaintext = open(knownKey, frame.payload)
      } catch {
        return // 解密失败(篡改/错 key)→ 丢弃
      }

      switch (frame.type) {
        case FrameType.RPCReq: {
          const req = JSON.parse(dec.decode(plaintext)) as RpcRequest
          let resp: RpcResponse
          // butlerStart 的合成 init 要排在 RPCResp 之【后】发(见 butlerStart 分支注释),此处先占位。
          let postRespInit: { sid: string } | null = null
          // 远程数字人(带凭证的对端)只开终端四个接口;其余一律拒绝(exec、文件、内核、转发、chat.*、管家、上传)。
          const marker = peerGrant(srcPhone)
          const grant = currentPeerGrant(srcPhone)
          if (marker && (!grantUsable(grant) || !grantRpcAllowed(req.op, grant))) {
            resp = { ok: false, error: '远程授权已失效或不允许此操作' }
          } else if (['account.candidates', 'account.recover', 'account.archive'].includes(req.op)) {
            resp = phoneKeys.get(srcPhone)?.owner === srcPhone
              ? await domain.recover(srcPhone, controllers.sources(srcPhone), req)
              : { ok: false, error: '请在新手机上操作' }
          } else if (req.op === 'account.status') {
            const owner = phoneKeys.get(srcPhone)?.owner
            resp = { ok: true, data: { protocol: 1, sources: owner === srcPhone ? controllers.sources(owner) : [] } }
          } else if (req.op === 'remoteGrantSelfRevoke') {
            try {
              if (!grant?.collaboration) throw new Error('只能撤销当前连接自己的协作授权')
              remoteGrants.revoke(grant.id)
              // Keep the encryption marker for this final acknowledgement. Every subsequent RPC rechecks revocation.
              resp = { ok: true, data: { grantId: grant.id, revoked: true } }
            } catch (error) { resp = { ok: false, error: (error as Error).message } }
          } else if (req.op === 'remoteGrantStatus') {
            resp = grant?.collaboration
              ? { ok: true, data: { grantId: grant.id, peerId: grant.peerId, directory: grant.directory, directoryAbs: grant.directoryAbs, collaboration: grant.collaboration } }
              : { ok: false, error: '需要当前连接的任务协作授权' }
          } else if (req.op === 'remoteGrantFile') {
            try {
              if (!grant?.collaboration) throw new Error('需要任务限定的协作授权')
              const body = req as unknown as GrantFileRequest & { taskId: string; helperBotId: string; revision: number }
              resp = { ok: true, data: executeGrantFileOperation(remoteGrants, { grantId: grant.id, peerId: srcPhone, taskId: body.taskId, helperBotId: body.helperBotId, revision: body.revision }, body) }
            } catch (error) {
              resp = { ok: false, error: (error as Error).message }
            }
          } else if (req.op === 'renameTerminal') {
            const { name, finger, titleRevision } = req as RpcRequest & { name: string; finger: string; titleRevision: number }
            const owner = wsOf(srcPhone)
            const k = termKey(owner, name)
            if (typeof name === 'string' && termRegistry.rename(k, owner, finger, titleRevision, req.title)) {
              shareControl(k, name, srcPhone)
              resp = { ok: true, data: termRegistry.control(k, srcPhone) }
            } else {
              offerControl(k, name, srcPhone)
              resp = { ok: false, error: '终端名称未保存，请刷新后重试' }
            }
          } else if (req.op === 'takeTerminal') {
            const { name, finger, revision } = req as RpcRequest & { name: string; finger: string; revision: number }
            const owner = wsOf(srcPhone)
            const k = termKey(owner, name)
            if (typeof name === 'string' && termRegistry.take(k, owner, srcPhone, finger, revision)) {
              workspaceViewers.delete(k)
              replayedFor.delete(k)
              for (const id of phoneKeys.keys()) {
                if (wsOf(id) === owner) offerControl(k, name, id)
              }
              resp = { ok: true, data: termRegistry.control(k, srcPhone) }
            } else {
              if (termRegistry.ownerOf(k)?.id === owner) offerControl(k, name, srcPhone)
              resp = { ok: false, error: '终端状态已变化，请刷新后重试' }
            }
          } else if (req.op === 'listTerminals' && req.probeOnly === true) {
            resp = { ok: true }
          } else if (req.op === 'listTerminals') {
            // 按共享工作区(wsOf(srcPhone))隔离:同工作区多台设备(双手机/PC)共享同一套 1,2,3,4 终端,不同工作区互不可见。
            const wsId = wsOf(srcPhone)
            let mine: { name: string; last_activity?: string; cwd?: string }[] = []
            let listOk = false
            try {
              mine = await listTerminalsRetry({ listTerminals: () => ptyClient.listTerminals(wsId) })
              listOk = true
            } catch (e) {
              connectionEvent('pty.list_unavailable', { connectionId, peerId: srcPhone, ...connectionError(e) }, true)
              console.error('[ce] 列终端失败(重试后仍失败),退化为空列表:', (e as Error).message)
            }
            const liveKeys = new Set(mine.map((t) => termKey(wsId, t.name)))
            if (listOk) {
              const prefix = `${wsId}${TERM_KEY_SEP}`
              for (const t of mine) {
                const k = termKey(wsId, t.name)
                if (!termRegistry.fingerOf(k)) termRegistry.assign(k)
                if (!termRegistry.ownerOf(k)) {
                  termRegistry.setOwner(k, { id: wsId, name: phoneKeys.get(srcPhone)?.name ?? '' })
                }
              }
              for (const k of termRegistry.namesOwnedBy(wsId)) {
                if (k.startsWith(prefix) && !liveKeys.has(k)) {
                  termRegistry.remove(k)
                  managedTerms.remove(k)
                  attachedTerms.delete(k)
                  replayedFor.delete(k)
                  workspaceViewers.delete(k)
                  const parsed = parseTermKey(k)
                  if (parsed) sendTermGoneToWorkspace(wsId, parsed.name)
                }
              }
              for (const k of [...managedTerms.values()]) {
                if (k.startsWith(prefix) && !liveKeys.has(k)) managedTerms.remove(k)
              }
            }
            const managedLocal = new Set<string>()
            for (const t of mine) {
              const k = termKey(wsId, t.name)
              if (attachedTerms.has(k) || managedTerms.has(k)) managedLocal.add(t.name)
            }
            const terminals = toRemoteTerminals(mine, managedLocal).map((t) => {
              const k = termKey(wsId, t.name)
              return {
                ...t,
                finger: termRegistry.fingerOf(k),
                ownedByMe: true,
                control: termRegistry.control(k, srcPhone),
                occupiedBy: termRegistry.ownerOf(k)?.name ?? null,
              }
            })
            for (const a of agentRunner.forPhone(srcPhone)) {
              if (!terminals.some((t) => t.name === a.sid)) {
                terminals.push({ name: a.sid, lastActivityAt: Date.now(), managed: true, occupiedBy: null, cwd: a.cwd, finger: a.sid, ownedByMe: true, control: undefined })
              }
            }
            resp = { ok: true, data: { terminals } }
          } else if (req.op === 'deleteTerminal' && (req as { name?: string }).name) {
            const wsId = wsOf(srcPhone)
            const termName = (req as { name?: string }).name!
            const k = termKey(wsId, termName)
            const owner = termRegistry.ownerOf(k)
            if (!termName.startsWith('cc-') && !owner) {
              resp = { ok: true }
            } else if (grant && !grantTerminalAllowed(owner, srcPhone, termName, grant)) {
              resp = { ok: false, error: '远程授权只能关闭自己创建的终端' }
            } else if (owner && !canDrive(k, termName, srcPhone)) {
              resp = { ok: false, error: '请先接管终端' }
            } else if (termName.startsWith('cc-')) {
              agentRunner.stop(termName)
              resp = { ok: true }
            } else {
              await destroyTerminal(wsId, termName)
              resp = { ok: true }
            }
          } else if (req.op === 'detachTerminal' && (req as { name?: string }).name) {
            // 软移除功能保留(仅在所属工作区内生效,不释放给他人工作区)
            const wsId = wsOf(srcPhone)
            const termName = (req as { name?: string }).name!
            const k = termKey(wsId, termName)
            const termOwner = termRegistry.ownerOf(k)
            if (grant && !grantTerminalAllowed(termOwner, srcPhone, termName, grant)) {
              resp = { ok: false, error: '远程授权只能移除自己创建的终端' }
            } else if (grant) {
              await destroyTerminal(wsId, termName)
              resp = { ok: true }
            } else if (termName.startsWith('cc-')) {
              agentRunner.stop(termName)
              resp = { ok: true }
            } else {
              workspaceViewers.get(k)?.delete(srcPhone)
              replayedFor.get(k)?.delete(srcPhone)
              if (!(req as { refresh?: boolean }).refresh && !workspaceViewers.get(k)?.size && canDrive(k, termName, srcPhone)) {
                await ptyClient.detach(termName, wsId).catch(() => {})
                attachedTerms.delete(k)
                managedTerms.remove(k)
              }
              resp = { ok: true }
            }
          } else if (req.op === 'createTerminal') {
            const wsId = wsOf(srcPhone)
            const termType = (req as { type?: string }).type
            let denied: string | undefined
            let createCwd = (req as { cwd?: string }).cwd ?? '/'
            if (grant) {
              const wanted = normalizeLogical((req as { cwd?: string }).cwd ?? grant.directory)
              if (termType === 'cc' || termType === 'workshop') denied = '远程授权只能开普通终端'
              else if (!cwdWithinGrant(grant.directory, wanted)) denied = '目录不在授权范围之内'
              else {
                const target = resolveGrantDirectory(root, wanted)
                if (!target.ok) denied = target.error
                else createCwd = target.directory
              }
            }
            if (denied) {
              resp = { ok: false, error: denied }
            } else if (termType === 'cc' || termType === 'workshop') {
              const sid = agentRunner.start(srcPhone, (req as { cwd?: string }).cwd)
              console.log(`[ce] createTerminal(${termType}) → agentRunner sid=${sid} (phone=${srcPhone})`)
              resp = { ok: true, data: { name: sid, finger: sid } }
            } else {
              try {
                const created = await ptyClient.createTerminal(resolveInRoot(root, createCwd), undefined, undefined, wsId)
                const newName = created.name
                const k = termKey(wsId, newName)
                joinTermViewer(wsId, newName, srcPhone)
                const finger = termRegistry.assign(k)
                termRegistry.setOwner(k, { id: wsId, driver: srcPhone, name: phoneKeys.get(srcPhone)?.name ?? '' }, req.title)
                managedTerms.add(k)
                if (termType === 'terminal') shareControl(k, newName, srcPhone)
                resp = { ok: true, data: { name: newName, finger, control: termRegistry.control(k, srcPhone) } }
              } catch (e) {
                resp = { ok: false, error: (e as Error).message }
              }
            }
          } else if (req.op === 'remoteGrants') {
            // 本机的远程授权清单(给人看,不带密钥)
            resp = { ok: true, data: { grants: remoteGrants.publicList() } }
          } else if (req.op === 'remoteGrant') {
            // 开一张远程授权:编号、对端编号、密钥都由本机生成;票据带本机的连接信息,由手机转交给对端。
            const body = req as { label?: unknown; directory?: unknown; collaboration?: RemoteCollaborationScope }
            const label = typeof body.label === 'string' ? body.label.trim() : ''
            const target = typeof body.directory === 'string' ? resolveGrantDirectory(root, body.directory) : undefined
            if (!label || label.length > 60 || /[\r\n\0]/u.test(label)) resp = { ok: false, error: '标签需要 1～60 个字符' }
            else if (!target?.ok) resp = { ok: false, error: target ? target.error : '目录无效' }
            else if (!relayUrl || !relaySid || !relayJoinToken) resp = { ok: false, error: '本机尚未连上中继,稍后再试' }
            else {
              try {
                const parameters = { label, directory: target.directory, directoryAbs: target.abs, createdBy: srcPhone }
                const created = body.collaboration !== undefined
                  ? remoteGrants.createCollaboration({ ...parameters, collaboration: body.collaboration }, { actorPhoneId: srcPhone, ownerPhoneId: srcPhone })
                  : remoteGrants.create(parameters)
                resp = { ok: true, data: grantTicket(created, { relayUrl, sid: relaySid, cliPub: cliPubB64, token: relayJoinToken, platform: process.platform }) }
                console.log(`[ce] 开远程授权 id=${created.id} label=${label} directory=${target.directory} (phone=${srcPhone})`)
              } catch (error) {
                resp = { ok: false, error: (error as Error).message }
              }
            }
          } else if (req.op === 'remoteGrantRevoke') {
            const grantId = (req as { grantId?: unknown }).grantId
            const target = typeof grantId === 'string' ? remoteGrants.get(grantId) : undefined
            if (!target) resp = { ok: false, error: '授权不存在' }
            else if (target.collaboration && target.createdBy !== srcPhone) resp = { ok: false, error: '只有批准此协作的主人可以撤销' }
            else {
              await revokeGrant(target)
              console.log(`[ce] 撤销远程授权 id=${target.id} (phone=${srcPhone})`)
              resp = { ok: true }
            }
          } else if (req.op === 'butlerStart') {
            // AI 管家:ce 用 SDK query 起 cc,回 butlerSid;手机据此收发 ButlerStdin/ButlerOutput。skill 由手机传。
            // 一机一管家:同手机已有活管家 → 复用 sid(手机重连/重开接回带历史上下文的 cc;phoneLeft 不杀管家)。
            const bSid = butlers.sidForPhone(srcPhone) ?? butlers.start(req.skill ?? '', srcPhone)
            resp = { ok: true, data: { sid: bSid } }
            // 合成 system/init:【复用路径必须发】——cc 每会话只发一次 init、重连时已发过不会重发,
            //   手机新会话收不到 init 会 40s 超时(杀 app 重进 / 休眠重连正是此路径)。
            // ★ 必须排在 RPCResp 之【后】发:手机在 `await tunnel.rpc(butlerStart)` resolve 之后才注册
            //   onButlerOutput 订阅(useButler.open);init 排在 RPCResp 前 → 到达时订阅还没注册 → 被丢
            //   → 复用路径照样 40s 超时(63d7edd 加的合成 init 因此一度无效)。排在 RPCResp 后:手机先
            //   resolve(微任务里设 butlerSid + 注册订阅),再收 init → 接住、清 connect 计时器转 ready。
            //   RPCResp 与 init 是两条独立 WS 帧 = 两个 message 事件,JS 事件循环在两 macrotask 间排空
            //   微任务(rpc 的 await 续体),故「订阅先于 init」时序可靠(Chromium WebView 遵 spec)。
            postRespInit = { sid: bSid }
          } else if (req.op === 'butlerStop' && req.sid) {
            butlers.stop(req.sid)
            resp = { ok: true }
          } else if (req.op === 'resolveApproval' && (req as { reqId?: string }).reqId) {
            // 手机人审回传。先查 agent-runner 的 pending(CC 对话 SDK 审批,带 callId);未命中再走旧
            // cc-hooks dispatcher(终端 CC hooks 审批)。两路都未命中也回 ok(幂等:超时迟到 / 他机先解)。
            // answers(2026-10-01):AskUserQuestion 答案随回程捎带(形状校验:非对象/空 → 视为没带)。
            const reqId = (req as { reqId?: string }).reqId!
            const allow = (req as { decision?: 'allow' | 'deny' }).decision === 'allow'
            const rawAnswers = (req as { answers?: unknown }).answers
            const answers =
              rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers)
                ? (rawAnswers as Record<string, string>)
                : undefined
            const hit =
              agentRunner.resolveApproval(reqId, allow, answers) || approvals.resolve(reqId, allow ? 'allow' : 'deny')
            resp = { ok: true, data: { resolved: hit } }
          } else if (req.op === 'agentInterrupt' && (req as { sid?: string }).sid) {
            // 中断 agent 当前回合(2026-10-01 加菜,手机「停止」按钮):sid = agent sid(cc-*)。
            // false = 会话未起 / 老版 SDK 无 interrupt → ok:false,手机侧提示降级。
            const hit = agentRunner.interrupt((req as { sid: string }).sid)
            resp = hit ? { ok: true, data: { interrupted: true } } : { ok: false, error: '当前没有在跑的任务' }
          } else if (req.op === 'agentSetMode' && (req as { sid?: string }).sid) {
            // 切权限模式(2026-10-01 加菜,Happy 同道):default 手动 / acceptEdits 自动改文件 /
            // bypassPermissions 全自动免审批。手机 UI 三档;ce 本地兜底 + 推 SDK。
            const hit = agentRunner.setMode((req as { sid: string }).sid, (req as { mode?: string }).mode ?? '')
            resp = hit ? { ok: true, data: { applied: true } } : { ok: false, error: '会话不存在或模式非法' }
          } else if (req.op === 'agentThinking' && (req as { sid?: string }).sid) {
            // 切思考强度(2026-10-01 加菜):off/low/default/deep → setMaxThinkingTokens 热调。
            const hit = agentRunner.setThinking((req as { sid: string }).sid, (req as { level?: string }).level ?? 'default')
            resp = hit ? { ok: true, data: { applied: true } } : { ok: false, error: '会话不存在或档位非法' }
          } else if (req.op === 'agentSetModel' && (req as { sid?: string }).sid) {
            // 切模型(2026-10-01 加菜):model 空 = 恢复底座默认(SDK setModel 运行时热切)。
            const hit = agentRunner.setModel((req as { sid: string }).sid, (req as { model?: string }).model)
            resp = hit ? { ok: true, data: { applied: true } } : { ok: false, error: '会话不存在' }
          } else if (req.op === 'agentSupportedModels' && (req as { sid?: string }).sid) {
            // 列会话可用模型(2026-10-01 加菜;/model 动态列表)。null = 会话未起/不支持 → 手机回落静态快捷档。
            const list = await agentRunner.supportedModels((req as { sid: string }).sid)
            resp = list ? { ok: true, data: list } : { ok: false, error: '会话未启动或 SDK 不支持' }
          } else if (req.op === 'exec') {
            // 通用 exec(被控机跑一条命令,无 shell、捕 stdout/stderr/exitCode)。
            // 无 shell(execFile)→ args 无法链式起别的程序,手机侧程序名白名单是唯一闸门。
            // ENOENT(命令不存在)→ exitCode 127,让手机判「未安装」(而非 RPC 失败)。
            const parseArgs = (s: string): string[] => {
              const out: string[] = []
              const re = /"([^"]*)"|'([^']*)'|(\S+)/g
              let m: RegExpExecArray | null
              while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3] ?? '')
              return out
            }
            const command = (req as { command?: string }).command ?? ''
            const cwd = (req as { cwd?: string }).cwd
            const tokens = parseArgs(command)
            if (tokens.length === 0) {
              resp = { ok: false, error: 'exec: 空命令' }
            } else {
              resp = await new Promise<{ ok: true; data: { stdout: string; stderr: string; exitCode: number } }>(
                (resolve) => {
                  execFile(
                    tokens[0],
                    tokens.slice(1),
                    { cwd: cwd || undefined, timeout: 15000, maxBuffer: 1 << 20, windowsHide: true },
                    (err, stdout, stderr) => {
                      if (err) {
                        const e = err as NodeJS.ErrnoException
                        const exitCode = e.code === 'ENOENT' ? 127 : typeof e.code === 'number' ? e.code : 1
                        resolve({
                          ok: true,
                          data: {
                            stdout: '',
                            stderr: (stderr ? String(stderr) + '\n' : '') + String(e.message),
                            exitCode,
                          },
                        })
                      } else {
                        resolve({ ok: true, data: { stdout: String(stdout), stderr: String(stderr), exitCode: 0 } })
                      }
                    },
                  )
                },
              )
            }
          } else if (req.op.startsWith('pairing.') && phoneKeys.get(srcPhone)?.owner !== srcPhone) {
            resp = { ok: false, error: '请使用主手机管理授权' }
          } else if (req.op === 'pairing.authorizeDevice') {
            // 手机远程代授权新设备(如 Windows PC 或第二台手机)入白名单,并可选绑定同一工作区(免输 PIN)
            const q = req as { deviceId?: string; name?: string; kind?: DeviceKind; shareWorkspace?: boolean; ttlMs?: number }
            const callerWs = wsOf(srcPhone)
            const targetWs = q.shareWorkspace === false ? (q.deviceId?.trim() || '') : callerWs
            try {
              const device = authorizeDelegatedDevice({
                deviceId: q.deviceId ?? '',
                name: q.name,
                kind: q.kind === 'phone' ? 'phone' : 'desktop',
                workspaceId: targetWs,
                authorizedBy: srcPhone,
                ttlMs: q.ttlMs,
              })
              syncPairedCache()
              console.log(`[ce] 设备代授权: ${srcPhone} → ${device.id} (${device.name || device.kind}) workspace=${device.workspaceId}`)
              resp = { ok: true, data: { deviceId: device.id, workspaceId: device.workspaceId || device.id, device } }
            } catch (e) {
              resp = { ok: false, error: (e as Error).message }
            }
          } else if (req.op === 'pairing.revokeDevice') {
            const q = req as { deviceId?: string }
            const targetId = q.deviceId?.trim()
            if (!targetId) {
              resp = { ok: false, error: '缺少 deviceId' }
            } else {
              const list = syncPairedCache()
              const target = list.find((d) => d.id === targetId)
              const callerWs = wsOf(srcPhone)
              if (!target) {
                resp = { ok: true }
              } else if ((target.workspaceId || target.id) !== callerWs && target.authorizedBy !== srcPhone) {
                resp = { ok: false, error: '无权撤销其他工作区的设备' }
              } else {
                await revokePairedDevice(targetId)
                resp = { ok: true }
              }
            }
          } else if (req.op === 'pairing.listDevices') {
            const callerWs = wsOf(srcPhone)
            const list = devicesInWorkspace(callerWs, syncPairedCache()).map((d) => ({
              ...d,
              workspaceId: d.workspaceId || d.id,
              online: phoneKeys.has(d.id),
            }))
            resp = { ok: true, data: { workspaceId: callerWs, devices: list } }
          } else if (req.op === 'workspace.createLinkCode') {
            const q = req as { ttlMs?: number }
            const callerWs = wsOf(srcPhone)
            resp = { ok: true, data: workspaceLinkCodes.create(callerWs, srcPhone, q.ttlMs) }
          } else if (req.op === 'workspace.redeemLinkCode') {
            const q = req as { code?: string }
            const hit = workspaceLinkCodes.redeem(q.code ?? '')
            if (!hit) {
              resp = { ok: false, error: '接管码无效或已过期' }
            } else {
              const updated = linkDeviceWorkspace(srcPhone, hit.workspaceId)
              syncPairedCache()
              for (const viewers of workspaceViewers.values()) viewers.delete(srcPhone)
              for (const replayed of replayedFor.values()) replayed.delete(srcPhone)
              console.log(`[ce] 接管码生效: ${srcPhone} 并入工作区 ${hit.workspaceId}`)
              resp = { ok: true, data: { workspaceId: hit.workspaceId, device: updated } }
            }
          } else if (req.op === 'desktop.unlockLocal') {
            const q = req as { desktopId?: string; desktopName?: string; ttlMs?: number }
            const desktopId = q.desktopId?.trim()
            if (!desktopId) {
              resp = { ok: false, error: '缺少 desktopId' }
            } else {
              const callerWs = wsOf(srcPhone)
              const device = authorizeDelegatedDevice({
                deviceId: desktopId,
                name: q.desktopName || '本机桌面端',
                kind: 'desktop',
                workspaceId: callerWs,
                authorizedBy: srcPhone,
                ttlMs: q.ttlMs,
              })
              syncPairedCache()
              localDesktopUnlock = {
                unlocked: true,
                desktopId: device.id,
                desktopName: device.name,
                workspaceId: callerWs,
                unlockedBy: srcPhone,
                unlockedAt: Date.now(),
              }
              console.log(`[ce] 本机 PC 客户端已由 ${srcPhone} 解锁: desktopId=${device.id} workspace=${callerWs}`)
              resp = { ok: true, data: localDesktopUnlock }
            }
          } else if (req.op === 'host.metrics') {
            resp = await sampleHostMetrics(hostMetrics)
          } else if (req.op === 'plugin.preflight') {
            // 插件环境检测(2026-09-24 安装门禁):手机装「服务器级插件」前逐项验证 requirements。
            // 无状态只读、每项 10s 超时;script 档与 exec 同语义(execFile 无 shell,白名单在手机侧)。
            // 旧 ce(无此 op)→ 手机侧收到未知操作错误,降级为「跳过检测直接装」(见 app 侧门禁)。
            const items = (req as { items?: PreflightItem[] }).items
            if (!Array.isArray(items)) {
              resp = { ok: false, error: 'plugin.preflight: items 必须是数组' }
            } else {
              resp = { ok: true, data: { results: await runPreflight(items) } }
            }
          } else if (req.op === 'httpProxy') {
            // 本地 API 转发(套壳 APP 场景:手机经隧道调被控机本地 HTTP 服务,与 Jupyter 无关)。
            // 上游白名单用启动时 cfg.apiUpstreams(~/.ce/config.json;改配置须重启 ce 生效)。
            // 契约:HTTP 4xx/5xx 以 ok:true+status 传回(业务错误),ok:false 只留传输/配置错误 —— spec.md §5.2。
            resp = await handleHttpProxy(req as HttpProxyRequest, cfg.apiUpstreams)
          } else if (
            req.op === 'uploadBegin' ||
            req.op === 'uploadChunk' ||
            req.op === 'uploadEnd' ||
            req.op === 'uploadAbort'
          ) {
            // 大文件分段上传:ce 直接 node:fs 落盘(root 内),不走 Jupyter REST —— 整文件 PUT
            // 有 15s 超时 + 大 buffer 内存语义(会重蹈 readFile OOM)。见 uploads.ts / spec.md §5。
            resp = await uploads.handleRpc(req)
          } else {
            const domainResp = /^(chat|msg|vault)\./.test(req.op) ? await domain.rpc(req, phoneKeys.get(srcPhone)?.owner ?? srcPhone) : null
            resp = domainResp ?? (await handleRpc(hostBackend, req))
          }
          // RPCResp 按发起方 phoneId 定向加密(谁问的回谁;srcPhone 来自 frame.sourcePhoneId,
          // 上方 !knownKey||!srcPhone 守卫保证非空)
          encryptThenSend(FrameType.RPCResp, enc.encode(JSON.stringify(resp)), {
            reqId: frame.reqId,
            targetPhoneId: srcPhone,
          })
          // butlerStart 的合成 init:必须在 RPCResp 之【后】发(见 butlerStart 分支注释)。
          if (postRespInit) {
            encryptThenSend(
              FrameType.ButlerOutput,
              enc.encode(JSON.stringify({ type: 'system', subtype: 'init' })),
              { sid: postRespInit.sid, targetPhoneId: srcPhone },
            )
          }
          break
        }
        case FrameType.TermStdin: {
          const name = frame.sid
          if (!name) break
          const wsId = wsOf(srcPhone)
          if (peerGrant(srcPhone) && (!grantUsable(currentPeerGrant(srcPhone)) || !grantTerminalAllowed(termRegistry.ownerOf(termKey(wsId, name)), srcPhone, name, currentPeerGrant(srcPhone)))) break
          const text = dec.decode(plaintext)
          if (name.startsWith('cc-')) {
            const ccText = text.replace(/\r+$/, '')
            console.log(`[ce] TermStdin(cc) sid=${name} len=${ccText.length} → agentRunner`)
            agentRunner.writeStdin(name, ccText)
            break
          }
          const gate = await judgeAttach(name, srcPhone)
          if (gate.verdict === 'denied') {
            denyAttach(name, srcPhone, gate.occupiedBy)
            break
          }
          if (gate.verdict === 'gone' || gate.verdict === 'unknown') {
            sendTermGone(name, srcPhone)
            break
          }
          if (!await driveTerminal(wsId, name, srcPhone)) break
          await ptyClient.write(name, text, wsId).catch(() => {})
          break
        }
        case FrameType.ButlerStdin: {
          if (peerGrant(srcPhone)) break // 远程数字人只开终端,没有管家
          // 管家 ButlerStdin 两种 payload:① 审批响应 {type:'butler_approval_response',reqId,allow}
          //   → 解 canUseTool 的 pending;② 用户发言帧(SDKUserMessage)→ writeStdin 入对话队列。
          if (!frame.sid) break
          let p: { type?: string; reqId?: string; allow?: boolean } | null = null
          try { p = JSON.parse(dec.decode(plaintext)) as { type?: string; reqId?: string; allow?: boolean } } catch { p = null }
          if (p?.type === 'butler_approval_response' && p.reqId) butlers.resolveApproval(frame.sid, p.reqId, p.allow !== false)
          else butlers.writeStdin(frame.sid, plaintext)
          break
        }
        default:
          break
      }
    }
    // 先按序补处理 'registered' 前到达的帧,再挂正式处理器(此后走实时路径)。
    for (const r of pending) void onMessage(r)
    curWs.on('message', onMessage)
    // 连上即重挂群广播(agent-group):relay 群扇出是连接级状态,注册完成立刻补挂,
    // 不等 60s 心跳——否则重启后第一分钟内的群消息会漏(实机踩过)。
    domain.boot()
  }

  // 连中继(带 cid)→ 注册 → 打 qr(首次)→ 接桥接;断开则指数退避重连。
  function connect(): void {
    if (shuttingDownRuntime) return
    const connectionId = randomUUID()
    const connectingAt = Date.now()
    let registered = false
    let localCause: string | undefined
    connectionEvent('relay.connecting', { connectionId, relay: relayEndpoint }, true)
    const curWs = new WebSocket(`${relayUrl}/?cid=${cid}`, { handshakeTimeout: 15_000 })
    ws = curWs
    progressed()
    curWs.on('pong', progressed)
    const registrationDone = watchRelayRegistration(curWs, () => {
      localCause = 'registration_timeout'
      connectionEvent('relay.registration_timeout', { connectionId, readyState: curWs.readyState, elapsedMs: Date.now() - connectingAt }, true)
      curWs.terminate()
    })
    curWs.on('open', () => connectionEvent('relay.opened', { connectionId, elapsedMs: Date.now() - connectingAt }))
    // 'registered' 之前到达的帧(旧版中继 register 即刻补发 cliBuffer)不丢:缓冲给 wireBridge
    // 按序补处理 —— 手机掉线期间的重握手/探活帧就靠它,丢了则 phoneKeys 空 → 探活必超时。
    const preRegistered: RawData[] = []
    // 协议层心跳:30s ping × 2 次无 pong → terminate → 下方 close 处理器接管重连。
    // 治 half-open(热点断换/NAT 超时:TCP 死但 close 不来,永不重连)。
    let hb: Heartbeat | null = new Heartbeat(curWs, { connectionId, leg: 'ce-relay' })
    curWs.on('message', function h(raw) {
      if (ws !== curWs) return
      try {
        const m = JSON.parse(dec.decode(raw as Uint8Array))
        if (m.type === 'registered') {
          registrationDone()
          registered = true
          curWs.off('message', h)
          reconnectDelay = 2000 // 连上即重置退避
          const sid: string = m.sid
          const relayToken: string = m.token
          relaySid = sid
          relayJoinToken = relayToken
          connectionEvent('relay.registered', { connectionId, sid, elapsedMs: Date.now() - connectingAt }, true)
          console.log(`[ce] 已连中继,sid=${sid}`)
          if (!qrPrinted) {
            qrPrinted = true
            printQr(sid, relayToken) // sid/cliPub 持久 → 二维码不变,只首次打
          }
          wireBridge(curWs, preRegistered, connectionId)
        } else if (m.type === 'error') {
          connectionEvent('relay.registration_rejected', { connectionId, reason: m.reason }, true)
          console.error('[ce] 中继注册失败:', m.reason)
        } else if (typeof m.type === 'number') {
          // 隧道帧先于 'registered' 到达(中继补发 cliBuffer):缓冲,wireBridge 按序补处理。
          preRegistered.push(raw)
        }
      } catch {
        /* 非 JSON 帧(理论上 registered 前不会有)→ 丢弃 */
      }
    })
    curWs.on('close', (code, reason) => {
      hb?.stop() // 心跳随连接结束;hb 置 null 防重连前旧定时器误触发 terminate
      hb = null
      connectionEvent('relay.closed', { connectionId, code, reason: reason.toString(), localCause, registered, durationMs: Date.now() - connectingAt, pendingApprovals: approvals.size }, true)
      if (ws !== curWs || shuttingDownRuntime) return
      console.log(`[ce] 中继断开,${reconnectDelay}ms 后重连`)
      phoneKeys.clear() // 中继断了:所有设备通道失效,重连后重新握手派生
      workspaceViewers.clear() // 在线查看关系随连接重置(重连后自动恢复并回放历史)
      replayedFor.clear() // 中继重连后前端重新 attach 时重新回放历史快照
      // 【不清 termRegistry】:指纹/归属是磁盘态,跨断连/重启存活 —— 归属保护不因中继抖动失效。
      approvals.cancelAll('deny') // 挂起的 hook 审批全拒:手机此刻不可达,deny 让 CC 早结(不干等 55s 超时)
      // 【不杀管家】(同 phoneLeft 理由:管家是 ce 侧长驻进程)。中继重连后手机也重连,管家按 owner 续接;
      //   ce 若整体重启则进程死、管家自然没了,手机端会超时→重开 respawn(useButler.open 见 dead 即重建)。
      setTimeout(connect, reconnectDelay)
      connectionEvent('relay.reconnect_scheduled', { connectionId, delayMs: reconnectDelay }, true)
      reconnectDelay = Math.min(reconnectDelay * 2, 30000)
    })
    curWs.on('error', (e) => {
      connectionEvent('relay.error', { connectionId, readyState: curWs.readyState, ...connectionError(e) }, true)
      console.error('[ce] 中继错误:', (e as Error).message)
    })
  }

  connect()
}

// 入口分叉:ce chat … 群聊薄 CLI(需本地 daemon 在跑;装完即退);--workshop[=目录] 装/更新
// 插件工坊(装完即退,不进 daemon/控制台;relay 取 config.json/--relay);--daemon 跑守护进程
// (main);否则跑控制台 TUI(console.ts)。
// daemon 加全局错误兜底:小意外记日志不退,严重错误退出(由控制台/系统拉起)+清 stale daemon.json。
const wsFlag = process.argv.find((a) => a === '--workshop' || a.startsWith('--workshop='))
if (!isMainThread) {
  runDigitalPersonThread()
} else if (process.argv.includes('--pty-host')) {
  runPtyHostCli().catch((e) => {
    connectionEvent('pty_host.start_failed', connectionError(e), true)
    console.error('[ce:pty-host] 启动失败:', (e as Error).message)
    process.exit(1)
  })
} else if (process.argv.includes('--bot-tools')) {
  runBotToolBridge(process.env.CE_BOT_TOOLS_ENDPOINT ?? '', process.env.CE_BOT_TOOLS_TOKEN ?? '').catch(() => {
    console.error('[ce bot] 工具桥接启动失败')
    process.exit(1)
  })
} else if (process.argv[2] === 'msg') {
  runMessageCli(process.argv.slice(3)).catch(error => { console.error('[ce msg]', (error as Error).message); process.exit(1) })
} else if (process.argv[2] === 'chat') {
  runChatCli(process.argv.slice(3)).catch((e) => {
    console.error('[ce chat]', (e as Error).message)
    process.exit(1)
  })
} else if (wsFlag) {
  const relayUrl = arg('relay') ?? loadConfig().relay
  if (!relayUrl) {
    console.error('[ce] --workshop 需要中继地址:补 --relay=ws://...(或先跑一次 ce,让 ~/.ce/config.json 记住中继)')
    console.log('CE_WS_FAIL')
    process.exit(1)
  }
  const raw = (wsFlag === '--workshop' ? '' : wsFlag.slice('--workshop='.length)).trim()
  // 成败 marker(独立成行;手机安装流水线判行级全等)。2026-10-09 起 marker 由 ce 自己打 ——
  // 此前手机命令是 `ce --workshop=… && echo OK || echo FAIL`,Windows PowerShell 5.1 不支持
  // &&/||(真机事故),命令整条没跑。单条命令 POSIX sh / PowerShell / cmd 通吃。
  resolveWorkshopDir(raw || defaultWorkshopRoot(homedir()))
    .then((root) =>
      installWorkshop({ relayHttp: relayUrl.replace(/^ws/, 'http'), root }).then((r) => {
        console.log(r.status === 'up-to-date'
          ? `[ce] 工坊已是最新:${root}(免重装)`
          : `[ce] 工坊安装完成:${root} —— 手机工坊页即可使用`)
        console.log('CE_WS_OK')
        process.exit(0)
      }),
    )
    .catch((e) => {
      console.error('[ce] 工坊安装失败:', (e as Error).message)
      console.log('CE_WS_FAIL')
      process.exit(1)
    })
} else if (process.argv.includes('--daemon')) {
  // 单例锁:占固定端口。listen 成功 = 唯一 daemon;EADDRINUSE = 端口被占,需区分是谁占的。
  //   - daemon.json 里 pid 还活 = 另一个 ce daemon 在跑 → 静默退出(真单例);
  //   - pid 死 / 无 daemon.json = 48731 被别的程序占(假阳性)→ 警告并继续(放弃端口锁,单例降级),
  //     别让被控机用户面对「ce 起不来且无提示」的死锁(编译版端口号改不了)。
  const startMain = () => {
    process.on('unhandledRejection', (r) => {
      connectionEvent('run.unhandled_rejection', connectionError(r), true)
      console.error('[ce] ⚠ unhandledRejection(已兜底,不退出):', r)
    })
    process.on('uncaughtException', (e) => {
      connectionEvent('run.uncaught_exception', connectionError(e), true)
      console.error('[ce] ✗ uncaughtException(将退出,由控制台/系统拉起):', e)
      try { unlinkSync(join(homedir(), '.ce', 'daemon.json')) } catch { /* */ }
      process.exit(1)
    })
    main().catch((e) => {
      connectionEvent('run.start_failed', connectionError(e), true)
      console.error('[ce] 启动失败:', (e as Error).message)
      process.exit(1)
    })
  }
  const lock = createServer()
  lock.once('error', () => {
    // 端口被占:判活已有 daemon?读 daemon.json 的 pid 验活。
    let daemonRunning = false
    try {
      const d = JSON.parse(readFileSync(join(homedir(), '.ce', 'daemon.json'), 'utf8')) as { pid?: number }
      if (d.pid) { try { process.kill(d.pid, 0); daemonRunning = true } catch { /* pid 不活 */ } }
    } catch { /* 无 daemon.json */ }
    if (daemonRunning) {
      console.log('[ce] 已有 daemon 在跑,本进程退出')
      process.exit(0)
    }
    console.warn('[ce] ⚠ 单例锁端口 48731 被其他程序占用(非 ce daemon),放弃端口锁继续运行')
    startMain()
  })
  lock.listen(LOCK_PORT, '127.0.0.1', startMain)
} else {
  runConsole().catch((e) => {
    console.error('[ce] 控制台错误:', (e as Error).message)
    process.exit(1)
  })
}
