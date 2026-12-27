import "server-only";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import {
  isSimulatedPayment,
  type PaidSlice,
} from "@/lib/vouchers/demo-funding";
import {
  reconcileStoreVoucher,
  type GiftVoucherReconciliation,
  type ReconciliationPaidOrder,
  type ReconciliationVoucher,
} from "@/lib/vouchers/reconciliation";

/**
 * Read-only loader for voucher reconciliation. Uses only columns that already
 * exist in Production (orders.paid_at and vouchers.demo_only are optional and
 * fall back safely when absent). Never selects guest names, emails or phones.
 */

type OrderRow = {
  id: string;
  payment_status: string;
  payment_provider?: string | null;
  payment_reference?: string | null;
  paid_at?: string | null;
  created_at: string;
};

type ItemRow = { order_id: string; gift_id: string; amount: number | string };

type VoucherRow = {
  id: string;
  gift_id: string;
  store_id: string | null;
  amount: number | string;
  remaining_amount: number | string;
  status: string;
  issued_at: string;
  store_name: string | null;
  demo_only?: boolean | null;
};

type GiftRow = {
  id: string;
  title: string | null;
  store_id: string | null;
  store_name: string | null;
};

function missingColumn(error: { code?: string; message?: string } | null, column: string) {
  if (!error) {
    return false;
  }
  const message = (error.message ?? "").toLowerCase();
  return (
    (error.code === "42703" || error.code === "PGRST204") &&
    message.includes(column.toLowerCase())
  );
}

async function loadOrders(eventIds: string[]) {
  const supabase = getSupabaseServiceClient();
  const full = await supabase
    .from("orders")
    .select("id, event_id, payment_status, payment_provider, payment_reference, paid_at, created_at")
    .in("event_id", eventIds)
    .eq("payment_status", "paid");
  if (!full.error) {
    return { rows: (full.data ?? []) as Array<OrderRow & { event_id: string }>, providerKnown: true };
  }
  if (!missingColumn(full.error, "paid_at") && !missingColumn(full.error, "payment_provider")) {
    throw new Error(full.error.message);
  }
  const withoutPaidAt = await supabase
    .from("orders")
    .select("id, event_id, payment_status, payment_provider, payment_reference, created_at")
    .in("event_id", eventIds)
    .eq("payment_status", "paid");
  if (!withoutPaidAt.error) {
    return {
      rows: (withoutPaidAt.data ?? []) as Array<OrderRow & { event_id: string }>,
      providerKnown: true,
    };
  }
  if (!missingColumn(withoutPaidAt.error, "payment_provider")) {
    throw new Error(withoutPaidAt.error.message);
  }
  const plain = await supabase
    .from("orders")
    .select("id, event_id, payment_status, created_at")
    .in("event_id", eventIds)
    .eq("payment_status", "paid");
  if (plain.error) {
    throw new Error(plain.error.message);
  }
  return { rows: (plain.data ?? []) as Array<OrderRow & { event_id: string }>, providerKnown: false };
}

async function loadVouchers(eventIds: string[]) {
  const supabase = getSupabaseServiceClient();
  const columns =
    "id, event_id, gift_id, store_id, amount, remaining_amount, status, issued_at, store_name";
  const flagged = await supabase
    .from("vouchers")
    .select(`${columns}, demo_only`)
    .in("event_id", eventIds);
  if (!flagged.error) {
    return (flagged.data ?? []) as Array<VoucherRow & { event_id: string }>;
  }
  if (!missingColumn(flagged.error, "demo_only")) {
    throw new Error(flagged.error.message);
  }
  const plain = await supabase.from("vouchers").select(columns).in("event_id", eventIds);
  if (plain.error) {
    throw new Error(plain.error.message);
  }
  return (plain.data ?? []) as Array<VoucherRow & { event_id: string }>;
}

export function buildGiftReconciliations(input: {
  gifts: GiftRow[];
  orders: OrderRow[];
  items: ItemRow[];
  vouchers: VoucherRow[];
  providerKnown: boolean;
}): GiftVoucherReconciliation[] {
  const orderById = new Map(input.orders.map((order) => [String(order.id), order]));
  return input.gifts.map((gift) => {
    const giftId = String(gift.id);
    const giftVouchers = input.vouchers.filter((voucher) => String(voucher.gift_id) === giftId);
    const committed = giftVouchers.filter((voucher) => voucher.status !== "CANCELLED");
    const slices: Array<PaidSlice & { order: OrderRow; amount: number }> = [];
    for (const item of input.items) {
      if (String(item.gift_id) !== giftId) {
        continue;
      }
      const order = orderById.get(String(item.order_id));
      if (!order) {
        continue;
      }
      slices.push({
        order,
        amount: Number(item.amount) || 0,
        paymentStatus: order.payment_status,
        paymentProvider: input.providerKnown ? (order.payment_provider ?? null) : "demo",
        paymentReference: input.providerKnown ? (order.payment_reference ?? null) : "demo-unknown",
      });
    }

    // Compare like with like: a monetary voucher is funded by real payments,
    // a demo voucher by simulated payments. With no voucher yet, use the pool
    // issuance would use (real money first).
    const real = slices.filter((slice) => !isSimulatedPayment(slice));
    const simulated = slices.filter((slice) => isSimulatedPayment(slice));
    let pool = real.length > 0 ? real : simulated;
    let demoOnly = real.length === 0 && simulated.length > 0;
    if (committed.length > 0) {
      const allDemo = committed.every((voucher) => voucher.demo_only === true);
      const anyDemo = committed.some((voucher) => voucher.demo_only === true);
      if (allDemo) {
        pool = simulated;
        demoOnly = true;
      } else if (!anyDemo && (real.length > 0 || simulated.length > 0)) {
        // A voucher issued before the demo guard is stored with demo_only
        // false even when demo payments funded it. Compare it with the pool
        // that actually funded the gift.
        pool = real.length > 0 ? real : simulated;
        demoOnly = real.length === 0;
      } else if (!anyDemo && committed.every((voucher) => voucher.demo_only == null)) {
        // demo_only column absent: every paid contribution counts.
        pool = slices;
      } else {
        pool = real;
        demoOnly = false;
      }
    }

    const paidOrders: ReconciliationPaidOrder[] = pool.map((slice) => ({
      orderId: String(slice.order.id),
      amount: slice.amount,
      paymentStatus: slice.order.payment_status,
      paidAt: slice.order.paid_at ?? null,
      createdAt: slice.order.created_at,
    }));
    const vouchers: ReconciliationVoucher[] = giftVouchers.map((voucher) => ({
      id: String(voucher.id),
      originalAmount: Number(voucher.amount) || 0,
      remainingAmount: Number(voucher.remaining_amount) || 0,
      status: voucher.status,
      issuedAt: voucher.issued_at,
      storeId: voucher.store_id,
      demoOnly: voucher.demo_only ?? null,
    }));
    const result = reconcileStoreVoucher({ paidOrders, vouchers });
    const storeVoucher = committed[0];
    return {
      ...result,
      giftId,
      giftTitle: String(gift.title || "מתנה"),
      storeId: storeVoucher?.store_id ?? gift.store_id ?? null,
      storeName: String(storeVoucher?.store_name || gift.store_name || "").trim(),
      demoOnly,
    };
  });
}

export async function loadEventVoucherReconciliation(
  eventId: string,
): Promise<GiftVoucherReconciliation[]> {
  const supabase = getSupabaseServiceClient();
  const gifts = await supabase
    .from("event_gifts")
    .select("id, title, store_id, store_name")
    .eq("event_id", eventId);
  if (gifts.error) {
    throw new Error(gifts.error.message);
  }
  const giftRows = (gifts.data ?? []) as GiftRow[];
  if (giftRows.length === 0) {
    return [];
  }
  const [orders, vouchers] = await Promise.all([loadOrders([eventId]), loadVouchers([eventId])]);
  let items: ItemRow[] = [];
  if (orders.rows.length > 0) {
    const loaded = await supabase
      .from("order_items")
      .select("order_id, gift_id, amount")
      .in(
        "order_id",
        orders.rows.map((order) => order.id),
      );
    if (loaded.error) {
      throw new Error(loaded.error.message);
    }
    items = (loaded.data ?? []) as ItemRow[];
  }
  return buildGiftReconciliations({
    gifts: giftRows,
    orders: orders.rows,
    items,
    vouchers,
    providerKnown: orders.providerKnown,
  });
}

export type AdminLatePaymentRow = GiftVoucherReconciliation & {
  eventId: string;
  eventTitle: string;
};

/** Admin overview: issued vouchers whose gift received paid contributions afterwards. */
export async function loadAdminLatePaymentReconciliations(): Promise<AdminLatePaymentRow[]> {
  const supabase = getSupabaseServiceClient();
  const vouchers = await supabase
    .from("vouchers")
    .select("event_id, event_title")
    .neq("status", "CANCELLED")
    .order("issued_at", { ascending: false })
    .limit(300);
  if (vouchers.error) {
    throw new Error(vouchers.error.message);
  }
  const titles = new Map<string, string>();
  for (const row of (vouchers.data ?? []) as Array<{ event_id: string; event_title: string | null }>) {
    if (!titles.has(String(row.event_id))) {
      titles.set(String(row.event_id), String(row.event_title || ""));
    }
  }
  const eventIds = [...titles.keys()];
  if (eventIds.length === 0) {
    return [];
  }
  const gifts = await supabase
    .from("event_gifts")
    .select("id, event_id, title, store_id, store_name")
    .in("event_id", eventIds);
  if (gifts.error) {
    throw new Error(gifts.error.message);
  }
  const [orders, voucherRows] = await Promise.all([loadOrders(eventIds), loadVouchers(eventIds)]);
  let items: ItemRow[] = [];
  if (orders.rows.length > 0) {
    const loaded = await supabase
      .from("order_items")
      .select("order_id, gift_id, amount")
      .in(
        "order_id",
        orders.rows.map((order) => order.id),
      );
    if (loaded.error) {
      throw new Error(loaded.error.message);
    }
    items = (loaded.data ?? []) as ItemRow[];
  }
  const giftRows = (gifts.data ?? []) as Array<GiftRow & { event_id: string }>;
  const out: AdminLatePaymentRow[] = [];
  for (const eventId of eventIds) {
    const orderIds = new Set(
      orders.rows.filter((order) => String(order.event_id) === eventId).map((order) => String(order.id)),
    );
    const rows = buildGiftReconciliations({
      gifts: giftRows.filter((gift) => String(gift.event_id) === eventId),
      orders: orders.rows.filter((order) => String(order.event_id) === eventId),
      items: items.filter((item) => orderIds.has(String(item.order_id))),
      vouchers: voucherRows.filter((voucher) => String(voucher.event_id) === eventId),
      providerKnown: orders.providerKnown,
    });
    for (const row of rows) {
      if (row.hasLatePayments) {
        out.push({ ...row, eventId, eventTitle: titles.get(eventId) ?? "" });
      }
    }
  }
  return out;
}
