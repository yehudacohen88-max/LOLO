import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { roundMoney } from "@/lib/money";
import { createLiveProviderStub } from "../live-stub";
import {
  UNCONFIRMED_VENDOR_FUNDS_CAPABILITIES,
  assertRefundAllowed,
  assertSandboxOnlyMode,
  computeRedemptionRelease,
  findMissingEnvVars,
  SandboxGuardrailError,
  SandboxProviderNotConfiguredError,
  type GroupGiftContributionChargeInput,
  type NormalizedSandboxWebhookEvent,
  type ReleaseReleaseResult,
  type ProviderCapabilityMatrix,
  type ProviderLedgerEntry,
  type ReconciliationReportRequest,
  type RedemptionReleaseInput,
  type SandboxCandidateStatus,
  type SandboxClearingAdapter,
  type SandboxCheckoutSession,
  type SandboxEnv,
  type SandboxHttpTransport,
  type SandboxRefundInput,
  type SandboxRefundResult,
} from "../sandbox-contract";

export const PAYME_SANDBOX_ID = "payme_sandbox" as const;

export const PAYME_SANDBOX_REQUIRED_ENV_VARS = [
  "PAYME_SANDBOX_CLIENT_KEY",
  "PAYME_SANDBOX_SELLER_ID",
  "PAYME_SANDBOX_CALLBACK_SECRET",
] as const;

export const PAYME_CAPABILITIES: ProviderCapabilityMatrix = {
  hostedCheckoutMultiGuest: "native_api",
  singleVoucherAlignment: "native_api",
  licensedFundsCustody: "requires_vendor_confirmation",
  redemptionGatedRelease: "requires_vendor_confirmation",
  partialRedemptionPartialRelease: "requires_vendor_confirmation",
  configurableCommissionSplit: "native_api",
  fullAndPartialRefunds: "native_api",
  signedWebhooks: "native_api",
  reconciliationReports: "native_api",
};

export const PAYME_VENDOR_BLOCKERS: readonly string[] = [
  "נדרשים פרטי שותף (payme_client_key), מזהה מוכר (seller_payme_id) וסוד חתימת callbacks לסביבת Sandbox מ-PayMe.",
  "נדרש אישור משפטי ומסחרי להחזקת כספי מתנה משותפת אצל גורם מורשה עד למימוש בפועל (לפני הפעלת שחרור כספים אמיתי).",
  "נדרש אימות מול PayMe לגבי זמינות החזקת יתרה ייעודית לפול מתנה משותפת ושחרור משיכות חלקיות (withdraw-balance) כנגד מימושים חלקיים של שובר יחיד.",
];

const DEFAULT_PAYME_SANDBOX_API_BASE = "https://sandbox.payme.io/api";

function ilsToAgorot(amountIls: number): number {
  return Math.round(roundMoney(amountIls) * 100);
}

function agorotToIls(agorot: number): number {
  return roundMoney(agorot / 100);
}

function assertPayMeSandboxUrl(url: string): void {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const isAllowedSandboxHost =
    host === "sandbox.payme.io" || host.endsWith(".test") || host === "localhost";
  if (!isAllowedSandboxHost) {
    throw new SandboxGuardrailError(
      "sandbox_live_host_forbidden",
      "מתאם PayMe Sandbox חוסם פנייה לשרת Production (live.payme.io / ng.payme.io).",
    );
  }
}

function createDisabledNetworkTransport(): SandboxHttpTransport {
  return async () => {
    throw new SandboxGuardrailError(
      "sandbox_network_disabled",
      "קריאות רשת חיצוניות ממתאם ה-Sandbox כבויות כברירת מחדל (הזרק transport לבדיקות או הפעל LOLO_SANDBOX_ALLOW_HTTP=true בסביבת Sandbox מאושרת).",
    );
  };
}

function createLiveFetchTransport(env: SandboxEnv): SandboxHttpTransport {
  if ((env.LOLO_SANDBOX_ALLOW_HTTP ?? "").trim().toLowerCase() !== "true") {
    return createDisabledNetworkTransport();
  }
  return async (req) => {
    assertSandboxOnlyMode(env, req.url);
    assertPayMeSandboxUrl(req.url);
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    const text = await res.text();
    return { status: res.status, body: text };
  };
}

function safeCompareHex(presented: string, expected: string): boolean {
  if (!presented || presented.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
}

/**
 * Computes PayMe partner callback signature (documented MD5 partner formula:
 * md5(secret + payme_sale_id + sale_created)) or HMAC-SHA256 over raw body.
 */
export function signPayMePartnerCallback(input: {
  secret: string;
  paymeSaleId: string;
  saleCreated: string;
}): string {
  return createHash("md5")
    .update(`${input.secret}${input.paymeSaleId}${input.saleCreated}`, "utf8")
    .digest("hex");
}

export function signPayMeHmacBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function parseRawPayMePayload(rawBody: string): Record<string, string> {
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v !== undefined && v !== null) {
          out[k] = String(v);
        }
      }
      return out;
    }
  } catch {
    // Fall through to form-urlencoded (PayMe's default callback format).
  }
  const params = new URLSearchParams(rawBody);
  return Object.fromEntries(params.entries());
}

export function evaluatePayMeSandboxStatus(env: SandboxEnv): SandboxCandidateStatus {
  const missingEnvVars = findMissingEnvVars(env, PAYME_SANDBOX_REQUIRED_ENV_VARS);
  const configured = missingEnvVars.length === 0;
  return {
    id: PAYME_SANDBOX_ID,
    displayName: "PayMe Israel (Sandbox)",
    mode: configured ? "sandbox_ready" : "sandbox_unconfigured",
    selectedAsFinal: false,
    liveMoneyAllowed: false,
    configured,
    requiredEnvVars: PAYME_SANDBOX_REQUIRED_ENV_VARS,
    missingEnvVars,
    capabilities: PAYME_CAPABILITIES,
    vendorFundsConfirmation: UNCONFIRMED_VENDOR_FUNDS_CAPABILITIES,
    vendorBlockers: [...PAYME_VENDOR_BLOCKERS],
  };
}

export function createPayMeSandboxAdapter(options?: {
  env?: SandboxEnv;
  transport?: SandboxHttpTransport;
}): SandboxClearingAdapter {
  const env = options?.env ?? process.env;
  const transport = options?.transport ?? createLiveFetchTransport(env);

  function requireConfig() {
    assertSandboxOnlyMode(env);
    const missing = findMissingEnvVars(env, PAYME_SANDBOX_REQUIRED_ENV_VARS);
    if (missing.length > 0) {
      throw new SandboxProviderNotConfiguredError(PAYME_SANDBOX_ID, missing);
    }
    const apiBaseUrl = (
      env.PAYME_SANDBOX_API_BASE_URL?.trim() || DEFAULT_PAYME_SANDBOX_API_BASE
    ).replace(/\/+$/, "");
    assertSandboxOnlyMode(env, apiBaseUrl);
    assertPayMeSandboxUrl(apiBaseUrl);

    return {
      clientKey: env.PAYME_SANDBOX_CLIENT_KEY!.trim(),
      defaultSellerId: env.PAYME_SANDBOX_SELLER_ID!.trim(),
      callbackSecret: env.PAYME_SANDBOX_CALLBACK_SECRET!.trim(),
      apiBaseUrl,
    };
  }

  return {
    id: PAYME_SANDBOX_ID,
    displayName: "PayMe Israel (Sandbox)",
    requiredEnvVars: PAYME_SANDBOX_REQUIRED_ENV_VARS,
    capabilities: PAYME_CAPABILITIES,
    paymentProviderBridge: createLiveProviderStub(PAYME_SANDBOX_ID),

    getStatus() {
      return evaluatePayMeSandboxStatus(env);
    },

    async createCheckoutSession(
      input: GroupGiftContributionChargeInput,
    ): Promise<SandboxCheckoutSession> {
      const cfg = requireConfig();
      const amountIls = roundMoney(input.amountIls);
      if (!Number.isFinite(amountIls) || amountIls <= 0) {
        throw new SandboxGuardrailError("invalid_charge_amount", "סכום החיוב חייב להיות חיובי.");
      }

      const sellerPaymeId = input.storeExternalAccountId?.trim() || cfg.defaultSellerId;
      const salePayload = {
        seller_payme_id: sellerPaymeId,
        payme_client_key: cfg.clientKey,
        sale_price: ilsToAgorot(amountIls),
        currency: "ILS",
        product_name:
          input.payerRole === "host_top_up"
            ? `LOLO Host Top-Up (${input.giftId})`
            : `LOLO Group Gift Contribution (${input.giftId})`,
        transaction_id: input.orderId,
        sale_callback_url: input.callbackUrl,
        sale_return_url: input.returnUrl,
        language: "he",
        sale_send_creation_callback: false,
        custom_data: JSON.stringify({
          eventId: input.eventId,
          giftId: input.giftId,
          storeId: input.storeId,
          payerRole: input.payerRole,
          idempotencyKey: input.idempotencyKey,
        }),
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/generate-sale`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify(salePayload),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "payme_generate_sale_failed",
          `PayMe generate-sale החזיר סטטוס ${res.status}.`,
        );
      }

      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      if (parsed.status_code !== 0) {
        throw new SandboxGuardrailError(
          "payme_generate_sale_rejected",
          `PayMe דחה את יצירת העסקה (status_code=${String(parsed.status_code)}).`,
        );
      }

      const saleUrl = typeof parsed.sale_url === "string" ? parsed.sale_url.trim() : "";
      const paymeSaleId = typeof parsed.payme_sale_id === "string" ? parsed.payme_sale_id.trim() : "";
      if (!saleUrl || !paymeSaleId) {
        throw new SandboxGuardrailError(
          "payme_generate_sale_incomplete",
          "תשובת generate-sale מ-PayMe חסרה sale_url או payme_sale_id.",
        );
      }

      const legalRef = input.legalArrangementRef?.trim() || null;

      return {
        provider: PAYME_SANDBOX_ID,
        sandbox: true,
        orderId: input.orderId,
        eventId: input.eventId,
        giftId: input.giftId,
        payerRole: input.payerRole,
        amountIls,
        currency: "ILS",
        providerSessionId: paymeSaleId,
        checkoutUrl: saleUrl,
        idempotencyKey: input.idempotencyKey,
        custody: {
          loloHoldsFunds: false,
          custodyStatus: legalRef ? "held_by_licensed_entity" : "pending_legal_arrangement",
          licensedEntityName: "PayMe Licensed Marketplace Escrow / Sub-Store Custody (Subject to Agreement)",
          legalArrangementRef: legalRef,
          externalCustodyReference: `payme-seller:${sellerPaymeId}:${input.giftId}`,
        },
        rawRequestPayload: salePayload,
      };
    },

    async releaseReleaseForRedemption(
      input: RedemptionReleaseInput,
    ): Promise<ReleaseReleaseResult> {
      const cfg = requireConfig();
      const computed = computeRedemptionRelease(input);

      // PayMe Platforms & Marketplaces API: withdraw-balance for partial/full store release.
      const withdrawalPayload = {
        payme_client_key: cfg.clientKey,
        seller_payme_id: input.storeExternalAccountId.trim(),
        withdrawal_amount: ilsToAgorot(computed.split.payableAmount),
        withdrawal_currency: "ILS",
        withdrawal_description: `LOLO redemption ${input.redemptionId} (voucher ${input.voucherId})`,
        external_reference: input.idempotencyKey,
        metadata: {
          redemptionId: input.redemptionId,
          voucherId: input.voucherId,
          giftId: input.giftId,
          storeId: input.storeId,
          grossAmountIls: computed.split.grossAmount,
          commissionPercent: computed.split.commissionPercent,
          commissionAmountIls: computed.split.commissionAmount,
          legalArrangementRef: input.custody.legalArrangementRef,
        },
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/withdraw-balance`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify(withdrawalPayload),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "payme_withdrawal_failed",
          `PayMe withdraw-balance החזיר סטטוס ${res.status}.`,
        );
      }

      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      if (parsed.status_code !== 0) {
        throw new SandboxGuardrailError(
          "payme_withdrawal_rejected",
          `PayMe דחה את שחרור הכספים (status_code=${String(parsed.status_code)}).`,
        );
      }

      const releaseReference = String(
        parsed.withdrawal_id ?? parsed.payme_withdrawal_id ?? `pm-sbx-wd-${input.redemptionId}`,
      );

      return {
        provider: PAYME_SANDBOX_ID,
        sandbox: true,
        releaseReference,
        mode: "api_release_executed",
        status: "submitted",
        redemptionId: input.redemptionId,
        voucherId: input.voucherId,
        grossAmountIls: computed.split.grossAmount,
        commissionAmountIls: computed.split.commissionAmount,
        netReleaseAmountIls: computed.split.payableAmount,
        commissionPercent: computed.split.commissionPercent,
        dueAt: computed.dueAt,
        isPartialRelease: computed.isPartialRedemption,
        remainingVoucherBalanceIls: computed.remainingVoucherBalanceIls,
        nextCustodyStatus: computed.nextCustodyStatus,
        rawRequestPayload: withdrawalPayload,
      };
    },

    async createRefund(input: SandboxRefundInput): Promise<SandboxRefundResult> {
      const cfg = requireConfig();
      const { isPartialRefund } = assertRefundAllowed(input);
      const refundAmountIls = roundMoney(input.refundAmountIls);

      const refundPayload = {
        payme_client_key: cfg.clientKey,
        seller_payme_id: input.storeExternalAccountId?.trim() || cfg.defaultSellerId,
        payme_sale_id: input.providerTransactionId,
        sale_refund_amount: ilsToAgorot(refundAmountIls),
        language: "he",
        refund_reason: input.reason,
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/refund-sale`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify(refundPayload),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "payme_refund_failed",
          `PayMe refund-sale החזיר סטטוס ${res.status}.`,
        );
      }

      const parsed = JSON.parse(res.body) as Record<string, unknown>;
      if (parsed.status_code !== 0) {
        throw new SandboxGuardrailError(
          "payme_refund_rejected",
          `PayMe דחה את ההחזר (status_code=${String(parsed.status_code)}).`,
        );
      }

      const refundReference = String(
        parsed.payme_transaction_id ?? parsed.refund_id ?? `pm-sbx-ref-${input.idempotencyKey}`,
      );

      return {
        provider: PAYME_SANDBOX_ID,
        sandbox: true,
        refundReference,
        orderId: input.orderId,
        providerTransactionId: input.providerTransactionId,
        refundAmountIls,
        isPartialRefund,
        status: "refunded",
        idempotencyKey: input.idempotencyKey,
        rawRequestPayload: refundPayload,
      };
    },

    verifyWebhook(input) {
      const secret = (input.secret ?? env.PAYME_SANDBOX_CALLBACK_SECRET ?? "").trim();
      if (!secret) {
        return { ok: false };
      }
      const fields = parseRawPayMePayload(input.rawBody);
      const notifyType = (fields.notify_type ?? "").trim().toLowerCase();
      // Per PayMe docs, sale-create callbacks are unsigned and must never authorize capture.
      if (notifyType === "sale-create") {
        return { ok: false };
      }

      const presented = (
        input.signature ??
        fields.payme_signature ??
        ""
      )
        .trim()
        .toLowerCase()
        .replace(/^sha256=/, "");
      if (!presented) {
        return { ok: false };
      }

      if (fields.payme_sale_id && fields.sale_created) {
        const expectedPartnerSig = signPayMePartnerCallback({
          secret,
          paymeSaleId: fields.payme_sale_id,
          saleCreated: fields.sale_created,
        });
        if (safeCompareHex(presented, expectedPartnerSig)) {
          return { ok: true };
        }
      }

      const expectedHmac = signPayMeHmacBody(input.rawBody, secret);
      return safeCompareHex(presented, expectedHmac) ? { ok: true } : { ok: false };
    },

    parseWebhookEvent(rawBody: string): NormalizedSandboxWebhookEvent {
      const fields = parseRawPayMePayload(rawBody);
      const notifyType = (fields.notify_type ?? "").trim().toLowerCase();
      if (notifyType === "sale-create") {
        throw new SandboxGuardrailError(
          "payme_unsigned_event_rejected",
          "אירוע sale-create אינו חתום ואינו מאשר תשלום.",
        );
      }

      const txId = (
        fields.payme_sale_id ||
        fields.payme_transaction_id ||
        fields.withdrawal_id ||
        ""
      ).trim();
      const orderId = fields.transaction_id?.trim() || null;

      let eventType: NormalizedSandboxWebhookEvent["eventType"];
      if (notifyType === "sale-complete") {
        eventType = "payment.succeeded";
      } else if (notifyType === "sale-failure") {
        eventType = "payment.failed";
      } else if (notifyType === "refund") {
        eventType = "refund.succeeded";
      } else if (notifyType === "withdrawal-complete") {
        eventType = "release.settled";
      } else {
        throw new SandboxGuardrailError(
          "payme_unknown_notify_type",
          `סוג callback לא נתמך מ-PayMe: ${notifyType || "empty"}.`,
        );
      }

      const rawPrice = Number(fields.price ?? fields.withdrawal_amount ?? 0);
      const amountIls = agorotToIls(rawPrice);
      if (!txId || !Number.isFinite(amountIls) || amountIls <= 0) {
        throw new SandboxGuardrailError(
          "payme_webhook_missing_fields",
          "עדכון PayMe חסר מזהה עסקה או סכום תקין באגורות.",
        );
      }

      const occurredAt = fields.sale_paid_date || fields.sale_created || new Date().toISOString();
      const eventId = fields.payme_transaction_id || `pm:${txId}:${notifyType}`;

      return {
        provider: PAYME_SANDBOX_ID,
        eventId,
        idempotencyKey: `payme:${txId}:${notifyType}`,
        eventType,
        orderId,
        providerTransactionId: txId,
        amountIls,
        currency: "ILS",
        occurredAt,
        signed: true,
      };
    },

    async fetchReconciliationReport(
      request: ReconciliationReportRequest,
    ): Promise<ProviderLedgerEntry[]> {
      const cfg = requireConfig();
      const commonPayload: Record<string, unknown> = {
        payme_client_key: cfg.clientKey,
        start_date: request.startDate,
        end_date: request.endDate,
      };
      if (request.storeExternalAccountId) {
        commonPayload.seller_payme_id = request.storeExternalAccountId;
      }

      const [txRes, wdRes] = await Promise.all([
        transport({
          url: `${cfg.apiBaseUrl}/get-transactions`,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(commonPayload),
        }),
        transport({
          url: `${cfg.apiBaseUrl}/get-withdrawals`,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(commonPayload),
        }),
      ]);

      if (txRes.status < 200 || txRes.status >= 300 || wdRes.status < 200 || wdRes.status >= 300) {
        throw new SandboxGuardrailError(
          "payme_report_failed",
          "שליפת דוחות התאמה מ-PayMe נכשלה.",
        );
      }

      const txBody = JSON.parse(txRes.body) as { items?: Array<Record<string, unknown>> };
      const wdBody = JSON.parse(wdRes.body) as { items?: Array<Record<string, unknown>> };

      const entries: ProviderLedgerEntry[] = [];

      for (const item of Array.isArray(txBody.items) ? txBody.items : []) {
        const typeStr = String(item.sale_type ?? item.transaction_type ?? "sale").toLowerCase();
        const kind: ProviderLedgerEntry["kind"] =
          typeStr.includes("refund") ? "refund" : "charge";
        const gross = agorotToIls(Number(item.sale_price ?? item.price ?? 0));
        const fee = agorotToIls(Number(item.market_fee ?? item.processing_fee ?? 0));
        const net = roundMoney(gross - fee);
        entries.push({
          kind,
          providerTransactionId: String(item.payme_sale_id ?? item.payme_transaction_id ?? ""),
          orderId: typeof item.transaction_id === "string" ? item.transaction_id : null,
          redemptionId: null,
          grossAmountIls: gross,
          feeAmountIls: fee,
          netAmountIls: net,
          status:
            kind === "refund"
              ? "refunded"
              : String(item.sale_status ?? "completed").toLowerCase() === "completed"
                ? "settled"
                : "pending",
          occurredAt: String(item.sale_paid_date ?? item.created ?? ""),
        });
      }

      for (const wd of Array.isArray(wdBody.items) ? wdBody.items : []) {
        const gross = agorotToIls(Number(wd.gross_amount ?? wd.withdrawal_amount ?? 0));
        const fee = agorotToIls(Number(wd.commission_amount ?? 0));
        const net = agorotToIls(Number(wd.withdrawal_amount ?? 0));
        entries.push({
          kind: "release",
          providerTransactionId: String(wd.withdrawal_id ?? ""),
          orderId: null,
          redemptionId: typeof wd.redemption_id === "string" ? wd.redemption_id : null,
          grossAmountIls: gross,
          feeAmountIls: fee,
          netAmountIls: net,
          status:
            String(wd.withdrawal_status ?? "completed").toLowerCase() === "completed"
              ? "settled"
              : "pending",
          occurredAt: String(wd.withdrawal_date ?? ""),
        });
      }

      return entries;
    },
  };
}
