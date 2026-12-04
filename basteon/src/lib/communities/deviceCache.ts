const CACHE_VERSION = 1;
const MAX_CACHE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type DeviceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type CacheEnvelope = { version: number; cachedAt: number; value: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function discard(storage: DeviceStorage, key: string) {
  try {
    storage.removeItem(key);
  } catch {
    // Cache storage is optional; the API remains the source of truth.
  }
}

export function communityCacheKey(userId: string, resource: string) {
  return `kiki-community-cache:v${CACHE_VERSION}:${encodeURIComponent(userId)}:${encodeURIComponent(resource)}`;
}

export function readDeviceCache<T>(
  storage: DeviceStorage,
  key: string,
  isValue: (value: unknown) => value is T,
  now = Date.now(),
): T | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  let envelope: unknown;
  try {
    envelope = JSON.parse(raw);
  } catch {
    discard(storage, key);
    return null;
  }

  if (
    !isRecord(envelope)
    || envelope.version !== CACHE_VERSION
    || typeof envelope.cachedAt !== "number"
    || !Number.isFinite(envelope.cachedAt)
    || envelope.cachedAt > now
    || now - envelope.cachedAt > MAX_CACHE_AGE_MS
    || !isValue(envelope.value)
  ) {
    discard(storage, key);
    return null;
  }
  return envelope.value;
}

export function writeDeviceCache<T>(storage: DeviceStorage, key: string, value: T, now = Date.now()) {
  try {
    storage.setItem(key, JSON.stringify({ version: CACHE_VERSION, cachedAt: now, value } satisfies CacheEnvelope));
    return true;
  } catch {
    return false;
  }
}
