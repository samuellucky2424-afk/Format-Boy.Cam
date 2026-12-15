export const LIVE_MODEL_STORAGE_KEY = 'callme.live-model';

/**
 * Output quality for Vidu S3 real-time editing (model is always `vidu-s3`).
 * Ids are kept from the previous provider so a saved choice still loads.
 */
export const LIVE_MODELS = {
  m1: { id: 'm1' as const, label: '720p', resolution: '720p' as const },
  m2: { id: 'm2' as const, label: '1080p', resolution: '1080p' as const },
};

export type LiveModelId = keyof typeof LIVE_MODELS;

export const DEFAULT_LIVE_MODEL: LiveModelId = 'm1';

export function isLiveModelId(value: unknown): value is LiveModelId {
  return value === 'm1' || value === 'm2';
}

export function loadLiveModel(): LiveModelId {
  try {
    const stored = localStorage.getItem(LIVE_MODEL_STORAGE_KEY);
    return isLiveModelId(stored) ? stored : DEFAULT_LIVE_MODEL;
  } catch {
    return DEFAULT_LIVE_MODEL;
  }
}

export function saveLiveModel(id: LiveModelId) {
  try {
    localStorage.setItem(LIVE_MODEL_STORAGE_KEY, id);
  } catch {
    // The choice still applies for this visit when storage is blocked.
  }
}
