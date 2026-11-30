import { constants, closeSync, fstatSync, ftruncateSync, openSync, readSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { grantUsable, type RemoteGrant, type RemoteGrants } from './remote-grants'

const MAX_FILE_BYTES = 200_000
const MAX_ENTRIES = 200

/** Fields are bound by the provider RPC handler; `now` must never come from the remote payload. */
export interface GrantFileContext {
  grantId: string
  peerId: string
  taskId: string
  helperBotId: string
  revision: number
  now?: number
}
export interface GrantFileRequest {
  operation: 'list' | 'read' | 'write' | 'delete' | 'execute'
  path: string
  content?: string
  offset?: number
  length?: number
  command?: string
}
export type GrantFileResult =
  | { operation: 'list'; entries: Array<{ name: string; kind: 'file' | 'directory' | 'symlink' | 'other' }>; hasMore: boolean }
  | { operation: 'read'; content: string; offset: number; nextOffset: number; hasMore: boolean; totalChars: number }
  | { operation: 'write'; bytes: number }
  | { operation: 'delete'; deleted: true }

function authorize(grants: RemoteGrants, context: GrantFileContext, request: GrantFileRequest): RemoteGrant {
  const grant = grants.get(context.grantId)
  const now = context.now ?? Date.now()
  if (!grantUsable(grant, now) || !grant.collaboration || grant.peerId !== context.peerId) throw new Error('协作授权不存在或已失效')
  const scope = grant.collaboration
  if (scope.taskId !== context.taskId || scope.helperBotId !== context.helperBotId || scope.revision !== context.revision) throw new Error('协作任务、身份或授权版本不匹配')
  if (request.operation === 'execute') throw new Error('当前不支持受限命令执行，不能将目录授权降级为任意终端')
  const needed = request.operation === 'read' || request.operation === 'list' ? 'read' : 'write'
  if (!scope.operations.includes(needed)) throw new Error(`协作授权不允许${needed === 'read' ? '读取' : '修改'}目录`)
  return grant
}

function pathParts(path: string, allowRoot: boolean): string[] {
  if (typeof path !== 'string' || path.length > 1000 || isAbsolute(path) || /[\\\r\n\0]/u.test(path)) throw new Error('只能使用授权目录内的相对路径')
  if (!path && allowRoot) return []
  const parts = path.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) throw new Error('目录路径不能包含空段、. 或 ..')
  return parts
}

/** Open every directory through a stable descriptor and reject every symlink hop. */
function parentDirectory(grant: RemoteGrant, parts: string[], handles: number[]): number {
  if (process.platform !== 'linux') throw new Error('当前系统不支持受控目录访问；请使用支持的提供端')
  let parent = openSync('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  handles.push(parent)
  for (const part of [...grant.directoryAbs.split('/').filter(Boolean), ...parts]) {
    parent = openSync(`/proc/self/fd/${parent}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    handles.push(parent)
  }
  return parent
}

function ordinaryFile(fd: number): void {
  const stat = fstatSync(fd)
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('只允许普通单链接文件，不能访问特殊文件或硬链接')
  if (stat.size > MAX_FILE_BYTES) throw new Error('文件大小超出协作读取上限')
}
function boundedNumber(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new Error('文件读取位置或长度无效')
  return value
}
function safeEnd(text: string, end: number): number {
  return end > 0 && end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!) ? end - 1 : end
}

/** Provider-side bounded file operations. It accepts no caller-supplied capability object. */
export function executeGrantFileOperation(grants: RemoteGrants, context: GrantFileContext, request: GrantFileRequest): GrantFileResult {
  if (!request || !['list', 'read', 'write', 'delete', 'execute'].includes(request.operation)) throw new Error('协作文件操作无效')
  const grant = authorize(grants, context, request)
  const parts = pathParts(request.path, request.operation === 'list')
  if (request.operation === 'write' && (typeof request.content !== 'string' || Buffer.byteLength(request.content, 'utf8') > MAX_FILE_BYTES)) throw new Error('写入内容或文件大小无效')
  const handles: number[] = []
  try {
    if (request.operation === 'list') {
      const directory = parentDirectory(grant, parts, handles)
      const all = readdirSync(`/proc/self/fd/${directory}`, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      return { operation: 'list', entries: all.slice(0, MAX_ENTRIES).map(entry => ({ name: entry.name, kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other' })), hasMore: all.length > MAX_ENTRIES }
    }
    const parent = parentDirectory(grant, parts.slice(0, -1), handles)
    const path = `/proc/self/fd/${parent}/${parts.at(-1)!}`
    const flags = request.operation === 'write' ? constants.O_WRONLY | constants.O_CREAT : constants.O_RDONLY
    const file = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    handles.push(file)
    ordinaryFile(file)
    if (request.operation === 'write') {
      ftruncateSync(file, 0)
      writeFileSync(file, request.content!, 'utf8')
      return { operation: 'write', bytes: Buffer.byteLength(request.content!, 'utf8') }
    }
    if (request.operation === 'delete') {
      unlinkSync(path)
      return { operation: 'delete', deleted: true }
    }
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1)
    const bytes = readSync(file, buffer, 0, buffer.length, 0)
    if (bytes > MAX_FILE_BYTES) throw new Error('文件大小超出协作读取上限')
    const text = buffer.subarray(0, bytes).toString('utf8')
    const offset = boundedNumber(request.offset, 0, text.length)
    const length = boundedNumber(request.length, 4000, 12000)
    if (length < 2 || offset > 0 && /[\uDC00-\uDFFF]/u.test(text[offset] ?? '')) throw new Error('文件读取位置或长度无效')
    const end = safeEnd(text, Math.min(text.length, offset + length))
    return { operation: 'read', content: text.slice(offset, end), offset, nextOffset: end, hasMore: end < text.length, totalChars: text.length }
  } finally {
    for (const handle of handles.reverse()) closeSync(handle)
  }
}
