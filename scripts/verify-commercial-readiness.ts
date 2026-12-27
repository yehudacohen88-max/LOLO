import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../lib/admin/session";
import { resetAccessDeniedLogForTest } from "../lib/monitoring/access-log";
import {
  assertProviderReady,
  buildProviderRegistry,
  ProviderNotConfiguredError,
} from "../lib/providers/registry";
import { evaluateCommercialReadiness, type ReadinessSettings } from "../lib/readiness/commercial";
import { loadCommercialReadiness, settingsFromRow } from "../lib/readiness/load";
import { handleAdminReadiness } from "../app/api/admin/readiness/route";
import { __clearTestCookies, __setTestCookies } from "./next-headers-stub.mjs";

const NULL_ROW = {
  voucher_default_validity_days: null,
  voucher_default_allow_partial: null,
  voucher_default_allow_topup: null,
  voucher_default_redemption_method: null,
  default_commission_percent: null,
  default_payment_terms_days: null,
  money_rounding: null,
  vat_rate_percent: null,
  vat_included: null,
  default_document_kind: null,
  document_currency: null,
  notification_channels: null,
};

const FULL_ROW = {
  voucher_default_validity_days: 365,
  voucher_default_allow_partial: true,
  voucher_default_allow_topup: false,
  voucher_default_redemption_method: "qr",
  default_commission_percent: 5,
  default_payment_terms_days: 30,
  money_rounding: "half_away_from_zero",
  vat_rate_percent: 18,
  vat_included: true,
  default_document_kind: "receipt",
  document_currency: "ILS",
  notification_channels: ["email"],
};

const PROD_ENV = { PAYMENT_PROVIDER: "demo", BETA_ACCESS_ENABLED: "true" };

function productionLike(row: Record<string, unknown> | null = NULL_ROW) {
  return evaluateCommercialReadiness({
    env: PROD_ENV,
    settings: settingsFromRow(row, true),
    legalPlaceholdersRemain: true,
  });
}

describe("commercial readiness evaluator", () => {
  it("production-like defaults are not launch ready and list every blocker", () => {
    const result = productionLike();
    assert.equal(result.launchReady, false);
    assert.equal(result.readyCount, 0);
    assert.equal(result.blockerCount, 16);
    assert.equal(result.codeReady, true);
    assert.equal(result.externalOrFounderBlocked, true);
    const blocked = result.groups.flatMap((g) => g.items).filter((i) => !i.ready).map((i) => i.id);
    assert.deepEqual(blocked, [
      "voucher_validity",
      "voucher_partial",
      "voucher_topup",
      "voucher_method",
      "commission",
      "payment_terms",
      "money_rounding",
      "vat",
      "document_kind",
      "payments_live",
      "messaging_live",
      "invoicing_live",
      "settlements_switch",
      "external_alerts",
      "legal_pages",
      "beta_gate",
    ]);
    assert.deepEqual(result.groups.map((g) => g.title), [
      "תנאים מסחריים ותנאי שובר",
      "ספקים חיצוניים",
      "משפטי והשקה",
    ]);
  });

  it("fully configured state with implemented live adapters is launch ready", () => {
    const settings: ReadinessSettings = settingsFromRow(FULL_ROW, true);
    const result = evaluateCommercialReadiness({
      env: {
        PAYMENT_PROVIDER: "fixture-psp",
        NOTIFICATION_PROVIDER: "fixture-messenger",
        DOCUMENT_PROVIDER: "fixture-invoicer",
        SETTLEMENTS_ENABLED: "true",
        LOLO_ALERT_WEBHOOK_URL: "configured",
        LEGAL_DRAFTS_ENABLED: "true",
        BETA_ACCESS_ENABLED: "false",
      },
      settings,
      legalPlaceholdersRemain: false,
    });
    // Live payment, messaging and invoicing adapters are not implemented, so
    // those three stay blocked even when everything else is configured.
    assert.equal(result.launchReady, false);
    assert.deepEqual(
      result.groups.flatMap((g) => g.items).filter((i) => !i.ready).map((i) => i.id),
      ["payments_live", "messaging_live", "invoicing_live"],
    );

    const connected = evaluateCommercialReadiness({
      env: {
        PAYMENT_PROVIDER: "fixture-psp",
        NOTIFICATION_PROVIDER: "fixture-messenger",
        DOCUMENT_PROVIDER: "fixture-invoicer",
        SETTLEMENTS_ENABLED: "true",
        LOLO_ALERT_WEBHOOK_URL: "configured",
        LEGAL_DRAFTS_ENABLED: "true",
        BETA_ACCESS_ENABLED: "false",
      },
      settings,
      legalPlaceholdersRemain: false,
      liveAdapters: {
        payments: ["fixture-psp"],
        messaging: ["fixture-messenger"],
        invoicing: ["fixture-invoicer"],
        settlements: [],
      },
    });
    assert.equal(connected.launchReady, true);
    assert.equal(connected.blockerCount, 0);
    assert.equal(connected.readyCount, 16);
    assert.equal(connected.externalOrFounderBlocked, false);
  });

  it("unreadable settings add a code blocker", () => {
    const result = evaluateCommercialReadiness({
      env: PROD_ENV,
      settings: settingsFromRow(null, false),
      legalPlaceholdersRemain: true,
    });
    assert.equal(result.codeReady, false);
    assert.equal(result.launchReady, false);
  });

  it("loader reads only through the injected settings reader", async () => {
    let calls = 0;
    const result = await loadCommercialReadiness(async () => {
      calls += 1;
      return { row: NULL_ROW, readable: true };
    }, PROD_ENV);
    assert.equal(calls, 1);
    assert.equal(result.launchReady, false);
  });
});

describe("provider registry fails closed", () => {
  const settings = settingsFromRow(FULL_ROW, true);

  it("refuses every live pillar under production-like defaults", () => {
    const input = { env: PROD_ENV, settings: settingsFromRow(NULL_ROW, true) };
    const registry = buildProviderRegistry(input);
    assert.equal(registry.payments.mode, "demo");
    assert.equal(registry.messaging.mode, "simulated");
    assert.equal(registry.invoicing.mode, "simulated");
    assert.equal(registry.settlements.mode, "disabled");
    for (const pillar of ["payments", "messaging", "invoicing", "settlements"] as const) {
      assert.throws(
        () => assertProviderReady(pillar, input),
        (error: unknown) =>
          error instanceof ProviderNotConfiguredError &&
          error.pillar === pillar &&
          error.code === "provider_not_configured",
      );
    }
  });

  it("a live provider name without an implementation is still refused", () => {
    const input = {
      env: {
        PAYMENT_PROVIDER: "cardcom",
        NOTIFICATION_PROVIDER: "twilio",
        DOCUMENT_PROVIDER: "greeninvoice",
        SETTLEMENTS_ENABLED: "1",
      },
      settings,
    };
    const registry = buildProviderRegistry(input);
    assert.equal(registry.payments.mode, "live_not_implemented");
    assert.equal(registry.payments.liveReady, false);
    assert.equal(registry.messaging.liveReady, false);
    assert.equal(registry.invoicing.liveReady, false);
    assert.equal(registry.settlements.liveReady, true);
    for (const pillar of ["payments", "messaging", "invoicing"] as const) {
      assert.throws(() => assertProviderReady(pillar, input), ProviderNotConfiguredError);
    }
    assert.equal(assertProviderReady("settlements", input).pillar, "settlements");
  });
});

describe("GET /api/admin/readiness", () => {
  const DUMMIES = {
    LOLO_ALERT_WEBHOOK_URL: "https://dummy-hooks.example.test/DUMMY-WEBHOOK-7f3a",
    SUPABASE_SERVICE_ROLE_KEY: "DUMMY-SERVICE-ROLE-91bd",
    ADMIN_SESSION_SECRET: "DUMMY-ADMIN-SECRET-22ce",
    BETA_ACCESS_PASSWORD: "DUMMY-BETA-PASSWORD-55aa",
    PAYMENT_WEBHOOK_SECRET: "DUMMY-PAYMENT-WEBHOOK-c0de",
    NEXT_PUBLIC_SUPABASE_URL: "https://dummy-db-77aa.example.test",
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

  const load = () =>
    loadCommercialReadiness(async () => ({ row: NULL_ROW, readable: true }), {
      ...PROD_ENV,
      ...DUMMIES,
    });

  it("returns 401 and logs access_denied when unauthenticated", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const res = await handleAdminReadiness(load);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("cache-control"), "no-store");
    } finally {
      console.error = original;
    }
    const denied = lines.filter((line) => line.includes("access_denied"));
    assert.equal(denied.length, 1);
    assert.ok(denied[0]?.includes("/api/admin/readiness"));
  });

  it("returns 200 for an admin session and never leaks secret or env values", async () => {
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const res = await handleAdminReadiness(load);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.launchReady, false);
    assert.ok(Array.isArray(body.providers) && body.providers.length === 4);
    for (const value of Object.values(DUMMIES)) {
      assert.equal(text.includes(value), false, "response leaked an env value");
    }
    assert.equal(text.includes("DUMMY-"), false);
    assert.equal(text.includes("example.test"), false);
  });
});
