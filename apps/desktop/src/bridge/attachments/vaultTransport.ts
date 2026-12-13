import { base64ToBytes, bytesToBase64 } from '../relay/base64';
import { open, randomBytes, seal } from '../relay/crypto';
import { sha256FallbackHex } from '../relay/sha256';
import { isBlobAttachment, type BlobReadCapability, type GroupAttachmentV2 } from './blobProtocol';

/** 普通附件 10 MiB；用于识图的图片 4 MiB（与 App 一致） */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024; // vault.chunk / vault.read 单次 ≤ 262144 字节

/** subtle 不可用（如非 HTTPS 的 dev 环境）时回退纯 TS 实现 */
export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes.slice().buffer as ArrayBuffer);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // fall through to pure-TS
    }
  }
  return sha256FallbackHex(bytes);
}

export async function encryptBlob(
  bytes: Uint8Array,
  metadata: { name: string; mime: string },
): Promise<{ manifest: GroupAttachmentV2; cipherBytes: Uint8Array }> {
  if (bytes.length > ATTACHMENT_MAX_BYTES) throw new Error('附件超过 10 MiB 上限');
  const key = randomBytes(32);
  const cipherBytes = seal(key, bytes);
  const [plainHash, cipherHash] = await Promise.all([computeSha256Hex(bytes), computeSha256Hex(cipherBytes)]);
  return {
    cipherBytes,
    manifest: {
      v: 2,
      kind: 'blob',
      cipher: 'xsalsa20-poly1305',
      fileKey: bytesToBase64(key),
      plainHash,
      cipherHash,
      plainSize: bytes.length,
      cipherSize: cipherBytes.length,
      name: metadata.name,
      mime: metadata.mime,
      hosts: [],
      access: [],
    },
  };
}

/** 接收必须校验长度、hash 与解密，不接受任何未验证的部分文件 */
export async function decryptBlob(cipherBytes: Uint8Array, manifest: GroupAttachmentV2): Promise<Uint8Array> {
  if (!isBlobAttachment(manifest) || manifest.cipherSize !== cipherBytes.length) {
    throw new Error('附件描述校验失败');
  }
  const key = base64ToBytes(manifest.fileKey);
  if (key.length !== 32 || (await computeSha256Hex(cipherBytes)) !== manifest.cipherHash) {
    throw new Error('附件密文完整性校验失败');
  }
  const bytes = open(key, cipherBytes);
  if (bytes.length !== manifest.plainSize || (await computeSha256Hex(bytes)) !== manifest.plainHash) {
    throw new Error('附件解密完整性校验失败');
  }
  return bytes;
}

/**
 * 一台在线授权电脑 = 一个 vault 宿主。所有 vault.* 走它的 DesktopTunnel.rpc，
 * 只有密文跨这条通道；文件密钥只随加密消息里的 manifest 传输。
 */
export interface VaultHost {
  call: <T>(body: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
}

/** 上传完成后留在本地的草稿：消息发成功后要用 begin token 去 claim */
export interface UploadedBlobDraft {
  host: VaultHost;
  roomId: string;
  uploadId: string;
  token: string;
  deviceId: string;
  cipherHash: string;
  cipherSize: number;
}

export class AttachmentDraftCache {
  private readonly drafts = new Map<string, { signature: string; promise: Promise<{ manifest: GroupAttachmentV2; drafts: UploadedBlobDraft[] }> }>();

  prepare(opKey: string, signature: string, upload: () => Promise<{ manifest: GroupAttachmentV2; drafts: UploadedBlobDraft[] }>) {
    const existing = this.drafts.get(opKey);
    if (existing) {
      if (existing.signature !== signature) return Promise.reject(new Error('重试时请保持原正文和附件；修改内容后请重新选择附件'));
      return existing.promise;
    }
    const promise = upload().catch((error) => {
      this.drafts.delete(opKey);
      throw error;
    });
    this.drafts.set(opKey, { signature, promise });
    return promise;
  }

  remove(opKey: string) {
    this.drafts.delete(opKey);
  }
}

/**
 * 盲传上传：客户端持文件密钥，宿主机只见密文。
 * 失败/取消会 cancel 全部草稿；断点续传沿用 begin 返回的 offset。
 * 返回 manifest（hosts/access 已填）与待 claim 的草稿。
 */
export async function uploadBlindBlob(input: {
  bytes: Uint8Array;
  name: string;
  mime: string;
  roomId: string;
  hosts: VaultHost[];
  requestId: string;
  cancelled?: () => boolean;
  onProgress?: (ratio: number) => void;
}): Promise<{ manifest: GroupAttachmentV2; drafts: UploadedBlobDraft[] }> {
  if (!input.hosts.length) throw new Error('没有在线的授权存储机，暂不能发送附件');
  const { manifest, cipherBytes } = await encryptBlob(input.bytes, input);
  const drafts: UploadedBlobDraft[] = [];
  try {
    const candidates = input.hosts.slice(0, 2); // 与 App 一致：最多写两台宿主
    for (const host of candidates) {
      if (input.cancelled?.()) throw new Error('已取消发送');
      const begin = await host.call<{
        uploadId: string;
        offset: number;
        ready?: boolean;
        token: string;
        deviceId: string;
        expiresAt: number;
      }>({
        op: 'vault.begin',
        roomId: input.roomId,
        requestId: `${input.requestId}:${manifest.cipherHash}`,
        cipherHash: manifest.cipherHash,
        cipherSize: manifest.cipherSize,
      });
      if (!begin?.token || !begin.deviceId || begin.expiresAt <= Date.now()) throw new Error('附件宿主授权无效');
      if (!Number.isSafeInteger(begin.offset) || begin.offset < 0 || begin.offset > cipherBytes.length) {
        throw new Error('附件续传偏移无效');
      }
      const draft: UploadedBlobDraft = {
        host,
        roomId: input.roomId,
        uploadId: begin.uploadId,
        token: begin.token,
        deviceId: begin.deviceId,
        cipherHash: manifest.cipherHash,
        cipherSize: manifest.cipherSize,
      };
      drafts.push(draft);

      let offset = begin.offset;
      while (offset < cipherBytes.length) {
        if (input.cancelled?.()) throw new Error('已取消发送');
        const chunk = cipherBytes.slice(offset, offset + CHUNK_BYTES);
        const ack = await host.call<{ offset: number }>({
          op: 'vault.chunk',
          token: draft.token,
          uploadId: draft.uploadId,
          offset,
          data: bytesToBase64(chunk),
        });
        if (ack?.offset !== offset + chunk.length) throw new Error('附件分片上传确认无效');
        offset = ack.offset;
        input.onProgress?.(offset / cipherBytes.length);
      }
      const receipt = await host.call<{ deviceId: string }>({
        op: 'vault.finish',
        token: draft.token,
        uploadId: draft.uploadId,
      });
      if (receipt?.deviceId !== draft.deviceId) throw new Error('附件存储回执身份不匹配');
      const access = await host.call<BlobReadCapability>({
        op: 'vault.capability',
        roomId: input.roomId,
        cipherHash: manifest.cipherHash,
        cipherSize: manifest.cipherSize,
      });
      if (!access?.token || access.deviceId !== draft.deviceId || access.expiresAt <= Date.now()) {
        throw new Error('附件读取授权无效');
      }
      manifest.hosts.push({ deviceId: draft.deviceId, locatorVersion: 1 });
      manifest.access.push(access);
    }
    if (input.cancelled?.()) throw new Error('已取消发送');
    return { manifest, drafts };
  } catch (error) {
    await Promise.allSettled(
      drafts.map((draft) =>
        draft.host.call({ op: 'vault.cancel', token: draft.token, uploadId: draft.uploadId }, 10000),
      ),
    );
    throw error;
  }
}

/** 消息发送成功后认领（服务端 GC 只保留已 claim 的密文）；失败由上层择机重试 */
export async function claimUploadedBlob(draft: UploadedBlobDraft, messageRef: string): Promise<void> {
  await draft.host.call({ op: 'vault.claim', token: draft.token, messageRef });
}

/**
 * 读取并解密：逐台在线宿主尝试 capability → 分段 read → 解密校验。
 * 任何一台成功即返回验证过的明文；全部失败视为过期/不可用。
 */
export async function readManifestBytes(input: {
  manifest: GroupAttachmentV2;
  roomId: string;
  hosts: VaultHost[];
  readRange?: (capability: BlobReadCapability, offset: number, length: number) => Promise<Uint8Array>;
  cancelled?: () => boolean;
}): Promise<Uint8Array> {
  if (!isBlobAttachment(input.manifest)) throw new Error('附件描述校验失败');
  const readers: Array<() => Promise<(offset: number, length: number) => Promise<Uint8Array>>> = [];
  if (input.readRange) {
    for (const locator of input.manifest.hosts) {
      const capability = input.manifest.access.find((c) => c.deviceId === locator.deviceId && c.expiresAt > Date.now());
      if (capability) readers.push(async () => (offset, length) => input.readRange!(capability, offset, length));
    }
  }
  for (const host of input.hosts) {
    readers.push(async () => {
      const capability = await host.call<BlobReadCapability>({
        op: 'vault.capability',
        roomId: input.roomId,
        cipherHash: input.manifest.cipherHash,
        cipherSize: input.manifest.cipherSize,
      });
      if (!capability?.token || capability.expiresAt <= Date.now()) throw new Error('附件读取授权无效');
      return async (offset, length) => {
        const chunk = await host.call<{ data: string; offset: number }>({
          op: 'vault.read', token: capability.token, offset, length,
        });
        if (!chunk?.data || chunk.offset !== offset) throw new Error('附件分片偏移不匹配');
        return base64ToBytes(chunk.data);
      };
    });
  }
  if (!readers.length) throw new Error('没有在线的授权存储机，暂不能下载附件');
  for (const prepare of readers) {
    if (input.cancelled?.()) throw new Error('已取消下载');
    try {
      const read = await prepare();
      const cipherBytes = new Uint8Array(input.manifest.cipherSize);
      let offset = 0;
      while (offset < cipherBytes.length) {
        if (input.cancelled?.()) throw new Error('已取消下载');
        const length = Math.min(CHUNK_BYTES, cipherBytes.length - offset);
        const bytes = await read(offset, length);
        if (!bytes.length || bytes.length > length) throw new Error('附件下载范围无效');
        cipherBytes.set(bytes, offset);
        offset += bytes.length;
      }
      return await decryptBlob(cipherBytes, input.manifest);
    } catch (error) {
      if (input.cancelled?.()) throw error instanceof Error ? error : new Error('已取消下载');
      // 换下一台在线宿主；绝不接受未校验的部分文件
    }
  }
  throw new Error('附件已过期或暂不可用');
}

/** rpc 响应（{ok,data,error}）→ 数据或异常；供 DesktopTunnel.rpc 结果收敛用 */
export function unwrapVaultResponse<T>(res: { ok: boolean; data?: T; error?: string }, fallback: string): T {
  if (!res.ok || res.data === undefined) throw new Error(res.error || fallback);
  return res.data;
}
