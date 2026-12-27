import { roundMoney } from "@/lib/money";

export type SingleVoucherGateBlockCode =
  | "VOUCHER_ALREADY_ISSUED"
  | "CONTRIBUTIONS_OPEN"
  | "PENDING_PAYMENTS_IN_FLIGHT"
  | "NO_PAID_FUNDS";

export type SingleVoucherGateResult =
  | {
      ready: true;
      reconciledAmount: number;
    }
  | {
      ready: false;
      code: SingleVoucherGateBlockCode;
      message: string;
    };

export type ProviderRefundCapability =
  | "auto_refund_supported"
  | "manual_refund_only"
  | "demo_only";

export type LatePaymentExceptionStatus =
  | "pending_review"
  | "approved_for_refund"
  | "refund_executed"
  | "resolved_manually"
  | "dismissed";

export type LatePaymentReviewAction =
  | "approved_for_refund"
  | "resolved_manually"
  | "dismissed";

/**
 * Evaluates the approved 3-step single-voucher issuance gate:
 * 1. Strictly one non-cancelled voucher per gift.
 * 2. Contributions for the gift must be closed.
 * 3. Zero in-flight / pending payments for the gift.
 * 4. Reconciled paid total must be > 0.
 */
/**
 * Single source of truth for gift contribution closure:
 * Closed iff manually closed (contributionsClosedAt set) OR scheduled closing time reached (now >= contributionsCloseAt).
 */
export function isGiftContributionsClosed(input: {
  contributionsClosedAt?: string | null;
  contributionsCloseAt?: string | null;
  now?: Date | number;
}): boolean {
  if (input.contributionsClosedAt) {
    return true;
  }
  if (!input.contributionsCloseAt) {
    return false;
  }
  const closeMs = Date.parse(input.contributionsCloseAt);
  if (!Number.isFinite(closeMs)) {
    return false;
  }
  const nowMs =
    input.now instanceof Date
      ? input.now.getTime()
      : typeof input.now === "number"
        ? input.now
        : Date.now();
  return nowMs >= closeMs;
}

export function evaluateSingleVoucherGate(input: {
  hasActiveVoucher: boolean;
  contributionsClosedAt: string | null | undefined;
  contributionsCloseAt?: string | null | undefined;
  now?: Date | number;
  pendingOrderCount: number;
  paidAmount: number;
  simulatedPaidAmount?: number;
}): SingleVoucherGateResult {
  if (input.hasActiveVoucher) {
    return {
      ready: false,
      code: "VOUCHER_ALREADY_ISSUED",
      message: "כבר הונפק שובר למתנה זו. ניתן להנפיק שובר אחד בלבד לכל מתנה.",
    };
  }
  if (
    !isGiftContributionsClosed({
      contributionsClosedAt: input.contributionsClosedAt,
      contributionsCloseAt: input.contributionsCloseAt,
      now: input.now,
    })
  ) {
    return {
      ready: false,
      code: "CONTRIBUTIONS_OPEN",
      message: "יש לסגור את ההשתתפויות למתנה לפני הנפקת השובר.",
    };
  }
  if (input.pendingOrderCount > 0) {
    return {
      ready: false,
      code: "PENDING_PAYMENTS_IN_FLIGHT",
      message:
        "קיימים תשלומים שטרם הוכרעו. יש להמתין להשלמתם או ביטולם לפני הנפקת השובר.",
    };
  }
  const realPaid = roundMoney(Math.max(0, input.paidAmount));
  const simPaid = roundMoney(Math.max(0, input.simulatedPaidAmount ?? 0));
  const reconciled = realPaid > 0 ? realPaid : simPaid;
  if (!(reconciled > 0)) {
    return {
      ready: false,
      code: "NO_PAID_FUNDS",
      message: "אין סכום ששולם להנפקת שובר.",
    };
  }
  return { ready: true, reconciledAmount: reconciled };
}

/**
 * Classifies how a late payment confirmed after voucher issuance can be refunded
 * based on the payment provider's capability. Never executes a live refund automatically.
 */
export function classifyProviderRefundCapability(provider: string | null | undefined): {
  capability: ProviderRefundCapability;
  recommendedAction: string;
} {
  const normalized = (provider ?? "").trim().toLowerCase();
  if (!normalized || normalized === "demo") {
    return {
      capability: "demo_only",
      recommendedAction:
        "תשלום הדגמה מאוחר — אין כסף אמיתי. יש לסקור ולסגור בחריגים (ללא הנפקת שובר שני).",
    };
  }
  // Future live providers with verified refund APIs will register explicitly here once connected.
  return {
    capability: "manual_refund_only",
    recommendedAction:
      "תשלום מאוחר לאחר הנפקת השובר — נדרשת בדיקת אדמין ואישור לפני ביצוע החזר ידני דרך ספק הסליקה (ללא הנפקת שובר שני).",
  };
}

export const LATE_PAYMENT_REVIEW_ACTIONS: readonly LatePaymentReviewAction[] = [
  "approved_for_refund",
  "resolved_manually",
  "dismissed",
];

export function isLatePaymentReviewAction(value: unknown): value is LatePaymentReviewAction {
  return (
    typeof value === "string" &&
    (LATE_PAYMENT_REVIEW_ACTIONS as readonly string[]).includes(value)
  );
}

export function evaluateLatePaymentReviewTransition(input: {
  currentStatus: LatePaymentExceptionStatus;
  targetAction: LatePaymentReviewAction;
  reviewNote: string;
  executeLiveRefund?: boolean;
  liveRefundProviderConfigured?: boolean;
}):
  | { ok: true; nextStatus: LatePaymentReviewAction; note: string }
  | { ok: false; status: number; code: string; error: string } {
  const note = input.reviewNote.trim();
  if (note.length < 3 || note.length > 500) {
    return {
      ok: false,
      status: 400,
      code: "REVIEW_NOTE_REQUIRED",
      error: "יש להזין הערת בדיקה (3 עד 500 תווים).",
    };
  }

  if (input.executeLiveRefund) {
    if (!input.liveRefundProviderConfigured) {
      return {
        ok: false,
        status: 503,
        code: "LIVE_REFUND_PROVIDER_NOT_CONFIGURED",
        error:
          "אין ספק סליקה חי עם תמיכה בהחזר אוטומטי. ההחזר ממתין לחיבור ספק מאושר.",
      };
    }
  }

  if (input.currentStatus === "refund_executed") {
    return {
      ok: false,
      status: 409,
      code: "EXCEPTION_ALREADY_REFUNDED",
      error: "החריג כבר הוחזר ולא ניתן לשנות את הסטטוס שלו.",
    };
  }

  if (input.currentStatus === "resolved_manually" || input.currentStatus === "dismissed") {
    return {
      ok: false,
      status: 409,
      code: "EXCEPTION_ALREADY_CLOSED",
      error: "החריג כבר נסגר.",
    };
  }

  return { ok: true, nextStatus: input.targetAction, note };
}

export function latePaymentStatusLabel(status: LatePaymentExceptionStatus): string {
  switch (status) {
    case "pending_review":
      return "ממתין לבדיקה";
    case "approved_for_refund":
      return "אושר להחזר (ממתין לביצוע)";
    case "refund_executed":
      return "הוחזר";
    case "resolved_manually":
      return "טופל ידנית";
    case "dismissed":
      return "נסגר ללא החזר";
  }
}

export function providerCapabilityLabel(capability: ProviderRefundCapability): string {
  switch (capability) {
    case "demo_only":
      return "הדגמה בלבד";
    case "manual_refund_only":
      return "החזר ידני דרך ספק";
    case "auto_refund_supported":
      return "תומך בהחזר אוטומטי";
  }
}
