import { getRedisClient } from "../config/redis";

const FRESH_MS = 60_000;
const RETAIN_MS = 180_000;
type Entry = { data: unknown; timestamp: number };
const local = new Map<string, Entry>();
const inFlight = new Map<string, Promise<void>>();
const coldLoads = new Map<string, Promise<unknown>>();
const localVersions = new Map<string, number>();

// A generation makes invalidation shared across replicas without scanning keys.
async function generation(schoolId: string): Promise<string> {
  const redis = getRedisClient();
  if (redis) {
    try {
      const versions = await redis.mget(`overview:version:${schoolId}`, "overview:version:all");
      return `${versions[0] || "0"}-${versions[1] || "0"}`;
    } catch {}
  }
  return `local-${localVersions.get(schoolId) || 0}-${localVersions.get("all") || 0}`;
}

export async function overviewKey(schoolId: string, userId: string | undefined, period: string) {
  return `overview:data:${schoolId}:${await generation(schoolId)}:${userId || "anonymous"}:${period}`;
}

export async function readOverview(key: string): Promise<{ data: any; stale: boolean } | null> {
  const redis = getRedisClient();
  let entry: Entry | null = null;
  if (redis) {
    try { const raw = await redis.get(key); entry = raw ? JSON.parse(raw) : null; } catch {}
  } else {
    entry = local.get(key) || null;
  }
  if (!entry || Date.now() - entry.timestamp >= RETAIN_MS) return null;
  return { data: entry.data, stale: Date.now() - entry.timestamp >= FRESH_MS };
}

export async function writeOverview(key: string, data: unknown) {
  const entry = { data, timestamp: Date.now() };
  const redis = getRedisClient();
  if (redis) {
    try { await redis.set(key, JSON.stringify(entry), "PX", RETAIN_MS); return; } catch {}
  }
  if (local.size >= 1000) local.delete(local.keys().next().value!);
  local.set(key, entry);
}

export function refreshOverviewOnce(key: string, refresh: () => Promise<void>) {
  if (inFlight.has(key)) return;
  const job = refresh().catch(() => {}).finally(() => inFlight.delete(key));
  inFlight.set(key, job);
}

export async function loadOverviewOnce<T>(key: string, load: () => Promise<T>): Promise<T> {
  const existing = coldLoads.get(key);
  if (existing) return existing as Promise<T>;
  const pending = load().finally(() => coldLoads.delete(key));
  coldLoads.set(key, pending);
  return pending;
}

export function invalidateOverview(schoolId?: string) {
  const scope = schoolId || "all";
  localVersions.set(scope, (localVersions.get(scope) || 0) + 1);
  for (const key of local.keys()) {
    if (!schoolId || key.startsWith(`overview:data:${schoolId}:`)) local.delete(key);
  }
  const redis = getRedisClient();
  if (!redis) return;
  // Global invalidation is only used explicitly. School writes use the shared generation.
  void redis.incr(`overview:version:${scope}`).catch(() => {});
}
