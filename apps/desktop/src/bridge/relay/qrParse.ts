export interface RelayServerConfig {
  url: string;
  sid: string;
  cliPub: string;
  token: string;
  name?: string;
  platform?: string;
}

export function parseConnectionCode(raw: string): RelayServerConfig | null {
  try {
    const p = JSON.parse(raw.trim()) as Record<string, unknown>;
    if (p && typeof p === 'object' && p.r && p.s && p.k && p.t) {
      return {
        url: String(p.r),
        sid: String(p.s),
        cliPub: String(p.k),
        token: String(p.t),
        name: p.n != null ? String(p.n) : undefined,
        platform: p.p != null ? String(p.p) : undefined,
      };
    }
  } catch {
    return null;
  }
  return null;
}
