import { isAbsolute } from 'node:path'
import { RemotePeer, sameCollaborationScope, type RemoteGrantStatus, type RemoteTicket } from '../remote-peer'
import type { GrantFileResult } from '../remote-provider'

/** These values come from the active task and approved host ledger, never tool arguments. */
export interface RemoteFileAuthority {
  taskId: string
  taskRevision: number
  helperBotId: string
  requestId: string
  isCurrent(): boolean
  now?(): number
}
export interface RemoteFileRequest {
  operation: 'list' | 'read' | 'write' | 'delete'
  path: string
  content?: string
  offset?: number
  length?: number
}
export interface RemoteFilePeer {
  readonly confirmedCollaboration: RemoteGrantStatus | undefined
  rpc<T>(request: Record<string, unknown>): Promise<T>
  close(): void
}
export class RemoteFileError extends Error {
  constructor(message: string, readonly uncertain = false) { super(message) }
}

function authorize(ticket: RemoteTicket, authority: RemoteFileAuthority, request: RemoteFileRequest): void {
  const scope = ticket.collaboration
  if (!authority.isCurrent() || !scope || scope.expiresAt <= (authority.now?.() ?? Date.now()) || scope.taskId !== authority.taskId || scope.revision !== authority.taskRevision || scope.helperBotId !== authority.helperBotId || scope.requestId !== authority.requestId) throw new RemoteFileError('协作任务、身份、版本或许可已变化')
  const needed = request.operation === 'list' || request.operation === 'read' ? 'read' : 'write'
  if (!scope.operations.includes(needed)) throw new RemoteFileError('此协作许可不允许该文件操作')
}
function validateRequest(request: RemoteFileRequest): RemoteFileRequest {
  if (!request || !['list', 'read', 'write', 'delete'].includes(request.operation)) throw new RemoteFileError('只支持受控文件操作，不支持终端或命令执行')
  if (typeof request.path !== 'string' || request.path.length > 1000 || isAbsolute(request.path) || /[\\\r\n\0]/u.test(request.path) || !(request.operation === 'list' && !request.path) && request.path.split('/').some(part => !part || part === '.' || part === '..')) throw new RemoteFileError('只能使用授权目录内的相对路径')
  if (request.operation === 'write' && (typeof request.content !== 'string' || Buffer.byteLength(request.content, 'utf8') > 200_000)) throw new RemoteFileError('写入内容超出上限或无效')
  if (request.offset !== undefined && (!Number.isSafeInteger(request.offset) || request.offset < 0) || request.length !== undefined && (!Number.isSafeInteger(request.length) || request.length < 2 || request.length > 12000)) throw new RemoteFileError('文件读取位置或长度无效')
  return { operation: request.operation, path: request.path, ...(request.operation === 'write' ? { content: request.content } : {}), ...(request.operation === 'read' ? { ...(request.offset !== undefined ? { offset: request.offset } : {}), length: request.length ?? 4000 } : {}) }
}
function validateResult(value: unknown, request: RemoteFileRequest): GrantFileResult {
  const result = value as GrantFileResult | undefined
  if (!result || result.operation !== request.operation || JSON.stringify(result).length > 100_000) throw new RemoteFileError('提供端文件结果无效或超出上限')
  if (result.operation === 'read') {
    if (typeof result.content !== 'string' || result.content.length > (request.length ?? 4000) || result.offset !== (request.offset ?? 0) || result.nextOffset !== result.offset + result.content.length || !Number.isSafeInteger(result.totalChars) || result.totalChars < result.nextOffset || typeof result.hasMore !== 'boolean' || result.hasMore !== (result.nextOffset < result.totalChars)) throw new RemoteFileError('提供端文件分页结果不完整或无效')
  } else if (result.operation === 'list') {
    if (!Array.isArray(result.entries) || result.entries.length > 200 || typeof result.hasMore !== 'boolean' || result.entries.some(entry => !entry || typeof entry.name !== 'string' || entry.name.length > 1000 || !['file', 'directory', 'symlink', 'other'].includes(entry.kind))) throw new RemoteFileError('提供端目录结果无效或超出上限')
  } else if (result.operation === 'write') {
    if (!Number.isSafeInteger(result.bytes) || result.bytes !== Buffer.byteLength(request.content!, 'utf8')) throw new RemoteFileError('提供端未确认完整写入', true)
  } else if (result.deleted !== true) throw new RemoteFileError('提供端未确认删除', true)
  return result
}

/** One authenticated provider RPC. Never retries writes/deletes or falls back to a terminal. */
export async function runRemoteFile(ticket: RemoteTicket, authority: RemoteFileAuthority, input: RemoteFileRequest, connect: (ticket: RemoteTicket) => Promise<RemoteFilePeer> = RemotePeer.connect): Promise<GrantFileResult> {
  const request = validateRequest(input)
  authorize(ticket, authority, request)
  const peer = await connect(ticket)
  try {
    authorize(ticket, authority, request)
    const status = peer.confirmedCollaboration
    if (!status || status.grantId !== ticket.grantId || status.peerId !== ticket.peerId || status.directory !== ticket.directory || status.directoryAbs !== ticket.directoryAbs || !sameCollaborationScope(status.collaboration, ticket.collaboration!)) throw new RemoteFileError('提供端当前范围与批准票据不符')
    let response: { ok: boolean; data?: unknown; error?: string }
    try {
      response = await peer.rpc({ op: 'remoteGrantFile', taskId: authority.taskId, helperBotId: authority.helperBotId, revision: authority.taskRevision, ...request })
    } catch (error) {
      throw new RemoteFileError(`提供端未确认操作结果；请核对，不能自动重试：${error instanceof Error ? error.message : String(error)}`, request.operation === 'write' || request.operation === 'delete')
    }
    if (!response?.ok) throw new RemoteFileError((response?.error ?? '提供端未确认文件操作').slice(0, 1000), request.operation === 'write' || request.operation === 'delete')
    if (!authority.isCurrent()) throw new RemoteFileError('任务或许可已变化，刚才操作结果需核对，不能继续使用', request.operation === 'write' || request.operation === 'delete')
    try {
      authorize(ticket, authority, request)
      return validateResult(response.data, request)
    } catch (error) {
      throw new RemoteFileError(error instanceof Error ? error.message : String(error), request.operation === 'write' || request.operation === 'delete')
    }
  } finally { peer.close() }
}
