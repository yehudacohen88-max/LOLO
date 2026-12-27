import { roundMoney } from "@/lib/money";

/**
 * Pure reconciliation between an event gift's paid contributions and the
 * single store voucher issued for it.
 *
 * Approved product rule: LOLO issues one voucher per store per event. A paid
 * contribution that arrives after that voucher was issued is never written
 * into the issued voucher and never triggers an automatic second voucher.
 * This helper only measures and describes that gap so the host and the admin
 * can see it. It does not decide refunds, fees, or any financial rule.
 *
 * Output contains amounts, counts, ids of gifts/stores/vouchers and status
 * only. Guest names, emails, phones, tokens and secrets are never copied.
 */

export type ReconciliationStatus =
  | "no_paid_orders"
  | "ready_to_issue"
  | "issued_in_sync"
  | "issued_with_late_payments";

export type ReconciliationPaidOrder = {
  orderId: string;
  /** Contribution amount of this order toward the gift (order_items.amount). */
  amount: number;
  paymentStatus: string;
  /** orders.paid_at when known. */
  paidAt?: string | null;
  /** orders.created_at, used only when paid_at is missing. */
  createdAt?: string | null;
};

export type ReconciliationVoucher = {
  id: string;
  /** vouchers.amount (the issued original amount). */
  originalAmount: number;
  remainingAmount?: number | null;
  status: string;
  issuedAt: string;
  storeId?: string | null;
  demoOnly?: boolean | null;
};

export type VoucherReconciliation = {
  totalPaidAmount: number;
  voucheredAmount: number;
  /** totalPaidAmount - voucheredAmount. Positive: paid money not in any voucher. */
  unvoucheredDelta: number;
  lateOrdersCount: number;
  /** Sum of the late contributions (equals unvoucheredDelta when positive and fully explained). */
  lateOrdersAmount: number;
  hasLatePayments: boolean;
  status: ReconciliationStatus;
  issuedVoucherCount: number;
  issuedAt: string | null;
};

function money(value: number | string | null | undefined) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    return 0;
  }
  return roundMoney(number);
}

function time(value: string | null | undefined) {
  if (!value) {
    return Number.NaN;
  }
  return Date.parse(value);
}

function orderTime(order: ReconciliationPaidOrder) {
  const paid = time(order.paidAt);
  if (Number.isFinite(paid)) {
    return paid;
  }
  return time(order.createdAt);
}

/** Cancelled vouchers release their amount (same rule as voucher_committed_amount). */
export function isCommittedVoucher(voucher: Pick<ReconciliationVoucher, "status">) {
  return voucher.status !== "CANCELLED";
}

export function reconcileStoreVoucher(input: {
  paidOrders: readonly ReconciliationPaidOrder[];
  vouchers: readonly ReconciliationVoucher[];
}): VoucherReconciliation {
  const paid = input.paidOrders
    .filter((order) => order.paymentStatus === "paid")
    .map((order) => ({ order, amount: money(order.amount) }))
    .filter((entry) => entry.amount > 0);

  const totalPaidAmount = roundMoney(paid.reduce((sum, entry) => sum + entry.amount, 0));

  const committed = input.vouchers.filter(isCommittedVoucher);
  const voucheredAmount = roundMoney(
    committed.reduce((sum, voucher) => sum + money(voucher.originalAmount), 0),
  );
  const unvoucheredDelta = roundMoney(totalPaidAmount - voucheredAmount);

  const issuedTimes = committed
    .map((voucher) => time(voucher.issuedAt))
    .filter((value) => Number.isFinite(value));
  // The single voucher's issuance moment. If historical data holds more than
  // one committed voucher, the latest issuance is the reference point.
  const referenceIssuedAt = issuedTimes.length > 0 ? Math.max(...issuedTimes) : null;
  const issuedAtIso =
    referenceIssuedAt == null
      ? null
      : (committed
          .map((voucher) => voucher.issuedAt)
          .find((value) => time(value) === referenceIssuedAt) ?? null);

  let lateOrdersCount = 0;
  let lateOrdersAmount = 0;
  if (committed.length > 0 && unvoucheredDelta > 0) {
    const after =
      referenceIssuedAt == null
        ? []
        : paid.filter((entry) => {
            const at = orderTime(entry.order);
            return Number.isFinite(at) && at > referenceIssuedAt;
          });
    const afterAmount = roundMoney(after.reduce((sum, entry) => sum + entry.amount, 0));
    if (after.length > 0 && afterAmount >= unvoucheredDelta) {
      lateOrdersCount = after.length;
      lateOrdersAmount = afterAmount;
    } else {
      // Timing is missing or does not explain the gap: take the newest paid
      // contributions until they cover the unvouchered difference.
      const newestFirst = [...paid].sort((left, right) => {
        const a = orderTime(left.order);
        const b = orderTime(right.order);
        if (Number.isFinite(a) && Number.isFinite(b) && a !== b) {
          return b - a;
        }
        return 0;
      });
      let covered = 0;
      for (const entry of newestFirst) {
        if (covered >= unvoucheredDelta) {
          break;
        }
        covered = roundMoney(covered + entry.amount);
        lateOrdersCount += 1;
        lateOrdersAmount = covered;
      }
    }
  }

  const hasLatePayments = committed.length > 0 && unvoucheredDelta > 0;

  let status: ReconciliationStatus;
  if (committed.length > 0) {
    status = hasLatePayments ? "issued_with_late_payments" : "issued_in_sync";
  } else if (totalPaidAmount > 0) {
    status = "ready_to_issue";
  } else {
    status = "no_paid_orders";
  }

  return {
    totalPaidAmount,
    voucheredAmount,
    unvoucheredDelta,
    lateOrdersCount,
    lateOrdersAmount,
    hasLatePayments,
    status,
    issuedVoucherCount: committed.length,
    issuedAt: issuedAtIso,
  };
}

export type GiftVoucherReconciliation = VoucherReconciliation & {
  giftId: string;
  giftTitle: string;
  storeId: string | null;
  storeName: string;
  /** True when the issued voucher is a demo voucher (no monetary value). */
  demoOnly: boolean;
};

export function formatReconciliationMoney(amount: number) {
  return `${roundMoney(amount).toLocaleString("he-IL")} ₪`;
}

function contributionsLabel(count: number) {
  return count === 1 ? "מהשתתפות אחת ששולמה" : `מ־${count.toLocaleString("he-IL")} השתתפויות ששולמו`;
}

/** Warm Hebrew lines for the host. Empty when nothing needs attention. */
export function hostLatePaymentNotice(item: GiftVoucherReconciliation) {
  if (!item.hasLatePayments) {
    return null;
  }
  return {
    title: "התקבלו תשלומים אחרי הנפקת השובר",
    summary: `שולם בסך הכול ${formatReconciliationMoney(item.totalPaidAmount)}, והשובר שהונפק לבית העסק הוא על ${formatReconciliationMoney(item.voucheredAmount)}. ההפרש ${formatReconciliationMoney(item.unvoucheredDelta)} הגיע ${contributionsLabel(item.lateOrdersCount)} אחרי ההנפקה.`,
    unchanged:
      "סכום השובר הקיים לא שונה אוטומטית, כדי לשמור על התאמה מול בית העסק. לטיפול בהפרש פנו לתמיכה של LOLO.",
  };
}

/** Short admin badge text. Null when the voucher is in sync. */
export function adminLatePaymentBadge(item: GiftVoucherReconciliation) {
  if (!item.hasLatePayments) {
    return null;
  }
  return `תשלומים אחרי הנפקה: ${formatReconciliationMoney(item.unvoucheredDelta)} לא בשובר`;
}
