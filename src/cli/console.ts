/**
 * ce 交互式控制台(TUI) —— `ce`(无 --daemon)进入这里。
 *
 * 设计目标:
 * - 零外部依赖(原生 ANSI + readline + fetch);
 * - 精确 CJK/Emoji 双宽对齐,圆角卡片层次清晰,自动适配窄终端;
 * - 同时支持「↑↓ + Enter 选中执行」与「单键字母快捷键」,新手无需背按键、老手依然秒操;
 * - 危险操作([x] 彻底停止)提供二次确认,清晰区分「退出控制台 [q]」与「彻底停止 [x]」。
 */
import { createInterface } from 'node:readline'
import { openSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { renderQr } from './qr'
import { rotateLogIfBig } from './log'
import { installWorkshop, defaultWorkshopRoot, resolveWorkshopDir } from './workshop'
import { readDaemonInfo, staleStarting, STALE_STARTING_MS, type DaemonInfo } from './daemon-state'
import { resolveWorkdir } from './paths'
import { saveWorkdir } from './config'

interface PairedPhone {
  id: string
  name: string
  pairedAt: number
  kind?: 'phone' | 'desktop'
  workspaceId?: string
}
interface State {
  recoveries?: { id: string; target?: string }[]
  running: boolean; pid: number; version: string; relay: string; workdir: string
  ptyHost?: { ok: boolean; pid?: number; platform?: string; terminalCount?: number }
  pairingMode: string; pin: string; phones: { id: string; name: string }[]; paired: PairedPhone[]
  wsConnected: boolean
  connectionCode: string | null
}

interface Notice {
  kind: 'info' | 'ok' | 'warn' | 'err'
  text: string
}

interface MenuItem {
  key: string
  label: string
  desc: string
  danger?: boolean
}

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  brightCyan: '\x1b[96m',
  brightWhite: '\x1b[97m',
  gray: '\x1b[90m',
  bgSelect: '\x1b[48;5;238m',
}

const CLR = '\x1b[2J\x1b[H'
const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'
const ANSI_RE = /\x1b\[[0-9;?]*[a-zA-Z]/g

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 精确计算终端显示列宽(去 ANSI,中文/全角按 2 列算,解决卡片右边框错位)。 */
export function displayWidth(s: string): number {
  const plain = s.replace(ANSI_RE, '')
  if (typeof Bun !== 'undefined' && typeof Bun.stringWidth === 'function') {
    return Bun.stringWidth(plain)
  }
  let width = 0
  for (const ch of plain) {
    const cp = ch.codePointAt(0) ?? 0
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) continue
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff)
    ) {
      width += 2
    } else {
      width += 1
    }
  }
  return width
}

/** 按终端显示宽度截断纯文本(超长时末尾加省略号,不截断多字节字符)。 */
export function truncateText(plain: string, maxCols: number): string {
  if (maxCols <= 1) return ''
  if (displayWidth(plain) <= maxCols) return plain
  let out = ''
  let w = 0
  for (const ch of plain) {
    const cw = displayWidth(ch)
    if (w + cw > maxCols - 1) break
    out += ch
    w += cw
  }
  return out + '…'
}

export function truncatePath(pathStr: string, maxCols: number): string {
  if (displayWidth(pathStr) <= maxCols) return pathStr
  if (maxCols <= 2) return '…'
  const chars = [...pathStr]
  let tail = ''
  let w = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = displayWidth(chars[i]!)
    if (w + cw > maxCols - 1) break
    tail = chars[i]! + tail
    w += cw
  }
  return '…' + tail
}

/** 渲染带标题的圆角卡片,自动精确对齐右侧边框。 */
export function renderCard(opts: {
  title?: string
  rightTag?: string
  lines: string[]
  width: number
  borderColor?: string
}): string {
  const bc = opts.borderColor ?? C.gray
  const innerW = Math.max(24, opts.width - 2)
  const titlePart = opts.title ? ` ${C.bold}${C.brightWhite}${opts.title}${C.reset} ` : ''
  const rightPart = opts.rightTag ? ` ${opts.rightTag} ` : ''
  const topUsed = displayWidth(titlePart) + displayWidth(rightPart)
  const leftBar = opts.title ? '─' : ''
  const fillCount = Math.max(1, innerW - topUsed - leftBar.length)
  const top = `${bc}╭${leftBar}${C.reset}${titlePart}${bc}${'─'.repeat(fillCount)}${C.reset}${rightPart}${bc}╮${C.reset}`
  const body = opts.lines.map((l) => {
    const pad = Math.max(0, innerW - 2 - displayWidth(l))
    return `${bc}│${C.reset} ${l}${' '.repeat(pad)} ${bc}│${C.reset}`
  })
  const bottom = `${bc}╰${'─'.repeat(innerW)}╯${C.reset}`
  return [top, ...body, bottom].join('\n')
}

function cardWidth(): number {
  const cols = process.stdout.columns || 80
  return Math.max(54, Math.min(76, cols - 2))
}

function padRight(s: string, targetCols: number): string {
  const gap = targetCols - displayWidth(s)
  return gap > 0 ? s + ' '.repeat(gap) : s
}

function kvLine(label: string, value: string, labelCols = 10): string {
  return `${C.gray}${padRight(label, labelCols)}${C.reset}${value}`
}

const MENU_ITEMS: MenuItem[] = [
  { key: 'c', label: '手机扫码连接', desc: '查看二维码、连接码与 6 位配对 PIN' },
  { key: 'w', label: '已配对设备', desc: '查看在线手机、管理或解绑已授权设备' },
  { key: 'p', label: '修改配对 PIN', desc: '更换新设备首次连接所需的 6 位配对码' },
  { key: 'd', label: '环境体检', desc: '检查中继、工作目录、PTY 宿主与 AI CLI' },
  { key: 'l', label: '查看运行日志', desc: '查看后台最近日志便于排查问题' },
  { key: 'o', label: '插件工坊', desc: '安装或更新插件工坊开发环境' },
  { key: 'r', label: '重启服务', desc: '重启主服务（已开终端与历史不断线）' },
  { key: 'u', label: '检查更新', desc: '在线拉取最新版并自动重启（不断终端）' },
  { key: 'x', label: '彻底停止', desc: '停止服务并关闭全部终端（需确认）', danger: true },
  { key: 'q', label: '退出控制台', desc: '仅关闭此界面，服务继续在后台运行' },
]

function procInfo(): DaemonInfo | null {
  return readDaemonInfo()
}

function readyInfo(): DaemonInfo | null {
  const d = procInfo()
  return d?.port ? d : null
}

async function api<T>(d: DaemonInfo, path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(`http://127.0.0.1:${d.port}${path}`, init)
  return (await r.json()) as T
}

function forwardArgs(): string[] {
  return process.argv.slice(2).filter((a) => a !== '--daemon' && !(a === '--workshop' || a.startsWith('--workshop=')))
}

function startDaemon(): void {
  const isDev = process.argv[1]?.endsWith('.ts') ?? false
  const cmd = isDev ? process.argv[0]! : process.execPath
  const extra = forwardArgs()
  const args = isDev ? [process.argv[1]!, '--daemon', ...extra] : ['--daemon', ...extra]
  let stdio: Array<'ignore' | number> = ['ignore', 'ignore', 'ignore']
  try {
    const logPath = join(homedir(), '.ce', 'ce.log')
    rotateLogIfBig(logPath)
    const fd = openSync(logPath, 'a')
    stdio = ['ignore', fd, fd]
  } catch {
    /* 开日志失败 → 退回 ignore */
  }
  spawn(cmd, args, { detached: true, stdio, cwd: process.cwd(), windowsHide: true }).unref()
}

type KeyAction = 'up' | 'down' | 'enter' | 'esc' | 'refresh' | string

/** 读取单键或方向键(支持 ↑↓ / Enter / Esc / Space / 字母快捷键 / Ctrl+C)。 */
function readKey(): Promise<KeyAction> {
  return new Promise((resolve) => {
    const stdin = process.stdin
    stdin.setRawMode?.(true)
    stdin.resume()
    stdin.once('data', (raw: Buffer) => {
      stdin.setRawMode?.(false)
      stdin.pause()
      const s = raw.toString('utf8')
      if (s === '\x03' || s === '\x04') return resolve('q')
      if (s === '\r' || s === '\n') return resolve('enter')
      if (s === '\x1b[A' || s === '\x1bOA' || s === 'k') return resolve('up')
      if (s === '\x1b[B' || s === '\x1bOB' || s === 'j') return resolve('down')
      if (s === '\x1b') return resolve('esc')
      if (s === ' ') return resolve('refresh')
      resolve(s.toLowerCase())
    })
  })
}

async function prompt(msg: string): Promise<string> {
  process.stdout.write(SHOW_CURSOR + msg)
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return await new Promise<string>((r) => rl.question('', (a) => r(a.trim())))
  } finally {
    rl.close()
  }
}

async function restartStuckDaemon(): Promise<void> {
  const d = procInfo()
  if (!d) return
  const waited = d.startAt ? Math.round((Date.now() - d.startAt) / 60000) : Math.round(STALE_STARTING_MS / 60000)
  console.log(C.yellow + `\n检测到后台服务卡在启动态约 ${waited} 分钟，正在清理并重启...` + C.reset)
  try { process.kill(d.pid) } catch { /* 已死 */ }
  try { unlinkSync(join(homedir(), '.ce', 'daemon.json')) } catch { /* 已不在 */ }
  await sleep(1500)
  startDaemon()
}

function applyWorkdirArg(): void {
  const wdArg = process.argv.find((a) => a.startsWith('--workdir='))
  if (!wdArg) return
  const wd = resolveWorkdir(wdArg.slice('--workdir='.length), undefined)
  if ('invalid' in wd) {
    console.error(`${C.red}[ce] --workdir 指向的目录无效:"${wd.invalid}"(不存在或不是文件夹)，请检查路径后重试。${C.reset}`)
    process.exit(1)
  }
  if (procInfo()?.port) {
    if (!saveWorkdir(wd.dir)) console.error(`${C.yellow}[ce] 警告:工作目录写入 ~/.ce/config.json 失败${C.reset}`)
    else console.log(`${C.green}[ce] 已保存新工作目录: ${wd.dir}（进入控制台按 [r] 重启服务生效）${C.reset}`)
  }
}

async function waitForDaemonReady(maxSec = 20): Promise<DaemonInfo | null> {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
  let missing = 0
  for (let i = 0; i < maxSec * 5; i++) {
    const d = procInfo()
    if (d?.port) {
      process.stdout.write('\r' + ' '.repeat(48) + '\r')
      return d
    }
    if (!d) {
      if (++missing >= 15) return null
    } else {
      missing = 0
      if (staleStarting(d)) {
        await restartStuckDaemon()
        i = 0
        continue
      }
    }
    const f = frames[i % frames.length]
    process.stdout.write(`\r${C.cyan}${f}${C.reset} 正在启动后台服务与原生 PTY 宿主...`)
    await sleep(200)
  }
  process.stdout.write('\r' + ' '.repeat(48) + '\r')
  return null
}

function renderBanner(st: State, width: number): string {
  const innerMax = width - 6
  if (!st.wsConnected) {
    const text = truncateText('中继连接中断，正在自动重连… 可按 [d] 体检或检查网络', innerMax)
    return `${C.yellow}▲ ${text}${C.reset}`
  }
  if (st.paired.length === 0) {
    const text = truncateText('新手引导：按 Enter 或 [c] 打开二维码，用手机 App 扫码即可连接', innerMax)
    return `${C.brightCyan}✦ ${text}${C.reset}`
  }
  if (st.phones.length > 0) {
    const names = st.phones.map((p) => p.name || p.id.slice(0, 8)).join('、')
    const text = truncateText(`已就绪 · 当前在线设备：${names}`, innerMax)
    return `${C.green}● ${text}${C.reset}`
  }
  const text = truncateText(`已配对 ${st.paired.length} 台设备（当前离线）· 打开手机 App 自动重连，或按 [c] 添加新设备`, innerMax)
  return `${C.dim}○ ${text}${C.reset}`
}

function renderNotice(notice: Notice | null, width: number): string {
  if (!notice) return ''
  const max = width - 4
  const msg = truncateText(notice.text, max)
  if (notice.kind === 'ok') return `${C.green}✓ ${msg}${C.reset}`
  if (notice.kind === 'warn') return `${C.yellow}▲ ${msg}${C.reset}`
  if (notice.kind === 'err') return `${C.red}✗ ${msg}${C.reset}`
  return `${C.cyan}ℹ ${msg}${C.reset}`
}

function renderDashboard(st: State, selectedIdx: number, notice: Notice | null): string {
  const w = cardWidth()
  const valueMax = Math.max(20, w - 16)

  const connPill = st.wsConnected
    ? `${C.green}● 已连中继${C.reset}`
    : `${C.yellow}○ 重连中${C.reset}`

  const ptyLine = st.ptyHost?.ok
    ? `${C.green}✓ 运行中${C.reset}  ${C.dim}PID ${st.ptyHost.pid} · 活跃终端 ${C.brightWhite}${st.ptyHost.terminalCount ?? 0}${C.reset}${C.dim} 个${C.reset}`
    : `${C.yellow}▲ 未连接${C.reset}`

  const phoneLine = st.phones.length > 0
    ? `${C.green}${st.phones.length} 台在线${C.reset} ${C.dim}(共配对 ${st.paired.length} 台)${C.reset}`
    : `${C.dim}0 台在线 (共配对 ${st.paired.length} 台)${C.reset}`

  const pinLine = st.pairingMode === 'pin'
    ? `${C.bold}${C.yellow}${st.pin}${C.reset}  ${C.dim}(新手机首次扫码需输入)${C.reset}`
    : `${C.dim}开放模式（免 PIN）${C.reset}`

  const header =
    `${C.bold}${C.brightCyan}✦ Coding Everywhere${C.reset}  ${C.dim}${st.version} · PID ${st.pid}${C.reset}`

  const statusCard = renderCard({
    title: '运行状态',
    rightTag: connPill,
    width: w,
    lines: [
      kvLine('中继地址', `${C.cyan}${truncateText(st.relay, valueMax)}${C.reset}`),
      kvLine('工作目录', `${C.brightWhite}${truncatePath(st.workdir, valueMax)}${C.reset}`),
      kvLine('PTY 宿主', ptyLine),
      kvLine('设备状态', phoneLine),
      kvLine('配对 PIN', pinLine),
    ],
  })

  const descMax = Math.max(12, w - 26)
  const menuLines = MENU_ITEMS.map((item, idx) => {
    const active = idx === selectedIdx
    const badge = item.danger
      ? `${C.red}[${item.key}]${C.reset}`
      : active
        ? `${C.bold}${C.brightCyan}[${item.key}]${C.reset}`
        : `${C.cyan}[${item.key}]${C.reset}`
    const title = item.danger
      ? `${active ? C.bold : ''}${C.red}${padRight(item.label, 14)}${C.reset}`
      : `${active ? C.bold + C.brightWhite : ''}${padRight(item.label, 14)}${C.reset}`
    const desc = `${active ? C.brightWhite : C.dim}${truncateText(item.desc, descMax)}${C.reset}`
    const pointer = active ? `${C.brightCyan}❯${C.reset}` : ' '
    const line = `${pointer} ${badge} ${title} ${desc}`
    if (!active) return line
    const pad = Math.max(0, w - 4 - displayWidth(line))
    return `${C.bgSelect}${line}${' '.repeat(pad)}${C.reset}`
  })

  const menuCard = renderCard({
    title: '操作菜单',
    rightTag: `${C.dim}↑↓ 选择 · Enter 执行${C.reset}`,
    width: w,
    lines: menuLines,
  })

  const banner = renderBanner(st, w)
  const noticeLine = renderNotice(notice, w)
  const footer = `${C.dim}快捷键: 直接按字母键执行 · [Space] 刷新状态 · [q] 退出界面(后台继续运行)${C.reset}`

  const blocks = [header, banner, statusCard, menuCard]
  if (noticeLine) blocks.push(noticeLine)
  blocks.push(footer)
  return CLR + blocks.join('\n') + '\n'
}

export async function runConsole(): Promise<void> {
  process.stdout.write(CLR)
  console.log(`${C.bold}${C.brightCyan}✦ Coding Everywhere 控制台${C.reset}\n`)
  applyWorkdirArg()
  let d = procInfo()
  if (staleStarting(d)) {
    await restartStuckDaemon()
  } else if (!d) {
    startDaemon()
  }
  d = d?.port ? d : await waitForDaemonReady(25)
  if (!d?.port) {
    console.error(`${C.red}✗ 后台服务启动失败或超时。${C.reset}`)
    console.error(`${C.dim}排查方法：在终端运行 ce --daemon 查看报错，或检查 ~/.ce/ce.log${C.reset}`)
    process.exit(1)
  }

  const restoreCursor = () => process.stdout.write(SHOW_CURSOR)
  process.on('exit', restoreCursor)
  try {
    await menu(d)
  } finally {
    restoreCursor()
    process.off('exit', restoreCursor)
  }
}

async function menu(initialDaemon: DaemonInfo): Promise<void> {
  let d = initialDaemon
  let selectedIdx = 0
  let notice: Notice | null = null

  while (true) {
    let st: State
    try {
      st = await api<State>(d, '/control/state')
    } catch {
      const recovered = readyInfo()
      if (recovered && recovered.port !== d.port) {
        d = recovered
        continue
      }
      process.stdout.write(SHOW_CURSOR)
      console.log('\n' + C.yellow + '后台服务已停止或断开。' + C.reset)
      return
    }

    process.stdout.write(HIDE_CURSOR + renderDashboard(st, selectedIdx, notice))
    const key = await readKey()

    if (key === 'up') {
      selectedIdx = (selectedIdx - 1 + MENU_ITEMS.length) % MENU_ITEMS.length
      notice = null
      continue
    }
    if (key === 'down') {
      selectedIdx = (selectedIdx + 1) % MENU_ITEMS.length
      notice = null
      continue
    }
    if (key === 'refresh') {
      notice = { kind: 'info', text: '状态已刷新' }
      continue
    }
    if (key === 'esc') {
      notice = null
      continue
    }

    const actionKey = key === 'enter' ? MENU_ITEMS[selectedIdx]!.key : key
    const matchIdx = MENU_ITEMS.findIndex((item) => item.key === actionKey)
    if (matchIdx === -1) {
      if (actionKey === 's') {
        notice = { kind: 'ok', text: `服务正在运行中（PID ${st.pid}）` }
      }
      continue
    }
    selectedIdx = matchIdx
    notice = null

    if (actionKey === 'q') {
      process.stdout.write(SHOW_CURSOR)
      console.log(`\n${C.green}✓ 已退出控制台${C.reset}${C.dim}（后台服务与终端继续运行，随时输入 ce 可再次进入）${C.reset}\n`)
      return
    }

    try {
      if (actionKey === 'c') {
        await showQr(d)
      } else if (actionKey === 'w') {
        notice = await whitelist(d)
      } else if (actionKey === 'p') {
        notice = await changePin(d)
      } else if (actionKey === 'd') {
        await doctor(d)
      } else if (actionKey === 'l') {
        await showLogs(d)
      } else if (actionKey === 'o') {
        notice = await workshopItem(st.relay)
      } else if (actionKey === 'r') {
        const res = await restartService(d)
        if (res.daemon) d = res.daemon
        notice = res.notice
      } else if (actionKey === 'u') {
        const res = await updateService(d)
        if (res.daemon) d = res.daemon
        notice = res.notice
      } else if (actionKey === 'x') {
        const stopped = await confirmStop(d, st)
        if (stopped) return
        notice = { kind: 'info', text: '已取消停止，服务继续运行' }
      }
    } catch (e) {
      notice = { kind: 'err', text: `操作失败：${(e as Error).message}` }
    }
  }
}

async function restartService(d: DaemonInfo): Promise<{ daemon?: DaemonInfo; notice: Notice }> {
  const oldPid = d.pid
  await api(d, '/control/restart', { method: 'POST' })
  process.stdout.write(CLR + `\n${C.cyan}↻ 正在重启主服务（已开终端与历史保持不断）...${C.reset}\n`)
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    const nd = readyInfo()
    if (nd && nd.pid !== oldPid) {
      return { daemon: nd, notice: { kind: 'ok', text: `主服务已重启（新 PID ${nd.pid}），终端会话已自动接管` } }
    }
  }
  const fallback = readyInfo()
  if (fallback) return { daemon: fallback, notice: { kind: 'ok', text: '服务已重新就绪' } }
  return { notice: { kind: 'warn', text: '重启等待超时，请按 [Space] 刷新或重新运行 ce' } }
}

async function updateService(d: DaemonInfo): Promise<{ daemon?: DaemonInfo; notice: Notice }> {
  process.stdout.write(CLR + `\n${C.cyan}↓ 正在向中继检查更新...${C.reset}\n`)
  const oldPid = d.pid
  const r = await api<{ ok: boolean; updated?: boolean; error?: string }>(d, '/control/update', { method: 'POST' })
  if (!r.ok) return { notice: { kind: 'err', text: r.error || '检查更新失败' } }
  if (!r.updated) return { notice: { kind: 'ok', text: '当前已是最新版本，无需更新' } }
  process.stdout.write(`${C.green}✓ 新版本下载校验通过，正在无缝重启...${C.reset}\n`)
  for (let i = 0; i < 40; i++) {
    await sleep(250)
    const nd = readyInfo()
    if (nd && nd.pid !== oldPid) {
      return { daemon: nd, notice: { kind: 'ok', text: `已更新至新版并完成重启（PID ${nd.pid}）` } }
    }
  }
  const fallback = readyInfo()
  return { daemon: fallback ?? undefined, notice: { kind: 'ok', text: '已触发更新重启，请稍后刷新状态' } }
}

async function confirmStop(d: DaemonInfo, st: State): Promise<boolean> {
  const w = cardWidth()
  const count = st.ptyHost?.terminalCount ?? 0
  const card = renderCard({
    title: '确认彻底停止',
    borderColor: C.red,
    width: w,
    lines: [
      `${C.red}${C.bold}停止后将断开所有手机连接，并关闭全部活跃终端。${C.reset}`,
      `${C.dim}当前在线手机：${st.phones.length} 台  ·  活跃终端：${count} 个${C.reset}`,
      `${C.dim}提示：如果只是想关闭控制台界面，请按 [q]（后台不会停）。${C.reset}`,
    ],
  })
  process.stdout.write(CLR + card + '\n')
  const ans = await prompt(`${C.yellow}确认彻底停止服务与全部终端？输入 y 确认，直接回车取消: ${C.reset}`)
  if (!/^[yY]/.test(ans)) return false
  await api(d, '/control/stop', { method: 'POST' })
  console.log(`\n${C.green}✓ 已请求停止后台服务与全部终端。${C.reset}\n`)
  await sleep(1000)
  return true
}

async function changePin(d: DaemonInfo): Promise<Notice | null> {
  const w = cardWidth()
  const card = renderCard({
    title: '修改配对 PIN',
    width: w,
    lines: [
      '新设备首次扫码连接时需要在手机 App 输入这组 6 位数字。',
      `${C.dim}已配对过的手机不受影响，无需重新扫码。${C.reset}`,
    ],
  })
  process.stdout.write(CLR + card + '\n')
  const pin = await prompt(`${C.cyan}请输入新的 6 位数字 PIN（直接回车取消）: ${C.reset}`)
  if (!pin) return { kind: 'info', text: '已取消修改 PIN' }
  const r = await api<{ ok: boolean; error?: string }>(d, '/control/pin', {
    method: 'POST',
    body: JSON.stringify({ pin }),
  })
  return r.ok
    ? { kind: 'ok', text: `配对 PIN 已更新为 ${pin}（已配对手机不受影响）` }
    : { kind: 'err', text: r.error || 'PIN 修改失败' }
}

async function workshopItem(relayWs: string): Promise<Notice> {
  const w = cardWidth()
  const def = defaultWorkshopRoot(homedir())
  const card = renderCard({
    title: '安装 / 更新插件工坊',
    width: w,
    lines: [
      '工坊用于在本机开发与打包 Coding Everywhere 插件（需要本机已装 npm）。',
      `${C.dim}默认目录：${truncatePath(def, Math.max(20, w - 16))}${C.reset}`,
    ],
  })
  process.stdout.write(CLR + card + '\n')
  const raw = (await prompt(`${C.cyan}安装目录（直接回车使用默认，输入 q 取消）: ${C.reset}`)).trim()
  if (raw.toLowerCase() === 'q') return { kind: 'info', text: '已取消插件工坊操作' }
  console.log('')
  try {
    const root = await resolveWorkshopDir(raw ? resolve(raw) : def)
    const r = await installWorkshop({ relayHttp: relayWs.replace(/^ws/, 'http'), root })
    return r.status === 'up-to-date'
      ? { kind: 'ok', text: '插件工坊已是最新，无需重装' }
      : { kind: 'ok', text: `插件工坊安装完成：${root}` }
  } catch (e) {
    return { kind: 'err', text: `工坊安装失败：${(e as Error).message}` }
  }
}

async function whitelist(d: DaemonInfo): Promise<Notice | null> {
  const st = await api<State>(d, '/control/state')
  const w = cardWidth()
  const online = new Set(st.phones.map((p) => p.id))
  // 统计每个工作区关联了多少台设备,用于标出「共享工作区」
  const wsCount = new Map<string, number>()
  const wsOwnerName = new Map<string, string>()
  for (const p of st.paired) {
    const ws = p.workspaceId || p.id
    wsCount.set(ws, (wsCount.get(ws) ?? 0) + 1)
    if (p.id === ws && p.name) wsOwnerName.set(ws, p.name)
  }
  const lines: string[] = []
  if (st.paired.length === 0) {
    lines.push(`${C.dim}暂无已配对设备。返回主菜单按 [c] 扫码配对第一台设备。${C.reset}`)
  } else {
    st.paired.forEach((p, i) => {
      const when = p.pairedAt ? new Date(p.pairedAt).toLocaleString('zh-CN', { hour12: false }) : '未知时间'
      const badge = online.has(p.id) ? `${C.green}● 在线${C.reset}` : `${C.dim}○ 离线${C.reset}`
      const kindTag = p.kind === 'desktop' ? `${C.brightCyan}PC${C.reset}` : `${C.dim}手机${C.reset}`
      const ws = p.workspaceId || p.id
      const shared = (wsCount.get(ws) ?? 1) > 1
      const wsTag = shared
        ? ` ${C.yellow}[共享工作区:${wsOwnerName.get(ws) || ws.slice(0, 6)}]${C.reset}`
        : ''
      lines.push(`${C.cyan}[${i}]${C.reset} ${C.bold}${p.name || '(未命名设备)'}${C.reset} ${kindTag} ${badge}${wsTag}  ${C.dim}${when}${C.reset}`)
    })
    lines.push('')
    for (const [i, r] of (st.recoveries ?? []).entries()) lines.push(`丢失手机 L${i} · ${r.id.slice(-6)}${r.target ? ' → ' + r.target.slice(-6) : ''}`)
    lines.push('输入 lost 手机序号 挂失，输入 recover 旧序号 新序号 允许找回数字人')
    lines.push(`${C.dim}操作：输入序号解绑（如 1）；输入 m 源序号 目标序号 共享工作区（如 m 1 0）${C.reset}`)
  }
  const card = renderCard({
    title: '已配对设备与工作区管理',
    rightTag: `${C.dim}共 ${st.paired.length} 台${C.reset}`,
    width: w,
    lines,
  })
  process.stdout.write(CLR + card + '\n')
  if (st.paired.length === 0) {
    console.log(C.dim + '按任意键返回主菜单…' + C.reset)
    await readKey()
    return null
  }
  const input = await prompt(`${C.cyan}输入操作（直接回车返回）: ${C.reset}`)
  if (!input) return null

  const loss = /^lost (\d+)$/i.exec(input)
  const recovery = /^recover L?(\d+) (\d+)$/i.exec(input)
  if (loss || recovery) {
    const target = st.paired[Number(recovery?.[2] ?? loss?.[1])]
    const old = st.recoveries?.[Number(recovery?.[1])]
    if (!target || (recovery && !old)) return { kind: 'err', text: '请核对设备序号' }
    const action = recovery ? '授权这台新手机找回数字人' : '解绑丢失手机，保留数字人并更新 PIN'
    if ((await prompt(action + ' · ' + target.id.slice(-6) + ' [y/N] ')).toLowerCase() !== 'y') return null
    const result = await api<{ ok: boolean; error?: string }>(d, recovery ? '/control/recover' : '/control/unpair', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(recovery ? { from: old!.id, to: target.id } : { phoneId: target.id, lost: true }),
    })
    return result.ok ? { kind: 'ok', text: recovery ? '请在新手机「身份与设备」中找回数字人' : '已挂失，请绑定新手机' } : { kind: 'err', text: result.error || '操作失败' }
  }
  const mergeMatch = /^m\s+(\d+)\s+(\d+)$/i.exec(input)
  if (mergeMatch) {
    const src = st.paired[Number(mergeMatch[1])]
    const dst = st.paired[Number(mergeMatch[2])]
    if (!src || !dst) return { kind: 'err', text: `序号无效：${input}` }
    const targetWs = dst.workspaceId || dst.id
    const res = await api<{ ok: boolean; error?: string }>(d, '/control/link-workspace', {
      method: 'POST',
      body: JSON.stringify({ deviceId: src.id, targetWorkspaceId: targetWs }),
    })
    return res.ok
      ? { kind: 'ok', text: `已将「${src.name || src.id}」并入「${dst.name || dst.id}」的共享工作区` }
      : { kind: 'err', text: res.error || '工作区绑定失败' }
  }

  const p = st.paired[Number(input)]
  if (!p) return { kind: 'err', text: `无效指令或序号：${input}` }
  await api(d, '/control/unpair', { method: 'POST', body: JSON.stringify({ phoneId: p.id }) })
  return { kind: 'ok', text: `已解绑设备：${p.name || p.id}` }
}

async function showQr(d: DaemonInfo): Promise<void> {
  const st = await api<State>(d, '/control/state')
  const w = cardWidth()
  if (!st.connectionCode) {
    const card = renderCard({
      title: '连接二维码尚未就绪',
      borderColor: C.yellow,
      width: w,
      lines: [
        `${C.yellow}后台服务正在连接中继，请稍等几秒再试。${C.reset}`,
        `${C.dim}如长时间未连上，可返回主菜单按 [d] 环境体检排查网络。${C.reset}`,
      ],
    })
    process.stdout.write(CLR + card + '\n' + C.dim + '按任意键返回主菜单…' + C.reset)
    await readKey()
    return
  }

  let qr = ''
  try { qr = renderQr(st.connectionCode) } catch { /* 渲染失败 → 只显示文本连接码 */ }

  const steps: string[] = [
    `${C.cyan}第 1 步${C.reset}  打开手机 Coding Everywhere App，点击「添加机器 / 扫码连接」`,
    st.pairingMode === 'pin'
      ? `${C.cyan}第 2 步${C.reset}  首次连接请在手机上输入配对 PIN：${C.bold}${C.yellow}${st.pin}${C.reset}`
      : `${C.cyan}第 2 步${C.reset}  扫码后自动完成连接（当前免 PIN）`,
  ]
  const guideCard = renderCard({
    title: '手机扫码连接指引',
    width: w,
    lines: steps,
  })

  const out: string[] = [guideCard, '']
  if (qr) out.push(qr, '')
  out.push(`${C.dim}若无法扫码，可手动复制下方连接码到 App：${C.reset}`)
  out.push(`${C.cyan}${st.connectionCode}${C.reset}`)
  out.push('')
  out.push(`${C.dim}按任意键返回主菜单…${C.reset}`)
  process.stdout.write(CLR + out.join('\n'))
  await readKey()
}

async function showLogs(d: DaemonInfo): Promise<void> {
  while (true) {
    const r = await api<{ lines: string }>(d, '/control/logs?n=35')
    const w = cardWidth()
    const header = renderCard({
      title: '后台运行日志（最近 35 行）',
      rightTag: `${C.dim}[Space] 刷新 · 其他键返回${C.reset}`,
      width: w,
      lines: [
        `${C.dim}日志路径：~/.ce/ce.log${C.reset}`,
      ],
    })
    process.stdout.write(CLR + header + '\n\n' + r.lines + '\n')
    const k = await readKey()
    if (k !== 'refresh') return
  }
}

async function doctor(d: DaemonInfo): Promise<void> {
  const r = await api<{
    relay: { url: string; connected: boolean }
    workdir: string
    ptyHost: { ok: boolean; pid?: number; platform?: string; terminalCount?: number }
    claude: string | null
  }>(d, '/control/doctor')
  const w = cardWidth()
  const valMax = Math.max(20, w - 20)

  const relayRow = r.relay.connected
    ? `${C.green}✓ 已连接${C.reset}  ${C.dim}${truncateText(r.relay.url, valMax - 10)}${C.reset}`
    : `${C.red}✗ 未连接${C.reset}  ${C.dim}${truncateText(r.relay.url, valMax - 10)}${C.reset}`

  const ptyRow = r.ptyHost?.ok
    ? `${C.green}✓ 正常${C.reset}    ${C.dim}PID ${r.ptyHost.pid} (${r.ptyHost.platform ?? ''}, ${r.ptyHost.terminalCount ?? 0} 个终端)${C.reset}`
    : `${C.red}✗ 未运行${C.reset}  ${C.dim}请按 [r] 重启服务${C.reset}`

  const claudeRow = r.claude
    ? `${C.green}✓ 可用${C.reset}    ${C.dim}${truncatePath(r.claude, valMax - 10)}${C.reset}`
    : `${C.yellow}○ 未安装${C.reset}  ${C.dim}基础终端/文件树不受影响；AI 管家需安装 Claude CLI${C.reset}`

  const card = renderCard({
    title: '环境体检报告',
    rightTag: r.relay.connected && r.ptyHost?.ok ? `${C.green}核心正常${C.reset}` : `${C.yellow}需排查${C.reset}`,
    width: w,
    lines: [
      kvLine('中继网络', relayRow, 11),
      kvLine('工作目录', `${C.brightWhite}${truncatePath(r.workdir, valMax)}${C.reset}`, 11),
      kvLine('PTY 宿主', ptyRow, 11),
      kvLine('AI CLI', claudeRow, 11),
    ],
  })
  process.stdout.write(CLR + card + '\n' + C.dim + '按任意键返回主菜单…' + C.reset)
  await readKey()
}
