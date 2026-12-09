import type { CeDaemonState } from '@/types/mori';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

async function devProxyFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/ce${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  return (await res.json()) as T;
}

export const localCeBridge = {
  async getState(): Promise<CeDaemonState> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<CeDaemonState>('ce_get_state');
      }
      return await devProxyFetch<CeDaemonState>('/state');
    } catch {
      return { running: false };
    }
  },

  async start(): Promise<{ ok?: boolean; error?: string }> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<{ ok?: boolean; error?: string }>('ce_start');
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async restart(): Promise<{ ok?: boolean; error?: string }> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<{ ok?: boolean; error?: string }>('ce_restart');
      }
      return await devProxyFetch<{ ok?: boolean; error?: string }>('/restart', { method: 'POST' });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async stop(): Promise<{ ok?: boolean; error?: string }> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<{ ok?: boolean; error?: string }>('ce_stop');
      }
      return await devProxyFetch<{ ok?: boolean; error?: string }>('/stop', { method: 'POST' });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async updatePin(pin: string): Promise<{ ok?: boolean; pin?: string; error?: string }> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<{ ok?: boolean; pin?: string; error?: string }>('ce_update_pin', { pin });
      }
      return await devProxyFetch<{ ok?: boolean; pin?: string; error?: string }>('/pin', {
        method: 'POST',
        body: JSON.stringify({ pin }),
      });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async unpairDevice(phoneId: string): Promise<{ ok?: boolean; error?: string }> {
    try {
      if (isTauriRuntime()) {
        return await tauriInvoke<{ ok?: boolean; error?: string }>('ce_unpair_device', { phoneId });
      }
      return await devProxyFetch<{ ok?: boolean; error?: string }>('/unpair', {
        method: 'POST',
        body: JSON.stringify({ phoneId }),
      });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  },

  async windowMinimize(): Promise<void> {
    if (!isTauriRuntime()) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().minimize();
  },

  async windowToggleMaximize(): Promise<void> {
    if (!isTauriRuntime()) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().toggleMaximize();
  },

  async windowHideToTray(): Promise<void> {
    if (!isTauriRuntime()) return;
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().hide();
  },

  async subscribeTrayEvents(handlers: { onLock: () => void; onRestarted: () => void }): Promise<() => void> {
    if (!isTauriRuntime()) return () => {};
    const { listen } = await import('@tauri-apps/api/event');
    const unlistenLock = await listen('mori://lock', () => handlers.onLock());
    const unlistenRestart = await listen('mori://service-restarted', () => handlers.onRestarted());
    return () => {
      unlistenLock();
      unlistenRestart();
    };
  },
};
