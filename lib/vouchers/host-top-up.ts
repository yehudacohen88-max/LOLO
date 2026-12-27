import "server-only";
import { randomUUID } from "node:crypto";
import { roundMoney } from "@/lib/money";
import { resolveProviderKind } from "@/lib/payments/selection";
import { confirmDemoCheckout, startDemoCheckout } from "@/lib/payments/service";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { isUuid } from "@/lib/vouchers/input";
import { VoucherActionError, voucherErrorMessage } from "@/lib/vouchers/messages";

export const HOST_TOP_UP_GUEST_NAME = "השלמת בעלי השמחה";
export const HOST_TOP_UP_GREETING = "השלמת הפרש על ידי בעלי השמחה";
export const MAX_HOST_TOP_UP_AMOUNT = 100_000;

export async function hostTopUpGift(input: {
  eventId: string;
  giftId: string;
  amount: number;
  idempotencyKey?: string;
}): Promise<{
  orderId: string;
  giftId: string;
  amount: number;
  simulated: boolean;
  paymentReference: string | null;
}> {
  if (!isUuid(input.eventId) || !isUuid(input.giftId)) {
    throw new VoucherActionError(voucherErrorMessage("voucher_gift_not_found"), 404);
  }

  const amount = roundMoney(Number(input.amount));
  if (!Number.isFinite(amount) || amount <= 0 || amount > MAX_HOST_TOP_UP_AMOUNT) {
    throw new VoucherActionError("יש להזין סכום השלמה תקין גדול מ-0.", 400, "INVALID_AMOUNT");
  }

  const providerKind = resolveProviderKind(process.env.PAYMENT_PROVIDER);
  if (providerKind !== "demo") {
    throw new VoucherActionError(
      "ספק סליקה חי אינו מוגדר כרגע להשלמת הפרש. יש לחבר ספק סליקה מאושר.",
      503,
      "LIVE_PROVIDER_NOT_CONFIGURED",
    );
  }

  const supabase = getSupabaseServiceClient();

  const { data: event, error: eventError } = await supabase
    .from("events")
    .select("id, slug")
    .eq("id", input.eventId)
    .maybeSingle();

  if (eventError || !event) {
    throw new VoucherActionError("האירוע לא נמצא.", 404);
  }

  const { data: gift, error: giftError } = await supabase
    .from("event_gifts")
    .select("id, event_id, title")
    .eq("id", input.giftId)
    .eq("event_id", input.eventId)
    .maybeSingle();

  if (giftError || !gift) {
    throw new VoucherActionError(voucherErrorMessage("voucher_gift_not_found"), 404);
  }

  const { data: existingVouchers, error: voucherError } = await supabase
    .from("vouchers")
    .select("id")
    .eq("gift_id", input.giftId)
    .neq("status", "CANCELLED")
    .limit(1);

  if (!voucherError && existingVouchers && existingVouchers.length > 0) {
    throw new VoucherActionError(
      voucherErrorMessage("voucher_already_issued"),
      409,
      "VOUCHER_ALREADY_ISSUED",
    );
  }

  const key =
    input.idempotencyKey && isUuid(input.idempotencyKey)
      ? input.idempotencyKey
      : randomUUID();

  // Create a direct host-top-up order (0 guest service fee) and settle via safe demo payment layer
  const { data: orderRow, error: orderInsertError } = await supabase
    .from("orders")
    .insert({
      event_id: event.id,
      event_slug: String(event.slug),
      guest_name: HOST_TOP_UP_GUEST_NAME,
      guest_phone: "",
      guest_email: "",
      wants_confirmation: false,
      greeting_text: HOST_TOP_UP_GREETING,
      total_amount: amount,
      fee_amount: 0,
      charged_amount: amount,
      payment_status: "pending",
    })
    .select("id, access_token")
    .single();

  if (orderInsertError || !orderRow) {
    throw new VoucherActionError("יצירת השלמת ההפרש נכשלה.", 500);
  }

  const orderId = String(orderRow.id);
  const accessToken = String(orderRow.access_token);

  const { error: itemInsertError } = await supabase.from("order_items").insert({
    order_id: orderId,
    gift_id: gift.id,
    gift_name: String(gift.title ?? ""),
    amount,
  });

  if (itemInsertError) {
    await supabase.from("orders").delete().eq("id", orderId);
    throw new VoucherActionError("שמירת פריט השלמת ההפרש נכשלה.", 500);
  }

  await startDemoCheckout(
    {
      id: orderId,
      eventId: String(event.id),
      eventSlug: String(event.slug),
      guestName: HOST_TOP_UP_GUEST_NAME,
      totalAmount: amount,
      contributionAmount: amount,
      feeAmount: 0,
      chargedAmount: amount,
      paymentStatus: "pending",
      paymentProvider: null,
      paymentReference: null,
      paidAt: null,
      accessToken,
      items: [{ giftId: String(gift.id), giftName: String(gift.title ?? ""), amount }],
    },
    `host-topup-start-${key}`,
  );

  const paid = await confirmDemoCheckout({
    orderId,
    accessToken,
    outcome: "success",
    idempotencyKey: `host-topup-confirm-${key}`,
  });

  return {
    orderId: paid.id,
    giftId: String(gift.id),
    amount,
    simulated: true,
    paymentReference: paid.paymentReference,
  };
}
