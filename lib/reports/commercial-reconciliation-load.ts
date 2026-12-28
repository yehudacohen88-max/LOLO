import "server-only";
import { EMPTY_SETTLEMENT_POLICY, type SettlementPolicy } from "@/lib/settlements/policy";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import {
  buildCommercialReconciliationReport,
  type CommercialReport,
  type ReportDocument,
  type ReportGift,
  type ReportLateException,
  type ReportPaidOrder,
  type ReportRedemption,
  type ReportSettlementLine,
  type ReportVoucher,
} from "./commercial-reconciliation";

/**
 * Read-only loader for the commercial reconciliation report.
 * Selects only ids, amounts, statuses and business names. Guest names, emails,
 * phones and voucher codes are never selected. Optional tables (documents,
 * late_payment_exceptions, settlement_lines) that are absent are reported as
 * unavailable instead of failing the whole report.
 */

type DbError = { code?: string; message?: string } | null;

export type ReportAvailability = {
  documents: boolean;
  latePaymentExceptions: boolean;
  settlementLines: boolean;
};

function missingRelation(error: DbError) {
  if (!error) return false;
  const message = (error.message ?? "").toLowerCase();
  return (
    error.code === "42P01" ||
    error.code === "PGRST205" ||
    message.includes("does not exist") ||
    message.includes("schema cache")
  );
}

async function pages<T>(
  load: (from: number, to: number) => PromiseLike<{ data: unknown; error: DbError }>,
): Promise<{ rows: T[]; missing: boolean }> {
  const rows: T[] = [];
  for (let page = 0; page < 50; page += 1) {
    const { data, error } = await load(page * 1000, page * 1000 + 999);
    if (error) {
      if (missingRelation(error)) {
        return { rows: [], missing: true };
      }
      throw new Error("commercial_report_load_failed");
    }
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < 1000) break;
  }
  return { rows, missing: false };
}

function num(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function nullableNum(value: unknown) {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readPolicy(): Promise<SettlementPolicy> {
  const supabase = getSupabaseServiceClient();
  const { data, error } = await supabase
    .from("platform_settings")
    .select("default_commission_percent, default_payment_terms_days, money_rounding")
    .eq("id", "default")
    .maybeSingle();
  if (error || !data) {
    return EMPTY_SETTLEMENT_POLICY;
  }
  const row = data as Record<string, unknown>;
  return {
    rounding: typeof row.money_rounding === "string" && row.money_rounding ? row.money_rounding : null,
    fallbackCommissionPercent: nullableNum(row.default_commission_percent),
    fallbackPaymentTermsDays:
      row.default_payment_terms_days == null ? null : Number(row.default_payment_terms_days),
  };
}

export async function loadCommercialReconciliationReport(): Promise<{
  report: CommercialReport;
  availability: ReportAvailability;
}> {
  const supabase = getSupabaseServiceClient();

  const vouchersRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("vouchers")
      .select(
        "id, gift_id, event_id, event_title, gift_title, store_id, store_name, amount, remaining_amount, status, issued_at, demo_only",
      )
      .order("issued_at", { ascending: true })
      .range(from, to),
  );
  const vouchers: ReportVoucher[] = vouchersRaw.rows.map((row) => ({
    id: String(row.id),
    giftId: String(row.gift_id),
    eventId: String(row.event_id ?? ""),
    eventTitle: String(row.event_title ?? ""),
    giftTitle: String(row.gift_title ?? ""),
    storeId: row.store_id == null ? null : String(row.store_id),
    storeName: String(row.store_name ?? ""),
    amount: num(row.amount),
    remainingAmount: num(row.remaining_amount),
    status: String(row.status ?? ""),
    issuedAt: String(row.issued_at ?? ""),
    demoOnly: typeof row.demo_only === "boolean" ? row.demo_only : null,
  }));

  const ordersRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("orders")
      .select("id, payment_status, payment_provider, payment_reference, paid_at, created_at")
      .eq("payment_status", "paid")
      .range(from, to),
  );
  const orderById = new Map(ordersRaw.rows.map((row) => [String(row.id), row]));
  const paidOrders: ReportPaidOrder[] = [];
  if (orderById.size > 0) {
    const items = await pages<Record<string, unknown>>((from, to) =>
      supabase.from("order_items").select("order_id, gift_id, amount").range(from, to),
    );
    for (const item of items.rows) {
      const order = orderById.get(String(item.order_id));
      if (!order) continue;
      paidOrders.push({
        orderId: String(order.id),
        giftId: String(item.gift_id),
        amount: num(item.amount),
        paymentStatus: String(order.payment_status ?? ""),
        paidAt: (order.paid_at as string | null) ?? null,
        createdAt: (order.created_at as string | null) ?? null,
      });
    }
  }

  const redemptionsRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("redemptions")
      .select(
        "id, voucher_id, store_id, amount, redeemed_at, commission_percent_snapshot, settlement_status",
      )
      .range(from, to),
  );
  const redemptions: ReportRedemption[] = redemptionsRaw.rows.map((row) => ({
    id: String(row.id),
    voucherId: String(row.voucher_id),
    storeId: String(row.store_id ?? ""),
    amount: num(row.amount),
    redeemedAt: String(row.redeemed_at ?? ""),
    commissionPercentSnapshot: nullableNum(row.commission_percent_snapshot),
    settlementStatus: row.settlement_status == null ? null : String(row.settlement_status),
  }));

  const documentsRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("documents")
      .select("id, order_id, settlement_id, kind, external_id, status, simulated")
      .range(from, to),
  );
  const documents: ReportDocument[] = documentsRaw.rows.map((row) => ({
    id: String(row.id),
    orderId: row.order_id == null ? null : String(row.order_id),
    settlementId: row.settlement_id == null ? null : String(row.settlement_id),
    kind: String(row.kind ?? ""),
    externalId: String(row.external_id ?? ""),
    status: String(row.status ?? ""),
    simulated: row.simulated === true,
  }));

  const exceptionsRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("late_payment_exceptions")
      .select("id, gift_id, voucher_id, order_id, amount, status")
      .range(from, to),
  );
  const lateExceptions: ReportLateException[] = exceptionsRaw.rows.map((row) => ({
    id: String(row.id),
    giftId: String(row.gift_id),
    voucherId: String(row.voucher_id),
    orderId: String(row.order_id),
    amount: num(row.amount),
    status: String(row.status ?? ""),
  }));

  const linesRaw = await pages<Record<string, unknown>>((from, to) =>
    supabase
      .from("settlement_lines")
      .select("redemption_id, settlement_id, commission_amount, payable_amount, commission_percent")
      .range(from, to),
  );
  const settlementLines: ReportSettlementLine[] = linesRaw.rows.map((row) => ({
    redemptionId: String(row.redemption_id),
    settlementId: String(row.settlement_id),
    commissionAmount: num(row.commission_amount),
    payableAmount: num(row.payable_amount),
    commissionPercent: num(row.commission_percent),
  }));

  const giftIds = [...new Set([...vouchers.map((v) => v.giftId), ...paidOrders.map((o) => o.giftId)])];
  const gifts: ReportGift[] = [];
  if (giftIds.length > 0) {
    const giftsRaw = await supabase
      .from("event_gifts")
      .select("id, event_id, title, store_id, store_name")
      .in("id", giftIds.slice(0, 1000));
    const eventIds = new Set<string>();
    const giftRows = (giftsRaw.error ? [] : (giftsRaw.data ?? [])) as Array<Record<string, unknown>>;
    for (const row of giftRows) eventIds.add(String(row.event_id));
    const titles = new Map<string, string>();
    if (eventIds.size > 0) {
      const events = await supabase.from("events").select("id, title").in("id", [...eventIds]);
      for (const row of (events.error ? [] : (events.data ?? [])) as Array<Record<string, unknown>>) {
        titles.set(String(row.id), String(row.title ?? ""));
      }
    }
    for (const row of giftRows) {
      gifts.push({
        id: String(row.id),
        eventId: String(row.event_id ?? ""),
        eventTitle: titles.get(String(row.event_id)) ?? "",
        title: String(row.title ?? ""),
        storeId: row.store_id == null ? null : String(row.store_id),
        storeName: String(row.store_name ?? ""),
      });
    }
  }

  const policy = await readPolicy();
  const report = buildCommercialReconciliationReport({
    gifts,
    paidOrders,
    vouchers,
    redemptions,
    documents,
    lateExceptions,
    settlementLines,
    policy,
  });
  return {
    report,
    availability: {
      documents: !documentsRaw.missing,
      latePaymentExceptions: !exceptionsRaw.missing,
      settlementLines: !linesRaw.missing,
    },
  };
}

