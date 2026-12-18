/**
 * 桥:把前端的 RPC 请求分派到本地文件与原生 PTY 后端。
 * - handleRpc:纯分派逻辑(可单测,注入 fake HostBackend)。
 * - 终端流与历史回放在 main.ts 通过 PtyHostClient 接管。
 */

/** 本地文件与终端操作抽象(ce 用 LocalFileBackend + PtyHostClient 组合实现;测试可注入 fake)。 */
export interface HostBackend {
  createTerminal(cwd: string): Promise<{ name: string }>
  listDir(path: string): Promise<unknown>
  readFile(path: string): Promise<unknown>
  createDir(path: string): Promise<void>
  deleteFile(path: string): Promise<void>
  renameFile(oldPath: string, newPath: string): Promise<void>
  saveFile(path: string, content: string, format: 'text' | 'base64'): Promise<void>
  readFileRange(
    path: string,
    offset: number,
    length: number
  ): Promise<{
    data: string // 段字节 base64
    totalSize: number
    bytes: number
    eof: boolean
  }>
  listTerminals(): Promise<RawTerminal[]>
}

/** 前端发来的 RPC 请求(明文 JSON,解密后)。op 为 string 以兜住未知操作。 */
export interface RpcRequest {
  probeOnly?: boolean
  title?: string
  op: string
  path?: string
  cwd?: string
  offset?: number
  length?: number
  newPath?: string
  content?: string
  format?: 'text' | 'base64'
  skill?: string
  sid?: string
  uploadId?: string
  totalSize?: number
}

/** ce 回的 RPC 响应(明文 JSON,加密前)。 */
export interface RpcResponse {
  ok: boolean
  data?: unknown
  error?: string
}

/** listTerminals 返回的单条原始终端信息。 */
export interface RawTerminal {
  name: string
  last_activity?: string
  cwd?: string
}

/** 列表项(与前端 RemoteTerminalInfo 同构;契约见 src/shared/spec.md)。 */
export interface RemoteTerminalInfo {
  name: string
  lastActivityAt: number | null
  managed: boolean
  /** 启动目录(相对工作根的逻辑路径,或 OS 路径);cc agent 与原生 PTY 均可提供。 */
  cwd?: string
}

/**
 * 把原始终端数组转成前端可用的 RemoteTerminalInfo[],
 * 用 managedSet 标注「ce 经手过的」(前端自动恢复只挑这些)。纯函数 → 可单测。
 */
export function toRemoteTerminals(
  all: RawTerminal[],
  managedSet: Set<string>
): RemoteTerminalInfo[] {
  return all.map((t) => ({
    name: t.name,
    lastActivityAt: t.last_activity ? Date.parse(t.last_activity) || null : null,
    managed: managedSet.has(t.name),
    ...(t.cwd ? { cwd: t.cwd } : {}),
  }))
}

/** listTerminals 带短重试:失败 → delayMs 后再试 retries 次,仍败抛最后错误。 */
export async function listTerminalsRetry(
  client: Pick<HostBackend, 'listTerminals'>,
  opts: { retries?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<RawTerminal[]> {
  const retries = opts.retries ?? 1
  const delayMs = opts.delayMs ?? 300
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let lastErr: unknown
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) await sleep(delayMs)
    try {
      return await client.listTerminals()
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr
}

/** 把一条 RPC 请求分派到 HostBackend 对应方法。纯逻辑,异常 → ok:false。 */
export async function handleRpc(client: HostBackend, req: RpcRequest): Promise<RpcResponse> {
  try {
    switch (req.op) {
      case 'listDir':
        return { ok: true, data: await client.listDir(req.path ?? '/') }
      case 'readFile': {
        // 护栏:content 超 5MB 不带回 —— 防止序列化 + 加密大 buffer OOM。下载仍走 readFileRange 分段。
        const MAX_READFILE_BYTES = 5 * 1024 * 1024
        const data = (await client.readFile(req.path ?? '/')) as {
          content?: string
          size?: number
          format?: string
          mimetype?: string
          type?: string
        }
        const size = typeof data.size === 'number' ? data.size : (data.content?.length ?? 0)
        if (size > MAX_READFILE_BYTES) {
          return { ok: true, data: { ...data, content: '', tooLarge: true, size } }
        }
        return { ok: true, data }
      }
      case 'createTerminal':
        return { ok: true, data: await client.createTerminal(req.cwd ?? '/') }
      case 'createDir':
        await client.createDir(req.path ?? '/')
        return { ok: true }
      case 'deleteFile':
        await client.deleteFile(req.path ?? '/')
        return { ok: true }
      case 'renameFile':
        await client.renameFile(req.path ?? '/', req.newPath ?? '/')
        return { ok: true }
      case 'saveFile':
        await client.saveFile(req.path ?? '/', req.content ?? '', req.format ?? 'text')
        return { ok: true }
      case 'readFileRange':
        return {
          ok: true,
          data: await client.readFileRange(req.path ?? '/', req.offset ?? 0, req.length ?? 0),
        }
      default:
        return { ok: false, error: `未知操作: ${req.op}` }
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}
