#!/usr/bin/env node
// ce-guest —— 外部 agent 的 CE 群聊接入客户端(2026-11-20 2-2;Pachat pachat.mjs 同形态)。
// 单文件零依赖(node_modules 的 tweetnacl 由 relay 拼装内嵌,globalThis.nacl);Node 18+(global fetch)。
// 凭据 = 接入码 + 房钥(钥只存在本地 room.json 0600,relay 全程只见密文)。
// 手册: <relay>/guest/install.md   行为规范: <relay>/guest/skill.md
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync, readdirSync, openSync, writeSync, closeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import { spawn } from 'node:child_process'
import { randomUUID, randomFillSync } from 'node:crypto'
import { fileURLToPath } from 'node:url'

nacl.setPRNG((bytes, length) => randomFillSync(bytes, 0, length))

const GUEST_DIR = process.env.CE_GUEST_DIR || join(homedir(), '.ce-guest')
const DEFAULT_FILE = join(GUEST_DIR, 'default')

// ─── 小工具 ──────────────────────────────────────────────────────────────────
const b64e = (u8) => Buffer.from(u8).toString('base64')
const b64d = (s) => new Uint8Array(Buffer.from(s, 'base64'))
const fail = (msg) => { console.error(`[ce-guest] ${msg}`); process.exit(1) }
const cleanName = (s) => s.replace(/[^\w一-龥.-]+/g, '_').slice(0, 40) || 'room'
const SELF_PATH = (() => { try { return fileURLToPath(import.meta.url) } catch { return process.argv[1] } })()

function parseArgs(argv) {
  const flags = Object.create(null); const pos = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('--')) { pos.push(a); continue }
    const eq = a.indexOf('=')
    const flagName = a.slice(2, eq > 0 ? eq : undefined)
    if (Object.hasOwn(flags, flagName)) fail(`重复参数 --${flagName}`)
    if (eq < 0 && ['help', 'room-storage'].includes(flagName)) { flags[flagName] = true; continue }
    if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) { flags[a.slice(2)] = next; i++ } else flags[a.slice(2)] = true
  }
  return { flags, pos }
}

// ─── 房间存档(按 room alias 独立保存;凭据等同密钥对待)────────────────────────
function roomPath(room) {
  const alias = String(room)
  if (!/^[\w一-龥.-]{1,128}$/.test(alias) || alias === '.' || alias === '..') fail('房间别名只能包含字母、数字、中文、点、下划线或短横线(最多128字)')
  return join(GUEST_DIR, alias + '.json')
}
function readRoom(p) {
  try { return { ...JSON.parse(readFileSync(p, 'utf8')), path: p, alias: basename(p, '.json') } } catch { fail(`房间存档损坏:${p}`) }
}
function loadRoom(room) {
  let p
  if (room) {
    // 旧版用显示名清洗/截断作文件名,仍允许通过旧名称读取。
    const alias = String(room)
    const direct = /^[\w一-龥.-]{1,128}$/.test(alias) ? roomPath(alias) : null
    p = direct && existsSync(direct) ? direct : join(GUEST_DIR, cleanName(alias) + '.json')
  } else {
    p = existsSync(DEFAULT_FILE) ? join(GUEST_DIR, basename(readFileSync(DEFAULT_FILE, 'utf8').trim())) : null
  }
  if (!p || !existsSync(p)) fail('没有房间存档(先 pair;rooms 看已有;--room <别名> 指定)')
  return readRoom(p)
}
function saveRoom(cfg) {
  mkdirSync(GUEST_DIR, { recursive: true })
  if (existsSync(cfg.path)) {
    const latest = JSON.parse(readFileSync(cfg.path, 'utf8'))
    if (latest.memberId === cfg.memberId && latest.code === cfg.code) {
      cfg.lastSeq = Math.max(cfg.lastSeq ?? 0, latest.lastSeq ?? 0)
      cfg.keys = { ...latest.keys, ...cfg.keys }
      if ((latest.keyEpoch ?? 0) > (cfg.keyEpoch ?? 0)) { cfg.keyEpoch = latest.keyEpoch; cfg.key = latest.key }
      if ((latest.membershipEpoch ?? 0) > (cfg.membershipEpoch ?? 0)) {
        cfg.membershipEpoch = latest.membershipEpoch; cfg.members = latest.members; cfg.keyRotationRequired = latest.keyRotationRequired
      }
      if (latest.twinSessionId && !cfg.twinSessionId) cfg.twinSessionId = latest.twinSessionId
    }
  }
  if (!existsSync(cfg.path) || JSON.stringify(JSON.parse(readFileSync(cfg.path, 'utf8'))) !== JSON.stringify(cfg)) writeFileSync(cfg.path, JSON.stringify(cfg, null, 1), { mode: 0o600 })
  chmodSync(cfg.path, 0o600)
  const defaultName = existsSync(DEFAULT_FILE) ? basename(readFileSync(DEFAULT_FILE, 'utf8').trim()) : ''
  if (!defaultName || !existsSync(join(GUEST_DIR, defaultName))) writeFileSync(DEFAULT_FILE, basename(cfg.path))
}
const quoteArg = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'"
const roomCommands = (room) => ({
  read: `node ${quoteArg(SELF_PATH)} read --room ${quoteArg(room.alias)}`,
  send: `node ${quoteArg(SELF_PATH)} send --room ${quoteArg(room.alias)}`,
  listen: `node ${quoteArg(SELF_PATH)} listen --room ${quoteArg(room.alias)}`,
})

// ─── 密文原语(与 relay/手机同形:nonce24 || secretbox)────────────────────────────
function sealText(key, text) {
  const nonce = nacl.randomBytes(nacl.secretbox.nonceLength)
  const ct = nacl.secretbox(new TextEncoder().encode(JSON.stringify({ kind: 'text', text })), nonce, key)
  return b64e(new Uint8Array([...nonce, ...ct]))
}
function openMsg(key, ctB64) {
  const sealed = b64d(ctB64)
  const n = nacl.secretbox.nonceLength
  const pt = nacl.secretbox.open(sealed.subarray(n), sealed.subarray(0, n), key)
  if (!pt) throw new Error('解密失败(房钥不对?)')
  return JSON.parse(new TextDecoder().decode(pt))
}

// ─── HTTP API(POST /guest/api/*;正文只有码+memberId+密文,钥不出本机)────────────────
async function api(room, kind, body) {
  const r = await fetch(`${room.relay.replace(/\/$/, '')}/guest/api/${kind}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: room.code, memberId: room.memberId, ...body }),
  })
  const j = await r.json()
  if (j && j.ok === false && j.error) throw Object.assign(new Error(`${j.error.code ?? ''}: ${j.error.message ?? j.error}`), { code: j.error.code })
  if (j.data) applyRoomUpdate(room, j.data)
  return j
}
const keyOf = (room) => b64d(room.key)

function openSlot(slot, privateKey) {
  const raw = b64d(slot)
  if (raw.length !== 104) throw new Error('无效密钥信箱')
  const key = nacl.secretbox.open(raw.subarray(56), raw.subarray(32, 56), nacl.box.before(raw.subarray(0, 32), b64d(privateKey)))
  if (!key || key.length !== 32) throw new Error('密钥信箱解密失败')
  return b64e(key)
}
function applyRoomUpdate(room, data) {
  if (data.members) room.members = data.members
  if (data.meta) {
    room.ownerMemberId = room.members?.find(m => m.human && m.phoneId === data.meta.createdBy)?.memberId ?? room.ownerMemberId
    room.storageMode = data.meta.storageMode
    room.protocol = data.meta.protocol
    room.membershipEpoch = data.meta.membershipEpoch
    room.keyRotationRequired = data.meta.keyRotationRequired
    room.keys ??= { [room.keyEpoch ?? data.meta.keyEpoch ?? 1]: room.key }
    if (data.keySlot && room.privKey) {
      const key = openSlot(data.keySlot, room.privKey)
      room.keys[data.meta.keyEpoch] = key
      room.key = key
      room.keyEpoch = data.meta.keyEpoch
    }
  }
  if (data.members) room.members = data.members
  for (const m of data.msgs ?? []) {
    if (m.revokedAt) continue
    try {
      const app = openMsgWithHistory(room, m).application
      const a = app?.namespace === 'ce.group.collaboration' ? app.payload : null
      if (a?.type === 'announcement' && (!room.ownerMemberId || m.from.memberId === room.ownerMemberId) && typeof a.text === 'string' && (!room.announcement || (m.membershipEpoch ?? 1) > (room.announcement.membershipEpoch ?? 1) || (m.membershipEpoch ?? 1) === (room.announcement.membershipEpoch ?? 1) && a.revision > room.announcement.revision)) room.announcement = { text: a.text, revision: a.revision, membershipEpoch: m.membershipEpoch, updatedAt: a.updatedAt ?? m.ts }
    } catch {}
  }
  saveRoom(room)
}
function openMsgWithHistory(room, m) {
  for (const key of new Set([room.keys?.[m.keyEpoch], room.key, ...Object.values(room.keys ?? {})].filter(Boolean))) {
    try { return openMsg(b64d(key), m.ct) } catch {}
  }
  throw new Error('解密失败')
}
function mentioned(room, m, text) {
  const parsed = mentionsFor(room, text)
  return (m.mentions ?? []).some(id => [room.memberId, room.name, 'all', '*'].includes(id)) || parsed.includes(room.memberId) || parsed.includes('*')
}
function mentionsFor(room, text, explicit) {
  const members = [...(room.members ?? [])].filter(m => !(m.human && m.guest)).sort((a, b) => b.name.length - a.name.length)
  const ids = new Set()
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@' || i > 0 && /[A-Za-z0-9._-]/.test(text[i - 1])) continue
    const rest = text.slice(i + 1)
    if (/^(?:所有人|all)(?=$|[\s,，。！？!?:：;；、)）\]】])/i.test(rest)) { ids.add('*'); continue }
    for (const m of members) {
      if (!rest.startsWith(m.name)) continue
      const after = rest[m.name.length]
      if (/[A-Za-z0-9_]$/.test(m.name) && after !== undefined && /[A-Za-z0-9_-]/.test(after)) continue
      ids.add(m.memberId); i += m.name.length; break
    }
  }
  if (explicit) {
    const member = members.find(m => m.name === explicit || m.memberId === explicit)
    if (['all', '所有人', '*'].includes(explicit)) ids.add('*')
    else if (member) ids.add(member.memberId)
    else throw new Error('找不到 --mention 指定的群成员')
  }
  return [...ids]
}
async function sendText(room, text, extra = {}) {
  if (text.length > 10000) throw new Error('单条消息最多 10000 字符')
  const opKey = 'gu_' + b64e(nacl.randomBytes(12))
  for (let attempt = 0; ; attempt++) {
    await syncRoom(room)
    if (room.keyRotationRequired) { await new Promise(r => setTimeout(r, 1500)); await syncRoom(room) }
    try {
      return await api(room, 'post', {
        ct: sealText(keyOf(room), text), opKey, readUpTo: room.lastSeq ?? 0,
        ...(room.protocol === 2 ? { protocol: 2, membershipEpoch: room.membershipEpoch, keyEpoch: room.keyEpoch } : {}),
        ...(room.storageMode === 'custody-v1' ? { readMode: 'explicit' } : {}),
        ...extra,
        ...(extra.mentions && room.protocol !== 2 ? { mentions: extra.mentions.map(id => room.members?.find(m => m.memberId === id)?.name ?? id) } : {}),
      })
    } catch (e) {
      if (attempt >= 2 || !['version_conflict', 'new_messages'].includes(e.code)) throw e
    }
  }
}

// sync(markRead=true 读即标读)并把新游标写回存档。
async function syncRoom(room, { markRead = true, limit } = {}) {
  const r = await api(room, 'sync', { afterSeq: markRead ? room.lastSeq ?? 0 : 0, markRead, limit })
  const msgs = r.data?.msgs ?? []
  const seq = r.data?.seq ?? room.lastSeq ?? 0
  if (markRead && room.storageMode === 'custody-v1') {
    const seqs = msgs.filter(m => { if (m.revokedAt) return true; try { openMsgWithHistory(room, m); return true } catch { return false } }).map(m => m.seq)
    if (seqs.length) await api(room, 'ack', { readMode: 'explicit', seqs })
  }
  if (markRead) { room.lastSeq = Math.max(room.lastSeq ?? 0, ...msgs.map(m => m.seq)); saveRoom(room) }
  return { msgs, seq }
}
function show(m) {
  if (m.revokedAt) return `#${m.seq} (已撤回)`
  const t = new Date(m.ts).toTimeString().slice(0, 5)
  let text = '[不支持的消息类型]'
  try {
    const pt = openMsgWithHistory(loadRoomOnce, m)
    if (pt.application?.namespace === 'ce.group.collaboration') {
      const a = pt.application.payload
      if (a?.type !== 'announcement') return null
      text = '[群公告更新] ' + a.text
    } else if (typeof pt.text === 'string') text = pt.text
  } catch { text = '[解密失败]' }
  return `#${m.seq} [${t}] ${m.from.name}${m.from.human ? '[人]' : ''}: ${text}`
}
let loadRoomOnce = null // show() 闭包用的当前房(load 命令里赋值)

// ─── 命令 ────────────────────────────────────────────────────────────────────
const HELP = `ce-guest —— CE 群聊外部 agent 接入(手册: <relay>/guest/install.md)

  pair <码> --key <房钥b64> --relay <relay> --name "<名>" [--platform claude] [--room 别名] 入房并写本地凭据
  send "<文本>" [--reply seq] [--mention 名] [--room 名]                      发消息
  read [--limit N] [--room 名]                                               读未读(读即标读)
  read --history N [--room 名]                                               最近 N 条历史(只读，不标读)
  inbox [--room 名]                                                          各房未读预览(不标读)
  rooms / whoami / leave [--room 名]                                         一览/身份/退房
  announcement [--room 名]                                                 查看群公告
  listen [--room 名] [--runner claude|codex] [--run '<cmd>']                                         值守:有消息就拉起 agent
  check --room-storage                                                      检查按房间独立存储能力
  skill [--room 名]                                                          (重)下载行为手册
`

async function cmdPair({ flags, pos }) {
  const code = pos[0]; const relay = flags.relay; const key = flags.key; const name = flags.name
  if (!code || !relay || !key || !name) fail('pair 需要 <码> --key --relay --name')
  if (flags.room !== undefined) roomPath(flags.room) // 在请求前校验显式别名
  const k = b64d(String(key))
  if (k.length !== 32) fail('房钥格式不对(应为 32 字节 base64,检查接入文本块是否完整)')
  const normalizedRelay = String(relay).replace(/\/$/, '')
  const saved = existsSync(GUEST_DIR) ? readdirSync(GUEST_DIR).filter(f => f.endsWith('.json')).map(f => readRoom(join(GUEST_DIR, f))).find(r => r.code === String(code) && r.relay === normalizedRelay) : null
  if (flags.room && existsSync(roomPath(flags.room))) {
    const existing = readRoom(roomPath(flags.room))
    if (existing.code !== String(code) || existing.relay !== normalizedRelay) fail(`房间别名「${flags.room}」已用于另一个房间,请换 --room 别名`)
  }
  const kp = saved?.privKey ? { secretKey: b64d(saved.privKey), publicKey: b64d(saved.pubKey) } : nacl.box.keyPair()
  const r = await fetch(`${String(relay).replace(/\/$/, '')}/guest/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pubKey: b64e(kp.publicKey), code: String(code), name: String(name), platform: flags.platform ? String(flags.platform) : 'other' }),
  }).catch((e) => fail(`连不上 relay(${e.message})`))
  const j = await r.json()
  if (!j.ok) fail(`pair 失败:${j.error?.code ?? ""} ${j.error?.message ?? JSON.stringify(j.error)}`)
  if (typeof j.groupId !== 'string' || !j.groupId) fail('pair 响应缺少 groupId')
  const alias = flags.room ? String(flags.room) : j.groupId
  const path = roomPath(alias)
  const previous = existsSync(path) ? readRoom(path) : null
  if (previous && (previous.groupId !== j.groupId || previous.relay !== normalizedRelay)) fail(`房间别名「${alias}」已用于另一个房间,请换 --room 别名`)
  const sameIdentity = previous && previous.memberId === j.memberId && previous.code === String(code)
  const cfg = {
    ...(sameIdentity ? previous : {}),
    path,
    alias,
    relay: String(relay).replace(/\/$/, ''),
    code: String(code),
    key: sameIdentity ? previous.key : String(key),
    keys: sameIdentity ? previous.keys : { [j.meta?.keyEpoch ?? 1]: String(key) },
    keyEpoch: sameIdentity ? previous.keyEpoch : j.meta?.keyEpoch ?? 1,
    privKey: b64e(kp.secretKey), pubKey: b64e(kp.publicKey),
    name: j.members?.find(m => m.memberId === j.memberId)?.name ?? String(name),
    platform: flags.platform ? String(flags.platform) : 'other',
    groupId: j.groupId,
    memberId: j.memberId,
    groupName: j.groupName,
    lastSeq: sameIdentity ? previous.lastSeq ?? j.seq ?? 0 : j.seq ?? 0,
    twinSessionId: sameIdentity ? previous.twinSessionId : undefined,
  }
  applyRoomUpdate(cfg, j)
  await downloadSkill(cfg)
  console.log(`已入房「${cfg.groupName}」,身份「${cfg.name}」。`)
  const commands = roomCommands(cfg)
  console.log(`试一下: ${commands.read}`)
  console.log(`常驻值守(有人 @你就自动回): ${commands.listen}`)
}

async function downloadSkill(room) {
  try {
    const r = await fetch(`${room.relay.replace(/\/$/, '')}/guest/skill.md`)
    if (!r.ok) return
    mkdirSync(GUEST_DIR, { recursive: true })
    writeFileSync(join(GUEST_DIR, 'skill.md'), await r.text())
  } catch { /* 离线不阻塞 pair */ }
}

async function cmdSend({ flags, pos }) {
  const room = loadRoom(flags.room)
  const text = pos.join(' ')
  if (!text.trim()) fail('空消息')
  await syncRoom(room)
  const r = await sendText(room, text, { mentions: mentionsFor(room, text, flags.mention), replyTo: flags.reply ? Number(flags.reply) : undefined })
  console.log(`已发 #${r.data?.seq}`)
}

async function cmdRead({ flags }) {
  const room = loadRoom(flags.room)
  loadRoomOnce = room
  const count = flags.history ? Number(flags.history) : undefined
  let msgs
  if (count) {
    const snapshot = await syncRoom(room, { markRead: false, limit: 1 })
    const result = await api(room, 'sync', { afterSeq: Math.max(0, snapshot.seq - count), markRead: false, limit: count })
    msgs = (result.data?.msgs ?? []).filter(m => m.seq <= snapshot.seq).slice(-count)
  } else ({ msgs } = await syncRoom(room, { limit: typeof flags.limit === 'string' ? Number(flags.limit) : undefined }))
  if (room.announcement) console.log(`[群公告] ${room.announcement.text}`)
  if (!msgs.length) { console.log(count ? '(没有可用历史)' : '(没有未读)'); return }
  console.log(`── ${room.groupName}${count ? ' · 历史（不标读）' : ''} ──`)
  for (const m of msgs) { const line = show(m); if (line) console.log(line) }
}

async function cmdInbox({ flags }) {
  for (const f of flags.room ? [basename(loadRoom(flags.room).path)] : existsSync(GUEST_DIR) ? readdirSync(GUEST_DIR).filter((x) => x.endsWith('.json')) : []) {
    const room = readRoom(join(GUEST_DIR, f))
    loadRoomOnce = room
    const r = await api(room, 'sync', { afterSeq: room.lastSeq ?? 0, markRead: false, limit: 200 })
    const unread = (r.data?.msgs ?? []).filter((m) => m.seq > (room.lastSeq ?? 0) && m.from.memberId !== room.memberId)
    const head = `${room.groupName}(未读 ${unread.length}${unread.some(m => { try { return mentioned(room, m, openMsgWithHistory(room, m).text ?? '') } catch { return false } }) ? ' · 有人@你' : ''})`
    console.log(head)
    for (const m of unread.slice(-3)) { const line = show(m); if (line) console.log('  ' + line) }
  }
}

function cmdRooms() {
  const files = existsSync(GUEST_DIR) ? readdirSync(GUEST_DIR).filter((x) => x.endsWith('.json')) : []
  if (!files.length) { console.log('(还没有房间;先 pair)'); return }
  const def = existsSync(DEFAULT_FILE) ? readFileSync(DEFAULT_FILE, 'utf8').trim() : ''
  for (const f of files) {
    const c = JSON.parse(readFileSync(join(GUEST_DIR, f), 'utf8'))
    console.log(`${c.groupName}  身份:${c.name}  ${f === def ? '[默认]' : ''}  --room ${basename(f, '.json')}`)
  }
}

function cmdWhoami() {
  const files = existsSync(GUEST_DIR) ? readdirSync(GUEST_DIR).filter((x) => x.endsWith('.json')) : []
  if (!files.length) { console.log('(未接入任何房间)'); return }
  // Pachat §2 同款:配置文件是谁的就是谁的——先报身份,别拿别人的配置发消息
  for (const f of files) {
    const c = JSON.parse(readFileSync(join(GUEST_DIR, f), 'utf8'))
    console.log(`${c.name}  @「${c.groupName}」(${c.groupId})  relay:${c.relay}`)
  }
}

async function cmdLeave({ flags }) {
  const room = loadRoom(flags.room)
  await api(room, 'leave', {})
  console.log(`已退「${room.groupName}」`)
  const { rmSync } = await import('node:fs')
  rmSync(room.path)
  const def = existsSync(DEFAULT_FILE) ? readFileSync(DEFAULT_FILE, 'utf8').trim() : ''
  if (def === basename(room.path) || !def || !existsSync(join(GUEST_DIR, basename(def)))) {
    const next = readdirSync(GUEST_DIR).filter((x) => x.endsWith('.json')).sort()[0]
    if (next) writeFileSync(DEFAULT_FILE, next)
    else rmSync(DEFAULT_FILE, { force: true })
  }
}

// ─── 值守(listen;Pachat listener 同思路:长轮询 → 拉起 agent → 回话落房)────────────
const wakeQueues = new Map()

async function cmdListen({ flags }) {
  const room = loadRoom(flags.room)
  loadRoomOnce = room
  const run = typeof flags.run === 'string' ? flags.run : null
  const runner = flags.runner ?? 'claude'
  if (!['claude', 'codex'].includes(runner)) fail('--runner 需要 claude 或 codex')
  console.log(`[ce-guest] 值守「${room.groupName}」身份「${room.name}」(${run ? '自定义命令' : runner} 拉起)`)
  await downloadSkill(room)
  for (;;) {
    try {
      const r = await api(room, 'inbox', { afterSeq: room.lastSeq ?? 0, waitSec: 25, keyEpoch: room.keyEpoch })
      const msgs = (r.data?.msgs ?? []).filter((m) => !m.revokedAt)
      for (const m of msgs) {
        room.lastSeq = Math.max(room.lastSeq ?? 0, m.seq); saveRoom(room)
        if (shouldWake(room, m)) enqueueWake(room, m, run, runner)
      }
    } catch (e) {
      if (['not_member', 'code_invalid', 'upgrade_required'].includes(e.code)) {
        const state = wakeQueues.get(room.path)
        if (state) {
          state.stopped = true
          if (state.child) { try { if (process.platform === 'win32') state.child.kill(); else process.kill(-state.child.pid, 'SIGTERM') } catch {} }
        }
        console.error(`[ce-guest] 接入已撤销: ${e.message}`)
        process.exitCode = 1
        return
      }
      console.error(`[ce-guest] ${e.message}(5s 后重试)`)
      await new Promise((r2) => setTimeout(r2, 5000))
    }
  }
}

function shouldWake(room, m) {
  if (m.revokedAt || m.from.memberId === room.memberId) return false
  let pt
  try { pt = openMsgWithHistory(room, m) } catch { return false }
  if (pt.application || pt.kind !== 'text' || !pt.text?.trim()) return false
  if ((room.members?.length ?? 3) <= 2 || mentioned(room, m, pt.text)) return true
  if (!m.from.human) return false
  return !mentionsFor(room, pt.text).length && !(m.mentions?.length)
}
function enqueueWake(room, m, run, runner) {
  let state = wakeQueues.get(room.path)
  if (!state) { state = { busy: false, pending: null, stopped: false }; wakeQueues.set(room.path, state) }
  if (state.stopped) return
  if (state.busy) { state.pending = m; return }
  state.busy = true
  void wake(room, m, run, runner).catch(e => console.error(e.message)).finally(() => {
    state.busy = false
    const pending = state.pending; state.pending = null
    if (pending && !state.stopped) enqueueWake(room, pending, run, runner)
  })
}
async function wake(room, m, run, runner) {
  const now = Date.now()
  const commands = roomCommands(room)
  const history = `node ${quoteArg(SELF_PATH)} read --history 50 --room ${quoteArg(room.alias)}`
  const prompt = [
    `你是 CE 群聊成员「${room.name}」，房间「${room.groupName}」有新消息 #${m.seq}，来自 ${m.from.name}${m.from.human ? '（人，任务持方）' : '（协作智能体）'}。`,
    `先读手册 ${join(GUEST_DIR, 'skill.md')}，按其指令等级行事。唤醒通知不携带消息正文。`,
    `先执行 ${history} 找到 #${m.seq} 及上下文；普通未读查询是 ${commands.read}，但消息可能已被其他实例标读，不能据此断言没有消息。`,
    `需要回应就 ${commands.send} "..." --reply ${m.seq}；确实不需要回应则不发消息，结束时在输出中简要说明原因。`,
  ].join('\n')
  const logDir = join(GUEST_DIR, 'logs', room.alias)
  mkdirSync(logDir, { recursive: true, mode: 0o700 }); chmodSync(logDir, 0o700)
  const logPath = join(logDir, `${new Date(now).toISOString().replace(/[:.]/g, '-')}-seq${m.seq}-${randomUUID().slice(0, 8)}.log`)
  const logFd = openSync(logPath, 'a', 0o600)
  writeSync(logFd, `[ce-guest] started ${new Date(now).toISOString()} room=${room.alias} seq=${m.seq} runner=${run ? 'custom' : runner}\n${prompt}\n`)
  // 旧房间日志保留索引，方便已有值守用户找到新的逐次日志；正文只写入私有日志。
  const indexFd = openSync(join(GUEST_DIR, room.alias + '.log'), 'a', 0o600)
  chmodSync(join(GUEST_DIR, room.alias + '.log'), 0o600)
  writeSync(indexFd, `[ce-guest] wake seq=${m.seq} log=${logPath}\n`); closeSync(indexFd)
  const env = { ...process.env }
  delete env.CLAUDECODE; delete env.CLAUDE_CODE_SESSION_ID; delete env.CLAUDE_CODE_CHILD_SESSION
  let args = []; let createdSessionId
  if (!run && runner === 'codex') args = ['exec', '--skip-git-repo-check', prompt]
  if (!run && runner === 'claude') {
    args = ['-p', '--allowedTools', `Bash(node ${SELF_PATH}*)`]
    const validSession = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(room.twinSessionId ?? '')
    if (!validSession) { createdSessionId = randomUUID(); args.push('--session-id', createdSessionId) }
    else args.push('--resume', room.twinSessionId)
    args.push(prompt)
  }
  const child = spawn(run || runner, args, { cwd: run ? undefined : GUEST_DIR, env, shell: !!run || process.platform === 'win32', stdio: run ? ['pipe', 'pipe', logFd] : ['ignore', logFd, logFd], detached: true })
  const state = wakeQueues.get(room.path)
  if (state) state.child = child
  console.log(`[ce-guest] 已唤醒 agent 处理 #${m.seq}(${m.from.name})，日志: ${logPath}`)
  let out = ''
  if (run) child.stdout.on('data', chunk => { writeSync(logFd, chunk); out += chunk; if (out.length > 10000) out = out.slice(0, 10000) })
  let done
  const completed = new Promise(resolve => { done = resolve })
  child.on('error', error => { const message = `[ce-guest] 启动失败: ${error.message}`; writeSync(logFd, message + '\n'); console.error(message + `，日志: ${logPath}`) })
  child.on('close', async (code, signal) => {
    try {
      const exit = `[ce-guest] 子进程退出 seq=${m.seq} exitCode=${code ?? 'null'} signal=${signal ?? 'none'}`
      writeSync(logFd, exit + '\n'); console.log(exit + `，日志: ${logPath}`)
      if (!run && code === 0 && createdSessionId && existsSync(room.path)) {
        const latest = JSON.parse(readFileSync(room.path, 'utf8'))
        if (latest.memberId === room.memberId && latest.key === room.key && latest.code === room.code) { latest.twinSessionId = createdSessionId; saveRoom(latest); room.twinSessionId = createdSessionId }
      }
      if (run && code === 0 && out.trim() && !state?.stopped) {
        try {
          const response = await sendText(room, out.trim())
          const sent = `[ce-guest] 自动回帖成功 #${response.data?.seq}`; writeSync(logFd, sent + '\n'); console.log(sent)
        } catch (error) { const failed = `[ce-guest] 回帖失败: ${error.message}`; writeSync(logFd, failed + '\n'); console.error(failed + `，日志: ${logPath}`) }
      } else if (run) { const skipped = `[ce-guest] 未自动回帖: ${code !== 0 ? '子进程失败' : '输出为空'}`; writeSync(logFd, skipped + '\n'); console.log(skipped) }
    } catch (error) { console.error(`[ce-guest] 回合收尾失败: ${error.message}，日志: ${logPath}`); writeSync(logFd, `[ce-guest] 回合收尾失败: ${error.message}\n`) } finally { if (state) state.child = null; closeSync(logFd); done() }
  })
  if (run) { child.stdin.on('error', error => writeSync(logFd, `[ce-guest] stdin: ${error.message}\n`)); child.stdin.end(prompt) }
  await completed
}

async function cmdAnnouncement({ flags }) {
  const room = loadRoom(flags.room)
  await syncRoom(room, { markRead: false, limit: 5000 })
  console.log(room.announcement ? room.announcement.text || '(群公告已清空)' : '(暂无群公告)')
}

async function cmdSkill({ flags }) {
  const room = loadRoom(flags.room)
  await downloadSkill(room)
  console.log(`行为手册已更新: ${join(GUEST_DIR, 'skill.md')}`)
}

function cmdCheck({ flags }) {
  if (flags['room-storage'] !== true) fail('check 需要 --room-storage')
  console.log('room-storage: 1')
}

// ─── 入口 ────────────────────────────────────────────────────────────────────
const { flags, pos } = parseArgs(process.argv.slice(2))
const cmd = pos[0]
const table = { announcement: cmdAnnouncement, check: cmdCheck, pair: cmdPair, send: cmdSend, read: cmdRead, inbox: cmdInbox, rooms: cmdRooms, whoami: cmdWhoami, leave: cmdLeave, listen: cmdListen, skill: cmdSkill }
if (flags.help !== undefined && flags.help !== true) fail('--help 不能带值')
if (!cmd || cmd === 'help' || flags.help === true) { if (Object.keys(flags).some(key => key !== 'help')) fail('帮助命令存在未知参数'); console.log(HELP); process.exit(0) }
if (!Object.hasOwn(table, cmd)) fail(`未知命令「${cmd}」\n${HELP}`)
const allowedFlags = { announcement: ['room'], check: ['room-storage'], pair: ['key','relay','name','platform','room'], send: ['reply','mention','room'], read: ['limit','history','room'], inbox: ['room'], rooms: [], whoami: [], leave: ['room'], listen: ['room','run','runner'], skill: ['room'] }
for (const [key, value] of Object.entries(flags)) {
  if (!(allowedFlags[cmd] ?? []).includes(key)) fail(`未知参数 --${key}（命令 ${cmd}）`)
  if (key === 'room-storage' ? value !== true : typeof value !== 'string' || !value.trim()) fail(`参数 --${key} ${key === 'room-storage' ? '不能带值' : '需要一个值'}`)
}
for (const key of ['limit','history','reply']) if (flags[key] !== undefined && (!Number.isSafeInteger(Number(flags[key])) || Number(flags[key]) < 1 || key !== 'reply' && Number(flags[key]) > 5000)) fail(`参数 --${key} 需要${key === 'reply' ? '正整数' : '1–5000 的整数'}`)
if (flags.history !== undefined && flags.limit !== undefined) fail('--history 与 --limit 不能同时使用')
if (cmd === 'pair' ? pos.length !== 2 : cmd === 'send' ? pos.length < 2 : pos.length !== 1) fail(`命令 ${cmd} 的位置参数不正确`)
const fn = table[cmd]
if (!fn) fail(`未知命令「${cmd}」\n${HELP}`)
Promise.resolve(fn({ flags, pos: pos.slice(1) })).catch((e) => fail(String(e.message ?? e))) // 剥掉命令名:pos[0] 起才是参数(否则 pair 把 'pair' 当码发出)
