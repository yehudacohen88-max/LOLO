import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Delivery status ingestion for email / SMS / WhatsApp provider callbacks.
 * Maps provider events to one normalized status and keeps the latest status
 * per provider message id. Recipient addresses are never stored here.
 */

export type DeliveryStatus =
  | "queued"
  | "sent"
  | "delivered"
  | "read"
  | "bounced"
  | "complained"
  | "failed";

export type DeliveryUpdate = {
  provider: string;
  providerMessageId: string;
  status: DeliveryStatus;
  occurredAt: string | null;
};

const RESEND_EVENTS: Record<string, DeliveryStatus> = {
  "email.sent": "sent",
  "email.delivered": "delivered",
  "email.delivery_delayed": "queued",
  "email.bounced": "bounced",
  "email.complained": "complained",
  "email.failed": "failed",
};

const PHONE_STATUSES: Record<string, DeliveryStatus> = {
  accepted: "queued",
  queued: "queued",
  sent: "sent",
  delivered: "delivered",
  read: "read",
  undelivered: "failed",
  failed: "failed",
};

function str(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

/** Resend webhook payload: { type, created_at, data: { email_id } }. */
export function parseResendWebhook(payload: unknown): DeliveryUpdate | null {
  const row = (payload ?? {}) as Record<string, unknown>;
  const status = RESEND_EVENTS[str(row.type)];
  const data = (row.data ?? {}) as Record<string, unknown>;
  const id = str(data.email_id) || str(data.id);
  if (!status || !id) {
    return null;
  }
  return { provider: "resend", providerMessageId: id, status, occurredAt: str(row.created_at) || null };
}

/** Generic Israeli SMS provider callback: { message_id | id, status }. */
export function parseSmsCallback(payload: unknown, provider = "sms"): DeliveryUpdate | null {
  const row = (payload ?? {}) as Record<string, unknown>;
  const id = str(row.message_id) || str(row.messageId) || str(row.id);
  const status = PHONE_STATUSES[str(row.status).toLowerCase()];
  if (!id || !status) {
    return null;
  }
  return { provider, providerMessageId: id, status, occurredAt: str(row.timestamp) || null };
}

/** WhatsApp Business Cloud webhook: entry[].changes[].value.statuses[]. */
export function parseWhatsAppWebhook(payload: unknown): DeliveryUpdate[] {
  const out: DeliveryUpdate[] = [];
  const row = (payload ?? {}) as { entry?: Array<{ changes?: Array<{ value?: { statuses?: unknown[] } }> }> };
  for (const entry of row.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const item of change.value?.statuses ?? []) {
        const status = (item ?? {}) as Record<string, unknown>;
        const id = str(status.id);
        const mapped = PHONE_STATUSES[str(status.status).toLowerCase()];
        if (id && mapped) {
          const ts = str(status.timestamp);
          out.push({
            provider: "whatsapp",
            providerMessageId: id,
            status: mapped,
            occurredAt: /^\d+$/.test(ts) ? new Date(Number(ts) * 1000).toISOString() : null,
          });
        }
      }
    }
  }
  return out;
}

const RANK: Record<DeliveryStatus, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  bounced: 4,
  complained: 4,
  failed: 4,
};

export class DeliveryStatusStore {
  private readonly rows = new Map<string, DeliveryUpdate>();

  /** Idempotent: a duplicate or older status never moves a message backwards. */
  apply(update: DeliveryUpdate) {
    const key = `${update.provider}|${update.providerMessageId}`;
    const current = this.rows.get(key);
    if (current && RANK[current.status] >= RANK[update.status]) {
      return { ...current, changed: false };
    }
    this.rows.set(key, { ...update });
    return { ...update, changed: true };
  }

  get(provider: string, providerMessageId: string) {
    const row = this.rows.get(`${provider}|${providerMessageId}`);
    return row ? { ...row } : null;
  }
}

/** Verifies a hex HMAC-SHA256 signature over the raw body, constant time. */
export function verifyHmacSignature(rawBody: string, signature: string | null, secret: string | null) {
  if (!secret || !signature) {
    return false;
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const given = signature.replace(/^sha256=/, "").trim().toLowerCase();
  if (given.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));
}
