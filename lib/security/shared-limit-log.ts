import "server-only";
import { emitSharedLimitDegraded } from "@/lib/audit/monitor-log";

export const SHARED_LIMIT_LOG_WINDOW_MS = 5 * 60 * 1000;
const MAX_IDS = 100;

type LimitBucket = {
  lastLoggedAt: number;
  suppressedCount: number;
};

const buckets = new Map<string, LimitBucket>();

export function logSharedLimitDegraded(
  id: string,
  code: string,
  options?: { now?: number },
): { logged: boolean; suppressedCount: number } {
  const now = options?.now ?? Date.now();
  const key = id.trim() || "unknown";
  const existing = buckets.get(key);

  if (existing && now - existing.lastLoggedAt < SHARED_LIMIT_LOG_WINDOW_MS) {
    existing.suppressedCount += 1;
    return { logged: false, suppressedCount: existing.suppressedCount };
  }

  const suppressedCount = existing?.suppressedCount ?? 0;
  if (!existing && buckets.size >= MAX_IDS) {
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) {
      buckets.delete(oldest);
    }
  }
  buckets.set(key, { lastLoggedAt: now, suppressedCount: 0 });
  emitSharedLimitDegraded({
    id: key,
    code,
    suppressedCount,
    timestamp: new Date(now).toISOString(),
  });
  return { logged: true, suppressedCount };
}

export function resetSharedLimitLogForTest(): void {
  buckets.clear();
}
