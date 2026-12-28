import { CommercialDocumentError, type CommercialDocumentRecord } from "./contract";
import {
  IdempotencyStoreError,
  MemoryIdempotencyStore,
  assertStoreAllowed,
  resolveDefaultIdempotencyStore,
  type IdempotencyStore,
} from "@/lib/idempotency/store";

/**
 * Idempotency ledger for commercial documents. Keyed by provider + operation +
 * idempotency key. A repeated request returns the first result and never
 * creates a second external document. A repeated key with different content
 * is refused instead of silently returning a mismatched document.
 *
 * The ledger is backed by an IdempotencyStore. The key is claimed (pending)
 * before the provider is called and completed after the provider result is
 * known, so a replay after a server restart is recognised from durable
 * storage instead of issuing a duplicate.
 */

export type LedgerRead<T = CommercialDocumentRecord> = {
  fingerprint: string;
  state: "pending" | "completed" | "failed";
  record: T | null;
};

export interface CommercialDocumentLedger {
  /** True only when entries survive a process restart. */
  readonly durable: boolean;
  get(key: string): Promise<{ fingerprint: string; record: CommercialDocumentRecord } | null>;
  put(key: string, fingerprint: string, record: CommercialDocumentRecord): Promise<void>;
  read<T = CommercialDocumentRecord>(key: string): Promise<LedgerRead<T> | null>;
  claim(key: string, fingerprint: string): Promise<{ claimed: boolean; existing: LedgerRead | null }>;
  complete(key: string, fingerprint: string, record: unknown): Promise<void>;
  fail(key: string, fingerprint: string): Promise<void>;
}

export class StoreCommercialDocumentLedger implements CommercialDocumentLedger {
  readonly store: IdempotencyStore;

  constructor(store: IdempotencyStore) {
    this.store = store;
  }

  get durable() {
    return this.store.durable;
  }

  async read<T = CommercialDocumentRecord>(key: string): Promise<LedgerRead<T> | null> {
    const entry = await this.store.read(key);
    if (!entry) return null;
    return {
      fingerprint: entry.fingerprint,
      state: entry.state,
      record: entry.state === "completed" ? (entry.result as T) : null,
    };
  }

  async get(key: string) {
    const row = await this.read(key);
    if (!row || row.state !== "completed" || !row.record) {
      return null;
    }
    return { fingerprint: row.fingerprint, record: { ...row.record } };
  }

  async put(key: string, fingerprint: string, record: CommercialDocumentRecord) {
    const existing = await this.store.read(key);
    if (existing && existing.state === "completed") {
      return;
    }
    await this.store.complete(key, fingerprint, record);
  }

  async claim(key: string, fingerprint: string) {
    const result = await this.store.claim(key, fingerprint);
    if (result.claimed) {
      return { claimed: true, existing: null };
    }
    const existing = result.existing;
    return {
      claimed: false,
      existing: {
        fingerprint: existing.fingerprint,
        state: existing.state,
        record: existing.state === "completed" ? (existing.result as CommercialDocumentRecord) : null,
      },
    };
  }

  async complete(key: string, fingerprint: string, record: unknown) {
    await this.store.complete(key, fingerprint, record);
  }

  async fail(key: string, fingerprint: string) {
    await this.store.fail(key, fingerprint);
  }
}

/** Process-memory ledger. Not durable; refused in a server / production runtime. */
export class MemoryCommercialDocumentLedger extends StoreCommercialDocumentLedger {
  constructor() {
    super(new MemoryIdempotencyStore());
  }

  get size() {
    return 0;
  }
}

export function ledgerKey(provider: string, operation: string, idempotencyKey: string) {
  return provider + "|" + operation + "|" + idempotencyKey;
}

export function fingerprintOf(value: unknown) {
  return JSON.stringify(value);
}

export function toDocumentError(error: unknown): unknown {
  if (error instanceof IdempotencyStoreError) {
    return new CommercialDocumentError(error.code, error.message);
  }
  return error;
}

/** Resolves the ledger for an adapter: explicit ledger, else the durable default. */
export async function resolveDocumentLedger(
  explicit: CommercialDocumentLedger | undefined,
): Promise<CommercialDocumentLedger> {
  try {
    if (explicit) {
      assertStoreAllowed({ durable: explicit.durable } as IdempotencyStore);
      return explicit;
    }
    return new StoreCommercialDocumentLedger(await resolveDefaultIdempotencyStore());
  } catch (error) {
    throw toDocumentError(error);
  }
}

export type ClaimOutcome<T> =
  | { kind: "claimed" }
  | { kind: "replay"; record: T };

/**
 * Claims the key or returns the stored result. Pending claims and fingerprint
 * mismatches fail closed.
 */
export async function claimOrReplay<T>(
  ledger: CommercialDocumentLedger,
  key: string,
  fingerprint: string,
): Promise<ClaimOutcome<T>> {
  let claim;
  try {
    claim = await ledger.claim(key, fingerprint);
  } catch (error) {
    throw toDocumentError(error);
  }
  if (claim.claimed) {
    return { kind: "claimed" };
  }
  let existing = claim.existing;
  // A concurrent identical request may still be in flight: wait briefly for it
  // to complete so both callers receive the same single document.
  for (let attempt = 0; existing && existing.state === "pending" && existing.fingerprint === fingerprint && attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    let row;
    try {
      row = await ledger.read(key);
    } catch (error) {
      throw toDocumentError(error);
    }
    if (!row) break;
    existing = row;
  }
  if (!existing) {
    throw new CommercialDocumentError("idempotency_store_unavailable", "אחסון מניעת הכפילויות אינו זמין.");
  }
  if (existing.fingerprint !== fingerprint) {
    throw new CommercialDocumentError(
      "idempotency_conflict",
      "מפתח מניעת הכפילות כבר שימש לבקשה אחרת. לא הופק מסמך נוסף.",
    );
  }
  if (existing.state === "completed" && existing.record) {
    return { kind: "replay", record: existing.record as unknown as T };
  }
  if (existing.state === "failed") {
    // claim() re-claims failed entries with the same fingerprint; reaching here
    // means another request re-claimed it concurrently.
    throw new CommercialDocumentError(
      "idempotency_in_progress",
      "בקשה זהה כבר בטיפול. לא הופק מסמך נוסף.",
    );
  }
  throw new CommercialDocumentError(
    "idempotency_in_progress",
    "בקשה זהה כבר בטיפול או שהסתיימה ללא תוצאה מתועדת. לא הופק מסמך נוסף.",
  );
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
