import { roundMoney } from "@/lib/money";
import { settlementDueAt, splitCommission, sumMoney, type CommissionSplit } from "@/lib/settlements/money";
import {
  resolveCommissionPercent,
  resolvePaymentTermsDays,
  type SettlementPolicy,
} from "@/lib/settlements/policy";
import {
  evaluateLatePaymentReviewTransition,
  evaluateSingleVoucherGate,
  type LatePaymentExceptionStatus,
  type SingleVoucherGateResult,
} from "@/lib/vouchers/single-voucher-rules";
import type { PaymentProvider, WebhookCheck } from "./contract";

/**
 * Sandbox-only clearing and custody-release contract for candidate Israeli PSPs.
 *
 * Guardrails:
 * - Sandbox adapters NEVER move real money and NEVER run in production/live mode.
 * - Customer funds are held by a licensed external entity under an approved legal
 *   arrangement (loloHoldsFunds is always false).
 * - Store release happens ONLY after actual voucher redemption (full or partial).
 * - Commission, rounding, and payment terms come exclusively from store / platform_settings
 *   and fail closed when missing.
 * - Late-payment refunds require explicit admin approval before execution.
 */

export const SANDBOX_PAYMENT_CANDIDATE_IDS = [
  "tranzila_finance_sandbox",
  "payme_sandbox",
] as const;

export type SandboxPaymentCandidateId = (typeof SANDBOX_PAYMENT_CANDIDATE_IDS)[number];

export type SandboxEnv = Record<string, string | undefined>;

export type SandboxHttpRequest = {
  url: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
};

export type SandboxHttpResponse = {
  status: number;
  body: string;
  headers?: Record<string, string>;
};

export type SandboxHttpTransport = (
  request: SandboxHttpRequest,
) => Promise<SandboxHttpResponse>;

export type CapabilitySupportLevel =
  | "native_api"
  | "requires_vendor_confirmation"
  | "external_legal_dependency";

export type ProviderCapabilityMatrix = {
  hostedCheckoutMultiGuest: CapabilitySupportLevel;
  singleVoucherAlignment: CapabilitySupportLevel;
  licensedFundsCustody: CapabilitySupportLevel;
  redemptionGatedRelease: CapabilitySupportLevel;
  partialRedemptionPartialRelease: CapabilitySupportLevel;
  configurableCommissionSplit: CapabilitySupportLevel;
  fullAndPartialRefunds: CapabilitySupportLevel;
  signedWebhooks: CapabilitySupportLevel;
  reconciliationReports: CapabilitySupportLevel;
};

/**
 * Funds-holding / custody and business fund-release capabilities that must never be
 * presented as confirmed or approved before written vendor confirmation.
 */
export const VENDOR_CONFIRMATION_REQUIRED_CAPABILITIES = [
  "licensedFundsCustody",
  "redemptionGatedRelease",
  "partialRedemptionPartialRelease",
] as const satisfies readonly (keyof ProviderCapabilityMatrix)[];

export type VendorConfirmationRequiredCapability =
  (typeof VENDOR_CONFIRMATION_REQUIRED_CAPABILITIES)[number];

/**
 * Explicit written-confirmation status for custody and fund-release capabilities.
 * Both fields stay unconfirmed until the vendor confirms in writing; changing
 * them requires attaching the written confirmation reference.
 */
export type VendorFundsCapabilityConfirmation = {
  readonly writtenConfirmationReceived: false;
  readonly writtenConfirmationRef: null;
  readonly status: "requires_vendor_confirmation";
  readonly capabilities: Readonly<
    Record<VendorConfirmationRequiredCapability, "requires_vendor_confirmation">
  >;
};

export const UNCONFIRMED_VENDOR_FUNDS_CAPABILITIES: VendorFundsCapabilityConfirmation =
  Object.freeze({
    writtenConfirmationReceived: false,
    writtenConfirmationRef: null,
    status: "requires_vendor_confirmation",
    capabilities: Object.freeze({
      licensedFundsCustody: "requires_vendor_confirmation",
      redemptionGatedRelease: "requires_vendor_confirmation",
      partialRedemptionPartialRelease: "requires_vendor_confirmation",
    }),
  });

export type SandboxCandidateStatus = {
  id: SandboxPaymentCandidateId;
  displayName: string;
  mode: "sandbox_ready" | "sandbox_unconfigured";
  selectedAsFinal: false;
  liveMoneyAllowed: false;
  configured: boolean;
  requiredEnvVars: readonly string[];
  missingEnvVars: string[];
  capabilities: ProviderCapabilityMatrix;
  /** Custody / redemption-gated release / partial transfer: unconfirmed until written vendor approval. */
  vendorFundsConfirmation: VendorFundsCapabilityConfirmation;
  vendorBlockers: string[];
};

export class SandboxProviderNotConfiguredError extends Error {
  readonly code = "sandbox_provider_not_configured";
  readonly provider: SandboxPaymentCandidateId;
  readonly missingEnvVars: string[];

  constructor(provider: SandboxPaymentCandidateId, missingEnvVars: string[]) {
    super(`sandbox_provider_not_configured:${provider}:${missingEnvVars.join(",")}`);
    this.name = "SandboxProviderNotConfiguredError";
    this.provider = provider;
    this.missingEnvVars = missingEnvVars;
  }
}

export class SandboxGuardrailError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SandboxGuardrailError";
    this.code = code;
  }
}

/**
 * Explicitly blocks live/production execution for sandbox adapters.
 */
export function assertSandboxOnlyMode(env: SandboxEnv, targetUrl?: string): void {
  const mode = (env.LOLO_PAYMENTS_MODE ?? "sandbox").trim().toLowerCase();
  if (mode === "live" || mode === "production") {
    throw new SandboxGuardrailError(
      "sandbox_live_mode_forbidden",
      "מתאמי Sandbox חסומים להרצה במצב Live/Production ללא אישור מפורש.",
    );
  }
  if (targetUrl) {
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      throw new SandboxGuardrailError("sandbox_invalid_url", "כתובת ה-API של הספק אינה תקינה.");
    }
    if (parsed.protocol !== "https:") {
      throw new SandboxGuardrailError(
        "sandbox_insecure_url",
        "חיבור לספק סליקה מחייב HTTPS בלבד.",
      );
    }
  }
}

export function findMissingEnvVars(env: SandboxEnv, required: readonly string[]): string[] {
  return required.filter((key) => !(env[key] ?? "").trim());
}

/** Requirement 1: Multi-guest shared gift + host top-up checkout session */
export type ContributionPayerRole = "guest" | "host_top_up";

export type GroupGiftContributionChargeInput = {
  orderId: string;
  eventId: string;
  giftId: string;
  storeId: string;
  payerRole: ContributionPayerRole;
  payerName: string;
  payerEmail?: string;
  amountIls: number;
  currency: "ILS";
  idempotencyKey: string;
  callbackUrl: string;
  returnUrl: string;
  /** Optional store sub-account identifier on marketplace PSPs (e.g. PayMe MPL). */
  storeExternalAccountId?: string;
  /** Optional approved legal custody reference for tracking held funds. */
  legalArrangementRef?: string | null;
};

export type CustodyStatus =
  | "pending_legal_arrangement"
  | "held_by_licensed_entity"
  | "partially_released_to_store"
  | "fully_released_to_store"
  | "refunded_to_payer";

/** Requirement 3: Licensed entity funds custody metadata (LOLO never holds funds). */
export type CustodyHoldingRecord = {
  loloHoldsFunds: false;
  custodyStatus: CustodyStatus;
  licensedEntityName: string;
  legalArrangementRef: string | null;
  externalCustodyReference: string;
};

export type SandboxCheckoutSession = {
  provider: SandboxPaymentCandidateId;
  sandbox: true;
  orderId: string;
  eventId: string;
  giftId: string;
  payerRole: ContributionPayerRole;
  amountIls: number;
  currency: "ILS";
  providerSessionId: string;
  checkoutUrl: string;
  idempotencyKey: string;
  custody: CustodyHoldingRecord;
  rawRequestPayload: Record<string, unknown>;
};

/** Requirement 2: Single-voucher alignment with PR #52 rules */
export type VerifiedGiftContribution = {
  orderId: string;
  giftId: string;
  payerRole: ContributionPayerRole;
  amountIls: number;
  providerTransactionId: string;
  paidAt: string;
};

export type SingleVoucherFundingEvaluation = {
  giftId: string;
  contributionCount: number;
  guestContributionTotalIls: number;
  hostTopUpTotalIls: number;
  reconciledPaidTotalIls: number;
  gate: SingleVoucherGateResult;
  latePaymentOrderIds: string[];
};

export function evaluateGroupGiftSingleVoucherFunding(input: {
  giftId: string;
  contributions: VerifiedGiftContribution[];
  hasActiveVoucher: boolean;
  voucherIssuedAt?: string | null;
  contributionsClosedAt?: string | null;
  contributionsCloseAt?: string | null;
  pendingOrderCount: number;
  now?: Date | number;
}): SingleVoucherFundingEvaluation {
  const issuedMs = input.voucherIssuedAt ? Date.parse(input.voucherIssuedAt) : Number.NaN;
  const latePaymentOrderIds: string[] = [];
  const eligible: VerifiedGiftContribution[] = [];

  for (const item of input.contributions) {
    if (item.giftId !== input.giftId) {
      throw new SandboxGuardrailError(
        "gift_mismatch",
        "התרומה אינה שייכת למתנה המבוקשת.",
      );
    }
    const paidMs = Date.parse(item.paidAt);
    if (
      input.hasActiveVoucher &&
      Number.isFinite(issuedMs) &&
      Number.isFinite(paidMs) &&
      paidMs > issuedMs
    ) {
      latePaymentOrderIds.push(item.orderId);
    } else {
      eligible.push(item);
    }
  }

  const guestContributionTotalIls = sumMoney(
    eligible.filter((c) => c.payerRole === "guest").map((c) => c.amountIls),
  );
  const hostTopUpTotalIls = sumMoney(
    eligible.filter((c) => c.payerRole === "host_top_up").map((c) => c.amountIls),
  );
  const reconciledPaidTotalIls = sumMoney([guestContributionTotalIls, hostTopUpTotalIls]);

  const gate = evaluateSingleVoucherGate({
    hasActiveVoucher: input.hasActiveVoucher,
    contributionsClosedAt: input.contributionsClosedAt,
    contributionsCloseAt: input.contributionsCloseAt,
    now: input.now,
    pendingOrderCount: input.pendingOrderCount,
    paidAmount: reconciledPaidTotalIls,
  });

  return {
    giftId: input.giftId,
    contributionCount: eligible.length,
    guestContributionTotalIls,
    hostTopUpTotalIls,
    reconciledPaidTotalIls,
    gate,
    latePaymentOrderIds,
  };
}

/** Requirements 4, 5, 6: Redemption-gated release, partial releases, configurable commission */
export type RedemptionReleaseInput = {
  redemptionId: string;
  voucherId: string;
  giftId: string;
  storeId: string;
  storeExternalAccountId: string;
  voucherFaceValueIls: number;
  previouslyRedeemedGrossIls: number;
  previouslyReleasedNetIls: number;
  redemptionGrossAmountIls: number;
  redeemedAt: string;
  storeCommissionPercent: number | null;
  storePaymentTermsDays: number | null;
  settlementPolicy: SettlementPolicy;
  custody: CustodyHoldingRecord;
  idempotencyKey: string;
};

export type ComputedRedemptionRelease = {
  redemptionId: string;
  voucherId: string;
  isPartialRedemption: boolean;
  cumulativeRedeemedGrossIls: number;
  remainingVoucherBalanceIls: number;
  split: CommissionSplit;
  paymentTermsDays: number;
  dueAt: string;
  nextCustodyStatus: "partially_released_to_store" | "fully_released_to_store";
};

/**
 * Enforces requirements 3, 4, 5, and 6 before ANY provider release/release call:
 * - Legal custody arrangement must be approved and active (loloHoldsFunds === false).
 * - Actual redemption record is mandatory (never release on guest charge or voucher issue).
 * - Partial redemption cannot exceed remaining voucher balance.
 * - Commission, rounding, and payment terms come strictly from store / platform_settings.
 */
export function computeRedemptionRelease(
  input: RedemptionReleaseInput,
): ComputedRedemptionRelease {
  if (input.custody.loloHoldsFunds !== false) {
    throw new SandboxGuardrailError(
      "lolo_custody_forbidden",
      "LOLO אינה מחזיקה בכספי לקוחות; הכספים חייבים להיות אצל גורם מורשה בלבד.",
    );
  }
  if (
    !input.custody.legalArrangementRef?.trim() ||
    input.custody.custodyStatus === "pending_legal_arrangement"
  ) {
    throw new SandboxGuardrailError(
      "legal_custody_arrangement_required",
      "לא ניתן לשחרר כספים לבית עסק ללא אסמכתא להסדר משפטי מאושר להחזקת כספים.",
    );
  }
  if (!input.redemptionId.trim() || !input.voucherId.trim()) {
    throw new SandboxGuardrailError(
      "redemption_required_for_release",
      "שחרור כספים לבית העסק מותר רק על סמך מימוש בפועל.",
    );
  }

  const faceValue = roundMoney(input.voucherFaceValueIls);
  const prevGross = roundMoney(input.previouslyRedeemedGrossIls);
  const prevNet = roundMoney(input.previouslyReleasedNetIls);
  const gross = roundMoney(input.redemptionGrossAmountIls);

  if (!Number.isFinite(faceValue) || faceValue <= 0) {
    throw new SandboxGuardrailError("invalid_voucher_face_value", "ערך השובר אינו תקין.");
  }
  if (!Number.isFinite(gross) || gross <= 0) {
    throw new SandboxGuardrailError("invalid_redemption_amount", "סכום המימוש חייב להיות חיובי.");
  }
  if (prevGross < 0 || prevNet < 0) {
    throw new SandboxGuardrailError("invalid_previous_totals", "סכומי עבר אינם תקינים.");
  }

  const cumulativeRedeemedGrossIls = sumMoney([prevGross, gross]);
  if (cumulativeRedeemedGrossIls > faceValue) {
    throw new SandboxGuardrailError(
      "redemption_exceeds_voucher_balance",
      "סכום המימוש המצטבר חורג מיתרת השובר; נחסמה העברת יתר.",
    );
  }

  const resolvedCommission = resolveCommissionPercent(
    input.storeCommissionPercent,
    input.settlementPolicy,
  );
  const resolvedTerms = resolvePaymentTermsDays(
    input.storePaymentTermsDays,
    input.settlementPolicy,
  );
  const split = splitCommission(
    gross,
    resolvedCommission.percent,
    input.settlementPolicy.rounding,
    resolvedCommission.specified,
  );
  const dueAt = settlementDueAt(input.redeemedAt, resolvedTerms.days);

  const cumulativeNetAfterRelease = sumMoney([prevNet, split.payableAmount]);
  if (cumulativeNetAfterRelease > cumulativeRedeemedGrossIls) {
    throw new SandboxGuardrailError(
      "release_exceeds_redeemed_amount",
      "סכום ההעברה המצטבר חורג מהסכום שמומש בפועל.",
    );
  }

  const remainingVoucherBalanceIls = roundMoney(faceValue - cumulativeRedeemedGrossIls);
  const isPartialRedemption = remainingVoucherBalanceIls > 0;
  const nextCustodyStatus = isPartialRedemption
    ? "partially_released_to_store"
    : "fully_released_to_store";

  return {
    redemptionId: input.redemptionId,
    voucherId: input.voucherId,
    isPartialRedemption,
    cumulativeRedeemedGrossIls,
    remainingVoucherBalanceIls,
    split,
    paymentTermsDays: resolvedTerms.days,
    dueAt,
    nextCustodyStatus,
  };
}

export type ReleaseReleaseResult = {
  provider: SandboxPaymentCandidateId;
  sandbox: true;
  releaseReference: string;
  mode: "api_release_executed" | "masav_batch_instruction_prepared";
  status: "submitted" | "pending_vendor_settlement";
  redemptionId: string;
  voucherId: string;
  grossAmountIls: number;
  commissionAmountIls: number;
  netReleaseAmountIls: number;
  commissionPercent: number;
  dueAt: string;
  isPartialRelease: boolean;
  remainingVoucherBalanceIls: number;
  nextCustodyStatus: "partially_released_to_store" | "fully_released_to_store";
  rawRequestPayload: Record<string, unknown>;
};

/** Requirement 7: Refunds with late-payment exception approval gate */
export type SandboxRefundInput = {
  orderId: string;
  providerTransactionId: string;
  originalAmountIls: number;
  refundAmountIls: number;
  currency: "ILS";
  reason: string;
  idempotencyKey: string;
  storeExternalAccountId?: string;
  /** Required when refunding a late payment confirmed after voucher issuance. */
  latePaymentException?: {
    exceptionId: string;
    currentStatus: LatePaymentExceptionStatus;
    reviewNote: string;
  };
};

export type SandboxRefundResult = {
  provider: SandboxPaymentCandidateId;
  sandbox: true;
  refundReference: string;
  orderId: string;
  providerTransactionId: string;
  refundAmountIls: number;
  isPartialRefund: boolean;
  status: "refunded" | "pending";
  idempotencyKey: string;
  rawRequestPayload: Record<string, unknown>;
};

export function assertRefundAllowed(input: SandboxRefundInput): { isPartialRefund: boolean } {
  const original = roundMoney(input.originalAmountIls);
  const refund = roundMoney(input.refundAmountIls);
  if (!Number.isFinite(original) || original <= 0 || !Number.isFinite(refund) || refund <= 0) {
    throw new SandboxGuardrailError("invalid_refund_amount", "סכום ההחזר אינו תקין.");
  }
  if (refund > original) {
    throw new SandboxGuardrailError(
      "refund_exceeds_original_amount",
      "סכום ההחזר חורג מסכום העסקה המקורית.",
    );
  }
  if (!input.idempotencyKey.trim()) {
    throw new SandboxGuardrailError("idempotency_key_required", "נדרש מפתח אידמפוטנטיות להחזר.");
  }

  if (input.latePaymentException) {
    const { currentStatus, reviewNote } = input.latePaymentException;
    if (currentStatus !== "approved_for_refund") {
      throw new SandboxGuardrailError(
        "late_payment_refund_approval_required",
        "לא ניתן לבצע החזר על תשלום מאוחר ללא אישור אדמין מפורש (approved_for_refund).",
      );
    }
    const transition = evaluateLatePaymentReviewTransition({
      currentStatus,
      targetAction: "approved_for_refund",
      reviewNote,
      executeLiveRefund: false,
    });
    if (!transition.ok) {
      throw new SandboxGuardrailError(transition.code, transition.error);
    }
  }

  return { isPartialRefund: refund < original };
}

/** Requirement 7: Normalized signed webhook events */
export type NormalizedSandboxWebhookEvent = {
  provider: SandboxPaymentCandidateId;
  eventId: string;
  idempotencyKey: string;
  eventType:
    | "payment.succeeded"
    | "payment.failed"
    | "refund.succeeded"
    | "release.settled";
  orderId: string | null;
  providerTransactionId: string;
  amountIls: number;
  currency: "ILS";
  occurredAt: string;
  signed: true;
};

/** Requirement 7: Reconciliation & reports */
export type ReconciliationReportRequest = {
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  storeExternalAccountId?: string;
};

export type ProviderLedgerEntry = {
  kind: "charge" | "refund" | "release";
  providerTransactionId: string;
  orderId: string | null;
  redemptionId: string | null;
  grossAmountIls: number;
  feeAmountIls: number;
  netAmountIls: number;
  status: "settled" | "pending" | "failed" | "refunded";
  occurredAt: string;
};

export type LocalLedgerEntry = {
  kind: "charge" | "refund" | "release";
  providerTransactionId: string;
  orderId: string | null;
  redemptionId: string | null;
  expectedGrossAmountIls: number;
  expectedFeeAmountIls: number;
  expectedNetAmountIls: number;
};

export type ReconciliationDiscrepancy = {
  code:
    | "missing_in_provider"
    | "missing_in_local"
    | "amount_mismatch"
    | "fee_mismatch"
    | "over_release_detected";
  providerTransactionId: string;
  detail: string;
  expectedIls: number | null;
  actualIls: number | null;
};

export type ReconciliationSummary = {
  provider: SandboxPaymentCandidateId;
  startDate: string;
  endDate: string;
  providerEntryCount: number;
  localEntryCount: number;
  totalProviderChargesIls: number;
  totalProviderRefundsIls: number;
  totalProviderReleasesIls: number;
  discrepancies: ReconciliationDiscrepancy[];
  balanced: boolean;
};

export function reconcileProviderReport(input: {
  provider: SandboxPaymentCandidateId;
  startDate: string;
  endDate: string;
  providerEntries: ProviderLedgerEntry[];
  localEntries: LocalLedgerEntry[];
}): ReconciliationSummary {
  const discrepancies: ReconciliationDiscrepancy[] = [];
  const providerByKey = new Map<string, ProviderLedgerEntry>();
  const localByKey = new Map<string, LocalLedgerEntry>();

  for (const entry of input.providerEntries) {
    providerByKey.set(`${entry.kind}:${entry.providerTransactionId}`, entry);
  }
  for (const entry of input.localEntries) {
    localByKey.set(`${entry.kind}:${entry.providerTransactionId}`, entry);
  }

  for (const [key, local] of localByKey.entries()) {
    const remote = providerByKey.get(key);
    if (!remote) {
      discrepancies.push({
        code: "missing_in_provider",
        providerTransactionId: local.providerTransactionId,
        detail: `רשומת ${local.kind} קיימת ב-LOLO אך חסרה בדוח הספק.`,
        expectedIls: local.expectedGrossAmountIls,
        actualIls: null,
      });
      continue;
    }
    if (roundMoney(remote.grossAmountIls) !== roundMoney(local.expectedGrossAmountIls)) {
      discrepancies.push({
        code: "amount_mismatch",
        providerTransactionId: local.providerTransactionId,
        detail: `אי-התאמה בסכום ברוטו עבור ${local.kind}.`,
        expectedIls: roundMoney(local.expectedGrossAmountIls),
        actualIls: roundMoney(remote.grossAmountIls),
      });
    }
    if (roundMoney(remote.feeAmountIls) !== roundMoney(local.expectedFeeAmountIls)) {
      discrepancies.push({
        code: "fee_mismatch",
        providerTransactionId: local.providerTransactionId,
        detail: `אי-התאמה בעמלה עבור ${local.kind}.`,
        expectedIls: roundMoney(local.expectedFeeAmountIls),
        actualIls: roundMoney(remote.feeAmountIls),
      });
    }
    if (
      local.kind === "release" &&
      roundMoney(remote.netAmountIls) > roundMoney(local.expectedNetAmountIls)
    ) {
      discrepancies.push({
        code: "over_release_detected",
        providerTransactionId: local.providerTransactionId,
        detail: "זוהתה העברת יתר לבית העסק מעבר לסכום המאושר למימוש.",
        expectedIls: roundMoney(local.expectedNetAmountIls),
        actualIls: roundMoney(remote.netAmountIls),
      });
    }
  }

  for (const [key, remote] of providerByKey.entries()) {
    if (!localByKey.has(key)) {
      discrepancies.push({
        code: "missing_in_local",
        providerTransactionId: remote.providerTransactionId,
        detail: `רשומת ${remote.kind} מופיעה בדוח הספק אך אינה קיימת ב-LOLO.`,
        expectedIls: null,
        actualIls: roundMoney(remote.grossAmountIls),
      });
    }
  }

  const totalProviderChargesIls = sumMoney(
    input.providerEntries
      .filter((e) => e.kind === "charge" && e.status === "settled")
      .map((e) => e.grossAmountIls),
  );
  const totalProviderRefundsIls = sumMoney(
    input.providerEntries
      .filter((e) => e.kind === "refund")
      .map((e) => e.grossAmountIls),
  );
  const totalProviderReleasesIls = sumMoney(
    input.providerEntries
      .filter((e) => e.kind === "release")
      .map((e) => e.netAmountIls),
  );

  return {
    provider: input.provider,
    startDate: input.startDate,
    endDate: input.endDate,
    providerEntryCount: input.providerEntries.length,
    localEntryCount: input.localEntries.length,
    totalProviderChargesIls,
    totalProviderRefundsIls,
    totalProviderReleasesIls,
    discrepancies,
    balanced: discrepancies.length === 0,
  };
}

/**
 * Full sandbox clearing adapter interface, paired with a fail-closed PaymentProvider bridge.
 */
export type SandboxClearingAdapter = {
  readonly id: SandboxPaymentCandidateId;
  readonly displayName: string;
  readonly requiredEnvVars: readonly string[];
  readonly capabilities: ProviderCapabilityMatrix;
  readonly paymentProviderBridge: PaymentProvider;

  getStatus(): SandboxCandidateStatus;
  createCheckoutSession(
    input: GroupGiftContributionChargeInput,
  ): Promise<SandboxCheckoutSession>;
  releaseReleaseForRedemption(
    input: RedemptionReleaseInput,
  ): Promise<ReleaseReleaseResult>;
  createRefund(input: SandboxRefundInput): Promise<SandboxRefundResult>;
  verifyWebhook(input: {
    rawBody: string;
    signature: string | null;
    secret?: string;
  }): WebhookCheck;
  parseWebhookEvent(rawBody: string): NormalizedSandboxWebhookEvent;
  fetchReconciliationReport(
    request: ReconciliationReportRequest,
  ): Promise<ProviderLedgerEntry[]>;
};
