import { CommercialDocumentError, type CommercialDocumentRecord } from "./contract";

/**
 * Idempotency ledger for commercial documents. Keyed by provider + operation +
 * idempotency key. A repeated request returns the first result and never
 * creates a second external document. A repeated key with different content
 * is refused instead of silently returning a mismatched document.
 */
export interface CommercialDocumentLedger {
  get(key: string): Promise<{ fingerprint: string; record: CommercialDocumentRecord } | null>;
  put(key: string, fingerprint: string, record: CommercialDocumentRecord): Promise<void>;
}

export class MemoryCommercialDocumentLedger implements CommercialDocumentLedger {
  private readonly rows = new Map<string, { fingerprint: string; record: CommercialDocumentRecord }>();

  async get(key: string) {
    const row = this.rows.get(key);
    return row ? { fingerprint: row.fingerprint, record: { ...row.record } } : null;
  }

  async put(key: string, fingerprint: string, record: CommercialDocumentRecord) {
    const existing = this.rows.get(key);
    if (existing) {
      return;
    }
    this.rows.set(key, { fingerprint, record: { ...record } });
  }

  get size() {
    return this.rows.size;
  }
}

export function ledgerKey(provider: string, operation: string, idempotencyKey: string) {
  return `${provider}|${operation}|${idempotencyKey}`;
}

export function fingerprintOf(value: unknown) {
  return JSON.stringify(value);
}

export async function replayOrNull(
  ledger: CommercialDocumentLedger,
  key: string,
  fingerprint: string,
): Promise<CommercialDocumentRecord | null> {
  const existing = await ledger.get(key);
  if (!existing) {
    return null;
  }
  if (existing.fingerprint !== fingerprint) {
    throw new CommercialDocumentError(
      "idempotency_conflict",
      "מפתח מניעת הכפילות כבר שימש לבקשה אחרת. לא הופק מסמך נוסף.",
    );
  }
  return existing.record;
}
