/** Blob v2 schema shared by contract with the CE implementation, never importing server code. */
export interface BlobReadCapability { deviceId: string; token: string; expiresAt: number }
export interface GroupAttachmentV2 {
  v: 2;
  kind: 'blob';
  cipher: 'xsalsa20-poly1305';
  cipherHash: string;
  plainHash: string;
  fileKey: string;
  cipherSize: number;
  plainSize: number;
  name: string;
  mime: string;
  hosts: Array<{ deviceId: string; locatorVersion: number }>;
  access: BlobReadCapability[];
}
export function isBlobAttachment(value: unknown): value is GroupAttachmentV2 {
  if (!value || typeof value !== 'object') return false;
  const a = value as Partial<GroupAttachmentV2>;
  return a.v === 2 && a.kind === 'blob' && a.cipher === 'xsalsa20-poly1305' &&
    typeof a.cipherHash === 'string' && /^[a-f0-9]{64}$/.test(a.cipherHash) &&
    typeof a.plainHash === 'string' && /^[a-f0-9]{64}$/.test(a.plainHash) &&
    typeof a.fileKey === 'string' && typeof a.name === 'string' && typeof a.mime === 'string' &&
    Number.isSafeInteger(a.plainSize) && a.plainSize! >= 0 && a.plainSize! <= 10 * 1024 * 1024 && a.cipherSize === a.plainSize! + 40 &&
    Array.isArray(a.hosts) && a.hosts.length <= 2 && a.hosts.every(h => typeof h.deviceId === 'string' && h.locatorVersion === 1) &&
    Array.isArray(a.access) && a.access.length <= 2 && a.access.every(c => typeof c.deviceId === 'string' && typeof c.token === 'string' && Number.isFinite(c.expiresAt));
}
