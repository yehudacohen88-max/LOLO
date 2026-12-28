import {
  IdempotencyStoreError,
  type IdempotencyClaim,
  type IdempotencyEntry,
  type IdempotencyState,
  type IdempotencyStore,
} from "./store";
import { sha256Hex } from "./store";

/**
 * Durable idempotency store backed by the existing public.notification_messages
 * table. No schema change is required:
 *
 * - The existing UNIQUE constraint notification_messages_idempotency
 *   (event_type, entity_id, recipient, channel) makes the claim atomic.
 * - Ledger rows are namespaced by recipient = 'lolo-idempotency-ledger' and
 *   entity_id = sha256(key), so they never collide with real send-log rows
 *   (whose recipient is an email address or phone number).
 * - event_type 'refund', channel 'email', provider 'lolo-idempotency' and
 *   simulated = true satisfy the existing CHECK constraints.
 * - status: queued = pending, sent_simulated = completed, failed = failed.
 * - body holds the fingerprint; provider_response holds the stored result.
 *
 * Ledger rows carry related_order_id = null and are excluded from the admin
 * notification list.
 */

export const IDEMPOTENCY_LEDGER_RECIPIENT = "lolo-idempotency-ledger";
const LEDGER_EVENT_TYPE = "refund";
const LEDGER_CHANNEL = "email";
const LEDGER_PROVIDER = "lolo-idempotency";

type LedgerRow = {
  id: string;
  status: string;
  body: string;
  provider_response: string | null;
};

type QueryResult = { data: unknown; error: { code?: string; message?: string } | null };

export type LedgerFilter = PromiseLike<QueryResult> & {
  eq(column: string, value: string): LedgerFilter;
  select(columns: string): LedgerFilter;
};

export type LedgerTableClient = {
  from(table: "notification_messages"): {
    insert(row: Record<string, unknown>): { select(columns: string): PromiseLike<QueryResult> };
    select(columns: string): LedgerFilter;
    update(row: Record<string, unknown>): LedgerFilter;
  };
};

function stateOf(status: string): IdempotencyState {
  if (status === "sent_simulated") return "completed";
  if (status === "failed") return "failed";
  return "pending";
}

function entryOf(row: LedgerRow): IdempotencyEntry {
  let result: unknown = null;
  if (row.provider_response) {
    try {
      result = JSON.parse(row.provider_response);
    } catch {
      result = null;
    }
  }
  return { fingerprint: row.body, state: stateOf(row.status), result };
}

function storeError(error: { code?: string; message?: string }) {
  console.error("[LOLO] idempotency ledger query failed", { code: error.code });
  return new IdempotencyStoreError(
    "idempotency_store_unavailable",
    "אחסון מניעת הכפילויות אינו זמין. הפעולה נעצרה.",
  );
}

export class SupabaseIdempotencyStore implements IdempotencyStore {
  readonly durable = true;
  readonly kind = "supabase";
  private readonly client: LedgerTableClient;

  constructor(client: LedgerTableClient) {
    this.client = client;
  }

  private entityId(key: string) {
    return "idem:" + sha256Hex(key);
  }

  private scoped(filter: LedgerFilter, key: string) {
    return filter
      .eq("event_type", LEDGER_EVENT_TYPE)
      .eq("channel", LEDGER_CHANNEL)
      .eq("recipient", IDEMPOTENCY_LEDGER_RECIPIENT)
      .eq("entity_id", this.entityId(key));
  }

  private async readRow(key: string): Promise<LedgerRow | null> {
    const { data, error } = await this.scoped(
      this.client.from("notification_messages").select("id, status, body, provider_response"),
      key,
    );
    if (error) throw storeError(error);
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as LedgerRow[];
    return rows[0] ?? null;
  }

  async read(key: string) {
    const row = await this.readRow(key);
    return row ? entryOf(row) : null;
  }

  private async insertClaim(key: string, fingerprint: string) {
    const { error } = await this.client
      .from("notification_messages")
      .insert({
        locale: "he",
        event_type: LEDGER_EVENT_TYPE,
        entity_id: this.entityId(key),
        recipient: IDEMPOTENCY_LEDGER_RECIPIENT,
        channel: LEDGER_CHANNEL,
        status: "queued",
        provider: LEDGER_PROVIDER,
        simulated: true,
        subject: "idempotency-ledger",
        body: fingerprint,
        provider_response: null,
        related_order_id: null,
      })
      .select("id");
    return error;
  }

  async claim(key: string, fingerprint: string): Promise<IdempotencyClaim> {
    const error = await this.insertClaim(key, fingerprint);
    if (!error) {
      return { claimed: true };
    }
    if (error.code !== "23505") {
      throw storeError(error);
    }
    const existing = await this.readRow(key);
    if (!existing) {
      throw storeError({ code: "ledger_row_missing_after_conflict" });
    }
    if (existing.status === "failed" && existing.body === fingerprint) {
      // Re-claim a failed attempt, only while it is still failed.
      const { data, error: updateError } = await this.scoped(
        this.client.from("notification_messages").update({ status: "queued", provider_response: null }),
        key,
      )
        .eq("status", "failed")
        .select("id");
      if (updateError) throw storeError(updateError);
      const updated = Array.isArray(data) ? data : [];
      if (updated.length === 1) {
        return { claimed: true };
      }
      const again = await this.readRow(key);
      if (!again) throw storeError({ code: "ledger_row_missing_after_reclaim" });
      return { claimed: false, existing: entryOf(again) };
    }
    return { claimed: false, existing: entryOf(existing) };
  }

  async complete(key: string, fingerprint: string, result: unknown) {
    const { data, error } = await this.scoped(
      this.client.from("notification_messages").update({
        status: "sent_simulated",
        body: fingerprint,
        provider_response: JSON.stringify(result ?? null),
      }),
      key,
    ).select("id");
    if (error) throw storeError(error);
    if (!Array.isArray(data) || data.length !== 1) {
      throw storeError({ code: "ledger_complete_missed" });
    }
  }

  async fail(key: string, fingerprint: string) {
    const { error } = await this.scoped(
      this.client.from("notification_messages").update({ status: "failed" }),
      key,
    )
      .eq("status", "queued")
      .eq("body", fingerprint)
      .select("id");
    if (error) throw storeError(error);
  }
}

export async function createSupabaseIdempotencyStore(): Promise<IdempotencyStore> {
  const { getSupabaseServiceClient } = await import("@/lib/supabase/server");
  return new SupabaseIdempotencyStore(getSupabaseServiceClient() as unknown as LedgerTableClient);
}
