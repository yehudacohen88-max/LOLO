import "server-only";
import {
  emitAccessDenied,
  type AccessDeniedScope,
  type AccessDeniedStatus,
} from "@/lib/audit/monitor-log";

export const ACCESS_DENIED_WINDOW_MS = 60_000;
const MAX_BUCKETS = 200;

type Bucket = {
  lastLoggedAt: number;
  suppressedCount: number;
};

const buckets = new Map<string, Bucket>();

export function logAccessDenied(
  input: {
    scope: AccessDeniedScope;
    route: string;
    status: AccessDeniedStatus;
  },
  options?: { now?: number },
): { logged: boolean; suppressedCount: number } {
  const now = options?.now ?? Date.now();
  const key = `${input.scope}|${input.route}|${input.status}`;
  const existing = buckets.get(key);

  if (existing && now - existing.lastLoggedAt < ACCESS_DENIED_WINDOW_MS) {
    existing.suppressedCount += 1;
    return { logged: false, suppressedCount: existing.suppressedCount };
  }

  const suppressedCount = existing?.suppressedCount ?? 0;
  if (!existing && buckets.size >= MAX_BUCKETS) {
    const oldest = buckets.keys().next().value;
    if (oldest !== undefined) {
      buckets.delete(oldest);
    }
  }
  buckets.set(key, { lastLoggedAt: now, suppressedCount: 0 });
  emitAccessDenied({
    scope: input.scope,
    route: input.route,
    status: input.status,
    suppressedCount,
    timestamp: new Date(now).toISOString(),
  });
  return { logged: true, suppressedCount };
}

export function resetAccessDeniedLogForTest(): void {
  buckets.clear();
}
