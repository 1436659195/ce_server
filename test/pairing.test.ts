import { test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  authorize, loadAuthorized, loadPaired, addAuthorized, authorizeDelegatedDevice,
  linkDeviceWorkspace, removeAuthorized, resolveWorkspaceId, devicesInWorkspace,
  WorkspaceLinkCodes, loadPin, savePin,
} from '../src/cli/pairing'

const tmp = () => join(mkdtempSync(join(tmpdir(), 'pair-')), 'auth.json')
const pinTmp = () => join(mkdtempSync(join(tmpdir(), 'pair-')), 'pin.json')

test('authorize: open 模式直放(旧行为兼容)', () => {
  expect(authorize({ mode: 'open', phoneId: 'p1', authorized: new Set(), currentPin: '123456' })).toEqual({ allow: true, pair: false })
})

test('authorize: pin 模式白名单内放行(重连免 PIN)', () => {
  expect(authorize({ mode: 'pin', phoneId: 'p1', authorized: new Set(['p1']), currentPin: '123456' })).toEqual({ allow: true, pair: false })
})

test('authorize: pin 模式新 phone + PIN 对 → 配对入册', () => {
  expect(authorize({ mode: 'pin', phoneId: 'p2', authorized: new Set(), pin: '123456', currentPin: '123456' })).toEqual({ allow: true, pair: true })
})

test('authorize: pin 模式新 phone + PIN 错/缺 → 拒绝 + denyReason(2026-09-21 回手机帧用)', () => {
  const base = { mode: 'pin' as const, phoneId: 'p2', authorized: new Set<string>(), currentPin: '123456' }
  expect(authorize({ ...base, pin: '000000' })).toEqual({ allow: false, pair: false, denyReason: 'pin_mismatch' })
  expect(authorize(base)).toEqual({ allow: false, pair: false, denyReason: 'not_paired' }) // 缺 pin
})

test('loadAuthorized/addAuthorized: round-trip + 幂等 + 持久', () => {
  const p = tmp()
  expect(loadAuthorized(p).size).toBe(0)
  addAuthorized('p1', '', p)
  addAuthorized('p2', '', p)
  addAuthorized('p1', '', p) // 幂等
  expect([...loadAuthorized(p)].sort()).toEqual(['p1', 'p2'])
})

// ─── 2026-09-21 白名单落盘升级 {id,name,pairedAt}[] ──────────────────────────

test('loadPaired: 兼容读旧 string[](name 空、pairedAt 0)', () => {
  const p = tmp()
  writeFileSync(p, JSON.stringify(['p1', 'p2']))
  expect(loadPaired(p)).toEqual([
    { id: 'p1', name: '', pairedAt: 0 },
    { id: 'p2', name: '', pairedAt: 0 },
  ])
})

test('addAuthorized: 新条目记 name+pairedAt;已存在只刷新名字、保留首次配对时间', () => {
  const p = tmp()
  addAuthorized('p1', '我的手机', p)
  const first = loadPaired(p)
  expect(first[0].name).toBe('我的手机')
  expect(first[0].pairedAt).toBeGreaterThan(0)
  addAuthorized('p1', '小米 14', p) // 手机改名 → 传播到落盘
  const second = loadPaired(p)
  expect(second).toHaveLength(1)
  expect(second[0].name).toBe('小米 14')
  expect(second[0].pairedAt).toBe(first[0].pairedAt) // 配对时间不重置
})

test('addAuthorized: 空名字不改已有名字(白名单命中重连的刷新是可选信息)', () => {
  const p = tmp()
  addAuthorized('p1', '我的手机', p)
  addAuthorized('p1', '', p)
  expect(loadPaired(p)[0].name).toBe('我的手机')
})

test('removeAuthorized: 按 id 删,其余保留', () => {
  const p = tmp()
  addAuthorized('p1', 'a', p)
  addAuthorized('p2', 'b', p)
  removeAuthorized('p1', p)
  expect(loadPaired(p).map((x) => x.id)).toEqual(['p2'])
})

test('loadPaired: 损坏/非数组 → 空(不抛)', () => {
  const p = tmp()
  writeFileSync(p, '{bad json')
  expect(loadPaired(p)).toEqual([])
  writeFileSync(p, '"just a string"')
  expect(loadPaired(p)).toEqual([])
})

// ─── PIN 持久化(2026-09-21:此前每次启动随机) ────────────────────────────────

test('loadPin/savePin: round-trip + 非法值不落盘 + 缺文件 null', () => {
  const p = pinTmp()
  expect(loadPin(p)).toBe(null) // 未写过
  savePin('654321', p)
  expect(loadPin(p)).toBe('654321')
  savePin('abc', p) // 非 6 位数字 → 忽略,原值保留
  savePin('12345', p) // 5 位 → 忽略
  expect(loadPin(p)).toBe('654321')
  expect(JSON.parse(readFileSync(p, 'utf8'))).toEqual({ pin: '654321' })
})

// ─── 多设备共享工作区与手机代授权 PC 客户端 ───────────────────────────────────

test('authorizeDelegatedDevice: 手机代授权 PC 入白名单并共享工作区，过期自动失效', () => {
  const p = tmp()
  addAuthorized('phone-A', '主手机', p)
  const pc = authorizeDelegatedDevice(
    { deviceId: 'pc-win-1', name: '公司 Windows', kind: 'desktop', workspaceId: 'phone-A', authorizedBy: 'phone-A' },
    p,
  )
  expect(pc.kind).toBe('desktop')
  expect(pc.workspaceId).toBe('phone-A')
  expect(pc.authorizedBy).toBe('phone-A')

  const list = loadPaired(p)
  expect(resolveWorkspaceId('phone-A', list)).toBe('phone-A')
  expect(resolveWorkspaceId('pc-win-1', list)).toBe('phone-A')
  expect(devicesInWorkspace('phone-A', list).map((d) => d.id).sort()).toEqual(['pc-win-1', 'phone-A'])

  // 临时授权过期后自动不出现在有效白名单中
  authorizeDelegatedDevice(
    { deviceId: 'pc-temp', name: '公用机', kind: 'desktop', workspaceId: 'phone-A', authorizedBy: 'phone-A', ttlMs: 1000 },
    p,
  )
  expect(loadAuthorized(p, Date.now() + 500).has('pc-temp')).toBe(true)
  expect(loadAuthorized(p, Date.now() + 5000).has('pc-temp')).toBe(false)
})

test('linkDeviceWorkspace + removeAuthorized: 合并双手机并正确统计工作区剩余设备数', () => {
  const p = tmp()
  addAuthorized('phone-A', '手机 A', p)
  addAuthorized('phone-B', '手机 B', p)
  const linked = linkDeviceWorkspace('phone-B', 'phone-A', p)
  expect(linked?.workspaceId).toBe('phone-A')

  // 移除手机 B 时，手机 A 仍在同工作区 → remainingInWorkspace = 1（不杀终端）
  const r1 = removeAuthorized('phone-B', p)
  expect(r1).toEqual({ removed: true, workspaceId: 'phone-A', remainingInWorkspace: 1 })

  // 再移除手机 A 时，工作区无剩余设备 → remainingInWorkspace = 0（可清理终端）
  const r2 = removeAuthorized('phone-A', p)
  expect(r2).toEqual({ removed: true, workspaceId: 'phone-A', remainingInWorkspace: 0 })
})

test('WorkspaceLinkCodes: 6 位接管码单次消费且超时失效', () => {
  const codes = new WorkspaceLinkCodes()
  const now = 1_000_000
  const issued = codes.create('ws-1', 'phone-A', 60_000, now)
  expect(/^\d{6}$/.test(issued.code)).toBe(true)

  // 首次消费成功
  expect(codes.redeem(issued.code, now + 10_000)).toEqual({ workspaceId: 'ws-1', creatorDeviceId: 'phone-A' })
  // 二次消费失败（单次有效）
  expect(codes.redeem(issued.code, now + 10_001)).toBeNull()

  // 超时失效
  const expired = codes.create('ws-2', 'phone-B', 60_000, now)
  expect(codes.redeem(expired.code, now + 60_001)).toBeNull()
})
