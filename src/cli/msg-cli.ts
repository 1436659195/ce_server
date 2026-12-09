import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { MessagingAction } from '../shared/messaging'
import type { CredentialGrant } from './messaging/accounts'
import { messagingSkill, type MessagingPackage } from './msg-skill'

const EXECUTOR_ACTIONS: MessagingAction[] = ['inbox', 'rooms', 'read', 'search', 'send', 'ack', 'watch']
const HELP = `ce msg — 独立即时通信（需要本机 CE daemon）
  accounts | account create --name 名字 [--owner ownerId]
  account close --account 账号
  join <邀请码> --account 账号
  inbox --account 账号 [--unread]
  read <roomId> --account 账号 [--after 游标] [--limit 50]
  search --account 账号 --query 关键词 [--room roomId]
  send <roomId> --account 账号 --text 正文 [--file 绝对路径] [--op-key 幂等键]
  ack <roomId> --account 账号 --coverage 精确覆盖token
  revoke <roomId> --account 账号 --message 消息引用 [--op-key 幂等键]
  watch --account 账号 [--after 事件游标]
  rooms | members <roomId> | leave <roomId> --account 账号
  ready --account 账号 --token-file 受限凭据路径

仅 owner 管理员执行（不提供给模型）：
  credential grant --account 账号 [--executor 账号] --out 凭据路径
  credential revoke --credential-file 待撤销凭据路径
  install --account 账号 [--executor 账号] --dir 项目目录
  grant/install 可选 --action 动作（可重复）、--room 房间ID（可重复）、--expires-at 毫秒时间戳。
  install 默认授予 inbox/rooms/read/search/send/ack/watch；重装撤销旧包凭据并更新手册。
  --token-file 路径 使用指定凭据；缺失或无效不会回退。输出 JSON / NDJSON。
  --ce-dir 路径 指定本机 CE 数据目录（默认 ~/.ce）。`

interface MessagingCommand {
  operation: string
  body: Record<string, unknown>
  tokenFile?: string
  ceDirectory?: string
  outputFile?: string
  installDirectory?: string
  credentialFile?: string
}
export function parseMessagingArgs(args: string[]): MessagingCommand {
  const flags = new Map<string, string[]>(), positional: string[] = []
  const booleans = new Set(['json', 'unread', 'reclaim', 'help'])
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg.startsWith('--')) { positional.push(arg); continue }
    const [name, ...valueParts] = arg.slice(2).split('=')
    const value = valueParts.length ? valueParts.join('=') : booleans.has(name) ? 'true' : args[++i]
    if (value === undefined || value.startsWith('--')) throw new Error(`缺少 --${name} 的值`)
    flags.set(name, [...flags.get(name) ?? [], value])
  }
  const get = (name: string) => flags.get(name)?.at(-1)
  const requireFlag = (name: string): string => {
    const value = get(name)
    if (!value?.trim() || /[\r\n\0]/.test(value)) throw new Error(`缺少或无效 --${name}`)
    return value
  }
  const operation = get('help') ? 'help' : positional[0] === 'account' && positional[1] === 'create' ? 'accountCreate'
    : positional[0] === 'account' && positional[1] === 'close' ? 'accountClose'
    : positional[0] === 'credential' ? positional[1] === 'grant' ? 'credential' : positional[1] === 'revoke' ? 'revokeCredential' : 'help' : positional[0] ?? 'help'
  const common = { tokenFile: get('token-file'), ceDirectory: get('ce-dir') }
  if (operation === 'credential' || operation === 'install') {
    const accountId = requireFlag('account'), executorId = get('executor') ?? accountId
    if (!executorId.trim() || /[\r\n\0]/.test(executorId) || executorId.length > 300) throw new Error('无效 --executor')
    const actions = [...new Set(flags.get('action') ?? EXECUTOR_ACTIONS)]
    if (!actions.length || actions.some(action => !EXECUTOR_ACTIONS.includes(action as MessagingAction))) throw new Error('无效 --action；仅支持 inbox/rooms/read/search/send/ack/watch')
    const roomIds = flags.get('room') ? [...new Set(flags.get('room'))] : undefined
    if (roomIds?.some(roomId => !roomId.trim() || /[\r\n\0]/.test(roomId))) throw new Error('无效 --room')
    const expiresAt = get('expires-at') === undefined ? undefined : Number(get('expires-at'))
    if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new Error('--expires-at 必须是未来的毫秒时间戳')
    const body = { accountIds: [accountId], executorId, actions, ...(roomIds ? { roomIds } : {}), ...(expiresAt === undefined ? {} : { expiresAt }) }
    return { operation, body, ...common, ...(operation === 'install' ? { installDirectory: requireFlag('dir') } : { outputFile: requireFlag('out') }) }
  }
  if (operation === 'revokeCredential') return { operation, body: {}, ...common, credentialFile: requireFlag('credential-file') }
  const body: Record<string, unknown> = { accountId: get('account') }
  if (['read', 'send', 'ack', 'members', 'leave', 'revoke'].includes(operation)) body.roomId = positional[1]
  if (get('room')) body.roomId = get('room')
  for (const name of ['after', 'before', 'cursor', 'query', 'name']) if (get(name) !== undefined) body[name] = get(name)
  for (const name of ['limit', 'from', 'to']) if (get(name) !== undefined) body[name] = Number(get(name))
  if (operation === 'accountCreate') { body.ownerId = get('owner'); body.id = get('id') }
  if (operation === 'join') { body.code = positional[1]; body.reclaim = get('reclaim') === 'true' }
  if (operation === 'inbox') body.unread = get('unread') === 'true'
  if (operation === 'ack') { body.coverageToken = get('coverage'); if (get('reason')) body.reason = get('reason') }
  if (operation === 'revoke') { body.messageRef = get('message'); body.opKey = get('op-key') ?? `cli_${randomUUID()}` }
  if (operation === 'read' && get('attachments')) body.attachments = get('attachments')
  if (operation === 'send') { body.text = get('text') ?? positional.slice(2).join(' '); body.files = flags.get('file'); body.mentions = flags.get('mention'); body.replyTo = get('reply'); body.opKey = get('op-key') ?? `cli_${randomUUID()}` }
  return { operation, body, ...common }
}

interface CliOptions { write?: (text: string) => void }
type ApiResult = { ok: boolean; data?: unknown; error?: string }
function privateFile(path: string, value: string, replace = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = replace ? `${path}.${randomUUID()}.tmp` : path
  try {
    writeFileSync(temporary, value, { flag: 'wx', mode: 0o600 })
    chmodSync(temporary, 0o600)
    if (replace) renameSync(temporary, path)
  } catch (error) { if (replace) rmSync(temporary, { force: true }); throw error }
}
function assertPlainFile(path: string): void {
  if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) throw new Error(`拒绝覆盖非普通文件：${path}`)
}
export async function runMessageCli(args: string[], options: CliOptions = {}): Promise<void> {
  const command = parseMessagingArgs(args), write = options.write ?? console.log
  if (command.operation === 'help') { write(HELP); return }
  const ceDirectory = resolve(command.ceDirectory ?? join(homedir(), '.ce'))
  const daemon = JSON.parse(readFileSync(join(ceDirectory, 'daemon.json'), 'utf8')) as { port?: number; pid?: number }
  if (!daemon.port || !daemon.pid) throw new Error('本机 CE daemon 未运行')
  process.kill(daemon.pid, 0)
  const token = readFileSync(command.tokenFile ?? join(ceDirectory, 'messaging', 'api.token'), 'utf8').trim()
  const request = async (operation: string, body: Record<string, unknown>): Promise<ApiResult> => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/msg/v1/${operation}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const result = await response.json() as ApiResult
    if (!response.ok || !result.ok) throw new Error(result.error ?? `messaging_http_${response.status}`)
    return result
  }
  if (command.operation === 'credential' || command.operation === 'install') {
    const grant = command.body as unknown as CredentialGrant, accountId = grant.accountIds[0]
    const directory = command.installDirectory ? resolve(command.installDirectory) : undefined
    const packageDirectory = directory ? join(directory, '.ce', 'messaging', `executor-${encodeURIComponent(grant.executorId!)}`) : undefined
    const tokenFile = packageDirectory ? join(packageDirectory, 'executor.token') : resolve(command.outputFile!)
    assertPlainFile(tokenFile)
    if (existsSync(tokenFile)) {
      if (!directory) throw new Error(`凭据文件已存在：${tokenFile}`)
      const previous = readFileSync(tokenFile, 'utf8').trim()
      if (previous === token) throw new Error('安装目录不能覆盖管理员凭据')
      await request('revokeCredential', { token: previous })
    }
    const issued = await request('credential', command.body)
    const delegated = (issued.data as { token?: string } | undefined)?.token
    if (!delegated || delegated.length < 32 || delegated === token) throw new Error('invalid_delegated_credential')
    try {
      privateFile(tokenFile, `${delegated}\n`, !!directory && existsSync(tokenFile))
      if (!directory) { write(JSON.stringify({ ok: true, data: { tokenFile, grant } })); return }
      const configPath = join(packageDirectory!, 'client.json')
      const config: MessagingPackage = { version: 1, accountId, executorId: grant.executorId!, tokenFile, ceDirectory, grant }
      const skillPaths = [join(directory, '.claude', 'skills', 'ce-msg', 'SKILL.md'), join(directory, '.agents', 'skills', 'ce-msg', 'SKILL.md')]
      for (const path of [configPath, ...skillPaths]) assertPlainFile(path)
      privateFile(configPath, JSON.stringify(config, null, 2) + '\n', existsSync(configPath))
      const skill = messagingSkill(config)
      for (const path of skillPaths) privateFile(path, skill, existsSync(path))
      write(JSON.stringify({ ok: true, data: { tokenFile, configPath, skillPaths, grant } }))
    } catch (error) {
      await request('revokeCredential', { token: delegated }).catch(() => undefined)
      throw error
    }
    return
  }
  if (command.operation === 'revokeCredential') {
    const tokenFile = resolve(command.credentialFile!), delegated = readFileSync(tokenFile, 'utf8').trim()
    if (delegated === token) throw new Error('不能将管理员凭据当作执行器凭据撤销')
    await request('revokeCredential', { token: delegated })
    write(JSON.stringify({ ok: true, data: { revoked: true, tokenFile } })); return
  }
  if (command.operation === 'ready') {
    if (!command.body.accountId) throw new Error('ready 需要 --account')
    await request('rooms', command.body)
    write(JSON.stringify({ ok: true, data: { ready: true, accountId: command.body.accountId } })); return
  }
  if (command.operation === 'watch') {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/msg/v1/watch`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(command.body) })
    if (!response.ok || !response.body) { const result = await response.json() as ApiResult; throw new Error(result.error ?? `messaging_http_${response.status}`) }
    for await (const chunk of response.body) process.stdout.write(chunk)
    return
  }
  write(JSON.stringify(await request(command.operation, command.body)))
}
