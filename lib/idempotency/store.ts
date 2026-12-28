import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Durable idempotency store shared by the commercial document adapter and the
 * email / SMS / WhatsApp connectors.
 *
 * A claim is written BEFORE the provider is called and completed AFTER the
 * provider confirms. Because the claim lives outside process memory, a replay
 * of the same key after a server restart is recognised and never produces a
 * second provider call.
 *
 * States:
 * - pending:   claimed, provider outcome not yet recorded. A replay fails
 *              closed (idempotency_in_progress) instead of calling the provider.
 * - completed: provider confirmed; the stored result is replayed.
 * - failed:    provider call failed before any confirmation; a retry may
 *              re-claim the key.
 */

export type IdempotencyState = "pending" | "completed" | "failed";

export type IdempotencyEntry = {
  fingerprint: string;
  state: IdempotencyState;
  result: unknown;
};

export type IdempotencyClaim =
  | { claimed: true }
  | { claimed: false; existing: IdempotencyEntry };

export interface IdempotencyStore {
  /** True only when entries survive a process restart. */
  readonly durable: boolean;
  readonly kind: string;
  read(key: string): Promise<IdempotencyEntry | null>;
  /** Atomically creates a pending entry unless the key already exists. */
  claim(key: string, fingerprint: string): Promise<IdempotencyClaim>;
  complete(key: string, fingerprint: string, result: unknown): Promise<void>;
  /** Marks a pending claim as failed so a later retry can proceed. */
  fail(key: string, fingerprint: string): Promise<void>;
}

export class IdempotencyStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "IdempotencyStoreError";
    this.code = code;
  }
}

function clone(entry: IdempotencyEntry): IdempotencyEntry {
  return JSON.parse(JSON.stringify(entry)) as IdempotencyEntry;
}

/** Process-memory store. NOT durable: only for sandbox use outside a server runtime. */
export class MemoryIdempotencyStore implements IdempotencyStore {
  readonly durable = false;
  readonly kind = "memory";
  private readonly rows = new Map<string, IdempotencyEntry>();

  async read(key: string) {
    const row = this.rows.get(key);
    return row ? clone(row) : null;
  }

  async claim(key: string, fingerprint: string): Promise<IdempotencyClaim> {
    const row = this.rows.get(key);
    if (row && row.state !== "failed") {
      return { claimed: false, existing: clone(row) };
    }
    if (row && row.fingerprint !== fingerprint) {
      return { claimed: false, existing: clone(row) };
    }
    this.rows.set(key, { fingerprint, state: "pending", result: null });
    return { claimed: true };
  }

  async complete(key: string, fingerprint: string, result: unknown) {
    this.rows.set(key, { fingerprint, state: "completed", result: JSON.parse(JSON.stringify(result ?? null)) });
  }

  async fail(key: string, fingerprint: string) {
    const row = this.rows.get(key);
    if (row && row.state === "pending") {
      this.rows.set(key, { fingerprint, state: "failed", result: null });
    }
  }
}

/**
 * File-backed durable store for tests and single-host tooling. Each mutation
 * rewrites the file atomically (temp file + rename), and every read comes from
 * disk, so a brand-new instance pointed at the same file sees earlier entries.
 */
export class FileIdempotencyStore implements IdempotencyStore {
  readonly durable = true;
  readonly kind = "file";
  private readonly file: string;

  constructor(file: string) {
    this.file = file;
  }

  private load(): Record<string, IdempotencyEntry> {
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, IdempotencyEntry>;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return {};
      }
      throw new IdempotencyStoreError("idempotency_store_unreadable", "Idempotency store file is unreadable.");
    }
  }

  private save(rows: Record<string, IdempotencyEntry>) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(rows));
    renameSync(tmp, this.file);
  }

  async read(key: string) {
    const row = this.load()[key];
    return row ? clone(row) : null;
  }

  async claim(key: string, fingerprint: string): Promise<IdempotencyClaim> {
    const rows = this.load();
    const row = rows[key];
    if (row && row.state !== "failed") {
      return { claimed: false, existing: clone(row) };
    }
    if (row && row.fingerprint !== fingerprint) {
      return { claimed: false, existing: clone(row) };
    }
    rows[key] = { fingerprint, state: "pending", result: null };
    this.save(rows);
    return { claimed: true };
  }

  async complete(key: string, fingerprint: string, result: unknown) {
    const rows = this.load();
    rows[key] = { fingerprint, state: "completed", result: JSON.parse(JSON.stringify(result ?? null)) };
    this.save(rows);
  }

  async fail(key: string, fingerprint: string) {
    const rows = this.load();
    const row = rows[key];
    if (row && row.state === "pending") {
      rows[key] = { fingerprint, state: "failed", result: null };
      this.save(rows);
    }
  }
}

export type EnvLike = Record<string, string | undefined>;

/** Server / production runtime: a volatile in-memory store is never acceptable. */
export function requiresDurableIdempotency(env: EnvLike = process.env) {
  return (
    env.NODE_ENV === "production" ||
    env.VERCEL === "1" ||
    env.VERCEL_ENV === "production" ||
    env.VERCEL_ENV === "preview"
  );
}

export function supabaseIdempotencyConfigured(env: EnvLike = process.env) {
  return Boolean((env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim()) && Boolean((env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim());
}

export type SupabaseStoreFactory = () => Promise<IdempotencyStore>;

let supabaseFactoryOverride: SupabaseStoreFactory | null = null;

/** Test hook: replace the Supabase-backed store factory. */
export function setSupabaseIdempotencyStoreFactoryForTest(factory: SupabaseStoreFactory | null) {
  supabaseFactoryOverride = factory;
}

async function defaultSupabaseFactory(): Promise<IdempotencyStore> {
  const mod = await import("./supabase-store");
  return mod.createSupabaseIdempotencyStore();
}

/**
 * Default store resolution:
 * - Supabase configured: durable Supabase-backed store (existing
 *   public.notification_messages table, no migration).
 * - Otherwise, in a server / production runtime: fail closed.
 * - Otherwise (local sandbox / unit tests): process memory.
 */
export async function resolveDefaultIdempotencyStore(env: EnvLike = process.env): Promise<IdempotencyStore> {
  if (supabaseIdempotencyConfigured(env)) {
    return (supabaseFactoryOverride ?? defaultSupabaseFactory)();
  }
  if (requiresDurableIdempotency(env)) {
    throw new IdempotencyStoreError(
      "idempotency_store_not_durable",
      "אין אחסון עמיד למניעת כפילויות. הפעולה נעצרה.",
    );
  }
  return new MemoryIdempotencyStore();
}

/** Refuses a non-durable store in a server / production runtime. */
export function assertStoreAllowed(store: IdempotencyStore, env: EnvLike = process.env) {
  if (!store.durable && requiresDurableIdempotency(env)) {
    throw new IdempotencyStoreError(
      "idempotency_store_not_durable",
      "אחסון מניעת הכפילויות אינו עמיד להפעלה מחדש. הפעולה נעצרה.",
    );
  }
  return store;
}

export function sha256Hex(value: string) {
  return createHash("sha256").update(value).digest("hex");
}
