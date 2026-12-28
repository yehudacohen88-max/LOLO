import { MessagingConnectorError } from "./guard";
import { IdempotencyStoreError, type IdempotencyStore } from "@/lib/idempotency/store";

/**
 * Shared claim / replay logic for messaging connectors.
 * - completed key: returns the stored result (idempotent replay), even after a restart.
 * - pending key: fails closed (idempotency_in_progress), never a second send.
 * - failed key: may be retried.
 */

export function notificationLedgerKey(channel: string, idempotencyKey: string) {
  return "notification|" + channel + "|" + idempotencyKey;
}

function wrap(error: unknown): unknown {
  if (error instanceof IdempotencyStoreError) {
    return new MessagingConnectorError(error.code, error.message);
  }
  return error;
}

export async function claimNotification<T>(
  store: IdempotencyStore,
  key: string,
  fingerprint: string,
): Promise<{ claimed: true } | { claimed: false; result: T }> {
  let claim;
  try {
    claim = await store.claim(key, fingerprint);
  } catch (error) {
    throw wrap(error);
  }
  if (claim.claimed) {
    return { claimed: true };
  }
  let existing = claim.existing;
  for (let attempt = 0; existing.state === "pending" && existing.fingerprint === fingerprint && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    let row;
    try {
      row = await store.read(key);
    } catch (error) {
      throw wrap(error);
    }
    if (!row) break;
    existing = row;
  }
  if (existing.fingerprint !== fingerprint) {
    throw new MessagingConnectorError(
      "idempotency_conflict",
      "מפתח מניעת הכפילות כבר שימש להודעה אחרת. לא נשלחה הודעה נוספת.",
    );
  }
  if (existing.state === "completed" && existing.result) {
    return { claimed: false, result: { ...(existing.result as T), idempotent: true } as T };
  }
  throw new MessagingConnectorError(
    "idempotency_in_progress",
    "הודעה זהה כבר בטיפול או שהסתיימה ללא תוצאה מתועדת. לא נשלחה הודעה נוספת.",
  );
}

export async function completeNotification(store: IdempotencyStore, key: string, fingerprint: string, result: unknown) {
  try {
    await store.complete(key, fingerprint, result);
  } catch (error) {
    throw wrap(error);
  }
}

export async function failNotification(store: IdempotencyStore, key: string, fingerprint: string) {
  try {
    await store.fail(key, fingerprint);
  } catch (error) {
    throw wrap(error);
  }
}
