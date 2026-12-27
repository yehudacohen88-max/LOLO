import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  classifyProviderRefundCapability,
  evaluateLatePaymentReviewTransition,
  evaluateSingleVoucherGate,
  latePaymentStatusLabel,
  providerCapabilityLabel,
} from "../lib/vouchers/single-voucher-rules";
import { voucherErrorApiCode, voucherErrorCode, voucherErrorMessage, voucherErrorStatus } from "../lib/vouchers/messages";

const root = process.cwd();
const localDb = process.env.LOLO_LOCAL_DB === "1";

function required(name: string) {
  const value = process.env[name]?.trim();
  assert.ok(value, `${name} must be set when LOLO_LOCAL_DB=1`);
  return value;
}

function assertLoopback(url: string) {
  const parsed = new URL(url);
  assert.ok(
    parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost",
    `Refusing non-loopback URL: ${parsed.hostname}`,
  );
}

async function rest(base: string, key: string, target: string, init: RequestInit = {}) {
  const response = await fetch(`${base}${target}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { response, body };
}

function randCode(tag: string) {
  const hex = randomUUID().replace(/-/g, "").toUpperCase();
  return `${tag.slice(0, 4)}-${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}`;
}

function randSecret() {
  return `${randomUUID().replace(/-/g, "")}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

describe("1. Single-voucher gate rules & late-payment exception domain logic", () => {
  it("blocks issuance when contributions are open, pending payments exist, or voucher already issued", () => {
    const open = evaluateSingleVoucherGate({
      hasActiveVoucher: false,
      contributionsClosedAt: null,
      pendingOrderCount: 0,
      paidAmount: 500,
    });
    assert.equal(open.ready, false);
    if (!open.ready) assert.equal(open.code, "CONTRIBUTIONS_OPEN");

    const pending = evaluateSingleVoucherGate({
      hasActiveVoucher: false,
      contributionsClosedAt: "2026-12-27T10:00:00.000Z",
      pendingOrderCount: 2,
      paidAmount: 500,
    });
    assert.equal(pending.ready, false);
    if (!pending.ready) assert.equal(pending.code, "PENDING_PAYMENTS_IN_FLIGHT");

    const already = evaluateSingleVoucherGate({
      hasActiveVoucher: true,
      contributionsClosedAt: "2026-12-27T10:00:00.000Z",
      pendingOrderCount: 0,
      paidAmount: 800,
    });
    assert.equal(already.ready, false);
    if (!already.ready) assert.equal(already.code, "VOUCHER_ALREADY_ISSUED");

    const ready = evaluateSingleVoucherGate({
      hasActiveVoucher: false,
      contributionsClosedAt: "2026-12-27T10:00:00.000Z",
      pendingOrderCount: 0,
      paidAmount: 1250,
    });
    assert.deepEqual(ready, { ready: true, reconciledAmount: 1250 });
  });

  it("classifies provider refund capabilities safely and enforces review approval + fail-closed live refunds", () => {
    assert.equal(classifyProviderRefundCapability("demo").capability, "demo_only");
    assert.equal(classifyProviderRefundCapability("cardcom").capability, "manual_refund_only");
    assert.equal(providerCapabilityLabel("demo_only"), "הדגמה בלבד");
    assert.equal(latePaymentStatusLabel("approved_for_refund"), "אושר להחזר (ממתין לביצוע)");

    const noNote = evaluateLatePaymentReviewTransition({
      currentStatus: "pending_review",
      targetAction: "approved_for_refund",
      reviewNote: "  ",
    });
    assert.equal(noNote.ok, false);
    if (!noNote.ok) assert.equal(noNote.code, "REVIEW_NOTE_REQUIRED");

    const liveBlocked = evaluateLatePaymentReviewTransition({
      currentStatus: "pending_review",
      targetAction: "approved_for_refund",
      reviewNote: "נבדק מול המארח",
      executeLiveRefund: true,
      liveRefundProviderConfigured: false,
    });
    assert.equal(liveBlocked.ok, false);
    if (!liveBlocked.ok) {
      assert.equal(liveBlocked.status, 503);
      assert.equal(liveBlocked.code, "LIVE_REFUND_PROVIDER_NOT_CONFIGURED");
    }

    const approved = evaluateLatePaymentReviewTransition({
      currentStatus: "pending_review",
      targetAction: "approved_for_refund",
      reviewNote: "אושר להחזר ידני מול הלקוח",
    });
    assert.equal(approved.ok, true);
    if (approved.ok) assert.equal(approved.nextStatus, "approved_for_refund");
  });

  it("maps DB exception codes to 409 Hebrew messages and structured API codes", () => {
    for (const [dbCode, apiCode] of [
      ["voucher_already_issued", "VOUCHER_ALREADY_ISSUED"],
      ["voucher_contributions_open", "CONTRIBUTIONS_OPEN"],
      ["voucher_pending_payments", "PENDING_PAYMENTS_IN_FLIGHT"],
    ] as const) {
      assert.equal(voucherErrorCode(`ERROR: ${dbCode}`), dbCode);
      assert.equal(voucherErrorStatus(dbCode), 409);
      assert.equal(voucherErrorApiCode(dbCode), apiCode);
      assert.ok(voucherErrorMessage(dbCode).length > 10);
    }
  });
});

describe("2. Static security, UI, and SQL migration contracts", () => {
  it("removes second-voucher UI copy completely from host dashboard", () => {
    const panel = fs.readFileSync(
      path.join(root, "app/host/events/[eventId]/issue-voucher-panel.tsx"),
      "utf8",
    );
    const dash = fs.readFileSync(
      path.join(root, "app/host/events/[eventId]/host-dashboard.tsx"),
      "utf8",
    );
    assert.equal(panel.includes("הנפקת שובר נוסף"), false);
    assert.equal(dash.includes("שובר נוסף"), false);
    assert.equal(panel.includes("סגירת השתתפויות למתנה"), true);
    assert.equal(panel.includes("השלמת הפרש על ידי בעלי השמחה"), true);
  });

  it("hardens single-voucher-enforcement.sql with RLS, search_path, FOR UPDATE, and partial unique index", () => {
    const sql = fs.readFileSync(
      path.join(root, "supabase/single-voucher-enforcement.sql"),
      "utf8",
    );
    assert.match(sql, /create unique index if not exists vouchers_single_active_per_gift_uidx/i);
    assert.match(sql, /where status <> 'CANCELLED'/i);
    assert.match(sql, /for update of g/i);
    assert.match(sql, /alter table public\.late_payment_exceptions enable row level security/i);
    assert.match(sql, /alter table public\.late_payment_exceptions force row level security/i);
    assert.match(sql, /revoke all on table public\.late_payment_exceptions from public, anon, authenticated/i);
    assert.equal(sql.includes("set search_path = ''"), true);
  });

  it("wires auth, access_denied logging, and write-ahead audit on all new mutation routes", () => {
    for (const rel of [
      "app/api/host/events/[eventId]/gifts/[giftId]/close-contributions/route.ts",
      "app/api/host/events/[eventId]/gifts/[giftId]/top-up/route.ts",
      "app/api/admin/vouchers/exceptions/[exceptionId]/review/route.ts",
    ]) {
      const src = fs.readFileSync(path.join(root, rel), "utf8");
      assert.equal(src.includes("logAccessDenied"), true, rel);
      assert.equal(src.includes("requireCriticalAuditWriteAhead"), true, rel);
      assert.equal(src.includes("recordSensitiveAudit"), true, rel);
    }
  });
});

describe(
  "3. Isolated local DB E2E: parallel payments, cancellations, early close, host top-up, idempotency, concurrency double-issue prevention, and late-payment exceptions",
  { skip: !localDb },
  () => {
    it("runs all 7 single-voucher scenarios end-to-end against local Supabase Postgres", async () => {
      const base = required("NEXT_PUBLIC_SUPABASE_URL").replace(/\/+$/, "");
      const service = required("SUPABASE_SERVICE_ROLE_KEY");
      const anon = required("NEXT_PUBLIC_SUPABASE_ANON_KEY");
      assertLoopback(base);

      const eventId = randomUUID();
      const giftId = randomUUID();
      const storeId = randomUUID();
      const slug = `e2e-sv-${eventId.slice(0, 8)}`;

      // Verify anon cannot access late_payment_exceptions or execute new RPCs
      const anonTable = await rest(base, anon, "/rest/v1/late_payment_exceptions?select=id&limit=1");
      assert.equal(anonTable.response.ok, false, "anon must not read late_payment_exceptions");
      for (const rpc of ["voucher_pending_order_count", "voucher_single_enforcement_version"]) {
        const r = await rest(base, anon, `/rest/v1/rpc/${rpc}`, { method: "POST", body: "{}" });
        assert.equal(r.response.ok, false, `anon must not execute ${rpc}`);
      }

      // Seed isolated store, event, and gift (target 1000)
      const storeIns = await rest(base, service, "/rest/v1/stores", {
        method: "POST",
        body: JSON.stringify({
          id: storeId,
          name: "חנות בדיקת שובר יחיד",
          slug: `store-${storeId.slice(0, 8)}`,
          active: true,
        }),
      });
      assert.equal(storeIns.response.status, 201);

      const evIns = await rest(base, service, "/rest/v1/events", {
        method: "POST",
        body: JSON.stringify({
          id: eventId,
          slug,
          title: "אירוע בדיקת שובר יחיד",
          host_name: "בעלי השמחה",
          event_type: "birthday",
          event_date: "2027-01-15",
          gift_mode: "catalog",
        }),
      });
      assert.equal(evIns.response.status, 201);

      const giftIns = await rest(base, service, "/rest/v1/event_gifts", {
        method: "POST",
        body: JSON.stringify({
          id: giftId,
          event_id: eventId,
          title: "מתנה משותפת E2E",
          target_amount: 1000,
          icon: "🎁",
          priority: 0,
          active: true,
          store_id: storeId,
          store_name: "חנות בדיקת שובר יחיד",
        }),
      });
      assert.equal(giftIns.response.status, 201);

      async function createOrder(opts: {
        amount: number;
        status: "pending" | "paid" | "failed" | "cancelled";
        guestName: string;
        ref?: string;
      }) {
        const orderId = randomUUID();
        const o = await rest(base, service, "/rest/v1/orders", {
          method: "POST",
          body: JSON.stringify({
            id: orderId,
            event_id: eventId,
            event_slug: slug,
            guest_name: opts.guestName,
            total_amount: opts.amount,
            fee_amount: 0,
            charged_amount: opts.amount,
            payment_status: opts.status,
            payment_provider: opts.status === "paid" ? "demo" : null,
            payment_reference: opts.ref ?? (opts.status === "paid" ? `demo-${orderId.slice(0, 8)}` : null),
            paid_at: opts.status === "paid" ? new Date().toISOString() : null,
          }),
        });
        assert.equal(o.response.status, 201);
        const i = await rest(base, service, "/rest/v1/order_items", {
          method: "POST",
          body: JSON.stringify({
            order_id: orderId,
            gift_id: giftId,
            gift_name: "מתנה משותפת E2E",
            amount: opts.amount,
          }),
        });
        assert.equal(i.response.status, 201);
        return orderId;
      }

      function issueRpc(expectedAmount: number, idempotencyKey = randomUUID()) {
        return rest(base, service, "/rest/v1/rpc/issue_gift_voucher", {
          method: "POST",
          body: JSON.stringify({
            p_event_id: eventId,
            p_gift_id: giftId,
            p_store_id: storeId,
            p_code: randCode("E2ES"),
            p_qr_secret: randSecret(),
            p_view_token: randSecret(),
            p_idempotency_key: idempotencyKey,
            p_validity_days: 365,
            p_allow_partial: true,
            p_allow_topup: true,
            p_redemption_method: "בחנות",
            p_validity_is_default: false,
            p_partial_is_default: false,
            p_topup_is_default: false,
            p_method_is_default: false,
            p_expected_amount: expectedAmount,
          }),
        });
      }

      try {
        // Scenario 1: Concurrent/parallel guest payments (300 + 250 + 200 = 750) + Scenario 2: cancelled (400) & failed (150) + Scenario 3: in-flight pending (100)
        const [, , , , , pendingOrderId] = await Promise.all([
          createOrder({ amount: 300, status: "paid", guestName: "אורח 1" }),
          createOrder({ amount: 250, status: "paid", guestName: "אורח 2" }),
          createOrder({ amount: 200, status: "paid", guestName: "אורח 3" }),
          createOrder({ amount: 400, status: "cancelled", guestName: "אורח מבוטל" }),
          createOrder({ amount: 150, status: "failed", guestName: "אורח שנכשל" }),
          createOrder({ amount: 100, status: "pending", guestName: "אורח בתהליך" }),
        ]);

        // Scenario 3a: Issuance blocked while contributions are OPEN
        const openAttempt = await issueRpc(750);
        assert.equal(openAttempt.response.ok, false);
        assert.match(JSON.stringify(openAttempt.body), /voucher_contributions_open/);

        // Scenario 3b: Host closes contributions early; pending order STILL blocks issuance
        const closeRes = await rest(base, service, `/rest/v1/event_gifts?id=eq.${giftId}`, {
          method: "PATCH",
          body: JSON.stringify({
            contributions_closed_at: new Date().toISOString(),
            contributions_closed_by: `host:${eventId}`,
          }),
        });
        assert.equal(closeRes.response.ok, true);

        const pendingAttempt = await issueRpc(750);
        assert.equal(pendingAttempt.response.ok, false);
        assert.match(JSON.stringify(pendingAttempt.body), /voucher_pending_payments/);

        // Pending order settles as paid -> total now 850 (150 shortfall to target 1000)
        const settleRes = await rest(base, service, `/rest/v1/orders?id=eq.${pendingOrderId}`, {
          method: "PATCH",
          body: JSON.stringify({
            payment_status: "paid",
            payment_provider: "demo",
            payment_reference: `demo-${pendingOrderId.slice(0, 8)}`,
            paid_at: new Date().toISOString(),
          }),
        });
        assert.equal(settleRes.response.ok, true);

        // Scenario 4: Host self-top-up of 300 (pushes total to 1150 — over-target allowed!)
        await createOrder({ amount: 300, status: "paid", guestName: "השלמת בעלי השמחה" });

        // Scenario 6: 5 concurrent issuance attempts with DIFFERENT idempotency keys -> strictly 1 succeeds, 4 fail with voucher_already_issued
        const keys = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const race = await Promise.all(keys.map((k) => issueRpc(1150, k)));
        const wins = race.filter((r) => r.response.ok);
        const losses = race.filter((r) => !r.response.ok);
        assert.equal(wins.length, 1, "strictly one concurrent issuance must succeed");
        assert.equal(losses.length, 4, "all other concurrent issuances must be rejected");
        for (const loss of losses) {
          assert.match(JSON.stringify(loss.body), /voucher_already_issued/);
        }

        const winningKey = keys[race.findIndex((r) => r.response.ok)]!;
        const winningBody = wins[0]!.body as { id: string; amount: number; idempotent: boolean };
        assert.equal(Number(winningBody.amount), 1150);
        assert.equal(winningBody.idempotent, false);

        // Scenario 5: Network retry with SAME idempotency key returns idempotent=true & same voucher ID
        const retry = await issueRpc(1150, winningKey);
        assert.equal(retry.response.ok, true);
        const retryBody = retry.body as { id: string; idempotent: boolean };
        assert.equal(retryBody.id, winningBody.id);
        assert.equal(retryBody.idempotent, true);

        // Scenario 7: Late payment confirmed AFTER voucher issuance -> enters late_payment_exceptions (idempotent), NO second voucher
        const lateOrderId = await createOrder({ amount: 220, status: "paid", guestName: "אורח מאוחר" });

        // Second voucher attempt MUST fail even though 220 was paid late
        const secondVoucherAttempt = await issueRpc(220);
        assert.equal(secondVoucherAttempt.response.ok, false);
        assert.match(JSON.stringify(secondVoucherAttempt.body), /voucher_already_issued/);

        // Record late-payment exception twice (idempotency on order_id + gift_id)
        const excPayload = {
          event_id: eventId,
          gift_id: giftId,
          voucher_id: winningBody.id,
          order_id: lateOrderId,
          amount: 220,
          currency: "ILS",
          payment_provider: "demo",
          provider_capability: "demo_only",
          status: "pending_review",
          recommended_action: "תשלום הדגמה מאוחר",
        };
        const [exc1, exc2] = await Promise.all([
          rest(base, service, "/rest/v1/late_payment_exceptions?on_conflict=order_id,gift_id", {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
            body: JSON.stringify(excPayload),
          }),
          rest(base, service, "/rest/v1/late_payment_exceptions?on_conflict=order_id,gift_id", {
            method: "POST",
            headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
            body: JSON.stringify(excPayload),
          }),
        ]);
        assert.equal(exc1.response.ok, true);
        assert.equal(exc2.response.ok, true);

        const excList = await rest(
          base,
          service,
          `/rest/v1/late_payment_exceptions?order_id=eq.${lateOrderId}&select=id,status,amount`,
        );
        assert.equal(excList.response.ok, true);
        const excRows = excList.body as Array<{ id: string; status: string; amount: number }>;
        assert.equal(excRows.length, 1, "idempotent late-payment exception creates strictly 1 row");
        assert.equal(excRows[0]!.status, "pending_review");
        assert.equal(Number(excRows[0]!.amount), 220);

        // Admin reviews and approves exception for refund
        const reviewPatch = await rest(
          base,
          service,
          `/rest/v1/late_payment_exceptions?id=eq.${excRows[0]!.id}`,
          {
            method: "PATCH",
            body: JSON.stringify({
              status: "approved_for_refund",
              reviewed_by: "admin",
              reviewed_at: new Date().toISOString(),
              review_note: "אושר להחזר לאחר אימות תשלום מאוחר",
            }),
          },
        );
        assert.equal(reviewPatch.response.ok, true);

        // Confirm strictly 1 voucher exists for the gift
        const vCount = await rest(
          base,
          service,
          `/rest/v1/vouchers?gift_id=eq.${giftId}&select=id,status,amount`,
        );
        assert.equal(vCount.response.ok, true);
        const vRows = vCount.body as Array<{ id: string; status: string; amount: number }>;
        assert.equal(vRows.length, 1);
        assert.equal(Number(vRows[0]!.amount), 1150);
      } finally {
        // Clean up isolated test rows
        await rest(base, service, `/rest/v1/late_payment_exceptions?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/vouchers?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/orders?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/event_gifts?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/events?id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/stores?id=eq.${storeId}`, { method: "DELETE" });
      }
    });
  },
);
