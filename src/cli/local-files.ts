/**
 * 本地文件系统后端(取代 Jupyter Contents /files REST)。
 *
 * 返回结构与原有 RPC 文件契约保持一致(name/path/type/size/last_modified/mimetype/format/content),
 * 前端零改动即可直接工作,同时彻底摆脱 Jupyter root_dir 探测与 REST 超时问题。
 *
 * 安全红线:所有外部传入路径必须经 resolveInRoot 约束在工作目录 root 内,拒绝 .. 穿越。
 */
import { mkdir, open, readdir, readFile, rename, rm, stat, lstat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

/** readFile 单次直返上限(与 bridge.ts / 客户端对齐:5MB,超限不读盘直接返回 tooLarge)。 */
export const MAX_READFILE_BYTES = 5 * 1024 * 1024

export interface FileEntryMeta {
  name: string
  path: string
  type: 'file' | 'directory'
  size: number
  last_modified: string
  mimetype: string | null
  format: null
  content: null
}

export interface DirListing {
  name: string
  path: string
  type: 'directory'
  last_modified: string
  mimetype: null
  format: 'json'
  content: FileEntryMeta[]
}

export interface FilePayload {
  name: string
  path: string
  type: 'file'
  size: number
  last_modified: string
  mimetype: string
  format: 'text' | 'base64'
  content: string
  tooLarge?: boolean
}

export interface FileRangeResult {
  data: string
  totalSize: number
  bytes: number
  eof: boolean
}

export interface FileBackend {
  listDir(path: string): Promise<DirListing>
  readFile(path: string): Promise<FilePayload>
  createDir(path: string): Promise<void>
  deleteFile(path: string): Promise<void>
  renameFile(oldPath: string, newPath: string): Promise<void>
  saveFile(path: string, content: string, format: 'text' | 'base64'): Promise<void>
  readFileRange(path: string, offset: number, length: number): Promise<FileRangeResult>
}

const MIME_BY_EXT: Record<string, string> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.jsonl': 'application/x-ndjson',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.jsx': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-sh',
  '.bash': 'text/x-sh',
  '.zsh': 'text/x-sh',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.ini': 'text/plain',
  '.csv': 'text/csv',
  '.sql': 'application/sql',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java-source',
  '.c': 'text/x-c',
  '.h': 'text/x-c',
  '.cpp': 'text/x-c++',
  '.hpp': 'text/x-c++',
  '.ipynb': 'application/x-ipynb+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

function guessMime(filePath: string, isText: boolean): string {
  const ext = extname(filePath).toLowerCase()
  if (ext && MIME_BY_EXT[ext]) return MIME_BY_EXT[ext]
  return isText ? 'text/plain' : 'application/octet-stream'
}

/** 将相对 root 的逻辑路径(允许前导 /)解析为 root 内的 OS 绝对路径;越界抛错。 */
export function resolveInRoot(root: string, phonePath: string): string {
  const normRoot = resolve(root)
  const rel = phonePath.replace(/^[/\\]+/, '')
  const abs = resolve(normRoot, rel || '.')
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep
  if (abs !== normRoot && !abs.startsWith(prefix)) {
    throw new Error('路径越界:超出机器工作区')
  }
  return abs
}

/** OS 绝对路径转回 POSIX 风格相对路径(根为 ''，子项无前导 /)。 */
function toLogicalPath(root: string, abs: string): string {
  const rel = relative(root, abs)
  if (!rel || rel === '.') return ''
  return rel.split(sep).join('/')
}

/** 判别字节是否为有效 UTF-8 文本(无 NUL 字节且 UTF-8 解码无非法序列)。 */
function tryDecodeUtf8Text(buf: Buffer): string | null {
  if (buf.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    return null
  }
}

export function createLocalFileBackend(rootDir: string): FileBackend {
  const root = resolve(rootDir)

  return {
    async listDir(phonePath) {
      const abs = resolveInRoot(root, phonePath)
      const dirStat = await stat(abs)
      if (!dirStat.isDirectory()) throw new Error(`不是目录: ${phonePath}`)

      const dirents = await readdir(abs, { withFileTypes: true })
      const entries: FileEntryMeta[] = []
      for (const entry of dirents) {
        const childAbs = join(abs, entry.name)
        let st
        try {
          st = await stat(childAbs)
        } catch {
          try {
            st = await lstat(childAbs)
          } catch {
            continue
          }
        }
        const isDir = st.isDirectory()
        entries.push({
          name: entry.name,
          path: toLogicalPath(root, childAbs),
          type: isDir ? 'directory' : 'file',
          size: isDir ? 0 : st.size,
          last_modified: st.mtime.toISOString(),
          mimetype: isDir ? null : guessMime(childAbs, false),
          format: null,
          content: null,
        })
      }
      entries.sort((a, b) => a.name.localeCompare(b.name))

      const logical = toLogicalPath(root, abs)
      return {
        name: logical ? basename(abs) : '',
        path: logical,
        type: 'directory',
        last_modified: dirStat.mtime.toISOString(),
        mimetype: null,
        format: 'json',
        content: entries,
      }
    },

    async readFile(phonePath) {
      const abs = resolveInRoot(root, phonePath)
      const st = await stat(abs)
      if (st.isDirectory()) throw new Error(`不能把目录当文件读取: ${phonePath}`)

      const logical = toLogicalPath(root, abs)
      const base = basename(abs)
      const lastModified = st.mtime.toISOString()

      if (st.size > MAX_READFILE_BYTES) {
        return {
          name: base,
          path: logical,
          type: 'file',
          size: st.size,
          last_modified: lastModified,
          mimetype: guessMime(abs, false),
          format: 'text',
          content: '',
          tooLarge: true,
        }
      }

      const buf = await readFile(abs)
      const text = tryDecodeUtf8Text(buf)
      if (text !== null) {
        return {
          name: base,
          path: logical,
          type: 'file',
          size: st.size,
          last_modified: lastModified,
          mimetype: guessMime(abs, true),
          format: 'text',
          content: text,
        }
      }
      return {
        name: base,
        path: logical,
        type: 'file',
        size: st.size,
        last_modified: lastModified,
        mimetype: guessMime(abs, false),
        format: 'base64',
        content: buf.toString('base64'),
      }
    },

    async createDir(phonePath) {
      const abs = resolveInRoot(root, phonePath)
      if (abs === root) return
      let existing
      try {
        existing = await stat(abs)
      } catch {
        /* 不存在，继续创建 */
      }
      if (existing) {
        if (existing.isDirectory()) return
        throw new Error(`同名文件已存在: ${phonePath}`)
      }
      await mkdir(abs, { recursive: true })
    },

    async deleteFile(phonePath) {
      const abs = resolveInRoot(root, phonePath)
      if (abs === root) throw new Error('不能删除工作根目录')
      await rm(abs, { recursive: true, force: false })
    },

    async renameFile(oldPath, newPath) {
      const oldAbs = resolveInRoot(root, oldPath)
      const newAbs = resolveInRoot(root, newPath)
      if (oldAbs === root || newAbs === root) throw new Error('不能重命名工作根目录')
      const parentStat = await stat(dirname(newAbs))
      if (!parentStat.isDirectory()) throw new Error('目标父目录不存在')
      await rename(oldAbs, newAbs)
    },

    async saveFile(phonePath, content, format) {
      const abs = resolveInRoot(root, phonePath)
      if (abs === root) throw new Error('不能覆盖工作根目录')
      const parentStat = await stat(dirname(abs))
      if (!parentStat.isDirectory()) throw new Error('目标父目录不存在')
      try {
        if ((await stat(abs)).isDirectory()) throw new Error('目标已是一个文件夹,无法覆盖')
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e
      }
      const buf = format === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8')
      await writeFile(abs, buf)
    },

    async readFileRange(phonePath, offset, length) {
      const abs = resolveInRoot(root, phonePath)
      const st = await stat(abs)
      if (st.isDirectory()) throw new Error(`不能把目录当文件读取: ${phonePath}`)

      const totalSize = st.size
      const safeOffset = Math.max(0, Math.floor(offset))
      const safeLength = Math.max(0, Math.floor(length))
      if (safeOffset >= totalSize || safeLength === 0) {
        return { data: '', totalSize, bytes: 0, eof: safeOffset >= totalSize }
      }

      const toRead = Math.min(safeLength, totalSize - safeOffset)
      const buf = Buffer.allocUnsafe(toRead)
      const fh = await open(abs, 'r')
      try {
        const { bytesRead } = await fh.read(buf, 0, toRead, safeOffset)
        return {
          data: buf.subarray(0, bytesRead).toString('base64'),
          totalSize,
          bytes: bytesRead,
          eof: safeOffset + bytesRead >= totalSize,
        }
      } finally {
        await fh.close()
      }
    },
  }
}
