import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../lib/admin/session";
import { resetAccessDeniedLogForTest } from "../lib/monitoring/access-log";
import { MappedCommercialDocumentAdapter } from "../lib/documents/providers/adapter";
import { CommercialDocumentError } from "../lib/documents/providers/contract";
import { createCommercialDocumentAdapter } from "../lib/documents/providers/factory";
import { MemoryCommercialDocumentLedger } from "../lib/documents/providers/ledger";
import {
  DOCUMENT_VENDOR_MAPPERS,
  genericMapper,
  icountMapper,
  morningMapper,
} from "../lib/documents/providers/mappers";
import type { CommercialDocumentSettings } from "../lib/documents/providers/contract";
import {
  DeliveryStatusStore,
  parseResendWebhook,
  parseSmsCallback,
  parseWhatsAppWebhook,
  verifyHmacSignature,
} from "../lib/notifications/connectors/delivery";
import { ResendEmailAdapter } from "../lib/notifications/connectors/email";
import { MessagingConnectorError } from "../lib/notifications/connectors/guard";
import { maskPhone, normalizeIsraeliPhone } from "../lib/notifications/connectors/phone";
import { PhoneChannelSandboxAdapter } from "../lib/notifications/connectors/phone-channels";
import { renderConnectorTemplate } from "../lib/notifications/connectors/templates";
import { SANDBOX_CONNECTORS, buildProviderRegistry } from "../lib/providers/registry";
import {
  buildCommercialReconciliationReport,
  commercialReconciliationCsv,
  type CommercialReportInput,
} from "../lib/reports/commercial-reconciliation";
import { handleCommercialReconciliationExport } from "../app/api/admin/reports/commercial-reconciliation/route";
import { __clearTestCookies, __setTestCookies } from "./next-headers-stub.mjs";
import { createHmac } from "node:crypto";

// Test fixture settings only. Production values come from platform_settings.
const SETTINGS: CommercialDocumentSettings = {
  vatRatePercent: 18,
  vatIncluded: true,
  documentKind: "receipt",
  currency: "ILS",
};

function countingFetch() {
  const calls: Array<{ url: string; body: string }> = [];
  const impl = async (url: string, init: { body: string }) => {
    calls.push({ url, body: init.body });
    return { ok: true, status: 200, json: async () => ({ id: "live-should-not-happen" }) };
  };
  return { calls, impl };
}

describe("commercial document sandbox adapter", () => {
  it("issues a guest receipt, a store commission tax invoice and a tax invoice-receipt", async () => {
    const adapter = createCommercialDocumentAdapter({});
    assert.equal(adapter.sandbox, true);
    const receipt = await adapter.issue({
      kind: "receipt",
      purpose: "guest_payment_receipt",
      idempotencyKey: "order:1111:receipt",
      amount: 118,
      description: "השתתפות במתנה",
      customer: { name: "אורח" },
      link: { referenceType: "order", referenceId: "1111" },
      settings: SETTINGS,
    });
    assert.equal(receipt.kind, "receipt");
    assert.equal(receipt.sandbox, true);
    assert.equal(receipt.amounts.gross, 118);
    assert.equal(receipt.amounts.vat, 18);
    assert.equal(receipt.amounts.net, 100);
    assert.ok(receipt.documentNumber.startsWith("SBX-"));
    assert.ok(receipt.pdfUrl?.startsWith("sandbox://"));

    for (const kind of ["tax_invoice", "tax_invoice_receipt"] as const) {
      const invoice = await adapter.issue({
        kind,
        purpose: "store_commission_invoice",
        idempotencyKey: `redemption:2222:${kind}`,
        amount: 50,
        description: "עמלת LOLO",
        customer: { name: "בית עסק", taxId: "000000000" },
        link: { referenceType: "redemption", referenceId: "2222" },
        settings: SETTINGS,
      });
      assert.equal(invoice.kind, kind);
    }
    assert.equal(adapter.networkCalls, 0);
  });

  it("is idempotent: the same key returns the same document, a conflicting reuse is refused", async () => {
    const adapter = createCommercialDocumentAdapter({}, { ledger: new MemoryCommercialDocumentLedger() });
    const input = {
      kind: "receipt" as const,
      purpose: "guest_payment_receipt" as const,
      idempotencyKey: "order:3333:receipt",
      amount: 200,
      description: "השתתפות",
      customer: { name: "אורח" },
      link: { referenceType: "order" as const, referenceId: "3333" },
      settings: SETTINGS,
    };
    const [a, b] = await Promise.all([adapter.issue(input), adapter.issue(input)]);
    const c = await adapter.issue(input);
    assert.equal(a.externalId, b.externalId);
    assert.equal(a.externalId, c.externalId);
    await assert.rejects(
      adapter.issue({ ...input, amount: 201 }),
      (error: unknown) => error instanceof CommercialDocumentError && error.code === "idempotency_conflict",
    );

    const other = createCommercialDocumentAdapter({});
    const again = await other.issue(input);
    assert.equal(again.externalId, a.externalId, "sandbox ids are deterministic across instances");
  });

  it("issues a partial refund credit note linked to the original and cancels idempotently", async () => {
    const adapter = createCommercialDocumentAdapter({});
    const receipt = await adapter.issue({
      kind: "receipt",
      purpose: "guest_payment_receipt",
      idempotencyKey: "order:4444:receipt",
      amount: 300,
      description: "השתתפות",
      customer: { name: "אורח" },
      link: { referenceType: "order", referenceId: "4444" },
      settings: SETTINGS,
    });
    const credit = await adapter.credit({
      idempotencyKey: "refund:5555:credit",
      original: receipt,
      amount: 100,
      reason: "החזר חלקי",
      settings: SETTINGS,
    });
    assert.equal(credit.kind, "credit_note");
    assert.equal(credit.relatedExternalId, receipt.externalId);
    assert.equal(credit.amounts.gross, 100);
    const replay = await adapter.credit({
      idempotencyKey: "refund:5555:credit",
      original: receipt,
      amount: 100,
      reason: "החזר חלקי",
      settings: SETTINGS,
    });
    assert.equal(replay.externalId, credit.externalId);
    await assert.rejects(
      adapter.credit({
        idempotencyKey: "refund:6666:credit",
        original: receipt,
        amount: 301,
        reason: "יותר מדי",
        settings: SETTINGS,
      }),
      (error: unknown) => error instanceof CommercialDocumentError && error.code === "credit_exceeds_original",
    );
    const cancel = await adapter.cancel({
      idempotencyKey: "cancel:4444:receipt",
      original: receipt,
      reason: "ביטול",
    });
    const cancelAgain = await adapter.cancel({
      idempotencyKey: "cancel:4444:receipt",
      original: receipt,
      reason: "ביטול",
    });
    assert.equal(cancel.status, "cancelled");
    assert.deepEqual(cancelAgain, cancel);
  });

  it("fails closed when VAT, VAT treatment or currency settings are NULL", async () => {
    const adapter = createCommercialDocumentAdapter({});
    const base = {
      kind: "receipt" as const,
      purpose: "guest_payment_receipt" as const,
      idempotencyKey: "order:7777:receipt",
      amount: 100,
      description: "x",
      customer: { name: "אורח" },
      link: { referenceType: "order" as const, referenceId: "7777" },
    };
    for (const settings of [
      { ...SETTINGS, vatRatePercent: null },
      { ...SETTINGS, vatIncluded: null },
      { ...SETTINGS, currency: null },
      { ...SETTINGS, businessLegalName: null },
      { ...SETTINGS, businessNumber: "" },
    ]) {
      await assert.rejects(
        adapter.issue({ ...base, settings }),
        (error: unknown) => error instanceof CommercialDocumentError,
      );
    }
    await assert.rejects(adapter.issue({ ...base, idempotencyKey: "", settings: SETTINGS }));
  });

  it("fails closed for a named vendor without credentials or an unknown vendor, and never goes live without the flag", async () => {
    assert.throws(
      () => createCommercialDocumentAdapter({ DOCUMENT_PROVIDER: "morning" }),
      (error: unknown) =>
        error instanceof CommercialDocumentError && error.code === "document_provider_not_configured",
    );
    assert.throws(
      () => createCommercialDocumentAdapter({ DOCUMENT_PROVIDER: "unknown-vendor" }),
      (error: unknown) => error instanceof CommercialDocumentError && error.code === "document_provider_unknown",
    );
    const fetchSpy = countingFetch();
    const configured = createCommercialDocumentAdapter(
      {
        DOCUMENT_PROVIDER: "icount",
        DOCUMENT_API_BASE_URL: "https://documents.example.test/api",
        DOCUMENT_API_KEY: "DUMMY-DOC-KEY",
      },
      { fetchImpl: fetchSpy.impl },
    );
    assert.equal(configured.sandbox, true, "credentials alone never enable live issuance");
    const doc = await configured.issue({
      kind: "tax_invoice",
      purpose: "store_commission_invoice",
      idempotencyKey: "settlement:8888:invoice",
      amount: 59,
      description: "עמלה",
      customer: { name: "בית עסק" },
      link: { referenceType: "settlement", referenceId: "8888" },
      settings: SETTINGS,
    });
    assert.equal(doc.sandbox, true);
    assert.equal(fetchSpy.calls.length, 0);
  });

  it("maps Morning / Green Invoice, iCount and generic payloads from configured settings only", () => {
    const request = {
      kind: "tax_invoice_receipt" as const,
      amounts: { net: 100, vat: 18, gross: 118 },
      settings: {
        vatRatePercent: 18,
        vatIncluded: true,
        currency: "ILS",
        businessLegalName: null,
        businessNumber: null,
      },
      description: "עמלה",
      customerName: "בית עסק",
      customerEmail: null,
      customerTaxId: null,
      idempotencyKey: "k-12345678",
      link: null,
      relatedExternalId: null,
    };
    assert.equal(morningMapper.mapIssueRequest(request).type, 320);
    assert.equal(morningMapper.mapIssueRequest({ ...request, kind: "credit_note" }).type, 330);
    assert.equal(morningMapper.mapIssueRequest({ ...request, kind: "receipt" }).type, 400);
    assert.equal(icountMapper.mapIssueRequest(request).doctype, "invrec");
    assert.equal(icountMapper.mapIssueRequest({ ...request, kind: "credit_note" }).doctype, "refund");
    assert.equal(genericMapper.mapIssueRequest(request).currency, "ILS");
    assert.equal(DOCUMENT_VENDOR_MAPPERS["green-invoice"], morningMapper);
    assert.deepEqual(
      morningMapper.mapResponse({ id: "abc", number: 12, url: { origin: "https://pdf.example.test/a.pdf" } }),
      { externalId: "abc", documentNumber: "12", pdfUrl: "https://pdf.example.test/a.pdf" },
    );
    assert.equal(icountMapper.mapResponse({ doc_id: "d1", docnum: "7", doc_url: "http://insecure" }).pdfUrl, null);
  });

  it("live transport is used only with the explicit flag and maps the provider response", async () => {
    const calls: string[] = [];
    const adapter = new MappedCommercialDocumentAdapter({
      name: "generic",
      mapper: genericMapper,
      transport: {
        mode: "live",
        baseUrl: "https://documents.example.test/api",
        apiKey: "DUMMY",
        fetchImpl: async (url) => {
          calls.push(url);
          return {
            ok: true,
            status: 200,
            json: async () => ({ externalId: "ext-1", documentNumber: "1001", pdfUrl: "https://x.example.test/1.pdf" }),
          };
        },
      },
    });
    const doc = await adapter.issue({
      kind: "receipt",
      purpose: "guest_payment_receipt",
      idempotencyKey: "order:9999:receipt",
      amount: 10,
      description: "x",
      customer: { name: "a" },
      link: { referenceType: "order", referenceId: "9999" },
      settings: SETTINGS,
    });
    assert.equal(doc.externalId, "ext-1");
    assert.equal(doc.sandbox, false);
    assert.equal(calls.length, 1);
    const fromFactory = createCommercialDocumentAdapter({
      DOCUMENT_PROVIDER: "generic",
      DOCUMENT_API_BASE_URL: "https://documents.example.test/api",
      DOCUMENT_API_KEY: "DUMMY",
      LOLO_LIVE_DOCUMENTS_ENABLED: "TRUE",
    });
    assert.equal(fromFactory.sandbox, true, "flag must be exactly 'true'");
  });
});

describe("email, SMS and WhatsApp sandbox connectors", () => {
  it("normalizes Israeli phone numbers to +972 E.164 and refuses invalid ones", () => {
    for (const raw of ["050-123-4567", "0501234567", "972501234567", "+972 50 123 4567", "00972501234567", "+972 (0)50-123-4567"]) {
      assert.equal(normalizeIsraeliPhone(raw), "+972501234567", raw);
    }
    assert.equal(normalizeIsraeliPhone("03-1234567"), "+97231234567");
    for (const bad of ["", "12345", "+1 415 555 0100", "050-12", "abcdefg"]) {
      assert.throws(() => normalizeIsraeliPhone(bad), (e: unknown) => e instanceof MessagingConnectorError, bad);
    }
    assert.equal(maskPhone("+972501234567").includes("1234"), false);
  });

  it("renders Hebrew RTL templates including the greeting card link", () => {
    const card = renderConnectorTemplate("greeting_card_link", {
      hostName: "יוסי",
      eventTitle: "יום הולדת",
      greetingCardUrl: "https://lolo.example.test/g/abc",
    });
    assert.ok(card.html.includes('dir="rtl"'));
    assert.ok(card.text.includes("https://lolo.example.test/g/abc"));
    const escaped = renderConnectorTemplate("guest_payment_confirmation", {
      guestName: "<script>x</script>",
      eventTitle: "e",
      amount: "1",
      orderId: "o",
    });
    assert.equal(escaped.html.includes("<script>"), false);
  });

  it("email stays sandbox and never calls the network unless live is explicitly enabled", async () => {
    const spy = countingFetch();
    const adapter = new ResendEmailAdapter(
      { NOTIFICATION_EMAIL_PROVIDER: "resend", RESEND_API_KEY: "DUMMY-RESEND", NOTIFICATION_EMAIL_FROM: "LOLO <noreply@example.test>" },
      spy.impl,
    );
    const result = await adapter.send({
      to: "guest@example.test",
      templateId: "guest_payment_confirmation",
      variables: { guestName: "דנה", eventTitle: "אירוע", amount: "100", orderId: "o1" },
      idempotencyKey: "email:order:o1:confirm",
    });
    assert.equal(result.status, "sent_sandbox");
    const replay = await adapter.send({
      to: "guest@example.test",
      templateId: "guest_payment_confirmation",
      variables: {},
      idempotencyKey: "email:order:o1:confirm",
    });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.providerMessageId, result.providerMessageId);
    assert.equal(adapter.recorded.length, 1);
    assert.equal(spy.calls.length, 0);
    assert.equal(adapter.networkCalls, 0);

    const liveMissingKey = new ResendEmailAdapter({ LOLO_LIVE_MESSAGING_ENABLED: "true" }, spy.impl);
    await assert.rejects(
      liveMissingKey.send({
        to: "guest@example.test",
        templateId: "host_voucher_issued",
        variables: {},
        idempotencyKey: "email:voucher:v1:host",
      }),
      (e: unknown) => e instanceof MessagingConnectorError && e.code === "email_provider_not_configured",
    );
    assert.equal(spy.calls.length, 0);
  });

  it("SMS and WhatsApp stay sandbox, normalize recipients, and block live sends without credentials", async () => {
    const spy = countingFetch();
    const adapter = new PhoneChannelSandboxAdapter(
      {
        NOTIFICATION_SMS_PROVIDER: "israeli-sms",
        SMS_PROVIDER_API_URL: "https://sms.example.test/send",
        SMS_PROVIDER_API_KEY: "DUMMY-SMS",
        SMS_PROVIDER_SENDER: "LOLO",
        NOTIFICATION_WHATSAPP_PROVIDER: "whatsapp-cloud",
        WHATSAPP_ACCESS_TOKEN: "DUMMY-WA",
        WHATSAPP_PHONE_NUMBER_ID: "123",
      },
      spy.impl,
    );
    const sms = await adapter.send({
      channel: "sms",
      to: "052-765-4321",
      templateId: "guest_gift_invite",
      variables: { hostName: "יוסי", eventTitle: "חתונה", inviteUrl: "https://lolo.example.test/i/1" },
      idempotencyKey: "sms:invite:1:guest",
    });
    assert.equal(sms.to, "+972527654321");
    assert.equal(sms.status, "sent_sandbox");
    const wa = await adapter.send({
      channel: "whatsapp",
      to: "0527654321",
      templateId: "voucher_delivery",
      variables: { storeName: "חנות", voucherCode: "X", amount: "10" },
      idempotencyKey: "sms:invite:1:guest",
    });
    assert.equal(wa.status, "sent_sandbox");
    assert.notEqual(wa.providerMessageId, sms.providerMessageId);
    assert.equal(spy.calls.length, 0);

    const live = new PhoneChannelSandboxAdapter({ LOLO_LIVE_MESSAGING_ENABLED: "true" }, spy.impl);
    await assert.rejects(
      live.send({
        channel: "sms",
        to: "0527654321",
        templateId: "voucher_delivery",
        variables: {},
        idempotencyKey: "sms:voucher:2:guest",
      }),
      (e: unknown) => e instanceof MessagingConnectorError && e.code === "phone_provider_not_configured",
    );
    assert.equal(spy.calls.length, 0);
  });

  it("ingests delivery status callbacks idempotently without moving backwards", () => {
    const store = new DeliveryStatusStore();
    const delivered = parseResendWebhook({ type: "email.delivered", created_at: "2026-12-28T10:00:00Z", data: { email_id: "e1" } });
    assert.ok(delivered);
    store.apply(delivered!);
    const sent = parseResendWebhook({ type: "email.sent", data: { email_id: "e1" } });
    assert.equal(store.apply(sent!).changed, false);
    assert.equal(store.get("resend", "e1")?.status, "delivered");
    assert.equal(parseResendWebhook({ type: "email.opened", data: { email_id: "e1" } }), null);

    assert.equal(parseSmsCallback({ message_id: "s1", status: "delivered" })?.status, "delivered");
    const wa = parseWhatsAppWebhook({
      entry: [{ changes: [{ value: { statuses: [{ id: "w1", status: "read", timestamp: "1798444800" }] } }] }],
    });
    assert.equal(wa.length, 1);
    assert.equal(wa[0]?.status, "read");

    const body = '{"type":"email.delivered"}';
    const sig = createHmac("sha256", "whsec").update(body).digest("hex");
    assert.equal(verifyHmacSignature(body, sig, "whsec"), true);
    assert.equal(verifyHmacSignature(body, sig, null), false);
    assert.equal(verifyHmacSignature(body + "x", sig, "whsec"), false);
  });

  it("registry lists sandbox connectors without making messaging or invoicing live-ready", () => {
    const registry = buildProviderRegistry({
      env: { NOTIFICATION_PROVIDER: "resend", DOCUMENT_PROVIDER: "morning" },
      settings: {
        notificationChannels: ["email"],
        vatRatePercent: 18,
        vatIncluded: true,
        documentKind: "receipt",
        documentCurrency: "ILS",
        commissionPercent: null,
        paymentTermsDays: null,
        moneyRounding: null,
      },
    });
    assert.equal(registry.messaging.liveReady, false);
    assert.equal(registry.invoicing.liveReady, false);
    assert.ok(SANDBOX_CONNECTORS.messaging.length > 0);
    assert.ok(registry.messaging.checks.some((c) => c.label.includes("Sandbox")));
    assert.ok(registry.invoicing.checks.some((c) => c.label.includes("Sandbox")));
  });
});

function reportInput(overrides: Partial<CommercialReportInput> = {}): CommercialReportInput {
  return {
    gifts: [
      { id: "g1", eventId: "e1", eventTitle: "חתונה", title: "מתנה", storeId: "s1", storeName: "חנות" },
      { id: "g2", eventId: "e2", eventTitle: "יומולדת", title: "מתנה 2", storeId: "s2", storeName: "חנות 2" },
    ],
    paidOrders: [
      { orderId: "o1", giftId: "g1", amount: 300, paymentStatus: "paid", paidAt: "2026-12-01T10:00:00Z" },
      { orderId: "o2", giftId: "g1", amount: 200, paymentStatus: "paid", paidAt: "2026-12-02T10:00:00Z" },
      { orderId: "o3", giftId: "g1", amount: 50, paymentStatus: "paid", paidAt: "2026-12-05T10:00:00Z" },
      { orderId: "o4", giftId: "g2", amount: 80, paymentStatus: "paid", paidAt: "2026-12-03T10:00:00Z" },
    ],
    vouchers: [
      {
        id: "v1",
        giftId: "g1",
        eventId: "e1",
        eventTitle: "חתונה",
        giftTitle: "מתנה",
        storeId: "s1",
        storeName: "חנות",
        amount: 500,
        remainingAmount: 200,
        status: "PARTIALLY_REDEEMED",
        issuedAt: "2026-12-03T10:00:00Z",
        demoOnly: false,
      },
    ],
    redemptions: [
      { id: "r1", voucherId: "v1", storeId: "s1", amount: 200, redeemedAt: "2026-12-10T10:00:00Z", commissionPercentSnapshot: 10, settlementStatus: "UNSETTLED" },
      { id: "r2", voucherId: "v1", storeId: "s1", amount: 100, redeemedAt: "2026-12-12T10:00:00Z", commissionPercentSnapshot: null, settlementStatus: "UNSETTLED" },
    ],
    documents: [
      { id: "d1", orderId: "o1", settlementId: null, kind: "receipt", externalId: "EXT-1", status: "issued", simulated: true },
    ],
    lateExceptions: [
      { id: "x1", giftId: "g1", voucherId: "v1", orderId: "o3", amount: 50, status: "pending_review" },
    ],
    settlementLines: [],
    policy: { rounding: "half_away_from_zero", fallbackCommissionPercent: 8, fallbackPaymentTermsDays: 30 },
    ...overrides,
  };
}

describe("commercial reconciliation and payout report", () => {
  it("computes partial redemptions, snapshot and default commission, and net payout", () => {
    const report = buildCommercialReconciliationReport(reportInput(), new Date("2026-12-28T00:00:00Z"));
    const r1 = report.rows.find((row) => row.redemptionId === "r1")!;
    const r2 = report.rows.find((row) => row.redemptionId === "r2")!;
    assert.equal(r1.redemptionKind, "partial");
    assert.equal(r1.commissionPercent, 10);
    assert.equal(r1.commissionSource, "snapshot");
    assert.equal(r1.commissionAmount, 20);
    assert.equal(r1.netStorePayout, 180);
    assert.equal(r2.redemptionKind, "partial", "300 of 500 redeemed so far");
    assert.equal(r2.commissionPercent, 8);
    assert.equal(r2.commissionSource, "platform_default");
    assert.equal(r2.commissionAmount, 8);
    assert.equal(r2.netStorePayout, 92);
    assert.equal(r2.cumulativeRedeemedAmount, 300);
    assert.equal(r1.totalPaidAmount, 550);
    assert.equal(r1.voucherAmount, 500);
    assert.equal(r1.reconciliationStatus, "issued_with_late_payments");
    assert.equal(r1.lateExceptionCount, 1);
    assert.equal(r1.lateExceptionAmount, 50);
    assert.deepEqual(r1.lateExceptionStatuses, ["pending_review"]);
    assert.deepEqual(r1.documentExternalIds, ["EXT-1"]);
    const g2 = report.rows.find((row) => row.giftId === "g2")!;
    assert.equal(g2.rowType, "gift");
    assert.equal(g2.payoutState, "no_redemption");
    assert.equal(g2.eventTitle, "יומולדת");
    assert.equal(report.totals.netStorePayout, 272);
    assert.equal(report.totals.lateExceptions, 1);
  });

  it("never invents a commission or rounding rule: missing settings block the payout", () => {
    const report = buildCommercialReconciliationReport(
      reportInput({
        policy: { rounding: null, fallbackCommissionPercent: null, fallbackPaymentTermsDays: null },
      }),
    );
    for (const row of report.rows.filter((r) => r.rowType === "redemption")) {
      assert.equal(row.payoutState, "blocked");
      assert.equal(row.netStorePayout, null);
      assert.equal(row.commissionAmount, null);
    }
    assert.equal(report.totals.netStorePayout, 0);
    assert.equal(report.totals.blockedRedemptions, 2);
  });

  it("formats CSV with BOM, escapes formula injection, and carries no guest PII or voucher codes", () => {
    const input = reportInput();
    input.vouchers[0]!.storeName = "=HYPERLINK(1)";
    const csv = commercialReconciliationCsv(buildCommercialReconciliationReport(input));
    assert.ok(csv.startsWith("\uFEFF"));
    assert.ok(csv.includes("'=HYPERLINK(1)"));
    assert.ok(csv.includes("pending_review"));
    const json = JSON.stringify(buildCommercialReconciliationReport(reportInput()));
    for (const forbidden of ["guestName", "guest_email", "guestEmail", "phone", "voucherCode", "voucher_code"]) {
      assert.equal(json.includes(forbidden), false, forbidden);
    }
  });
});

describe("GET /api/admin/reports/commercial-reconciliation", () => {
  const DUMMIES = {
    SUPABASE_SERVICE_ROLE_KEY: "DUMMY-SERVICE-ROLE-91bd",
    ADMIN_SESSION_SECRET: "DUMMY-ADMIN-SECRET-22ce",
  };
  const previous: Record<string, string | undefined> = {};
  beforeEach(() => {
    resetAccessDeniedLogForTest();
    for (const [key, value] of Object.entries(DUMMIES)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    __setTestCookies({});
  });
  afterEach(() => {
    for (const key of Object.keys(DUMMIES)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    __clearTestCookies();
  });

  const load = async () => ({
    report: buildCommercialReconciliationReport(reportInput()),
    availability: { documents: true, latePaymentExceptions: true, settlementLines: false },
  });
  const url = "https://lolo.example.test/api/admin/reports/commercial-reconciliation";

  it("returns 401 and logs access_denied when unauthenticated", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const res = await handleCommercialReconciliationExport(new Request(url), load);
      assert.equal(res.status, 401);
    } finally {
      console.error = original;
    }
    const denied = lines.filter((line) => line.includes("access_denied"));
    assert.equal(denied.length, 1);
    assert.ok(denied[0]?.includes("/api/admin/reports/commercial-reconciliation"));
  });

  it("returns CSV and JSON for an admin session without leaking secrets", async () => {
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const csv = await handleCommercialReconciliationExport(new Request(url), load);
    assert.equal(csv.status, 200);
    assert.ok(csv.headers.get("content-type")?.includes("text/csv"));
    assert.equal(csv.headers.get("cache-control"), "no-store");
    const csvText = await csv.text();
    assert.ok(csvText.includes("EXT-1"));

    const json = await handleCommercialReconciliationExport(new Request(`${url}?format=json`), load);
    assert.equal(json.status, 200);
    const jsonText = await json.text();
    const body = JSON.parse(jsonText);
    assert.equal(body.totals.redemptions, 2);
    for (const text of [csvText, jsonText]) {
      for (const value of Object.values(DUMMIES)) assert.equal(text.includes(value), false);
      assert.equal(text.includes("DUMMY-"), false);
    }

    const bad = await handleCommercialReconciliationExport(new Request(`${url}?format=xml`), load);
    assert.equal(bad.status, 400);
  });

  it("returns 503 without leaking details when loading fails", async () => {
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const res = await handleCommercialReconciliationExport(new Request(url), async () => {
      throw new Error("db exploded DUMMY-SERVICE-ROLE-91bd");
    });
    assert.equal(res.status, 503);
    assert.equal((await res.text()).includes("DUMMY"), false);
  });
});

// ---------------------------------------------------------------------------
// PR #53 pre-merge fixes: live cancel requires provider confirmation, and
// duplicate prevention survives a server restart.
// ---------------------------------------------------------------------------

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileIdempotencyStore, MemoryIdempotencyStore } from "../lib/idempotency/store";
import {
  IDEMPOTENCY_LEDGER_RECIPIENT,
  SupabaseIdempotencyStore,
  type LedgerTableClient,
} from "../lib/idempotency/supabase-store";
import { StoreCommercialDocumentLedger } from "../lib/documents/providers/ledger";

type FakeResponse = { ok: boolean; status: number; body: unknown };

function scriptedFetch(responses: FakeResponse[]) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const impl = async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
    const next = responses.shift() ?? { ok: true, status: 200, body: {} };
    return { ok: next.ok, status: next.status, json: async () => next.body };
  };
  return { calls, impl };
}

function liveAdapter(
  vendor: "generic" | "morning" | "icount",
  mapper: typeof genericMapper,
  fetchImpl: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>,
  ledger = new MemoryCommercialDocumentLedger() as StoreCommercialDocumentLedger,
) {
  return new MappedCommercialDocumentAdapter({
    name: vendor,
    mapper,
    ledger,
    transport: { mode: "live", baseUrl: "https://documents.example.test/api", apiKey: "DUMMY", fetchImpl },
  });
}

const ORIGINAL = { externalId: "ext-live-1", documentNumber: "1001", kind: "receipt" as const };

describe("live document cancellation requires real provider confirmation", () => {
  it("succeeds only when the provider HTTP response confirms the cancellation", async () => {
    const spy = scriptedFetch([{ ok: true, status: 200, body: { status: "cancelled", cancellationId: "cnl-77", externalId: "ext-live-1" } }]);
    const adapter = liveAdapter("generic", genericMapper, spy.impl);
    const result = await adapter.cancel({ idempotencyKey: "cancel:live:0001", original: ORIGINAL, reason: "טעות" });
    assert.equal(result.status, "cancelled");
    assert.equal(result.sandbox, false);
    assert.equal(spy.calls.length, 1, "live cancel must call the provider");
    assert.equal(spy.calls[0].body.action, "cancel");
    assert.equal(spy.calls[0].body.externalId, "ext-live-1");
    assert.equal(adapter.networkCalls, 1);
    const replay = await adapter.cancel({ idempotencyKey: "cancel:live:0001", original: ORIGINAL, reason: "טעות" });
    assert.deepEqual(replay, result);
    assert.equal(spy.calls.length, 1, "replay does not call the provider again");
  });

  it("fails closed when the provider rejects the cancellation", async () => {
    const spy = scriptedFetch([{ ok: false, status: 422, body: { error: "cannot cancel" } }]);
    const adapter = liveAdapter("generic", genericMapper, spy.impl);
    await assert.rejects(
      adapter.cancel({ idempotencyKey: "cancel:live:0002", original: ORIGINAL, reason: "x" }),
      (e: unknown) => e instanceof CommercialDocumentError && e.code === "document_cancel_rejected",
    );
    assert.equal(spy.calls.length, 1);
  });

  it("fails closed when the provider response does not confirm cancellation", async () => {
    for (const body of [
      {},
      { ok: true },
      { status: "issued", cancellationId: "cnl-1" },
      { status: "cancelled" },
      { status: "cancelled", cancellationId: "cnl-2", externalId: "some-other-doc" },
    ]) {
      const spy = scriptedFetch([{ ok: true, status: 200, body }]);
      const adapter = liveAdapter("generic", genericMapper, spy.impl);
      await assert.rejects(
        adapter.cancel({ idempotencyKey: "cancel:live:0003", original: ORIGINAL, reason: "x" }),
        (e: unknown) => e instanceof CommercialDocumentError && e.code === "document_cancel_not_confirmed",
        JSON.stringify(body),
      );
    }
  });

  it("fails closed without a provider call when the vendor has no confirmed live cancel endpoint", async () => {
    for (const [vendor, mapper] of [["morning", morningMapper], ["icount", icountMapper]] as const) {
      const spy = scriptedFetch([]);
      const adapter = liveAdapter(vendor, mapper, spy.impl);
      await assert.rejects(
        adapter.cancel({ idempotencyKey: "cancel:live:0004", original: ORIGINAL, reason: "x" }),
        (e: unknown) => e instanceof CommercialDocumentError && e.code === "document_live_cancel_unsupported",
      );
      assert.equal(spy.calls.length, 0);
      assert.equal(adapter.networkCalls, 0);
    }
  });

  it("sandbox cancellation stays local and never calls the network", async () => {
    const spy = scriptedFetch([]);
    const adapter = new MappedCommercialDocumentAdapter({
      name: "generic",
      mapper: genericMapper,
      ledger: new MemoryCommercialDocumentLedger(),
      transport: { mode: "sandbox", fetchImpl: spy.impl },
    });
    const result = await adapter.cancel({ idempotencyKey: "cancel:sbx:0001", original: ORIGINAL, reason: "x" });
    assert.equal(result.sandbox, true);
    assert.equal(result.status, "cancelled");
    assert.equal(spy.calls.length, 0);
  });
});

/** In-memory stand-in for public.notification_messages enforcing the real unique key. */
function fakeLedgerTable() {
  const rows: Array<Record<string, unknown>> = [];
  let seq = 0;
  const matches = (row: Record<string, unknown>, filters: Array<[string, string]>) =>
    filters.every(([c, v]) => row[c] === v);
  const client = {
    from() {
      return {
        insert(row: Record<string, unknown>) {
          return {
            async select() {
              const dup = rows.some(
                (r) =>
                  r.event_type === row.event_type &&
                  r.entity_id === row.entity_id &&
                  r.recipient === row.recipient &&
                  r.channel === row.channel,
              );
              if (dup) return { data: null, error: { code: "23505" } };
              if (row.recipient !== IDEMPOTENCY_LEDGER_RECIPIENT) return { data: null, error: { code: "bad_recipient" } };
              seq += 1;
              rows.push({ id: String(seq), ...row });
              return { data: [{ id: String(seq) }], error: null };
            },
          };
        },
        select() {
          return filterChain([], false, null);
        },
        update(patch: Record<string, unknown>) {
          return filterChain([], true, patch);
        },
      };
    },
  };
  function filterChain(filters: Array<[string, string]>, isUpdate: boolean, patch: Record<string, unknown> | null) {
    const chain = {
      eq(column: string, value: string) {
        return filterChain([...filters, [column, value]], isUpdate, patch);
      },
      select() {
        return chain;
      },
      then(resolve: (v: { data: unknown; error: null }) => unknown) {
        const hit = rows.filter((r) => matches(r, filters));
        if (isUpdate && patch) {
          for (const r of hit) Object.assign(r, patch);
        }
        return Promise.resolve({ data: hit.map((r) => ({ ...r })), error: null }).then(resolve);
      },
    };
    return chain;
  }
  return { client: client as unknown as LedgerTableClient, rows };
}

describe("duplicate prevention survives a server restart", () => {
  const issueInput = {
    kind: "receipt" as const,
    purpose: "guest_payment_receipt" as const,
    idempotencyKey: "order:restart:receipt",
    amount: 150,
    description: "השתתפות",
    customer: { name: "אורח" },
    link: { referenceType: "order" as const, referenceId: "restart" },
    settings: SETTINGS,
  };

  it("document issue replayed after restart returns the original result with no second provider call (file store)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lolo-idem-"));
    const file = path.join(dir, "ledger.json");
    const spy = scriptedFetch([{ ok: true, status: 200, body: { externalId: "ext-r1", documentNumber: "5001" } }]);
    const before = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new FileIdempotencyStore(file)));
    const first = await before.issue(issueInput);
    assert.equal(spy.calls.length, 1);

    // Simulated restart: brand-new store, ledger and adapter instances.
    const after = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new FileIdempotencyStore(file)));
    const replay = await after.issue(issueInput);
    assert.deepEqual(replay, first);
    assert.equal(spy.calls.length, 1, "no duplicate provider call after restart");
    await assert.rejects(
      after.issue({ ...issueInput, amount: 151 }),
      (e: unknown) => e instanceof CommercialDocumentError && e.code === "idempotency_conflict",
    );
    assert.equal(spy.calls.length, 1);
  });

  it("document issue replayed after restart is deduplicated by the Supabase-backed store", async () => {
    const table = fakeLedgerTable();
    const spy = scriptedFetch([{ ok: true, status: 200, body: { externalId: "ext-r2", documentNumber: "5002" } }]);
    const before = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new SupabaseIdempotencyStore(table.client)));
    const first = await before.issue({ ...issueInput, idempotencyKey: "order:restart:sb" });
    const after = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new SupabaseIdempotencyStore(table.client)));
    const replay = await after.issue({ ...issueInput, idempotencyKey: "order:restart:sb" });
    assert.deepEqual(replay, first);
    assert.equal(spy.calls.length, 1);
    assert.equal(table.rows.length, 1);
    assert.equal(table.rows[0].recipient, IDEMPOTENCY_LEDGER_RECIPIENT);
    assert.equal(table.rows[0].status, "sent_simulated");
  });

  it("a claim left pending by a crash is not re-sent after restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lolo-idem-"));
    const file = path.join(dir, "ledger.json");
    const store = new FileIdempotencyStore(file);
    await store.claim("generic|issue|order:crash:receipt", JSON.stringify({
      kind: "receipt",
      amount: 150,
      currency: "ILS",
      link: issueInput.link,
    }));
    const spy = scriptedFetch([]);
    const after = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new FileIdempotencyStore(file)));
    await assert.rejects(
      after.issue({ ...issueInput, idempotencyKey: "order:crash:receipt" }),
      (e: unknown) => e instanceof CommercialDocumentError && e.code === "idempotency_in_progress",
    );
    assert.equal(spy.calls.length, 0);
  });

  it("live cancellation replayed after restart returns the confirmed result without a second provider call", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lolo-idem-"));
    const file = path.join(dir, "ledger.json");
    const spy = scriptedFetch([{ ok: true, status: 200, body: { cancelled: true, cancellationId: "cnl-r" } }]);
    const before = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new FileIdempotencyStore(file)));
    const first = await before.cancel({ idempotencyKey: "cancel:restart:01", original: ORIGINAL, reason: "x" });
    const after = liveAdapter("generic", genericMapper, spy.impl, new StoreCommercialDocumentLedger(new FileIdempotencyStore(file)));
    const replay = await after.cancel({ idempotencyKey: "cancel:restart:01", original: ORIGINAL, reason: "x" });
    assert.deepEqual(replay, first);
    assert.equal(spy.calls.length, 1);
  });

  it("email and SMS sends replayed after restart return the original result without resending", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lolo-idem-"));
    const file = path.join(dir, "ledger.json");
    const emailInput = {
      to: "guest@example.test",
      templateId: "guest_payment_confirmation" as const,
      variables: { guestName: "דנה", eventTitle: "אירוע", amount: "100", orderId: "o1" },
      idempotencyKey: "email:restart:0001",
    };
    const email1 = new ResendEmailAdapter({}, undefined, { idempotencyStore: new FileIdempotencyStore(file) });
    const sent = await email1.send(emailInput);
    const email2 = new ResendEmailAdapter({}, undefined, { idempotencyStore: new FileIdempotencyStore(file) });
    const emailReplay = await email2.send(emailInput);
    assert.equal(emailReplay.idempotent, true);
    assert.equal(emailReplay.providerMessageId, sent.providerMessageId);
    assert.equal(email2.recorded.length, 0, "no second message recorded after restart");

    const smsInput = {
      channel: "sms" as const,
      to: "052-765-4321",
      templateId: "guest_gift_invite" as const,
      variables: { hostName: "יוסי", eventTitle: "חתונה", inviteUrl: "https://lolo.example.test/i/1" },
      idempotencyKey: "sms:restart:0001",
    };
    const sms1 = new PhoneChannelSandboxAdapter({}, undefined, { idempotencyStore: new FileIdempotencyStore(file) });
    const smsSent = await sms1.send(smsInput);
    const sms2 = new PhoneChannelSandboxAdapter({}, undefined, { idempotencyStore: new FileIdempotencyStore(file) });
    const smsReplay = await sms2.send(smsInput);
    assert.equal(smsReplay.idempotent, true);
    assert.equal(smsReplay.providerMessageId, smsSent.providerMessageId);
    assert.equal(sms2.recorded.length, 0);
  });

  it("live email send replayed after restart does not call Resend again", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lolo-idem-"));
    const file = path.join(dir, "ledger.json");
    const calls: string[] = [];
    const fetchImpl = async (url: string) => {
      calls.push(url);
      return { ok: true, status: 200, json: async () => ({ id: "resend-live-1" }) };
    };
    const env = {
      LOLO_LIVE_MESSAGING_ENABLED: "true",
      NOTIFICATION_EMAIL_PROVIDER: "resend",
      RESEND_API_KEY: "DUMMY",
      NOTIFICATION_EMAIL_FROM: "LOLO <noreply@example.test>",
    };
    const input = {
      to: "guest@example.test",
      templateId: "guest_payment_confirmation" as const,
      variables: {},
      idempotencyKey: "email:restart:live1",
    };
    const first = await new ResendEmailAdapter(env, fetchImpl, { idempotencyStore: new FileIdempotencyStore(file) }).send(input);
    const replay = await new ResendEmailAdapter(env, fetchImpl, { idempotencyStore: new FileIdempotencyStore(file) }).send(input);
    assert.equal(first.status, "sent");
    assert.equal(replay.providerMessageId, "resend-live-1");
    assert.equal(replay.idempotent, true);
    assert.equal(calls.length, 1);
  });

  it("fails closed in a server / production runtime when no durable store is configured", async () => {
    const saved = { NODE_ENV: process.env.NODE_ENV, url: process.env.NEXT_PUBLIC_SUPABASE_URL };
    try {
      (process.env as Record<string, string>).NODE_ENV = "production";
      delete process.env.NEXT_PUBLIC_SUPABASE_URL;
      const adapter = createCommercialDocumentAdapter({});
      await assert.rejects(
        adapter.issue({ ...issueInput, idempotencyKey: "order:prod:nodurable" }),
        (e: unknown) => e instanceof CommercialDocumentError && e.code === "idempotency_store_not_durable",
      );
      const memory = createCommercialDocumentAdapter({}, { ledger: new MemoryCommercialDocumentLedger() });
      await assert.rejects(
        memory.issue({ ...issueInput, idempotencyKey: "order:prod:memory" }),
        (e: unknown) => e instanceof CommercialDocumentError && e.code === "idempotency_store_not_durable",
      );
      await assert.rejects(
        new ResendEmailAdapter({}).send({
          to: "guest@example.test",
          templateId: "guest_payment_confirmation",
          variables: {},
          idempotencyKey: "email:prod:nodurable",
        }),
        (e: unknown) => e instanceof MessagingConnectorError && e.code === "idempotency_store_not_durable",
      );
      await assert.rejects(
        new PhoneChannelSandboxAdapter({}, undefined, { idempotencyStore: new MemoryIdempotencyStore() }).send({
          channel: "whatsapp",
          to: "052-765-4321",
          templateId: "guest_gift_invite",
          variables: {},
          idempotencyKey: "wa:prod:memory",
        }),
        (e: unknown) => e instanceof MessagingConnectorError && e.code === "idempotency_store_not_durable",
      );
    } finally {
      if (saved.NODE_ENV === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
      else (process.env as Record<string, string>).NODE_ENV = saved.NODE_ENV;
      if (saved.url !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = saved.url;
    }
  });
});
