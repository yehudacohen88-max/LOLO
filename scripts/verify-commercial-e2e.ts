import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { calculateEventFunding } from "../lib/funding/calculate";
import { calculateGuestFee } from "../lib/payments/fee";
import { guestItemsProblem } from "../lib/orders/guest-input";
import {
  planVoucherRedeem,
  resetLedgerIds,
  VoucherLedger,
} from "../lib/vouchers/ledger";
import {
  resolveVoucherTerms,
  snapshotIssuedTerms,
  UNSET_PLATFORM_VOUCHER_DEFAULTS,
  type StoreVoucherSettings,
} from "../lib/vouchers/terms";
import { parseVoucherLookup, voucherQrPayload } from "../lib/vouchers/code";
import {
  adminLatePaymentBadge,
  hostLatePaymentNotice,
  reconcileStoreVoucher,
  type GiftVoucherReconciliation,
  type ReconciliationPaidOrder,
} from "../lib/vouchers/reconciliation";
import { buildGiftReconciliations } from "../lib/vouchers/reconciliation-load";
import { SettlementLedger } from "../lib/settlements/ledger";
import { settlementsEnabled } from "../lib/settlements/availability";
import { SETTLEMENT_ROUNDING_RULE } from "../lib/settlements/rounding";
import { sumMoney } from "../lib/settlements/money";

/**
 * Full commercial lifecycle, in memory, using the real domain modules:
 * group gift contributions -> single store voucher -> late payment visibility
 * -> store redemption -> settlement. No database, no network, no provider.
 * Test-only settings below are fixtures, not approved commercial terms.
 */

const GIFT = "gift-group";
const STORE = "store-chosen";
const TARGET = 1000;
const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-12-01T10:00:00.000Z");

type Order = {
  id: string;
  giftId: string;
  amount: number;
  paymentStatus: "pending" | "paid" | "failed" | "cancelled";
  createdAt: string;
  paidAt: string | null;
  guestEmail: string;
  guestPhone: string;
};

function order(id: string, amount: number, minutes: number, status: Order["paymentStatus"] = "paid"): Order {
  const at = new Date(T0 + minutes * 60_000).toISOString();
  return {
    id,
    giftId: GIFT,
    amount,
    paymentStatus: status,
    createdAt: at,
    paidAt: status === "paid" ? at : null,
    guestEmail: `${id}@example.test`,
    guestPhone: "0500000000",
  };
}

function funding(orders: Order[]) {
  return calculateEventFunding({
    gifts: [{ id: GIFT, targetAmount: TARGET }],
    orders: orders.map((item) => ({ id: item.id, paymentStatus: item.paymentStatus })),
    items: orders.map((item) => ({ orderId: item.id, giftId: item.giftId, amount: item.amount })),
  }).gifts[0]!;
}

function paidForReconciliation(orders: Order[]): ReconciliationPaidOrder[] {
  return orders
    .filter((item) => item.giftId === GIFT)
    .map((item) => ({
      orderId: item.id,
      amount: item.amount,
      paymentStatus: item.paymentStatus,
      paidAt: item.paidAt,
      createdAt: item.createdAt,
    }));
}

const CONFIGURED_STORE: StoreVoucherSettings = {
  voucherValidityDays: 90,
  allowPartialRedemption: true,
  allowCustomerTopup: false,
  voucherRedemptionMethod: "code",
};

const UNSET_STORE: StoreVoucherSettings = {
  voucherValidityDays: null,
  allowPartialRedemption: null,
  allowCustomerTopup: null,
  voucherRedemptionMethod: null,
};

describe("commercial lifecycle 1: group gift contributions", () => {
  it("goes partial -> exact top-up of the difference -> over target, and counts every paid shekel", () => {
    const orders: Order[] = [order("o1", 400, 0), order("o2", 250, 10)];
    let progress = funding(orders);
    assert.equal(progress.raisedAmount, 650);
    const remaining = TARGET - progress.raisedAmount;
    assert.equal(remaining, 350);

    // One-tap "complete the difference": exactly what is missing.
    assert.equal(guestItemsProblem([{ giftId: GIFT, amount: remaining }]), null);
    orders.push(order("o3", remaining, 20));
    progress = funding(orders);
    assert.equal(progress.raisedAmount, TARGET);
    assert.equal(progress.percentOfTarget, 100);

    // A target is a goal, not a cap.
    orders.push(order("o4", 200, 30));
    orders.push(order("o5", 90, 40, "pending"));
    progress = funding(orders);
    assert.equal(progress.raisedAmount, 1200);
    assert.ok((progress.percentOfTarget ?? 0) > 100);
    assert.equal(progress.pendingAmount, 90);
  });

  it("keeps the guest service fee out of the gift amount", () => {
    const fee = calculateGuestFee(350, { enabled: true, percent: 5, fixedAmount: 2 });
    assert.ok(fee.chargedAmount > 350);
    assert.equal(funding([order("o1", 350, 0)]).raisedAmount, 350);
  });
});

describe("commercial lifecycle 2: single voucher issuance for the chosen store", () => {
  beforeEach(() => resetLedgerIds());

  it("refuses issuance while voucher terms are not configured (fail closed)", () => {
    const resolved = resolveVoucherTerms(UNSET_STORE, UNSET_PLATFORM_VOUCHER_DEFAULTS);
    assert.equal(resolved.ok, false);
    if (!resolved.ok) {
      assert.deepEqual(resolved.missing.sort(), [
        "allowCustomerTopup",
        "allowPartialRedemption",
        "redemptionMethod",
        "validityDays",
      ]);
    }
  });

  it("issues one voucher for the total paid, including the amount above the target", async () => {
    const resolved = resolveVoucherTerms(UNSET_STORE, {
      validityDays: 90,
      allowPartialRedemption: true,
      allowCustomerTopup: false,
      redemptionMethod: "code",
    });
    const fromStore = resolveVoucherTerms(CONFIGURED_STORE, UNSET_PLATFORM_VOUCHER_DEFAULTS);
    assert.equal(resolved.ok, true);
    assert.equal(fromStore.ok, true);
    if (!fromStore.ok) {
      return;
    }

    const orders = [order("o1", 400, 0), order("o2", 250, 10), order("o3", 350, 20), order("o4", 200, 30)];
    const paid = funding(orders).raisedAmount;
    assert.equal(paid, 1200);

    const issuedAt = new Date(T0 + 60 * 60_000);
    const snapshot = snapshotIssuedTerms(fromStore.terms, issuedAt);
    assert.equal(Date.parse(snapshot.expiresAt) - issuedAt.getTime(), 90 * DAY);

    const ledger = new VoucherLedger();
    ledger.setPaid(paid);
    const issued = await ledger.issue({
      idempotencyKey: "issue-1",
      expectedAmount: 1200,
      allowPartial: fromStore.terms.allowPartialRedemption,
      expiresAt: Date.parse(snapshot.expiresAt),
    });
    assert.equal(issued.ok, true);
    if (!issued.ok) {
      return;
    }
    assert.equal(issued.voucher.amount, 1200, "over-target money is part of the single voucher");
    assert.notEqual(issued.voucher.amount, TARGET);

    const again = await ledger.issue({
      idempotencyKey: "issue-1",
      allowPartial: true,
      expiresAt: Date.parse(snapshot.expiresAt),
    });
    assert.equal(again.ok && again.idempotent, true, "same request never creates a second voucher");
    assert.equal(ledger.vouchers.length, 1);

    const reconciliation = reconcileStoreVoucher({
      paidOrders: paidForReconciliation(orders),
      vouchers: [
        {
          id: issued.voucher.id,
          originalAmount: issued.voucher.amount,
          remainingAmount: issued.voucher.remaining,
          status: issued.voucher.status,
          issuedAt: issuedAt.toISOString(),
        },
      ],
    });
    assert.equal(reconciliation.status, "issued_in_sync");
    assert.equal(reconciliation.hasLatePayments, false);
    assert.equal(reconciliation.unvoucheredDelta, 0);
  });

  it("reports ready_to_issue before any voucher and no_paid_orders with nothing paid", () => {
    assert.equal(
      reconcileStoreVoucher({ paidOrders: paidForReconciliation([order("o1", 100, 0)]), vouchers: [] }).status,
      "ready_to_issue",
    );
    assert.equal(
      reconcileStoreVoucher({
        paidOrders: paidForReconciliation([order("o1", 100, 0, "pending")]),
        vouchers: [],
      }).status,
      "no_paid_orders",
    );
  });
});

describe("commercial lifecycle 3: late payment after the single voucher was issued", () => {
  beforeEach(() => resetLedgerIds());

  it("detects late paid contributions and leaves the issued voucher untouched", async () => {
    const orders = [order("o1", 400, 0), order("o2", 250, 10), order("o3", 350, 20), order("o4", 200, 30)];
    const issuedAt = new Date(T0 + 60 * 60_000).toISOString();
    const ledger = new VoucherLedger();
    ledger.setPaid(funding(orders).raisedAmount);
    const issued = await ledger.issue({
      idempotencyKey: "issue-1",
      allowPartial: true,
      expiresAt: T0 + 90 * DAY,
    });
    assert.ok(issued.ok);
    if (!issued.ok) {
      return;
    }
    const before = structuredClone(ledger.vouchers);

    // Two guests pay after issuance; one more order stays pending.
    orders.push(order("late-1", 120.5, 90));
    orders.push(order("late-2", 79.5, 120));
    orders.push(order("late-pending", 500, 130, "pending"));
    ledger.setPaid(funding(orders).raisedAmount);

    const voucher = ledger.vouchers[0]!;
    const reconciliation = reconcileStoreVoucher({
      paidOrders: paidForReconciliation(orders),
      vouchers: [
        {
          id: voucher.id,
          originalAmount: voucher.amount,
          remainingAmount: voucher.remaining,
          status: voucher.status,
          issuedAt,
        },
      ],
    });
    assert.equal(reconciliation.totalPaidAmount, 1400);
    assert.equal(reconciliation.voucheredAmount, 1200);
    assert.equal(reconciliation.unvoucheredDelta, 200);
    assert.equal(reconciliation.lateOrdersCount, 2);
    assert.equal(reconciliation.lateOrdersAmount, 200);
    assert.equal(reconciliation.hasLatePayments, true);
    assert.equal(reconciliation.status, "issued_with_late_payments");

    // Visibility only: reconciliation never mutates the voucher.
    assert.deepEqual(ledger.vouchers, before);
    assert.equal(ledger.vouchers.length, 1);
    assert.equal(ledger.vouchers[0]!.amount, 1200);

    const item: GiftVoucherReconciliation = {
      ...reconciliation,
      giftId: GIFT,
      giftTitle: "מתנה משותפת",
      storeId: STORE,
      storeName: "בית העסק הנבחר",
      demoOnly: false,
    };
    const notice = hostLatePaymentNotice(item);
    assert.ok(notice);
    assert.match(notice!.summary, /1,400 ₪/);
    assert.match(notice!.summary, /1,200 ₪/);
    assert.match(notice!.summary, /200 ₪/);
    assert.match(notice!.summary, /2 השתתפויות/);
    assert.match(notice!.unchanged, /לא שונה אוטומטית/);
    assert.match(adminLatePaymentBadge(item) ?? "", /200 ₪/);
  });

  it("treats a cancelled voucher as not issued and ignores unpaid orders", () => {
    const result = reconcileStoreVoucher({
      paidOrders: paidForReconciliation([order("o1", 300, 0), order("o2", 50, 5, "failed")]),
      vouchers: [
        { id: "v-cancelled", originalAmount: 300, status: "CANCELLED", issuedAt: new Date(T0).toISOString() },
      ],
    });
    assert.equal(result.status, "ready_to_issue");
    assert.equal(result.voucheredAmount, 0);
    assert.equal(result.hasLatePayments, false);
  });

  it("still flags a positive gap when payment times are missing", () => {
    const result = reconcileStoreVoucher({
      paidOrders: [
        { orderId: "a", amount: 500, paymentStatus: "paid" },
        { orderId: "b", amount: 100, paymentStatus: "paid" },
      ],
      vouchers: [{ id: "v", originalAmount: 500, status: "ISSUED", issuedAt: new Date(T0).toISOString() }],
    });
    assert.equal(result.hasLatePayments, true);
    assert.equal(result.unvoucheredDelta, 100);
    assert.equal(result.lateOrdersCount, 1);
  });

  it("rounds to agorot", () => {
    const result = reconcileStoreVoucher({
      paidOrders: [
        { orderId: "a", amount: 0.1, paymentStatus: "paid", paidAt: new Date(T0 + DAY).toISOString() },
        { orderId: "b", amount: 0.2, paymentStatus: "paid", paidAt: new Date(T0 + DAY).toISOString() },
        { orderId: "c", amount: 10, paymentStatus: "paid", paidAt: new Date(T0).toISOString() },
      ],
      vouchers: [{ id: "v", originalAmount: 10, status: "ISSUED", issuedAt: new Date(T0 + 1000).toISOString() }],
    });
    assert.equal(result.totalPaidAmount, 10.3);
    assert.equal(result.unvoucheredDelta, 0.3);
    assert.equal(result.lateOrdersCount, 2);
  });
});

describe("commercial lifecycle 4: store redemption", () => {
  beforeEach(() => resetLedgerIds());

  async function issuedLedger(allowPartial: boolean) {
    const ledger = new VoucherLedger();
    ledger.setPaid(1200);
    const issued = await ledger.issue({
      idempotencyKey: "issue-1",
      allowPartial,
      expiresAt: T0 + 90 * DAY,
    });
    assert.ok(issued.ok);
    return ledger;
  }

  it("parses a scanned QR payload and a typed code", () => {
    const payload = voucherQrPayload("ABCD-EFGH-JKMN-PQRS", "secret-value");
    assert.deepEqual(parseVoucherLookup(payload), { code: "ABCDEFGHJKMNPQRS", qrSecret: "secret-value" });
    assert.deepEqual(parseVoucherLookup(" ABCD-EFGH "), { code: "ABCD-EFGH", qrSecret: null });
  });

  it("redeems partially then fully, and updates the balance", async () => {
    const ledger = await issuedLedger(true);
    const id = ledger.vouchers[0]!.id;
    const partial = await ledger.redeem(id, 450, T0 + DAY);
    assert.equal(partial.ok, true);
    assert.equal(partial.ok && partial.voucher.remaining, 750);
    assert.equal(partial.ok && partial.voucher.status, "PARTIALLY_REDEEMED");

    const tooMuch = await ledger.redeem(id, 751, T0 + DAY);
    assert.equal(tooMuch.ok, false);
    assert.equal(tooMuch.ok === false && tooMuch.reason, "amount");

    const rest = await ledger.redeem(id, null, T0 + DAY);
    assert.equal(rest.ok && rest.voucher.remaining, 0);
    assert.equal(rest.ok && rest.voucher.status, "REDEEMED");

    const closed = await ledger.redeem(id, null, T0 + DAY);
    assert.equal(closed.ok, false);
    assert.equal(ledger.redemptions.reduce((sum, row) => sum + row.amount, 0), 1200);
  });

  it("refuses a partial redemption when the snapshotted rule disallows it, and refuses expired vouchers", async () => {
    const ledger = await issuedLedger(false);
    const voucher = ledger.vouchers[0]!;
    const partial = await ledger.redeem(voucher.id, 100, T0 + DAY);
    assert.equal(partial.ok === false && partial.reason, "partial");
    const expired = planVoucherRedeem(
      { status: "ISSUED", expiresAt: T0, remaining: 1200, allowPartial: false },
      null,
      T0 + 1,
    );
    assert.equal(expired.ok === false && expired.reason, "expired");
    const full = await ledger.redeem(voucher.id, null, T0 + DAY);
    assert.equal(full.ok && full.voucher.status, "REDEEMED");
  });

  it("lets only one of two concurrent full redemptions succeed", async () => {
    const ledger = await issuedLedger(true);
    const id = ledger.vouchers[0]!.id;
    const results = await Promise.all([ledger.redeem(id, null, T0 + DAY), ledger.redeem(id, null, T0 + DAY)]);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.equal(ledger.redemptions.length, 1);
  });
});

describe("commercial lifecycle 5: settlement eligibility and calculation", () => {
  const configured = {
    rounding: SETTLEMENT_ROUNDING_RULE,
    fallbackCommissionPercent: null as number | null,
    fallbackPaymentTermsDays: null as number | null,
  };

  it("stays disabled unless settlements are explicitly enabled", () => {
    assert.equal(settlementsEnabled(undefined), false);
    assert.equal(settlementsEnabled(""), false);
    assert.equal(settlementsEnabled("0"), false);
    assert.equal(settlementsEnabled("true"), true);
  });

  it("calculates commission and net payable from configured test settings", async () => {
    const ledger = new SettlementLedger(configured);
    ledger.addRedemption({
      id: "r1",
      storeId: STORE,
      voucherId: "v1",
      fullyRedeemed: true,
      gross: 1200,
      commissionPercent: 10,
      paymentTermsDays: 30,
      redeemedAt: "2026-12-05T10:00:00.000Z",
    });
    const created = await ledger.create(STORE, "batch-1");
    assert.equal(created.ok, true);
    if (!created.ok) {
      return;
    }
    assert.equal(created.settlement.grossAmount, 1200);
    assert.equal(created.settlement.commissionAmount, 120);
    assert.equal(created.settlement.payableAmount, 1080);
    assert.equal(
      sumMoney([created.settlement.commissionAmount, created.settlement.payableAmount]),
      1200,
    );
    assert.equal(created.settlement.dueAt, "2027-01-04T10:00:00.000Z");
  });

  it("fails closed when commission, terms or rounding are not configured", async () => {
    const missingCommission = new SettlementLedger(configured);
    missingCommission.addRedemption({
      id: "r1",
      storeId: STORE,
      voucherId: "v1",
      fullyRedeemed: true,
      gross: 1200,
      commissionPercent: null,
      paymentTermsDays: 30,
      redeemedAt: "2026-12-05T10:00:00.000Z",
    });
    await assert.rejects(() => missingCommission.create(STORE, "b1"), /settlement_commission_unspecified/);
    assert.equal(missingCommission.settlements.length, 0);

    const missingTerms = new SettlementLedger(configured);
    missingTerms.addRedemption({
      id: "r2",
      storeId: STORE,
      voucherId: "v1",
      fullyRedeemed: true,
      gross: 1200,
      commissionPercent: 10,
      paymentTermsDays: null,
      redeemedAt: "2026-12-05T10:00:00.000Z",
    });
    await assert.rejects(() => missingTerms.create(STORE, "b2"), /settlement_terms_unspecified/);

    const missingRounding = new SettlementLedger({ ...configured, rounding: null });
    missingRounding.addRedemption({
      id: "r3",
      storeId: STORE,
      voucherId: "v1",
      fullyRedeemed: true,
      gross: 1200,
      commissionPercent: 10,
      paymentTermsDays: 30,
      redeemedAt: "2026-12-05T10:00:00.000Z",
    });
    await assert.rejects(() => missingRounding.create(STORE, "b3"), /settlement_rounding_unspecified/);
  });

  it("keeps demo redemptions out of a settlement batch", async () => {
    const ledger = new SettlementLedger(configured);
    ledger.addRedemption({
      id: "demo-r",
      storeId: STORE,
      voucherId: "v-demo",
      fullyRedeemed: true,
      gross: 1200,
      commissionPercent: 10,
      paymentTermsDays: 30,
      redeemedAt: "2026-12-05T10:00:00.000Z",
      demoOnly: true,
    });
    const created = await ledger.create(STORE, "batch-demo");
    assert.equal(created.ok, false);
  });
});

describe("commercial lifecycle 6: privacy and loader mapping", () => {
  const issuedAt = new Date(T0 + 60 * 60_000).toISOString();

  it("never copies guest details, tokens or secrets into reconciliation output", () => {
    const orders = [order("o1", 1200, 0), order("late-1", 200, 90)];
    const withSecrets = orders.map((item) => ({
      ...item,
      orderId: item.id,
      access_token: "tok-secret",
      qr_secret: "qr-secret",
    }));
    const result = reconcileStoreVoucher({
      paidOrders: withSecrets.map((item) => ({
        ...item,
        paymentStatus: item.paymentStatus,
      })),
      vouchers: [{ id: "v1", originalAmount: 1200, status: "ISSUED", issuedAt }],
    });
    const json = JSON.stringify(result);
    for (const leak of ["example.test", "0500000000", "tok-secret", "qr-secret", "guestEmail", "guestPhone"]) {
      assert.equal(json.includes(leak), false, leak);
    }
    assert.deepEqual(Object.keys(result).sort(), [
      "hasLatePayments",
      "issuedAt",
      "issuedVoucherCount",
      "lateOrdersAmount",
      "lateOrdersCount",
      "status",
      "totalPaidAmount",
      "unvoucheredDelta",
      "voucheredAmount",
    ]);
  });

  it("maps database rows per gift and separates demo funding from real funding", () => {
    const gifts = [{ id: GIFT, title: "מתנה משותפת", store_id: STORE, store_name: "חנות" }];
    const rows = buildGiftReconciliations({
      gifts,
      orders: [
        {
          id: "o1",
          payment_status: "paid",
          payment_provider: "demo",
          payment_reference: "demo-1",
          paid_at: new Date(T0).toISOString(),
          created_at: new Date(T0).toISOString(),
        },
        {
          id: "late-1",
          payment_status: "paid",
          payment_provider: "demo",
          payment_reference: "demo-2",
          paid_at: new Date(T0 + 2 * 60 * 60_000).toISOString(),
          created_at: new Date(T0 + 2 * 60 * 60_000).toISOString(),
        },
      ],
      items: [
        { order_id: "o1", gift_id: GIFT, amount: 1200 },
        { order_id: "late-1", gift_id: GIFT, amount: 150 },
      ],
      vouchers: [
        {
          id: "v1",
          gift_id: GIFT,
          store_id: STORE,
          amount: 1200,
          remaining_amount: 1200,
          status: "ISSUED",
          issued_at: issuedAt,
          store_name: "חנות",
          demo_only: true,
        },
      ],
      providerKnown: true,
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "issued_with_late_payments");
    assert.equal(rows[0]!.unvoucheredDelta, 150);
    assert.equal(rows[0]!.lateOrdersCount, 1);
    assert.equal(rows[0]!.demoOnly, true);
    assert.equal(rows[0]!.storeName, "חנות");
    assert.equal(JSON.stringify(rows).includes("example.test"), false);
  });

  it("compares a legacy voucher stored with demo_only false against the demo payments that funded it", () => {
    const at = (hours: number) => new Date(T0 + hours * 60 * 60_000).toISOString();
    const rows = buildGiftReconciliations({
      gifts: [{ id: GIFT, title: "מתנה", store_id: STORE, store_name: "חנות" }],
      orders: [
        { id: "o1", payment_status: "paid", payment_provider: "demo", payment_reference: "demo-1", paid_at: at(0), created_at: at(0) },
        { id: "late-1", payment_status: "paid", payment_provider: "demo", payment_reference: "demo-2", paid_at: at(3), created_at: at(3) },
      ],
      items: [
        { order_id: "o1", gift_id: GIFT, amount: 600 },
        { order_id: "late-1", gift_id: GIFT, amount: 150 },
      ],
      vouchers: [
        { id: "v1", gift_id: GIFT, store_id: STORE, amount: 600, remaining_amount: 0, status: "REDEEMED", issued_at: at(1), store_name: "חנות", demo_only: false },
      ],
      providerKnown: true,
    });
    assert.equal(rows[0]!.status, "issued_with_late_payments");
    assert.equal(rows[0]!.totalPaidAmount, 750);
    assert.equal(rows[0]!.unvoucheredDelta, 150);
    assert.equal(rows[0]!.demoOnly, true);
  });
});
