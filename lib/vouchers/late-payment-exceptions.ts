import "server-only";
import { emitLatePaymentExceptionWriteFailed } from "@/lib/audit/monitor-log";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { roundMoney } from "@/lib/money";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { isUuid } from "@/lib/vouchers/input";
import {
  classifyProviderRefundCapability,
  evaluateLatePaymentReviewTransition,
  type LatePaymentExceptionStatus,
  type LatePaymentReviewAction,
  type ProviderRefundCapability,
} from "@/lib/vouchers/single-voucher-rules";

export class LatePaymentExceptionRecordError extends Error {
  status = 500;
  code = "LATE_PAYMENT_EXCEPTION_RECORD_FAILED";

  constructor(message = "תיעוד חריג התשלום המאוחר נכשל. הפעולה דווחה להתראה מיידית.") {
    super(message);
    this.name = "LatePaymentExceptionRecordError";
  }
}

export type LatePaymentExceptionItem = {
  id: string;
  eventId: string;
  eventTitle: string;
  giftId: string;
  giftTitle: string;
  voucherId: string;
  voucherCode: string;
  storeName: string;
  orderId: string;
  paymentAttemptId: string | null;
  amount: number;
  currency: string;
  paymentProvider: string;
  providerCapability: ProviderRefundCapability;
  status: LatePaymentExceptionStatus;
  recommendedAction: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  refundId: string | null;
  createdAt: string;
  updatedAt: string;
};

type ExceptionRow = {
  id: string;
  event_id: string;
  gift_id: string;
  voucher_id: string;
  order_id: string;
  payment_attempt_id: string | null;
  amount: number | string;
  currency: string;
  payment_provider: string;
  provider_capability: ProviderRefundCapability;
  status: LatePaymentExceptionStatus;
  recommended_action: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  refund_id: string | null;
  created_at: string;
  updated_at: string;
};

function isMissingExceptionsTable(error: { code?: string; message?: string } | null) {
  if (!error) return false;
  const code = error.code ?? "";
  return code === "42P01" || code === "PGRST205" || code === "PGRST204";
}

/**
 * Called whenever an order settles as paid (confirm or webhook).
 * If any gift in the order already has a non-cancelled voucher, creates an idempotent
 * late_payment_exceptions record (keyed by order_id + gift_id) so zero money is orphaned
 * and no second voucher is ever issued.
 */
export async function recordLatePaymentExceptionsForOrder(
  orderId: string,
  options?: {
    client?: ReturnType<typeof getSupabaseServiceClient>;
    fetchImpl?: typeof fetch;
  },
): Promise<{
  created: number;
}> {
  if (!isUuid(orderId)) {
    return { created: 0 };
  }
  const supabase = options?.client ?? getSupabaseServiceClient();
  const alertOpts = options?.fetchImpl ? { fetchImpl: options.fetchImpl } : undefined;

  const { data: order, error: orderError } = await supabase
    .from("orders")
    .select("id, event_id, payment_status, payment_provider, paid_at")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) {
    emitLatePaymentExceptionWriteFailed(
      { orderId, errorCode: orderError.code, reason: "unavailable" },
      alertOpts,
    );
    throw new LatePaymentExceptionRecordError();
  }
  if (!order || order.payment_status !== "paid") {
    return { created: 0 };
  }

  const { data: items, error: itemsError } = await supabase
    .from("order_items")
    .select("gift_id, amount")
    .eq("order_id", orderId);

  if (itemsError) {
    emitLatePaymentExceptionWriteFailed(
      { orderId, errorCode: itemsError.code, reason: "unavailable" },
      alertOpts,
    );
    throw new LatePaymentExceptionRecordError();
  }
  if (!items || items.length === 0) {
    return { created: 0 };
  }

  const giftIds = [...new Set(items.map((item) => String(item.gift_id)))];
  const { data: vouchers, error: vouchersError } = await supabase
    .from("vouchers")
    .select("id, gift_id, status, issued_at")
    .eq("event_id", order.event_id)
    .in("gift_id", giftIds)
    .neq("status", "CANCELLED");

  if (vouchersError) {
    if (isMissingExceptionsTable(vouchersError)) {
      return { created: 0 };
    }
    emitLatePaymentExceptionWriteFailed(
      { orderId, errorCode: vouchersError.code, reason: "unavailable" },
      alertOpts,
    );
    throw new LatePaymentExceptionRecordError();
  }
  if (!vouchers || vouchers.length === 0) {
    return { created: 0 };
  }

  const activeVoucherByGift = new Map<string, { id: string; issuedAt: string }>();
  for (const v of vouchers) {
    activeVoucherByGift.set(String(v.gift_id), {
      id: String(v.id),
      issuedAt: String(v.issued_at),
    });
  }

  const { data: attempt } = await supabase
    .from("payment_attempts")
    .select("id")
    .eq("order_id", orderId)
    .eq("status", "succeeded")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const provider = String(order.payment_provider ?? "demo").trim() || "demo";
  const { capability, recommendedAction } = classifyProviderRefundCapability(provider);

  let created = 0;
  for (const item of items) {
    const giftId = String(item.gift_id);
    const voucher = activeVoucherByGift.get(giftId);
    if (!voucher) {
      continue;
    }

    const amount = roundMoney(Number(item.amount) || 0);
    if (!(amount > 0)) {
      continue;
    }

    let inserted: Array<{ id: string }> | null = null;
    let insertError: { code?: string; message?: string } | null = null;
    try {
      const res = await supabase
        .from("late_payment_exceptions")
        .upsert(
          {
            event_id: order.event_id,
            gift_id: giftId,
            voucher_id: voucher.id,
            order_id: order.id,
            payment_attempt_id: attempt?.id ?? null,
            amount,
            currency: "ILS",
            payment_provider: provider,
            provider_capability: capability,
            status: "pending_review",
            recommended_action: recommendedAction,
          },
          { onConflict: "order_id,gift_id", ignoreDuplicates: true },
        )
        .select("id");
      inserted = (res.data as Array<{ id: string }> | null) ?? null;
      insertError = res.error;
    } catch {
      emitLatePaymentExceptionWriteFailed(
        {
          orderId: order.id,
          giftId,
          voucherId: voucher.id,
          reason: "exception",
        },
        alertOpts,
      );
      throw new LatePaymentExceptionRecordError();
    }

    if (insertError) {
      emitLatePaymentExceptionWriteFailed(
        {
          orderId: order.id,
          giftId,
          voucherId: voucher.id,
          errorCode: insertError.code,
          reason: isMissingExceptionsTable(insertError) ? "unconfigured" : "rejected",
        },
        alertOpts,
      );
      throw new LatePaymentExceptionRecordError();
    }

    if (inserted && inserted.length > 0) {
      created += 1;
      await recordSensitiveAudit({
        actor: auditActor("anonymous"),
        action: AUDIT_ACTIONS.latePaymentExceptionCreated,
        subject: auditSubject("order", order.id),
        metadata: {
          exceptionId: inserted[0].id,
          eventId: order.event_id,
          giftId,
          voucherId: voucher.id,
          amount,
          providerCapability: capability,
        },
      });
    }
  }

  return { created };
}

export async function listLatePaymentExceptions(filter?: {
  status?: LatePaymentExceptionStatus;
  eventId?: string;
}): Promise<{ ready: boolean; items: LatePaymentExceptionItem[] }> {
  const supabase = getSupabaseServiceClient();
  let query = supabase
    .from("late_payment_exceptions")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);

  if (filter?.status) {
    query = query.eq("status", filter.status);
  }
  if (filter?.eventId && isUuid(filter.eventId)) {
    query = query.eq("event_id", filter.eventId);
  }

  const { data, error } = await query;
  if (error) {
    if (isMissingExceptionsTable(error)) {
      return { ready: false, items: [] };
    }
    throw new Error("לא ניתן לטעון את רשימת חריגי התשלומים המאוחרים.");
  }

  const rows = (data ?? []) as ExceptionRow[];
  if (rows.length === 0) {
    return { ready: true, items: [] };
  }

  const voucherIds = [...new Set(rows.map((r) => r.voucher_id))];
  const { data: vouchers } = await supabase
    .from("vouchers")
    .select("id, code, event_title, gift_title, store_name")
    .in("id", voucherIds);

  const voucherMap = new Map(
    (vouchers ?? []).map((v) => [
      String(v.id),
      {
        code: String(v.code ?? ""),
        eventTitle: String(v.event_title ?? ""),
        giftTitle: String(v.gift_title ?? ""),
        storeName: String(v.store_name ?? ""),
      },
    ]),
  );

  return {
    ready: true,
    items: rows.map((row) => {
      const v = voucherMap.get(row.voucher_id);
      return {
        id: row.id,
        eventId: row.event_id,
        eventTitle: v?.eventTitle || "אירוע",
        giftId: row.gift_id,
        giftTitle: v?.giftTitle || "מתנה",
        voucherId: row.voucher_id,
        voucherCode: v?.code || "",
        storeName: v?.storeName || "",
        orderId: row.order_id,
        paymentAttemptId: row.payment_attempt_id,
        amount: roundMoney(Number(row.amount) || 0),
        currency: row.currency,
        paymentProvider: row.payment_provider,
        providerCapability: row.provider_capability,
        status: row.status,
        recommendedAction: row.recommended_action,
        reviewedBy: row.reviewed_by,
        reviewedAt: row.reviewed_at,
        reviewNote: row.review_note,
        refundId: row.refund_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }),
  };
}

export async function reviewLatePaymentException(input: {
  id: string;
  action: LatePaymentReviewAction;
  reviewNote: string;
  reviewedBy: string;
  executeLiveRefund?: boolean;
}): Promise<
  | { ok: true; item: ExceptionRow }
  | { ok: false; status: number; code: string; error: string }
> {
  if (!isUuid(input.id)) {
    return { ok: false, status: 400, code: "INVALID_ID", error: "מזהה החריג אינו תקין." };
  }

  const supabase = getSupabaseServiceClient();
  const { data: current, error: loadError } = await supabase
    .from("late_payment_exceptions")
    .select("*")
    .eq("id", input.id)
    .maybeSingle();

  if (loadError) {
    if (isMissingExceptionsTable(loadError)) {
      return {
        ok: false,
        status: 503,
        code: "SCHEMA_MISSING",
        error: "טבלת חריגי התשלומים עדיין לא הופעלה.",
      };
    }
    return { ok: false, status: 500, code: "DB_ERROR", error: "לא ניתן לטעון את החריג." };
  }

  if (!current) {
    return { ok: false, status: 404, code: "NOT_FOUND", error: "החריג לא נמצא." };
  }

  const row = current as ExceptionRow;
  const decision = evaluateLatePaymentReviewTransition({
    currentStatus: row.status,
    targetAction: input.action,
    reviewNote: input.reviewNote,
    executeLiveRefund: input.executeLiveRefund,
    liveRefundProviderConfigured: false,
  });

  if (!decision.ok) {
    return decision;
  }

  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from("late_payment_exceptions")
    .update({
      status: decision.nextStatus,
      reviewed_by: input.reviewedBy,
      reviewed_at: now,
      review_note: decision.note,
    })
    .eq("id", input.id)
    .select("*")
    .single();

  if (updateError || !updated) {
    return { ok: false, status: 500, code: "UPDATE_FAILED", error: "עדכון החריג נכשל." };
  }

  return { ok: true, item: updated as ExceptionRow };
}
