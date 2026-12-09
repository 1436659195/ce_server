/**
 * 握手认证与多设备共享工作区管理 —— 零账号服务器架构。
 *
 * 威胁边界:白名单 key 是 deviceId(phoneId 或 pcDeviceId)。pin 模式下陌生设备须带正确 PIN
 * 才入册;已配对设备或由已配对手机通过 E2E 通道代授权的设备(pairing.authorizeDevice)免 PIN 放行。
 *
 * 多设备共享工作区:
 * - 每台设备落盘 { id, name, pairedAt, kind?, workspaceId?, authorizedBy?, expiresAt? }
 * - 未指定 workspaceId 的条目自动回落为自身 id(100% 兼容老单手机数据)
 * - 同 workspaceId 下的多台设备(如两台手机 + Windows PC 客户端)共享同一套终端与 512KB 历史
 * - 不同 workspaceId 之间保持绝对隔离(不可见、不可接管、不可观看)
 */
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomInt } from 'node:crypto'

const DIR = join(homedir(), '.ce')
const PATH = join(DIR, 'authorized-phones.json')
const PIN_PATH = join(DIR, 'pin.json')

export type PairingMode = 'open' | 'pin'
export type DeviceKind = 'phone' | 'desktop'

/** 白名单条目(向后兼容旧 string[] 与 {id,name,pairedAt}[])。 */
export interface PairedPhone {
  id: string
  name: string
  /** 首次配对时间(ms;0 = 旧格式迁移,未知)。 */
  pairedAt: number
  /** 设备类型(缺省 'phone')。 */
  kind?: DeviceKind
  /** 所属共享工作区 ID(缺省 = 自身 id)。 */
  workspaceId?: string
  /** 授权来源设备 ID(如手机代为授权的 Windows PC)。 */
  authorizedBy?: string
  /** 可选过期时间(ms,用于公用电脑临时授权)。 */
  expiresAt?: number
}

export type PairedDevice = PairedPhone

export function isDeviceExpired(device: PairedPhone, now: number = Date.now()): boolean {
  return typeof device.expiresAt === 'number' && device.expiresAt > 0 && device.expiresAt <= now
}

/** 读白名单(兼容旧 string[] 条目;自动滤除已过期的临时授权设备)。path 注入便于测试。 */
export function loadPaired(path: string = PATH, now: number = Date.now()): PairedPhone[] {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
  if (!Array.isArray(raw)) return []
  const out: PairedPhone[] = []
  for (const e of raw) {
    if (typeof e === 'string') {
      out.push({ id: e, name: '', pairedAt: 0 })
    } else if (typeof e === 'object' && e !== null && typeof (e as PairedPhone).id === 'string') {
      const o = e as Partial<PairedPhone>
      const entry: PairedPhone = {
        id: o.id as string,
        name: typeof o.name === 'string' ? o.name : '',
        pairedAt: typeof o.pairedAt === 'number' ? o.pairedAt : 0,
        ...(o.kind === 'phone' || o.kind === 'desktop' ? { kind: o.kind } : {}),
        ...(typeof o.workspaceId === 'string' && o.workspaceId.trim() ? { workspaceId: o.workspaceId.trim() } : {}),
        ...(typeof o.authorizedBy === 'string' && o.authorizedBy.trim() ? { authorizedBy: o.authorizedBy.trim() } : {}),
        ...(typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt) ? { expiresAt: o.expiresAt } : {}),
      }
      if (!isDeviceExpired(entry, now)) out.push(entry)
    }
  }
  return out
}

/** 解析某设备所属工作区 ID(缺省为自身 deviceId)。 */
export function resolveWorkspaceId(deviceId: string, list: PairedPhone[]): string {
  const found = list.find((p) => p.id === deviceId)
  return found?.workspaceId || deviceId
}

/** 返回归属同一工作区的所有已配对设备。 */
export function devicesInWorkspace(workspaceId: string, list: PairedPhone[]): PairedPhone[] {
  return list.filter((p) => (p.workspaceId || p.id) === workspaceId)
}

/** 读已授权 deviceId 集(authorize 门禁用;自 loadPaired 派生)。 */
export function loadAuthorized(path: string = PATH, now: number = Date.now()): Set<string> {
  return new Set(loadPaired(path, now).map((p) => p.id))
}

/** 落盘(尽力;写失败静默 → 内存仍有效,调用方重启后回退上次成功写入)。 */
function savePaired(list: PairedPhone[], path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(list))
  } catch {
    /* 写失败→仅内存有效 */
  }
}

/** 追加/更新白名单条目并落盘。已存在 → 只刷新名字(并保留原 workspaceId/kind/pairedAt)。 */
export function addAuthorized(
  phoneId: string,
  name = '',
  path: string = PATH,
  meta?: { kind?: DeviceKind; workspaceId?: string; authorizedBy?: string; expiresAt?: number },
): void {
  const list = loadPaired(path)
  const i = list.findIndex((p) => p.id === phoneId)
  if (i >= 0) {
    const prev = list[i]!
    list[i] = {
      ...prev,
      ...(name ? { name } : {}),
      ...(meta?.kind ? { kind: meta.kind } : {}),
      ...(meta?.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      ...(meta?.authorizedBy ? { authorizedBy: meta.authorizedBy } : {}),
      ...(meta?.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
    }
  } else {
    list.push({
      id: phoneId,
      name,
      pairedAt: Date.now(),
      ...(meta?.kind ? { kind: meta.kind } : {}),
      ...(meta?.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      ...(meta?.authorizedBy ? { authorizedBy: meta.authorizedBy } : {}),
      ...(meta?.expiresAt !== undefined ? { expiresAt: meta.expiresAt } : {}),
    })
  }
  savePaired(list, path)
}

/** 由已配对设备代为授权另一台设备(如手机授权 Windows PC / 第二台手机入白名单并共享工作区)。 */
export function authorizeDelegatedDevice(
  opts: {
    deviceId: string
    name?: string
    kind?: DeviceKind
    workspaceId: string
    authorizedBy: string
    ttlMs?: number
  },
  path: string = PATH,
): PairedPhone {
  const id = opts.deviceId.trim()
  if (!id) throw new Error('deviceId 不能为空')
  const expiresAt = typeof opts.ttlMs === 'number' && opts.ttlMs > 0 ? Date.now() + opts.ttlMs : undefined
  addAuthorized(id, opts.name?.trim() ?? '', path, {
    kind: opts.kind ?? 'desktop',
    workspaceId: opts.workspaceId,
    authorizedBy: opts.authorizedBy,
    ...(expiresAt ? { expiresAt } : {}),
  })
  return loadPaired(path).find((p) => p.id === id)!
}

/** 将已配对设备合并到目标工作区(供 6 位接管码或 TUI 直接绑定使用)。 */
export function linkDeviceWorkspace(
  deviceId: string,
  targetWorkspaceId: string,
  path: string = PATH,
): PairedPhone | null {
  const list = loadPaired(path)
  const i = list.findIndex((p) => p.id === deviceId)
  if (i < 0) return null
  list[i] = { ...list[i]!, workspaceId: targetWorkspaceId }
  savePaired(list, path)
  return list[i]!
}

/** 移除 deviceId(踢设备)并落盘。返回原所属工作区与剩余设备数(0 表示可安全清理该工作区终端)。 */
export function removeAuthorized(
  phoneId: string,
  path: string = PATH,
): { removed: boolean; workspaceId: string; remainingInWorkspace: number } {
  const before = loadPaired(path)
  const target = before.find((p) => p.id === phoneId)
  const workspaceId = target?.workspaceId || phoneId
  const after = before.filter((p) => p.id !== phoneId)
  savePaired(after, path)
  const remainingInWorkspace = devicesInWorkspace(workspaceId, after).length
  return { removed: Boolean(target), workspaceId, remainingInWorkspace }
}

/**
 * 门禁裁决。allow=可建 E2E 通道;pair=本次为首次配对(调用方据此 addAuthorized);
 * denyReason=拒绝原因(allow=false 时必有;main.ts 回 PairReject 帧给手机,替代静默丢帧)。
 */
export function authorize(opts: {
  mode: PairingMode
  phoneId: string
  authorized: Set<string>
  pin?: string
  currentPin: string
}): { allow: boolean; pair: boolean; denyReason?: 'not_paired' | 'pin_mismatch' } {
  if (opts.mode === 'open') return { allow: true, pair: false }
  if (opts.authorized.has(opts.phoneId)) return { allow: true, pair: false }
  if (opts.pin && opts.pin === opts.currentPin) return { allow: true, pair: true }
  return { allow: false, pair: false, denyReason: opts.pin ? 'pin_mismatch' : 'not_paired' }
}

/** 6 位一次性工作区接管码管理(纯内存态,默认 5 分钟过期,单次消费)。 */
export class WorkspaceLinkCodes {
  private readonly codes = new Map<string, { workspaceId: string; creatorDeviceId: string; expiresAt: number }>()

  create(
    workspaceId: string,
    creatorDeviceId: string,
    ttlMs = 5 * 60_000,
    now: number = Date.now(),
  ): { code: string; expiresAt: number; workspaceId: string } {
    this.sweep(now)
    const boundedTtl = Math.max(30_000, Math.min(30 * 60_000, ttlMs))
    let code = ''
    for (let attempt = 0; attempt < 10; attempt++) {
      const candidate = String(randomInt(100000, 1000000))
      if (!this.codes.has(candidate)) {
        code = candidate
        break
      }
    }
    if (!code) code = String(randomInt(100000, 1000000))
    const expiresAt = now + boundedTtl
    this.codes.set(code, { workspaceId, creatorDeviceId, expiresAt })
    return { code, expiresAt, workspaceId }
  }

  redeem(code: string, now: number = Date.now()): { workspaceId: string; creatorDeviceId: string } | null {
    this.sweep(now)
    const clean = code.trim()
    const entry = this.codes.get(clean)
    if (!entry) return null
    this.codes.delete(clean)
    if (entry.expiresAt <= now) return null
    return { workspaceId: entry.workspaceId, creatorDeviceId: entry.creatorDeviceId }
  }

  private sweep(now: number): void {
    for (const [k, v] of this.codes) {
      if (v.expiresAt <= now) this.codes.delete(k)
    }
  }
}

// ── PIN 持久化(2026-09-21:此前每次启动随机,见头注)──────────────────────────

/** 读持久 PIN;无/非法 → null(调用方回落随机生成)。 */
export function loadPin(path: string = PIN_PATH): string | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { pin?: string }
    return typeof raw.pin === 'string' && /^\d{6}$/.test(raw.pin) ? raw.pin : null
  } catch {
    return null
  }
}

/** 持久化 PIN(仅收 6 位数字;写失败静默,内存仍有效)。 */
export function savePin(pin: string, path: string = PIN_PATH): void {
  if (!/^\d{6}$/.test(pin)) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ pin }))
  } catch {
    /* 写失败→仅内存有效 */
  }
}
