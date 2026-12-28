import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { REAL_PROVIDER_ALLOWLIST } from "../lib/payments/allowlist";
import {
  buildTranzilaV1AuthHeaders,
  createPayMeSandboxAdapter,
  createTranzilaFinanceSandboxAdapter,
  getSandboxClearingAdapter,
  listSandboxPaymentCandidates,
  PAYME_SANDBOX_ID,
  PAYME_SANDBOX_REQUIRED_ENV_VARS,
  signPayMePartnerCallback,
  signTranzilaWebhookBody,
  TRANZILA_SANDBOX_ID,
  TRANZILA_SANDBOX_REQUIRED_ENV_VARS,
} from "../lib/payments/providers/index";
import {
  computeRedemptionRelease,
  evaluateGroupGiftSingleVoucherFunding,
  reconcileProviderReport,
  SandboxGuardrailError,
  SandboxProviderNotConfiguredError,
  type CustodyHoldingRecord,
  type SandboxHttpRequest,
  type SandboxHttpTransport,
} from "../lib/payments/sandbox-contract";
import { buildProviderRegistry, LIVE_ADAPTERS } from "../lib/providers/registry";
import { EMPTY_SETTLEMENT_POLICY, type SettlementPolicy } from "../lib/settlements/policy";
import { SETTLEMENT_ROUNDING_RULE } from "../lib/settlements/rounding";

const TRANZILA_ENV = {
  LOLO_PAYMENTS_MODE: "sandbox",
  TRANZILA_SANDBOX_TERMINAL: "lolo_sbx_term",
  TRANZILA_SANDBOX_APP_KEY: "sbx_app_key_001",
  TRANZILA_SANDBOX_SECRET: "sbx_secret_001",
  TRANZILA_SANDBOX_WEBHOOK_SECRET: "sbx_wh_secret_001",
  TRANZILA_SANDBOX_MASAV_INSTITUTION_CODE: "99001",
};

const PAYME_ENV = {
  LOLO_PAYMENTS_MODE: "sandbox",
  PAYME_SANDBOX_CLIENT_KEY: "pm_sbx_partner_key_001",
  PAYME_SANDBOX_SELLER_ID: "MPL-SBX-ESCROW-001",
  PAYME_SANDBOX_CALLBACK_SECRET: "pm_sbx_cb_secret_001",
};

const POLICY: SettlementPolicy = {
  rounding: SETTLEMENT_ROUNDING_RULE,
  fallbackCommissionPercent: 8,
  fallbackPaymentTermsDays: 14,
};

function makeTranzilaMockTransport(captured: SandboxHttpRequest[]): SandboxHttpTransport {
  return async (req) => {
    captured.push(req);
    if (req.url.endsWith("/v2/handshake/create")) {
      const payload = JSON.parse(req.body ?? "{}") as { order_id?: string };
      return {
        status: 200,
        body: JSON.stringify({ thtk: `thtk_sbx_${payload.order_id ?? "order"}` }),
      };
    }
    if (req.url.endsWith("/v1/transaction/credit_card/create")) {
      const payload = JSON.parse(req.body ?? "{}") as { idempotency_key?: string };
      return {
        status: 200,
        body: JSON.stringify({
          error_code: 0,
          transaction_result: { transaction_id: `trz-ref-${payload.idempotency_key}` },
        }),
      };
    }
    if (req.url.endsWith("/v1/transaction/get")) {
      return {
        status: 200,
        body: JSON.stringify({
          transactions: [
            {
              txn_type: "debit",
              transaction_id: "trz-tx-101",
              order_id: "order-g1",
              amount: 300,
              fee_amount: 0,
              net_amount: 300,
              status: "settled",
              transaction_date: "2026-12-28T10:00:00.000Z",
            },
            {
              txn_type: "credit",
              transaction_id: "trz-ref-late-1",
              order_id: "order-late-1",
              amount: 100,
              fee_amount: 0,
              net_amount: 100,
              status: "refunded",
              transaction_date: "2026-12-28T12:00:00.000Z",
            },
          ],
        }),
      };
    }
    return { status: 404, body: "{}" };
  };
}

function makePayMeMockTransport(captured: SandboxHttpRequest[]): SandboxHttpTransport {
  return async (req) => {
    captured.push(req);
    if (req.url.endsWith("/generate-sale")) {
      const payload = JSON.parse(req.body ?? "{}") as { transaction_id?: string };
      return {
        status: 200,
        body: JSON.stringify({
          status_code: 0,
          payme_sale_id: `SALE-SBX-${payload.transaction_id ?? "order"}`,
          sale_url: `https://sandbox.payme.io/sale/generate/SALE-SBX-${payload.transaction_id ?? "order"}`,
        }),
      };
    }
    if (req.url.endsWith("/withdraw-balance")) {
      const payload = JSON.parse(req.body ?? "{}") as { external_reference?: string };
      return {
        status: 200,
        body: JSON.stringify({
          status_code: 0,
          withdrawal_id: `WD-SBX-${payload.external_reference}`,
        }),
      };
    }
    if (req.url.endsWith("/refund-sale")) {
      const payload = JSON.parse(req.body ?? "{}") as { payme_sale_id?: string };
      return {
        status: 200,
        body: JSON.stringify({
          status_code: 0,
          payme_transaction_id: `REF-SBX-${payload.payme_sale_id}`,
        }),
      };
    }
    if (req.url.endsWith("/get-transactions")) {
      return {
        status: 200,
        body: JSON.stringify({
          items: [
            {
              sale_type: "sale",
              payme_sale_id: "SALE-SBX-order-g1",
              transaction_id: "order-g1",
              sale_price: 30000,
              market_fee: 0,
              sale_status: "completed",
              sale_paid_date: "2026-12-28T10:00:00.000Z",
            },
          ],
        }),
      };
    }
    if (req.url.endsWith("/get-withdrawals")) {
      return {
        status: 200,
        body: JSON.stringify({
          items: [
            {
              withdrawal_id: "WD-SBX-red-1",
              redemption_id: "red-1",
              gross_amount: 40000,
              commission_amount: 3200,
              withdrawal_amount: 36800,
              withdrawal_status: "completed",
              withdrawal_date: "2026-12-28T14:00:00.000Z",
            },
          ],
        }),
      };
    }
    return { status: 404, body: "{}" };
  };
}

describe("Sandbox Guardrails & Fail-Closed Configuration", () => {
  it("keeps live money and live payment adapters strictly disabled", () => {
    assert.equal(REAL_PROVIDER_ALLOWLIST.length, 0);
    assert.equal(LIVE_ADAPTERS.payments.length, 0);
  });

  it("fails closed when required sandbox env vars are missing for both providers", async () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({ env: {} });
    const payme = createPayMeSandboxAdapter({ env: {} });

    assert.equal(tranzila.getStatus().configured, false);
    assert.deepEqual(tranzila.getStatus().missingEnvVars, [...TRANZILA_SANDBOX_REQUIRED_ENV_VARS]);
    assert.equal(payme.getStatus().configured, false);
    assert.deepEqual(payme.getStatus().missingEnvVars, [...PAYME_SANDBOX_REQUIRED_ENV_VARS]);

    const baseCharge = {
      orderId: "order-1",
      eventId: "event-1",
      giftId: "gift-1",
      storeId: "store-1",
      payerRole: "guest" as const,
      payerName: "דני כהן",
      amountIls: 200,
      currency: "ILS" as const,
      idempotencyKey: "idem-1",
      callbackUrl: "https://sandbox.lolo.test/api/payments/webhook",
      returnUrl: "https://sandbox.lolo.test/thank-you",
    };

    await assert.rejects(
      () => tranzila.createCheckoutSession(baseCharge),
      (err: unknown) =>
        err instanceof SandboxProviderNotConfiguredError &&
        err.provider === TRANZILA_SANDBOX_ID &&
        err.missingEnvVars.length === TRANZILA_SANDBOX_REQUIRED_ENV_VARS.length,
    );

    await assert.rejects(
      () => payme.createCheckoutSession(baseCharge),
      (err: unknown) =>
        err instanceof SandboxProviderNotConfiguredError &&
        err.provider === PAYME_SANDBOX_ID &&
        err.missingEnvVars.length === PAYME_SANDBOX_REQUIRED_ENV_VARS.length,
    );
  });

  it("blocks live/production mode and live hosts on both adapters", async () => {
    const liveTranzila = createTranzilaFinanceSandboxAdapter({
      env: { ...TRANZILA_ENV, LOLO_PAYMENTS_MODE: "live" },
      transport: makeTranzilaMockTransport([]),
    });
    const livePaymeHost = createPayMeSandboxAdapter({
      env: { ...PAYME_ENV, PAYME_SANDBOX_API_BASE_URL: "https://live.payme.io/api" },
      transport: makePayMeMockTransport([]),
    });

    const charge = {
      orderId: "order-live-test",
      eventId: "event-1",
      giftId: "gift-1",
      storeId: "store-1",
      payerRole: "guest" as const,
      payerName: "אורח",
      amountIls: 100,
      currency: "ILS" as const,
      idempotencyKey: "idem-live",
      callbackUrl: "https://sandbox.lolo.test/cb",
      returnUrl: "https://sandbox.lolo.test/ret",
    };

    await assert.rejects(
      () => liveTranzila.createCheckoutSession(charge),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "sandbox_live_mode_forbidden",
    );
    await assert.rejects(
      () => livePaymeHost.createCheckoutSession(charge),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "sandbox_live_host_forbidden",
    );
  });

  it("refuses accidental outbound HTTP when no transport is injected and network flag is off", async () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({ env: TRANZILA_ENV });
    const payme = createPayMeSandboxAdapter({ env: PAYME_ENV });
    const charge = {
      orderId: "order-net",
      eventId: "event-1",
      giftId: "gift-1",
      storeId: "store-1",
      payerRole: "guest" as const,
      payerName: "אורח",
      amountIls: 150,
      currency: "ILS" as const,
      idempotencyKey: "idem-net",
      callbackUrl: "https://sandbox.lolo.test/cb",
      returnUrl: "https://sandbox.lolo.test/ret",
    };

    await assert.rejects(
      () => tranzila.createCheckoutSession(charge),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "sandbox_network_disabled",
    );
    await assert.rejects(
      () => payme.createCheckoutSession(charge),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "sandbox_network_disabled",
    );
  });
});

describe("Requirements 1 & 2: Multi-Guest Shared Gift + Host Top-Up -> Single Voucher", () => {
  it("creates checkout sessions for multiple guests + host top-up on both Tranzila and PayMe", async () => {
    const trzCalls: SandboxHttpRequest[] = [];
    const pmCalls: SandboxHttpRequest[] = [];
    const tranzila = getSandboxClearingAdapter(TRANZILA_SANDBOX_ID, {
      env: TRANZILA_ENV,
      transport: makeTranzilaMockTransport(trzCalls),
    });
    const payme = getSandboxClearingAdapter(PAYME_SANDBOX_ID, {
      env: PAYME_ENV,
      transport: makePayMeMockTransport(pmCalls),
    });

    const contributions = [
      { orderId: "order-g1", payerRole: "guest" as const, payerName: "אורח 1", amountIls: 300 },
      { orderId: "order-g2", payerRole: "guest" as const, payerName: "אורח 2", amountIls: 450 },
      { orderId: "order-host", payerRole: "host_top_up" as const, payerName: "בעל השמחה", amountIls: 250 },
    ];

    for (const item of contributions) {
      const trzSession = await tranzila.createCheckoutSession({
        ...item,
        eventId: "event-1",
        giftId: "gift-1",
        storeId: "store-1",
        currency: "ILS",
        idempotencyKey: `trz-${item.orderId}`,
        callbackUrl: "https://sandbox.lolo.test/cb",
        returnUrl: "https://sandbox.lolo.test/ret",
        legalArrangementRef: "LEGAL-ESCROW-2026-01",
      });
      assert.equal(trzSession.sandbox, true);
      assert.equal(trzSession.custody.loloHoldsFunds, false);
      assert.equal(trzSession.custody.custodyStatus, "held_by_licensed_entity");
      assert.ok(trzSession.checkoutUrl.includes(`thtk=thtk_sbx_${item.orderId}`));

      const pmSession = await payme.createCheckoutSession({
        ...item,
        eventId: "event-1",
        giftId: "gift-1",
        storeId: "store-1",
        currency: "ILS",
        idempotencyKey: `pm-${item.orderId}`,
        callbackUrl: "https://sandbox.lolo.test/cb",
        returnUrl: "https://sandbox.lolo.test/ret",
        storeExternalAccountId: "MPL-STORE-1",
        legalArrangementRef: "LEGAL-ESCROW-2026-01",
      });
      assert.equal(pmSession.sandbox, true);
      assert.equal(pmSession.custody.loloHoldsFunds, false);
      assert.equal(pmSession.rawRequestPayload.sale_price, item.amountIls * 100);
    }

    assert.equal(trzCalls.length, 3);
    assert.ok(trzCalls[0]?.headers["X-tranzila-api-access-token"]);
    assert.equal(pmCalls.length, 3);

    // Evaluate single voucher gate (PR #52 alignment)
    const openEval = evaluateGroupGiftSingleVoucherFunding({
      giftId: "gift-1",
      contributions: [
        { orderId: "order-g1", giftId: "gift-1", payerRole: "guest", amountIls: 300, providerTransactionId: "tx-1", paidAt: "2026-12-28T10:00:00.000Z" },
        { orderId: "order-g2", giftId: "gift-1", payerRole: "guest", amountIls: 450, providerTransactionId: "tx-2", paidAt: "2026-12-28T10:05:00.000Z" },
        { orderId: "order-host", giftId: "gift-1", payerRole: "host_top_up", amountIls: 250, providerTransactionId: "tx-3", paidAt: "2026-12-28T10:10:00.000Z" },
      ],
      hasActiveVoucher: false,
      contributionsClosedAt: null,
      pendingOrderCount: 0,
    });
    assert.equal(openEval.gate.ready, false);
    assert.equal(openEval.gate.code, "CONTRIBUTIONS_OPEN");

    const readyEval = evaluateGroupGiftSingleVoucherFunding({
      giftId: "gift-1",
      contributions: [
        { orderId: "order-g1", giftId: "gift-1", payerRole: "guest", amountIls: 300, providerTransactionId: "tx-1", paidAt: "2026-12-28T10:00:00.000Z" },
        { orderId: "order-g2", giftId: "gift-1", payerRole: "guest", amountIls: 450, providerTransactionId: "tx-2", paidAt: "2026-12-28T10:05:00.000Z" },
        { orderId: "order-host", giftId: "gift-1", payerRole: "host_top_up", amountIls: 250, providerTransactionId: "tx-3", paidAt: "2026-12-28T10:10:00.000Z" },
      ],
      hasActiveVoucher: false,
      contributionsClosedAt: "2026-12-28T11:00:00.000Z",
      pendingOrderCount: 0,
    });
    assert.equal(readyEval.gate.ready, true);
    assert.equal(readyEval.reconciledPaidTotalIls, 1000);
    assert.equal(readyEval.guestContributionTotalIls, 750);
    assert.equal(readyEval.hostTopUpTotalIls, 250);

    // Late payment after voucher issuance -> blocked from 2nd voucher and flagged as late exception
    const lateEval = evaluateGroupGiftSingleVoucherFunding({
      giftId: "gift-1",
      contributions: [
        { orderId: "order-g1", giftId: "gift-1", payerRole: "guest", amountIls: 300, providerTransactionId: "tx-1", paidAt: "2026-12-28T10:00:00.000Z" },
        { orderId: "order-late-1", giftId: "gift-1", payerRole: "guest", amountIls: 100, providerTransactionId: "tx-late", paidAt: "2026-12-28T12:00:00.000Z" },
      ],
      hasActiveVoucher: true,
      voucherIssuedAt: "2026-12-28T11:05:00.000Z",
      contributionsClosedAt: "2026-12-28T11:00:00.000Z",
      pendingOrderCount: 0,
    });
    assert.equal(lateEval.gate.ready, false);
    assert.equal(lateEval.gate.code, "VOUCHER_ALREADY_ISSUED");
    assert.deepEqual(lateEval.latePaymentOrderIds, ["order-late-1"]);
  });
});

describe("Requirements 3, 4, 5 & 6: Licensed Custody, Redemption-Gated Partial Release & Dynamic Commission", () => {
  const approvedCustody: CustodyHoldingRecord = {
    loloHoldsFunds: false,
    custodyStatus: "held_by_licensed_entity",
    licensedEntityName: "Licensed Partner Entity",
    legalArrangementRef: "LEGAL-ESCROW-2026-01",
    externalCustodyReference: "custody-gift-1",
  };

  it("refuses release without legal custody arrangement, without redemption, or without commercial settings", () => {
    // Missing legal arrangement
    assert.throws(
      () =>
        computeRedemptionRelease({
          redemptionId: "red-1",
          voucherId: "vch-1",
          giftId: "gift-1",
          storeId: "store-1",
          storeExternalAccountId: "MPL-STORE-1",
          voucherFaceValueIls: 1000,
          previouslyRedeemedGrossIls: 0,
          previouslyReleasedNetIls: 0,
          redemptionGrossAmountIls: 400,
          redeemedAt: "2026-12-28T13:00:00.000Z",
          storeCommissionPercent: null,
          storePaymentTermsDays: null,
          settlementPolicy: POLICY,
          custody: { ...approvedCustody, legalArrangementRef: null, custodyStatus: "pending_legal_arrangement" },
          idempotencyKey: "release-1",
        }),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "legal_custody_arrangement_required",
    );

    // Missing redemptionId (cannot release on guest charge or voucher issuance)
    assert.throws(
      () =>
        computeRedemptionRelease({
          redemptionId: "",
          voucherId: "vch-1",
          giftId: "gift-1",
          storeId: "store-1",
          storeExternalAccountId: "MPL-STORE-1",
          voucherFaceValueIls: 1000,
          previouslyRedeemedGrossIls: 0,
          previouslyReleasedNetIls: 0,
          redemptionGrossAmountIls: 400,
          redeemedAt: "2026-12-28T13:00:00.000Z",
          storeCommissionPercent: null,
          storePaymentTermsDays: null,
          settlementPolicy: POLICY,
          custody: approvedCustody,
          idempotencyKey: "release-1",
        }),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "redemption_required_for_release",
    );

    // Missing commercial settings -> fail closed (no hardcoded commission or rounding!)
    assert.throws(
      () =>
        computeRedemptionRelease({
          redemptionId: "red-1",
          voucherId: "vch-1",
          giftId: "gift-1",
          storeId: "store-1",
          storeExternalAccountId: "MPL-STORE-1",
          voucherFaceValueIls: 1000,
          previouslyRedeemedGrossIls: 0,
          previouslyReleasedNetIls: 0,
          redemptionGrossAmountIls: 400,
          redeemedAt: "2026-12-28T13:00:00.000Z",
          storeCommissionPercent: null,
          storePaymentTermsDays: null,
          settlementPolicy: EMPTY_SETTLEMENT_POLICY,
          custody: approvedCustody,
          idempotencyKey: "release-1",
        }),
      /settlement_rounding_unspecified/,
    );
  });

  it("executes two partial redemptions on one 1000 ILS voucher and blocks over-release on both providers", async () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({
      env: TRANZILA_ENV,
      transport: makeTranzilaMockTransport([]),
    });
    const payme = createPayMeSandboxAdapter({
      env: PAYME_ENV,
      transport: makePayMeMockTransport([]),
    });

    // Partial redemption #1: 400 ILS out of 1000 ILS at 8% commission -> 32 ILS commission, 368 ILS net
    const p1Trz = await tranzila.releaseReleaseForRedemption({
      redemptionId: "red-1",
      voucherId: "vch-1",
      giftId: "gift-1",
      storeId: "store-1",
      storeExternalAccountId: "STORE-BANK-1",
      voucherFaceValueIls: 1000,
      previouslyRedeemedGrossIls: 0,
      previouslyReleasedNetIls: 0,
      redemptionGrossAmountIls: 400,
      redeemedAt: "2026-12-28T13:00:00.000Z",
      storeCommissionPercent: null,
      storePaymentTermsDays: null,
      settlementPolicy: POLICY,
      custody: approvedCustody,
      idempotencyKey: "red-1",
    });
    assert.equal(p1Trz.mode, "masav_batch_instruction_prepared");
    assert.equal(p1Trz.commissionAmountIls, 32);
    assert.equal(p1Trz.netReleaseAmountIls, 368);
    assert.equal(p1Trz.isPartialRelease, true);
    assert.equal(p1Trz.remainingVoucherBalanceIls, 600);
    assert.equal(p1Trz.nextCustodyStatus, "partially_released_to_store");

    const p1Pm = await payme.releaseReleaseForRedemption({
      redemptionId: "red-1",
      voucherId: "vch-1",
      giftId: "gift-1",
      storeId: "store-1",
      storeExternalAccountId: "MPL-STORE-1",
      voucherFaceValueIls: 1000,
      previouslyRedeemedGrossIls: 0,
      previouslyReleasedNetIls: 0,
      redemptionGrossAmountIls: 400,
      redeemedAt: "2026-12-28T13:00:00.000Z",
      storeCommissionPercent: null,
      storePaymentTermsDays: null,
      settlementPolicy: POLICY,
      custody: approvedCustody,
      idempotencyKey: "red-1",
    });
    assert.equal(p1Pm.mode, "api_release_executed");
    assert.equal(p1Pm.status, "submitted");
    assert.equal(p1Pm.rawRequestPayload.withdrawal_amount, 36800);

    // Partial redemption #2: remaining 600 ILS at store-specific 10% commission -> 60 ILS commission, 540 ILS net
    const p2Pm = await payme.releaseReleaseForRedemption({
      redemptionId: "red-2",
      voucherId: "vch-1",
      giftId: "gift-1",
      storeId: "store-1",
      storeExternalAccountId: "MPL-STORE-1",
      voucherFaceValueIls: 1000,
      previouslyRedeemedGrossIls: 400,
      previouslyReleasedNetIls: 368,
      redemptionGrossAmountIls: 600,
      redeemedAt: "2026-12-29T13:00:00.000Z",
      storeCommissionPercent: 10,
      storePaymentTermsDays: 7,
      settlementPolicy: POLICY,
      custody: { ...approvedCustody, custodyStatus: "partially_released_to_store" },
      idempotencyKey: "red-2",
    });
    assert.equal(p2Pm.commissionPercent, 10);
    assert.equal(p2Pm.commissionAmountIls, 60);
    assert.equal(p2Pm.netReleaseAmountIls, 540);
    assert.equal(p2Pm.isPartialRelease, false);
    assert.equal(p2Pm.remainingVoucherBalanceIls, 0);
    assert.equal(p2Pm.nextCustodyStatus, "fully_released_to_store");

    // Attempt over-release (+1 ILS over 1000 ILS) -> strictly blocked
    await assert.rejects(
      () =>
        payme.releaseReleaseForRedemption({
          redemptionId: "red-over",
          voucherId: "vch-1",
          giftId: "gift-1",
          storeId: "store-1",
          storeExternalAccountId: "MPL-STORE-1",
          voucherFaceValueIls: 1000,
          previouslyRedeemedGrossIls: 1000,
          previouslyReleasedNetIls: 908,
          redemptionGrossAmountIls: 1,
          redeemedAt: "2026-12-30T13:00:00.000Z",
          storeCommissionPercent: 10,
          storePaymentTermsDays: 7,
          settlementPolicy: POLICY,
          custody: approvedCustody,
          idempotencyKey: "red-over",
        }),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "redemption_exceeds_voucher_balance",
    );
  });
});

describe("Requirement 7: Refunds, Late-Payment Approval Gate, Webhooks & Reconciliation", () => {
  it("enforces late-payment exception approval gate and supports full & partial refunds on both providers", async () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({
      env: TRANZILA_ENV,
      transport: makeTranzilaMockTransport([]),
    });
    const payme = createPayMeSandboxAdapter({
      env: PAYME_ENV,
      transport: makePayMeMockTransport([]),
    });

    // Unapproved late-payment refund MUST be blocked
    await assert.rejects(
      () =>
        tranzila.createRefund({
          orderId: "order-late-1",
          providerTransactionId: "trz-tx-late",
          originalAmountIls: 100,
          refundAmountIls: 100,
          currency: "ILS",
          reason: "Late payment after voucher issued",
          idempotencyKey: "ref-unapproved",
          latePaymentException: {
            exceptionId: "exc-1",
            currentStatus: "pending_review",
            reviewNote: "Waiting review",
          },
        }),
      (err: unknown) =>
        err instanceof SandboxGuardrailError && err.code === "late_payment_refund_approval_required",
    );

    // Approved late-payment full refund succeeds in sandbox
    const trzRefund = await tranzila.createRefund({
      orderId: "order-late-1",
      providerTransactionId: "trz-tx-late",
      originalAmountIls: 100,
      refundAmountIls: 100,
      currency: "ILS",
      reason: "Approved late payment refund",
      idempotencyKey: "late-1",
      latePaymentException: {
        exceptionId: "exc-1",
        currentStatus: "approved_for_refund",
        reviewNote: "אושר להחזר לאחר בדיקת אדמין",
      },
    });
    assert.equal(trzRefund.status, "refunded");
    assert.equal(trzRefund.isPartialRefund, false);

    // Partial refund on PayMe (150 out of 300 ILS)
    const pmPartialRefund = await payme.createRefund({
      orderId: "order-g1",
      providerTransactionId: "SALE-SBX-order-g1",
      originalAmountIls: 300,
      refundAmountIls: 150,
      currency: "ILS",
      reason: "Partial refund test",
      idempotencyKey: "pm-partial-1",
      storeExternalAccountId: "MPL-STORE-1",
    });
    assert.equal(pmPartialRefund.status, "refunded");
    assert.equal(pmPartialRefund.isPartialRefund, true);
    assert.equal(pmPartialRefund.rawRequestPayload.sale_refund_amount, 15000);
  });

  it("verifies signed webhooks, rejects tampered/unsigned payloads, and produces deterministic idempotency keys", () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({ env: TRANZILA_ENV });
    const payme = createPayMeSandboxAdapter({ env: PAYME_ENV });

    // Tranzila HMAC-SHA256 webhook
    const trzBody = JSON.stringify({
      Response: "000",
      tranmode: "A",
      index: "trz-tx-101",
      order_id: "order-g1",
      sum: "300.00",
    });
    const trzSig = signTranzilaWebhookBody(trzBody, TRANZILA_ENV.TRANZILA_SANDBOX_WEBHOOK_SECRET);
    assert.equal(tranzila.verifyWebhook({ rawBody: trzBody, signature: trzSig }).ok, true);
    assert.equal(tranzila.verifyWebhook({ rawBody: trzBody, signature: "bad" }).ok, false);
    const trzEvent = tranzila.parseWebhookEvent(trzBody);
    assert.equal(trzEvent.eventType, "payment.succeeded");
    assert.equal(trzEvent.amountIls, 300);
    assert.equal(trzEvent.idempotencyKey, "tranzila:trz-tx-101:payment.succeeded");

    // Tranzila V1 Auth header helper determinism
    const headers = buildTranzilaV1AuthHeaders({
      appKey: "app1",
      secret: "sec1",
      requestTimeUnix: 1700000000,
      nonce: "a".repeat(80),
    });
    assert.equal(headers["X-tranzila-api-app-key"], "app1");
    assert.equal(headers["X-tranzila-api-access-token"]?.length, 64);

    // PayMe form-encoded partner callback + unsigned sale-create rejection
    const saleId = "SALE-SBX-order-g1";
    const saleCreated = "2026-12-28 10:00:00";
    const pmSig = signPayMePartnerCallback({
      secret: PAYME_ENV.PAYME_SANDBOX_CALLBACK_SECRET,
      paymeSaleId: saleId,
      saleCreated,
    });
    const pmForm = new URLSearchParams({
      notify_type: "sale-complete",
      payme_sale_id: saleId,
      sale_created: saleCreated,
      transaction_id: "order-g1",
      price: "30000",
      payme_signature: pmSig,
    }).toString();

    assert.equal(payme.verifyWebhook({ rawBody: pmForm, signature: null }).ok, true);
    assert.equal(
      payme.verifyWebhook({ rawBody: pmForm.replace(pmSig, "0".repeat(32)), signature: null }).ok,
      false,
    );
    const pmEvent = payme.parseWebhookEvent(pmForm);
    assert.equal(pmEvent.eventType, "payment.succeeded");
    assert.equal(pmEvent.amountIls, 300);

    // Unsigned sale-create MUST fail verification & parsing
    const unsignedCreate = new URLSearchParams({
      notify_type: "sale-create",
      payme_sale_id: saleId,
    }).toString();
    assert.equal(payme.verifyWebhook({ rawBody: unsignedCreate, signature: null }).ok, false);
    assert.throws(() => payme.parseWebhookEvent(unsignedCreate), SandboxGuardrailError);
  });

  it("fetches sandbox reconciliation reports and detects balanced vs mismatched ledgers", async () => {
    const tranzila = createTranzilaFinanceSandboxAdapter({
      env: TRANZILA_ENV,
      transport: makeTranzilaMockTransport([]),
    });
    const payme = createPayMeSandboxAdapter({
      env: PAYME_ENV,
      transport: makePayMeMockTransport([]),
    });

    const trzRemote = await tranzila.fetchReconciliationReport({
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });
    const trzBalanced = reconcileProviderReport({
      provider: TRANZILA_SANDBOX_ID,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      providerEntries: trzRemote,
      localEntries: [
        {
          kind: "charge",
          providerTransactionId: "trz-tx-101",
          orderId: "order-g1",
          redemptionId: null,
          expectedGrossAmountIls: 300,
          expectedFeeAmountIls: 0,
          expectedNetAmountIls: 300,
        },
        {
          kind: "refund",
          providerTransactionId: "trz-ref-late-1",
          orderId: "order-late-1",
          redemptionId: null,
          expectedGrossAmountIls: 100,
          expectedFeeAmountIls: 0,
          expectedNetAmountIls: 100,
        },
      ],
    });
    assert.equal(trzBalanced.balanced, true);
    assert.equal(trzBalanced.discrepancies.length, 0);

    // PayMe reconciliation with intentional over-release & missing local entry detection
    const pmRemote = await payme.fetchReconciliationReport({
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      storeExternalAccountId: "MPL-STORE-1",
    });
    const pmMismatch = reconcileProviderReport({
      provider: PAYME_SANDBOX_ID,
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      providerEntries: pmRemote,
      localEntries: [
        {
          kind: "release",
          providerTransactionId: "WD-SBX-red-1",
          orderId: null,
          redemptionId: "red-1",
          expectedGrossAmountIls: 400,
          expectedFeeAmountIls: 32,
          expectedNetAmountIls: 350, // remote released 368 -> over_release_detected!
        },
      ],
    });
    assert.equal(pmMismatch.balanced, false);
    const codes = pmMismatch.discrepancies.map((d) => d.code);
    assert.ok(codes.includes("over_release_detected"));
    assert.ok(codes.includes("missing_in_local"));
  });

  it("never presents funds custody, redemption-gated release or partial transfers as confirmed before written vendor confirmation", () => {
    const fundsCapabilities = [
      "licensedFundsCustody",
      "redemptionGatedRelease",
      "partialRedemptionPartialRelease",
    ] as const;
    const confirmedLevels = new Set(["native_api", "approved", "confirmed"]);

    const candidates = listSandboxPaymentCandidates({ ...TRANZILA_ENV, ...PAYME_ENV });
    const adapterStatuses = [
      createTranzilaFinanceSandboxAdapter({ env: TRANZILA_ENV }).getStatus(),
      createPayMeSandboxAdapter({ env: PAYME_ENV }).getStatus(),
    ];
    const registry = buildProviderRegistry({
      env: { PAYMENT_PROVIDER: "demo", ...TRANZILA_ENV, ...PAYME_ENV },
      settings: {
        notificationChannels: [],
        vatRatePercent: null,
        vatIncluded: null,
        documentKind: null,
        documentCurrency: null,
        commissionPercent: null,
        paymentTermsDays: null,
        moneyRounding: null,
      },
    });
    const readiness = registry.payments.sandboxCandidates ?? [];

    for (const group of [candidates, adapterStatuses, readiness]) {
      assert.equal(group.length, 2);
      assert.deepEqual(
        group.map((c) => c.id).sort(),
        [PAYME_SANDBOX_ID, TRANZILA_SANDBOX_ID].sort(),
      );
      for (const candidate of group) {
        for (const key of fundsCapabilities) {
          const level: string = candidate.capabilities[key];
          assert.equal(
            confirmedLevels.has(level),
            false,
            candidate.id + ": " + key + " must not be presented as confirmed (" + level + ")",
          );
          assert.equal(level, "requires_vendor_confirmation", candidate.id + ": " + key);
        }
        assert.equal(candidate.vendorFundsConfirmation.writtenConfirmationReceived, false, candidate.id);
        assert.equal(candidate.vendorFundsConfirmation.writtenConfirmationRef, null, candidate.id);
        assert.equal(candidate.vendorFundsConfirmation.status, "requires_vendor_confirmation", candidate.id);
        for (const key of fundsCapabilities) {
          assert.equal(
            candidate.vendorFundsConfirmation.capabilities[key],
            "requires_vendor_confirmation",
            candidate.id + ": " + key,
          );
        }
      }
    }

    for (const adapter of [
      createTranzilaFinanceSandboxAdapter({ env: TRANZILA_ENV }),
      createPayMeSandboxAdapter({ env: PAYME_ENV }),
    ]) {
      for (const key of fundsCapabilities) {
        assert.equal(adapter.capabilities[key], "requires_vendor_confirmation", adapter.id + ": " + key);
      }
    }
  });

  it("exposes both sandbox candidates in provider registry without picking a winner or leaking secrets", () => {
    const candidates = listSandboxPaymentCandidates({ ...TRANZILA_ENV, ...PAYME_ENV });
    assert.equal(candidates.length, 2);
    for (const c of candidates) {
      assert.equal(c.selectedAsFinal, false);
      assert.equal(c.liveMoneyAllowed, false);
      assert.equal(c.configured, true);
    }

    const registry = buildProviderRegistry({
      env: { PAYMENT_PROVIDER: "demo", ...TRANZILA_ENV, ...PAYME_ENV },
      settings: {
        notificationChannels: [],
        vatRatePercent: null,
        vatIncluded: null,
        documentKind: null,
        documentCurrency: null,
        commissionPercent: null,
        paymentTermsDays: null,
        moneyRounding: null,
      },
    });
    assert.equal(registry.payments.liveReady, false);
    assert.equal(registry.payments.sandboxCandidates?.length, 2);
    const serialized = JSON.stringify(registry.payments);
    assert.equal(serialized.includes(TRANZILA_ENV.TRANZILA_SANDBOX_SECRET), false);
    assert.equal(serialized.includes(PAYME_ENV.PAYME_SANDBOX_CALLBACK_SECRET), false);
  });
});
