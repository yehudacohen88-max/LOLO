import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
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

export const TRANZILA_SANDBOX_ID = "tranzila_finance_sandbox" as const;

export const TRANZILA_SANDBOX_REQUIRED_ENV_VARS = [
  "TRANZILA_SANDBOX_TERMINAL",
  "TRANZILA_SANDBOX_APP_KEY",
  "TRANZILA_SANDBOX_SECRET",
  "TRANZILA_SANDBOX_WEBHOOK_SECRET",
] as const;

export const TRANZILA_FINANCE_CAPABILITIES: ProviderCapabilityMatrix = {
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

export const TRANZILA_FINANCE_VENDOR_BLOCKERS: readonly string[] = [
  "נדרשים פרטי מסוף ומפתחות Sandbox רשמיים מ-Tranzila (TRANZILA_SANDBOX_*).",
  "נדרש אישור מסחרי ומשפטי מול Tranzila Finance להסדר החזקת כספי לקוחות אצל גורם מורשה עד למימוש השובר.",
  "נדרש אישור טכני מ-Tranzila לממשק שחרור כספים חלקי לפי מימוש (Tranzila Finance split/release או קוד מוסד MASAV להעברות לבתי עסק).",
];

const DEFAULT_TRANZILA_SANDBOX_API_BASE = "https://sandbox-api.tranzila.com";
const DEFAULT_TRANZILA_SANDBOX_HOSTED_BASE = "https://direct.tranzila.com";

export function buildTranzilaV1AuthHeaders(input: {
  appKey: string;
  secret: string;
  requestTimeUnix?: number;
  nonce?: string;
}): Record<string, string> {
  const requestTime = String(input.requestTimeUnix ?? Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? randomBytes(40).toString("hex");
  const accessToken = createHmac("sha256", `${input.secret}${requestTime}${nonce}`)
    .update(input.appKey, "utf8")
    .digest("hex");

  return {
    "Content-Type": "application/json",
    "X-tranzila-api-app-key": input.appKey,
    "X-tranzila-api-request-time": requestTime,
    "X-tranzila-api-nonce": nonce,
    "X-tranzila-api-access-token": accessToken,
  };
}

export function signTranzilaWebhookBody(rawBody: string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

function safeCompareHex(presented: string, expected: string): boolean {
  if (!presented || presented.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(presented, "utf8"), Buffer.from(expected, "utf8"));
}

function assertTranzilaSandboxUrl(url: string): void {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();
  const isAllowedSandboxHost =
    host.includes("sandbox") || host.endsWith(".test") || host === "localhost";
  if (!isAllowedSandboxHost) {
    throw new SandboxGuardrailError(
      "sandbox_live_host_forbidden",
      "מתאם Tranzila Sandbox חוסם פנייה לשרת Production חי.",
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
    assertTranzilaSandboxUrl(req.url);
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    const text = await res.text();
    return { status: res.status, body: text };
  };
}

export function evaluateTranzilaFinanceSandboxStatus(
  env: SandboxEnv,
): SandboxCandidateStatus {
  const missingEnvVars = findMissingEnvVars(env, TRANZILA_SANDBOX_REQUIRED_ENV_VARS);
  const configured = missingEnvVars.length === 0;
  return {
    id: TRANZILA_SANDBOX_ID,
    displayName: "Tranzila Finance (Sandbox)",
    mode: configured ? "sandbox_ready" : "sandbox_unconfigured",
    selectedAsFinal: false,
    liveMoneyAllowed: false,
    configured,
    requiredEnvVars: TRANZILA_SANDBOX_REQUIRED_ENV_VARS,
    missingEnvVars,
    capabilities: TRANZILA_FINANCE_CAPABILITIES,
    vendorFundsConfirmation: UNCONFIRMED_VENDOR_FUNDS_CAPABILITIES,
    vendorBlockers: [...TRANZILA_FINANCE_VENDOR_BLOCKERS],
  };
}

export function createTranzilaFinanceSandboxAdapter(options?: {
  env?: SandboxEnv;
  transport?: SandboxHttpTransport;
}): SandboxClearingAdapter {
  const env = options?.env ?? process.env;
  const transport = options?.transport ?? createLiveFetchTransport(env);

  function requireConfig() {
    assertSandboxOnlyMode(env);
    const missing = findMissingEnvVars(env, TRANZILA_SANDBOX_REQUIRED_ENV_VARS);
    if (missing.length > 0) {
      throw new SandboxProviderNotConfiguredError(TRANZILA_SANDBOX_ID, missing);
    }
    const apiBaseUrl = (
      env.TRANZILA_SANDBOX_API_BASE_URL?.trim() || DEFAULT_TRANZILA_SANDBOX_API_BASE
    ).replace(/\/+$/, "");
    assertSandboxOnlyMode(env, apiBaseUrl);
    assertTranzilaSandboxUrl(apiBaseUrl);
    const hostedBaseUrl = (
      env.TRANZILA_SANDBOX_HOSTED_BASE_URL?.trim() || DEFAULT_TRANZILA_SANDBOX_HOSTED_BASE
    ).replace(/\/+$/, "");

    return {
      terminal: env.TRANZILA_SANDBOX_TERMINAL!.trim(),
      appKey: env.TRANZILA_SANDBOX_APP_KEY!.trim(),
      secret: env.TRANZILA_SANDBOX_SECRET!.trim(),
      webhookSecret: env.TRANZILA_SANDBOX_WEBHOOK_SECRET!.trim(),
      masavInstitutionCode: env.TRANZILA_SANDBOX_MASAV_INSTITUTION_CODE?.trim() || null,
      apiBaseUrl,
      hostedBaseUrl,
    };
  }

  return {
    id: TRANZILA_SANDBOX_ID,
    displayName: "Tranzila Finance (Sandbox)",
    requiredEnvVars: TRANZILA_SANDBOX_REQUIRED_ENV_VARS,
    capabilities: TRANZILA_FINANCE_CAPABILITIES,
    paymentProviderBridge: createLiveProviderStub(TRANZILA_SANDBOX_ID),

    getStatus() {
      return evaluateTranzilaFinanceSandboxStatus(env);
    },

    async createCheckoutSession(
      input: GroupGiftContributionChargeInput,
    ): Promise<SandboxCheckoutSession> {
      const cfg = requireConfig();
      const amountIls = roundMoney(input.amountIls);
      if (!Number.isFinite(amountIls) || amountIls <= 0) {
        throw new SandboxGuardrailError("invalid_charge_amount", "סכום החיוב חייב להיות חיובי.");
      }

      // Tranzila Handshake V2 locks the exact transaction amount for 20 minutes (thtk).
      const handshakePayload = {
        terminal_name: cfg.terminal,
        sum: amountIls.toFixed(2),
        currency: 1, // 1 = ILS in Tranzila
        order_id: input.orderId,
        event_id: input.eventId,
        gift_id: input.giftId,
        store_id: input.storeId,
        payer_role: input.payerRole,
        idempotency_key: input.idempotencyKey,
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/v2/handshake/create`,
        method: "POST",
        headers: {
          ...buildTranzilaV1AuthHeaders({ appKey: cfg.appKey, secret: cfg.secret }),
          "X-Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify(handshakePayload),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "tranzila_handshake_failed",
          `Tranzila Handshake V2 החזיר סטטוס ${res.status}.`,
        );
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(res.body) as Record<string, unknown>;
      } catch {
        throw new SandboxGuardrailError(
          "tranzila_handshake_invalid_json",
          "תשובת Handshake V2 מ-Tranzila אינה JSON תקין.",
        );
      }

      const thtk = typeof parsed.thtk === "string" ? parsed.thtk.trim() : "";
      if (!thtk) {
        throw new SandboxGuardrailError(
          "tranzila_handshake_missing_token",
          "תשובת Handshake V2 מ-Tranzila חסרה את אסימון thtk.",
        );
      }

      const params = new URLSearchParams({
        thtk,
        sum: amountIls.toFixed(2),
        currency: "1",
        tranmode: "A",
        lang: "il",
        notify_url: input.callbackUrl,
        success_url_address: input.returnUrl,
        fail_url_address: input.returnUrl,
        order_id: input.orderId,
        gift_id: input.giftId,
        contact: input.payerName,
      });
      if (input.payerEmail) {
        params.set("email", input.payerEmail);
      }

      const legalRef = input.legalArrangementRef?.trim() || null;

      return {
        provider: TRANZILA_SANDBOX_ID,
        sandbox: true,
        orderId: input.orderId,
        eventId: input.eventId,
        giftId: input.giftId,
        payerRole: input.payerRole,
        amountIls,
        currency: "ILS",
        providerSessionId: thtk,
        checkoutUrl: `${cfg.hostedBaseUrl}/${encodeURIComponent(cfg.terminal)}/iframenew.php?${params.toString()}`,
        idempotencyKey: input.idempotencyKey,
        custody: {
          loloHoldsFunds: false,
          custodyStatus: legalRef ? "held_by_licensed_entity" : "pending_legal_arrangement",
          licensedEntityName: "Tranzila Finance / Licensed Israeli Acquirer (Subject to Agreement)",
          legalArrangementRef: legalRef,
          externalCustodyReference: `tranzila-terminal:${cfg.terminal}:${input.giftId}`,
        },
        rawRequestPayload: handshakePayload,
      };
    },

    async releaseReleaseForRedemption(
      input: RedemptionReleaseInput,
    ): Promise<ReleaseReleaseResult> {
      const cfg = requireConfig();
      const computed = computeRedemptionRelease(input);

      // Tranzila public API does not expose an automated marketplace sub-wallet release endpoint;
      // prepare an auditable Tranzila Finance / MASAV settlement release instruction.
      const releasePayload = {
        channel: "tranzila_finance_masav_instruction",
        terminal_name: cfg.terminal,
        masav_institution_code: cfg.masavInstitutionCode,
        store_external_account_id: input.storeExternalAccountId,
        redemption_id: input.redemptionId,
        voucher_id: input.voucherId,
        gift_id: input.giftId,
        store_id: input.storeId,
        gross_amount_ils: computed.split.grossAmount,
        commission_percent: computed.split.commissionPercent,
        commission_amount_ils: computed.split.commissionAmount,
        net_release_amount_ils: computed.split.payableAmount,
        due_at: computed.dueAt,
        is_partial_release: computed.isPartialRedemption,
        legal_arrangement_ref: input.custody.legalArrangementRef,
        idempotency_key: input.idempotencyKey,
      };

      return {
        provider: TRANZILA_SANDBOX_ID,
        sandbox: true,
        releaseReference: `trz-sbx-release-${input.redemptionId}`,
        mode: "masav_batch_instruction_prepared",
        status: "pending_vendor_settlement",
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
        rawRequestPayload: releasePayload,
      };
    },

    async createRefund(input: SandboxRefundInput): Promise<SandboxRefundResult> {
      const cfg = requireConfig();
      const { isPartialRefund } = assertRefundAllowed(input);
      const refundAmountIls = roundMoney(input.refundAmountIls);

      const refundPayload = {
        terminal_name: cfg.terminal,
        txn_type: "credit",
        txn_currency_code: "ILS",
        reference_transaction_index: input.providerTransactionId,
        amount: refundAmountIls.toFixed(2),
        order_id: input.orderId,
        reason: input.reason,
        idempotency_key: input.idempotencyKey,
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/v1/transaction/credit_card/create`,
        method: "POST",
        headers: {
          ...buildTranzilaV1AuthHeaders({ appKey: cfg.appKey, secret: cfg.secret }),
          "X-Idempotency-Key": input.idempotencyKey,
        },
        body: JSON.stringify(refundPayload),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "tranzila_refund_failed",
          `בקשת הזיכוי ב-Tranzila נכשלה עם סטטוס ${res.status}.`,
        );
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(res.body) as Record<string, unknown>;
      } catch {
        throw new SandboxGuardrailError(
          "tranzila_refund_invalid_json",
          "תשובת הזיכוי מ-Tranzila אינה JSON תקין.",
        );
      }

      const errorCode = parsed.error_code;
      if (errorCode !== 0 && errorCode !== "0" && errorCode !== undefined) {
        throw new SandboxGuardrailError(
          "tranzila_refund_rejected",
          `Tranzila דחה את הזיכוי (error_code=${String(errorCode)}).`,
        );
      }

      const txResult = (parsed.transaction_result ?? parsed) as Record<string, unknown>;
      const refundReference = String(
        txResult.transaction_id ?? txResult.index ?? `trz-sbx-ref-${input.idempotencyKey}`,
      );

      return {
        provider: TRANZILA_SANDBOX_ID,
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
      const secret = (input.secret ?? env.TRANZILA_SANDBOX_WEBHOOK_SECRET ?? "").trim();
      const signature = (input.signature ?? "").trim().toLowerCase().replace(/^sha256=/, "");
      if (!secret || !signature) {
        return { ok: false };
      }
      const expected = signTranzilaWebhookBody(input.rawBody, secret);
      return safeCompareHex(signature, expected) ? { ok: true } : { ok: false };
    },

    parseWebhookEvent(rawBody: string): NormalizedSandboxWebhookEvent {
      let data: Record<string, unknown>;
      try {
        data = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        const params = new URLSearchParams(rawBody);
        if ([...params.keys()].length === 0) {
          throw new SandboxGuardrailError("tranzila_webhook_invalid", "גוף ה-Webhook של Tranzila אינו תקין.");
        }
        data = Object.fromEntries(params.entries());
      }

      const responseCode = String(data.Response ?? data.response_code ?? "").trim();
      const tranMode = String(data.tranmode ?? data.txn_type ?? "A").trim().toLowerCase();
      const txId = String(data.index ?? data.transaction_id ?? "").trim();
      const orderId = typeof data.order_id === "string" && data.order_id.trim() ? data.order_id.trim() : null;
      const amountIls = roundMoney(Number(data.sum ?? data.amount));
      const occurredAt =
        typeof data.occurred_at === "string" && data.occurred_at.trim()
          ? data.occurred_at.trim()
          : new Date().toISOString();

      if (!txId || !Number.isFinite(amountIls) || amountIls <= 0) {
        throw new SandboxGuardrailError(
          "tranzila_webhook_missing_fields",
          "עדכון Tranzila חסר מזהה עסקה או סכום תקין.",
        );
      }

      let eventType: NormalizedSandboxWebhookEvent["eventType"];
      if (tranMode === "c" || tranMode === "credit") {
        eventType = "refund.succeeded";
      } else if (responseCode === "000" || responseCode === "0") {
        eventType = "payment.succeeded";
      } else {
        eventType = "payment.failed";
      }

      const eventId = String(data.event_id ?? `trz:${txId}:${eventType}`);
      return {
        provider: TRANZILA_SANDBOX_ID,
        eventId,
        idempotencyKey: `tranzila:${txId}:${eventType}`,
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
      const body = {
        terminal_name: cfg.terminal,
        transaction_start_date: request.startDate,
        transaction_end_date: request.endDate,
        page: 1,
      };

      const res = await transport({
        url: `${cfg.apiBaseUrl}/v1/transaction/get`,
        method: "POST",
        headers: buildTranzilaV1AuthHeaders({ appKey: cfg.appKey, secret: cfg.secret }),
        body: JSON.stringify(body),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new SandboxGuardrailError(
          "tranzila_report_failed",
          `שליפת דוח התאמה מ-Tranzila נכשלה עם סטטוס ${res.status}.`,
        );
      }

      const parsed = JSON.parse(res.body) as {
        transactions?: Array<Record<string, unknown>>;
      };
      const rows = Array.isArray(parsed.transactions) ? parsed.transactions : [];
      return rows.map((row): ProviderLedgerEntry => {
        const rawKind = String(row.txn_type ?? row.kind ?? "debit").toLowerCase();
        const kind: ProviderLedgerEntry["kind"] =
          rawKind === "credit" || rawKind === "refund"
            ? "refund"
            : rawKind === "release"
              ? "release"
              : "charge";
        const gross = roundMoney(Number(row.amount ?? row.sum ?? 0));
        const fee = roundMoney(Number(row.fee_amount ?? row.commission_amount ?? 0));
        const net = roundMoney(Number(row.net_amount ?? gross - fee));
        const statusRaw = String(row.status ?? "settled").toLowerCase();
        const status: ProviderLedgerEntry["status"] =
          statusRaw === "failed"
            ? "failed"
            : statusRaw === "pending"
              ? "pending"
              : kind === "refund"
                ? "refunded"
                : "settled";
        return {
          kind,
          providerTransactionId: String(row.transaction_id ?? row.index ?? ""),
          orderId: typeof row.order_id === "string" ? row.order_id : null,
          redemptionId: typeof row.redemption_id === "string" ? row.redemption_id : null,
          grossAmountIls: gross,
          feeAmountIls: fee,
          netAmountIls: net,
          status,
          occurredAt: String(row.transaction_date ?? row.occurred_at ?? ""),
        };
      });
    },
  };
}
