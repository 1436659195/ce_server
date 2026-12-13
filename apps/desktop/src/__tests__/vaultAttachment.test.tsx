import { describe, expect, it } from 'vitest';
import {
  ATTACHMENT_MAX_BYTES,
  IMAGE_MAX_BYTES,
  computeSha256Hex,
  decryptBlob,
  encryptBlob,
  readManifestBytes,
  uploadBlindBlob,
  unwrapVaultResponse,
  type VaultHost,
} from '@/bridge/attachments/vaultTransport';

describe('computeSha256Hex', () => {
  it('输出与 SHA-256 标准测试向量一致', async () => {
    const bytes = new TextEncoder().encode('abc');
    expect(await computeSha256Hex(bytes)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('encryptBlob / decryptBlob（客户端加密，密文=明文+40）', () => {
  const meta = { name: '报告.pdf', mime: 'application/pdf' };

  it('往返：解密结果与原文一致，manifest 元数据齐全', async () => {
    const bytes = new Uint8Array(1024).map((_, i) => i % 251);
    const { manifest, cipherBytes } = await encryptBlob(bytes, meta);
    expect(manifest.cipherSize).toBe(bytes.length + 40);
    expect(manifest.plainSize).toBe(bytes.length);
    expect(manifest.name).toBe(meta.name);
    expect(manifest.mime).toBe(meta.mime);
    expect(manifest.hosts).toHaveLength(0);
    const plain = await decryptBlob(cipherBytes, manifest);
    expect(Array.from(plain)).toEqual(Array.from(bytes));
  });

  it('密文被篡改：完整性校验失败，不接受部分文件', async () => {
    const bytes = new TextEncoder().encode('hello vault');
    const { manifest, cipherBytes } = await encryptBlob(bytes, meta);
    const tampered = cipherBytes.slice();
    tampered[10] ^= 0xff;
    await expect(decryptBlob(tampered, manifest)).rejects.toThrow();
  });

  it('长度不符：直接拒绝', async () => {
    const bytes = new TextEncoder().encode('hello vault');
    const { manifest, cipherBytes } = await encryptBlob(bytes, meta);
    await expect(decryptBlob(cipherBytes.slice(0, cipherBytes.length - 5), manifest)).rejects.toThrow();
  });
});

/** 可编程的假宿主：记录调用序列，按脚本应答 */
function fakeHost(script: {
  begin?: (input: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>;
  chunkAckOffset?: (offset: number, len: number) => number;
  capability?: boolean;
  corruptRead?: boolean;
}): { host: VaultHost; calls: string[]; chunks: string[] } {
  const calls: string[] = [];
  const chunks: string[] = [];
  const state: { uploadId: string; token: string; capToken: string; deviceId: string } = {
    uploadId: 'up1',
    token: 'tok1',
    capToken: 'cap1',
    deviceId: 'desk-host-1',
  };
  const host: VaultHost = {
    call: async <T,>(body: Record<string, unknown>): Promise<T> => {
      const op = String(body.op);
      calls.push(op);
      if (op === 'vault.begin') {
        const custom = script.begin?.(body) ?? {};
        return {
          uploadId: state.uploadId,
          offset: 0,
          token: state.token,
          deviceId: state.deviceId,
          expiresAt: Date.now() + 60_000,
          ...custom,
        } as T;
      }
      if (op === 'vault.chunk') {
        chunks.push(String(body.data));
        const byteLen = Buffer.from(String(body.data), 'base64').length;
        return { offset: Number(body.offset) + byteLen } as T;
      }
      if (op === 'vault.finish') return { deviceId: state.deviceId } as T;
      if (op === 'vault.capability') {
        if (script.capability === false) throw new Error('blob_expired');
        return { deviceId: state.deviceId, token: state.capToken, expiresAt: Date.now() + 60_000 } as T;
      }
      if (op === 'vault.read') {
        void state.capToken;
        return { data: 'AAAA', offset: Number(body.offset) } as T;
      }
      if (op === 'vault.cancel') return {} as T;
      throw new Error(`unexpected op ${op}`);
    },
  };
  return { host, calls, chunks };
}

describe('uploadBlindBlob（vault.begin → chunk → finish → capability）', () => {
  const bytes = new Uint8Array(300 * 1024 + 5).fill(7); // 跨两个分片

  it('成功：写满两台以内宿主，manifest 记录 hosts/access，分片 ≤262144', async () => {
    const a = fakeHost({});
    const progress: number[] = [];
    const { manifest, drafts } = await uploadBlindBlob({
      bytes,
      name: 'a.bin',
      mime: 'application/octet-stream',
      roomId: 'room1',
      hosts: [a.host],
      requestId: 'req-1',
      onProgress: (r) => progress.push(r),
    });
    expect(a.calls).toEqual(['vault.begin', 'vault.chunk', 'vault.chunk', 'vault.finish', 'vault.capability']);
    expect(manifest.hosts).toEqual([{ deviceId: 'desk-host-1', locatorVersion: 1 }]);
    expect(manifest.access).toHaveLength(1);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ uploadId: 'up1', token: 'tok1', deviceId: 'desk-host-1', roomId: 'room1' });
    for (const chunk of a.chunks) {
      const bin = Buffer.from(chunk, 'base64');
      expect(bin.length).toBeLessThanOrEqual(262144);
    }
    expect(progress[progress.length - 1]).toBe(1);
  });

  it('没有在线存储机：给用户明确报错，不假装能传', async () => {
    await expect(
      uploadBlindBlob({ bytes, name: 'a', mime: 'x', roomId: 'r', hosts: [], requestId: 'q' }),
    ).rejects.toThrow('没有在线的授权存储机');
  });

  it('取消：分片开始后置位 → 中止上传并 cancel 草稿，不发 finish', async () => {
    const a = fakeHost({});
    await expect(
      uploadBlindBlob({
        bytes,
        name: 'a',
        mime: 'x',
        roomId: 'r',
        hosts: [a.host],
        requestId: 'q',
        cancelled: () => a.calls.includes('vault.chunk'),
      }),
    ).rejects.toThrow('已取消发送');
    expect(a.calls).toContain('vault.begin');
    expect(a.calls).toContain('vault.chunk');
    expect(a.calls).toContain('vault.cancel');
    expect(a.calls).not.toContain('vault.finish');
  });

  it('begin 失败：错误如实上抛，不产生 manifest', async () => {
    const a = fakeHost({ begin: () => ({ uploadId: '', token: '', deviceId: '', expiresAt: 0, offset: 0 }) });
    await expect(
      uploadBlindBlob({ bytes, name: 'a', mime: 'x', roomId: 'r', hosts: [a.host], requestId: 'q' }),
    ).rejects.toThrow();
    expect(manifestGuard(await catchManifest(a)).ok).toBe(false);
  });

  async function catchManifest(host: { host: VaultHost }): Promise<{ ok: boolean }> {
    try {
      await uploadBlindBlob({ bytes, name: 'a', mime: 'x', roomId: 'r', hosts: [host.host], requestId: 'q' });
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }
});

function manifestGuard(res: { ok: boolean }): { ok: boolean } {
  return res;
}

describe('readManifestBytes（capability → 分段 read → 解密校验）', () => {
  it('在线宿主可读：返回验证过的明文', async () => {
    const bytes = new TextEncoder().encode('attachment payload 消息附件');
    const { manifest, cipherBytes } = await encryptBlob(bytes, { name: 'note.txt', mime: 'text/plain' });
    const host = fakeHost({});
    // 用真实密文驱动假宿主的 read
    const hostWithCipher: VaultHost = {
      call: async <T,>(body: Record<string, unknown>): Promise<T> => {
        const op = String(body.op);
        if (op === 'vault.begin') {
          return { uploadId: 'u', offset: 0, token: 't', deviceId: 'd1', expiresAt: Date.now() + 60000 } as T;
        }
        if (op === 'vault.chunk') return { offset: Number(body.offset) + String(body.data).length } as T;
        if (op === 'vault.finish') return { deviceId: 'd1' } as T;
        if (op === 'vault.capability') return { deviceId: 'd1', token: 'cap', expiresAt: Date.now() + 60000 } as T;
        if (op === 'vault.read') {
          const offset = Number(body.offset);
          const length = Number(body.length);
          const slice = cipherBytes.subarray(offset, offset + length);
          const bin = Buffer.from(slice).toString('base64');
          return { data: bin, offset } as T;
        }
        if (op === 'vault.cancel') return {} as T;
        throw new Error('unexpected');
      },
    };
    const plain = await readManifestBytes({ manifest, roomId: 'room1', hosts: [hostWithCipher] });
    expect(Array.from(plain)).toEqual(Array.from(bytes));
    void host;
  });

  it('第一台不可用（blob_expired）自动换下一台', async () => {
    const bytes = new TextEncoder().encode('payload');
    const { manifest, cipherBytes } = await encryptBlob(bytes, { name: 'f', mime: 'text/plain' });
    const mk = (capable: boolean): VaultHost => ({
      call: async <T,>(body: Record<string, unknown>): Promise<T> => {
        const op = String(body.op);
        if (op === 'vault.capability') {
          if (!capable) throw new Error('blob_expired');
          return { deviceId: 'd', token: 'cap', expiresAt: Date.now() + 60000 } as T;
        }
        if (op === 'vault.read') {
          const offset = Number(body.offset);
          return { data: Buffer.from(cipherBytes.subarray(offset, offset + Number(body.length))).toString('base64'), offset } as T;
        }
        throw new Error('unexpected');
      },
    });
    const plain = await readManifestBytes({ manifest, roomId: 'room1', hosts: [mk(false), mk(true)] });
    expect(Array.from(plain)).toEqual(Array.from(bytes));
  });

  it('无在线宿主：明确报错', async () => {
    const bytes = new TextEncoder().encode('x');
    const { manifest } = await encryptBlob(bytes, { name: 'f', mime: 'text/plain' });
    await expect(readManifestBytes({ manifest, roomId: 'r', hosts: [] })).rejects.toThrow('没有在线的授权存储机');
  });

  it('宿主返回损坏密文：解密校验失败，不接受部分文件', async () => {
    const bytes = new TextEncoder().encode('payload');
    const { manifest } = await encryptBlob(bytes, { name: 'f', mime: 'text/plain' });
    const bad: VaultHost = {
      call: async <T,>(body: Record<string, unknown>): Promise<T> => {
        const op = String(body.op);
        if (op === 'vault.capability') return { deviceId: 'd', token: 'cap', expiresAt: Date.now() + 60000 } as T;
        if (op === 'vault.read') {
          const offset = Number(body.offset);
          const length = Number(body.length);
          const junk = new Uint8Array(length).fill(0x5a);
          return { data: Buffer.from(junk).toString('base64'), offset } as T;
        }
        throw new Error('unexpected');
      },
    };
    await expect(readManifestBytes({ manifest, roomId: 'room1', hosts: [bad] })).rejects.toThrow('附件已过期或暂不可用');
  });
});

describe('限额常量与响应解包', () => {
  it('10 MiB / 4 MiB 限额与 App 一致', () => {
    expect(ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(IMAGE_MAX_BYTES).toBe(4 * 1024 * 1024);
  });

  it('unwrapVaultResponse：ok=false 或缺 data 都抛错', () => {
    expect(() => unwrapVaultResponse({ ok: false, error: 'x' }, 'f')).toThrow('x');
    expect(() => unwrapVaultResponse({ ok: true }, 'f')).toThrow('f');
    expect(unwrapVaultResponse({ ok: true, data: 5 }, 'f')).toBe(5);
  });
});

describe('上传进度与取消回调（composer 集成约束）', () => {
  it('取消回调在开始前已置位：不发起任何 vault 调用即中止', async () => {
    const a = fakeHost({});
    await expect(
      uploadBlindBlob({
        bytes: new Uint8Array(10),
        name: 'a',
        mime: 'x',
        roomId: 'r',
        hosts: [a.host],
        requestId: 'q',
        cancelled: () => true,
      }),
    ).rejects.toThrow('已取消发送');
    expect(a.calls).toEqual([]);
  });
});
