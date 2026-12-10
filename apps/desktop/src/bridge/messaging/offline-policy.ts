import type { OfflineBufferState } from './types';
export function offlineSendPolicy(state?: OfflineBufferState) {
  return { allowFiles: !state?.allOffline && state?.blobReady !== false && state?.storageReady !== false,
    allowText: !(state?.allOffline && state.used >= state.limit) };
}
