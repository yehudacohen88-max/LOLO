import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  classifyProviderRefundCapability,
  evaluateLatePaymentReviewTransition,
  evaluateSingleVoucherGate,
  isGiftContributionsClosed,
  latePaymentStatusLabel,
  providerCapabilityLabel,
} from "../lib/vouchers/single-voucher-rules";
import {
  LatePaymentExceptionRecordError,
  recordLatePaymentExceptionsForOrder,
} from "../lib/vouchers/late-payment-exceptions";
import { voucherErrorApiCode, voucherErrorCode, voucherErrorMessage, voucherErrorStatus } from "../lib/vouchers/messages";
import { profiles } from "./local-db-order.mjs";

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

function findLocalSupabaseContainer(): string {
  const res = spawnSync("docker", ["ps", "--format", "{{.Names}}\t{{.Image}}"], {
    encoding: "utf8",
  });
  assert.equal(res.status, 0, "docker ps must succeed in local DB CI");
  const names = (res.stdout ?? "")
    .split(/\r?\n/)
    .map((line) => {
      const [name, image] = line.split("\t");
      return { name: (name ?? "").trim(), image: image ?? "" };
    })
    .filter((row) => row.name.startsWith("supabase_db_") && /supabase\/postgres/.test(row.image))
    .map((row) => row.name);
  const container = names.find((n) => n === "supabase_db_lolo") ?? names[0];
  assert.ok(container, "local supabase_db container must be running");
  return container;
}

function runPsql(container: string, db: string, sqlOrFile: { sql?: string; file?: string }) {
  const input = sqlOrFile.file ? fs.readFileSync(sqlOrFile.file) : (sqlOrFile.sql ?? "");
  return spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "-e",
      "PGCLIENTENCODING=UTF8",
      container,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-v",
      "ON_ERROR_STOP=1",
      "-tA",
    ],
    { input, encoding: "utf8" },
  );
}

describe("1. Single-voucher gate rules, automatic closing, & late-payment exception domain logic", () => {
  it("evaluates manual and automatic scheduled closing consistently", () => {
    const now = Date.parse("2026-12-27T12:00:00.000Z");
    assert.equal(isGiftContributionsClosed({ contributionsClosedAt: null, contributionsCloseAt: null, now }), false);
    assert.equal(
      isGiftContributionsClosed({
        contributionsClosedAt: null,
        contributionsCloseAt: "2026-12-27T13:00:00.000Z",
        now,
      }),
      false,
    );
    assert.equal(
      isGiftContributionsClosed({
        contributionsClosedAt: null,
        contributionsCloseAt: "2026-12-27T11:59:59.000Z",
        now,
      }),
      true,
    );
    assert.equal(
      isGiftContributionsClosed({
        contributionsClosedAt: "2026-12-27T10:00:00.000Z",
        contributionsCloseAt: "2026-12-28T10:00:00.000Z",
        now,
      }),
      true,
    );
  });

  it("blocks issuance when contributions are open, pending payments exist, or voucher already issued; allows after scheduled close", () => {
    const now = Date.parse("2026-12-27T12:00:00.000Z");
    const open = evaluateSingleVoucherGate({
      hasActiveVoucher: false,
      contributionsClosedAt: null,
      contributionsCloseAt: "2026-12-27T15:00:00.000Z",
      now,
      pendingOrderCount: 0,
      paidAmount: 500,
    });
    assert.equal(open.ready, false);
    if (!open.ready) assert.equal(open.code, "CONTRIBUTIONS_OPEN");

    const autoClosedReady = evaluateSingleVoucherGate({
      hasActiveVoucher: false,
      contributionsClosedAt: null,
      contributionsCloseAt: "2026-12-27T11:00:00.000Z",
      now,
      pendingOrderCount: 0,
      paidAmount: 650,
    });
    assert.deepEqual(autoClosedReady, { ready: true, reconciledAmount: 650 });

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

  it("zero-silent-loss: emits critical monitor alert + webhook and throws on late-payment exception DB write failure", async () => {
    const orderId = randomUUID();
    const eventId = randomUUID();
    const giftId = randomUUID();
    const voucherId = randomUUID();

    const fakeClient = {
      from(table: string) {
        if (table === "orders") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: {
                    id: orderId,
                    event_id: eventId,
                    payment_status: "paid",
                    payment_provider: "demo",
                    paid_at: new Date().toISOString(),
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === "order_items") {
          return {
            select: () => ({
              eq: async () => ({ data: [{ gift_id: giftId, amount: 250 }], error: null }),
            }),
          };
        }
        if (table === "vouchers") {
          return {
            select: () => ({
              eq: () => ({
                in: () => ({
                  neq: async () => ({
                    data: [{ id: voucherId, gift_id: giftId, status: "ISSUED", issued_at: new Date().toISOString() }],
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "payment_attempts") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "late_payment_exceptions") {
          return {
            upsert: () => ({
              select: async () => ({
                data: null,
                error: { code: "23505", message: "simulated db write failure" },
              }),
            }),
          };
        }
        throw new Error(`unexpected table ${table}`);
      },
    };

    const logs: string[] = [];
    const webhookCalls: Array<{ url: string; body: string }> = [];
    const origErr = console.error;
    const origHook = process.env.LOLO_ALERT_WEBHOOK_URL;
    process.env.LOLO_ALERT_WEBHOOK_URL = "https://alerts.example.test/lolo";
    console.error = (...args: unknown[]) => {
      logs.push(args.map((a) => String(a)).join(" "));
    };

    try {
      await assert.rejects(
        () =>
          recordLatePaymentExceptionsForOrder(orderId, {
            client: fakeClient as never,
            fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
              webhookCalls.push({ url: String(url), body: String(init?.body ?? "") });
              return new Response("ok", { status: 200 });
            }) as typeof fetch,
          }),
        (err: unknown) => err instanceof LatePaymentExceptionRecordError,
      );
    } finally {
      console.error = origErr;
      if (origHook === undefined) delete process.env.LOLO_ALERT_WEBHOOK_URL;
      else process.env.LOLO_ALERT_WEBHOOK_URL = origHook;
    }

    const monitorLine = logs.find((l) => l.includes("late_payment_exception_write_failed"));
    assert.ok(monitorLine, "must emit critical monitor log on write failure");
    const parsed = JSON.parse(monitorLine) as Record<string, unknown>;
    assert.equal(parsed.lolo, "monitor");
    assert.equal(parsed.severity, "critical");
    assert.equal(parsed.orderId, orderId);
    assert.equal(parsed.voucherId, voucherId);
    assert.equal(webhookCalls.length, 1, "must dispatch optional alert webhook on failure");
  });
});

describe("2. Static security, UI, and SQL migration/rollback contracts", () => {
  it("removes second-voucher UI copy and exposes automatic close schedule + host top-up", () => {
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
    assert.equal(panel.includes("מועד סגירה אוטומטי להשתתפויות"), true);
    assert.equal(panel.includes("השלמת הפרש על ידי בעלי השמחה"), true);
  });

  it("hardens single-voucher-enforcement.sql and preserves PR #46 hardening + non-destructive guard in rollback", () => {
    const sql = fs.readFileSync(
      path.join(root, "supabase/single-voucher-enforcement.sql"),
      "utf8",
    );
    const rollback = fs.readFileSync(
      path.join(root, "supabase/single-voucher-enforcement-rollback.sql"),
      "utf8",
    );
    assert.match(sql, /contributions_close_at timestamptz/i);
    assert.match(sql, /create unique index if not exists vouchers_single_active_per_gift_uidx/i);
    assert.match(sql, /for update of g/i);
    assert.match(sql, /alter table public\.late_payment_exceptions enable row level security/i);
    assert.match(sql, /alter table public\.late_payment_exceptions force row level security/i);
    assert.equal(sql.includes("set search_path = ''"), true);

    // Rollback must guard against data loss AND preserve PR #46 search_path = ""
    assert.equal(rollback.includes("rollback_aborted_late_payment_exceptions_not_empty"), true);
    assert.equal(rollback.includes("rollback_aborted_contributions_close_data_exists"), true);
    assert.equal(rollback.includes("set search_path = ''"), true);
    assert.equal(rollback.includes("set search_path = public"), false, "rollback must never revert to mutable/public search_path");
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
  "3. Isolated local DB E2E: parallel payments, cancellations, early/auto close, host top-up, concurrency, late-payment exceptions, and real rollback verification",
  { skip: !localDb },
  () => {
    it("runs all 8 single-voucher scenarios (including automatic scheduled close & 5x concurrent race) against local Supabase Postgres", async () => {
      const base = required("NEXT_PUBLIC_SUPABASE_URL").replace(/\/+$/, "");
      const service = required("SUPABASE_SERVICE_ROLE_KEY");
      const anon = required("NEXT_PUBLIC_SUPABASE_ANON_KEY");
      assertLoopback(base);

      const eventId = randomUUID();
      const giftId = randomUUID();
      const autoGiftId = randomUUID();
      const storeId = randomUUID();
      const slug = `e2e-sv-${eventId.slice(0, 8)}`;

      // Verify anon cannot access late_payment_exceptions or execute new RPCs
      const anonTable = await rest(base, anon, "/rest/v1/late_payment_exceptions?select=id&limit=1");
      assert.equal(anonTable.response.ok, false, "anon must not read late_payment_exceptions");
      for (const rpc of [
        "gift_contributions_are_closed",
        "voucher_pending_order_count",
        "voucher_single_enforcement_version",
      ]) {
        const r = await rest(base, anon, `/rest/v1/rpc/${rpc}`, { method: "POST", body: "{}" });
        assert.equal(r.response.ok, false, `anon must not execute ${rpc}`);
      }

      // Seed isolated store, event, and two gifts (manual-close gift + auto-close gift)
      assert.equal(
        (await rest(base, service, "/rest/v1/stores", {
          method: "POST",
          body: JSON.stringify({ id: storeId, name: "חנות בדיקת שובר יחיד", slug: `store-${storeId.slice(0, 8)}`, active: true }),
        })).response.status,
        201,
      );
      assert.equal(
        (await rest(base, service, "/rest/v1/events", {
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
        })).response.status,
        201,
      );
      assert.equal(
        (await rest(base, service, "/rest/v1/event_gifts", {
          method: "POST",
          body: JSON.stringify([
            {
              id: giftId,
              event_id: eventId,
              title: "מתנה משותפת E2E",
              target_amount: 1000,
              icon: "🎁",
              priority: 0,
              active: true,
              store_id: storeId,
              store_name: "חנות בדיקת שובר יחיד",
              contributions_close_at: null,
            },
            {
              id: autoGiftId,
              event_id: eventId,
              title: "מתנה עם סגירה אוטומטית",
              target_amount: 500,
              icon: "⏰",
              priority: 1,
              active: true,
              store_id: storeId,
              store_name: "חנות בדיקת שובר יחיד",
              contributions_close_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ]),
        })).response.status,
        201,
      );

      async function createOrder(opts: {
        targetGiftId?: string;
        amount: number;
        status: "pending" | "paid" | "failed" | "cancelled";
        guestName: string;
      }) {
        const orderId = randomUUID();
        const gId = opts.targetGiftId ?? giftId;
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
            payment_reference: opts.status === "paid" ? `demo-${orderId.slice(0, 8)}` : null,
            paid_at: opts.status === "paid" ? new Date().toISOString() : null,
          }),
        });
        assert.equal(o.response.status, 201);
        const i = await rest(base, service, "/rest/v1/order_items", {
          method: "POST",
          body: JSON.stringify({ order_id: orderId, gift_id: gId, gift_name: "מתנה E2E", amount: opts.amount }),
        });
        assert.equal(i.response.status, 201);
        return orderId;
      }

      function issueRpc(targetGiftId: string, expectedAmount: number, idempotencyKey = randomUUID()) {
        return rest(base, service, "/rest/v1/rpc/issue_gift_voucher", {
          method: "POST",
          body: JSON.stringify({
            p_event_id: eventId,
            p_gift_id: targetGiftId,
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
        // Scenarios 1 & 2: Parallel guest payments + cancelled & failed + in-flight pending
        const [, , , , , pendingOrderId] = await Promise.all([
          createOrder({ amount: 300, status: "paid", guestName: "אורח 1" }),
          createOrder({ amount: 250, status: "paid", guestName: "אורח 2" }),
          createOrder({ amount: 200, status: "paid", guestName: "אורח 3" }),
          createOrder({ amount: 400, status: "cancelled", guestName: "אורח מבוטל" }),
          createOrder({ amount: 150, status: "failed", guestName: "אורח שנכשל" }),
          createOrder({ amount: 100, status: "pending", guestName: "אורח בתהליך" }),
        ]);

        // Scenario 3a: Open gift blocks issuance
        const openAttempt = await issueRpc(giftId, 750);
        assert.equal(openAttempt.response.ok, false);
        assert.match(JSON.stringify(openAttempt.body), /voucher_contributions_open/);

        // Scenario 3b: Manual close + pending payment still blocks issuance
        assert.equal(
          (await rest(base, service, `/rest/v1/event_gifts?id=eq.${giftId}`, {
            method: "PATCH",
            body: JSON.stringify({ contributions_closed_at: new Date().toISOString(), contributions_closed_by: `host:${eventId}` }),
          })).response.ok,
          true,
        );
        const pendingAttempt = await issueRpc(giftId, 750);
        assert.equal(pendingAttempt.response.ok, false);
        assert.match(JSON.stringify(pendingAttempt.body), /voucher_pending_payments/);

        // Settle pending (+100 -> 850) + Scenario 4: Host self-top-up (+300 -> 1150 over-target)
        assert.equal(
          (await rest(base, service, `/rest/v1/orders?id=eq.${pendingOrderId}`, {
            method: "PATCH",
            body: JSON.stringify({
              payment_status: "paid",
              payment_provider: "demo",
              payment_reference: `demo-${pendingOrderId.slice(0, 8)}`,
              paid_at: new Date().toISOString(),
            }),
          })).response.ok,
          true,
        );
        await createOrder({ amount: 300, status: "paid", guestName: "השלמת בעלי השמחה" });

        // Scenario 6: 5x concurrent issuance race -> strictly 1 succeeds, 4 fail with voucher_already_issued
        const keys = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const race = await Promise.all(keys.map((k) => issueRpc(giftId, 1150, k)));
        const wins = race.filter((r) => r.response.ok);
        const losses = race.filter((r) => !r.response.ok);
        assert.equal(wins.length, 1);
        assert.equal(losses.length, 4);
        for (const loss of losses) assert.match(JSON.stringify(loss.body), /voucher_already_issued/);

        const winningKey = keys[race.findIndex((r) => r.response.ok)]!;
        const winningBody = wins[0]!.body as { id: string; amount: number; idempotent: boolean };
        assert.equal(Number(winningBody.amount), 1150);

        // Scenario 5: Idempotent retry
        const retry = await issueRpc(giftId, 1150, winningKey);
        assert.equal(retry.response.ok, true);
        assert.equal((retry.body as { id: string; idempotent: boolean }).idempotent, true);

        // Scenario 7: Late payment after issuance -> exception row + admin review, NO second voucher
        const lateOrderId = await createOrder({ amount: 220, status: "paid", guestName: "אורח מאוחר" });
        const secondAttempt = await issueRpc(giftId, 220);
        assert.equal(secondAttempt.response.ok, false);
        assert.match(JSON.stringify(secondAttempt.body), /voucher_already_issued/);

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
        await Promise.all([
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
        const excList = await rest(base, service, `/rest/v1/late_payment_exceptions?order_id=eq.${lateOrderId}&select=id,status`);
        const excRows = excList.body as Array<{ id: string; status: string }>;
        assert.equal(excRows.length, 1);
        assert.equal(excRows[0]!.status, "pending_review");

        // Scenario 8: Automatic contributions closing at host-configured contributions_close_at
        await createOrder({ targetGiftId: autoGiftId, amount: 500, status: "paid", guestName: "אורח סגירה אוטומטית" });
        const beforeClose = await issueRpc(autoGiftId, 500);
        assert.equal(beforeClose.response.ok, false, "future contributions_close_at must keep gift open");
        assert.match(JSON.stringify(beforeClose.body), /voucher_contributions_open/);

        // Advance scheduled close timestamp into the past (NO manual contributions_closed_at)
        assert.equal(
          (await rest(base, service, `/rest/v1/event_gifts?id=eq.${autoGiftId}`, {
            method: "PATCH",
            body: JSON.stringify({ contributions_close_at: new Date(Date.now() - 60_000).toISOString() }),
          })).response.ok,
          true,
        );
        const afterAutoClose = await issueRpc(autoGiftId, 500);
        assert.equal(afterAutoClose.response.ok, true, "reached contributions_close_at must allow issuance automatically");
        assert.equal(Number((afterAutoClose.body as { amount: number }).amount), 500);
      } finally {
        await rest(base, service, `/rest/v1/late_payment_exceptions?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/vouchers?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/orders?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/event_gifts?event_id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/events?id=eq.${eventId}`, { method: "DELETE" });
        await rest(base, service, `/rest/v1/stores?id=eq.${storeId}`, { method: "DELETE" });
      }
    });

    it("verifies real PostgreSQL rollback: aborts safely when data exists, preserves PR #46 hardening when clean, and re-applies idempotently", () => {
      const container = findLocalSupabaseContainer();
      const scratchDb = `lolo_sv_rb_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
      const createDb = runPsql(container, "postgres", { sql: `create database ${scratchDb};` });
      assert.equal(createDb.status, 0, createDb.stderr);

      try {
        // Prepare extensions + apply full ci profile (including single-voucher-enforcement.sql + security-hardening-functions.sql)
        assert.equal(
          runPsql(container, scratchDb, {
            sql: "create extension if not exists pgcrypto; grant usage on schema public to anon, authenticated, service_role; create schema if not exists storage; create table if not exists storage.buckets (id text primary key, name text not null, public boolean, file_size_limit bigint, allowed_mime_types text[]); create table if not exists storage.objects (id uuid primary key, bucket_id text);",
          }).status,
          0,
        );
        for (const rel of profiles.ci) {
          const abs = path.join(root, rel);
          const applied = runPsql(container, scratchDb, { file: abs });
          assert.equal(applied.status, 0, `applying ${rel} failed: ${applied.stderr}`);
        }

        // Seed a real late_payment_exceptions row and verify rollback ABORTS without data loss
        const seedRes = runPsql(container, scratchDb, {
          sql: `
            insert into public.stores (id, name, slug, active) values ('10000000-0000-4000-8000-000000000001', 'S', 's-rb', true);
            insert into public.events (id, slug, title, host_name, event_type, event_date, gift_mode)
              values ('20000000-0000-4000-8000-000000000001', 'ev-rb', 'E', 'H', 'birthday', '2027-01-01', 'catalog');
            insert into public.event_gifts (id, event_id, title, target_amount, icon, priority, active, store_id, store_name, contributions_closed_at, contributions_close_at)
              values ('30000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'G', 100, '🎁', 0, true, '10000000-0000-4000-8000-000000000001', 'S', now(), now());
            insert into public.orders (id, event_id, event_slug, guest_name, total_amount, fee_amount, charged_amount, payment_status, payment_provider, payment_reference, paid_at)
              values ('40000000-0000-4000-8000-000000000001', '20000000-0000-4000-8000-000000000001', 'ev-rb', 'Guest', 100, 0, 100, 'paid', 'demo', 'demo-rb-1', now());
            insert into public.order_items (order_id, gift_id, gift_name, amount)
              values ('40000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', 'G', 100);
            select public.issue_gift_voucher(
              '20000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
              'RB01-1111-2222-3333', 'secret-rb-11111111111111111111111111111111', 'view-rb-11111111111111111111111111111111',
              '50000000-0000-4000-8000-000000000001', 365, true, true, 'בחנות', false, false, false, false, 100
            );
            insert into public.late_payment_exceptions (event_id, gift_id, voucher_id, order_id, amount, payment_provider, provider_capability, status, recommended_action)
              select '20000000-0000-4000-8000-000000000001', '30000000-0000-4000-8000-000000000001', id, '40000000-0000-4000-8000-000000000001', 50, 'demo', 'demo_only', 'pending_review', 'test'
              from public.vouchers limit 1;
          `,
        });
        assert.equal(seedRes.status, 0, seedRes.stderr);

        // Test A: Rollback MUST abort when late_payment_exceptions has data, leaving row intact
        const rbWithExc = runPsql(container, scratchDb, {
          file: path.join(root, "supabase/single-voucher-enforcement-rollback.sql"),
        });
        assert.notEqual(rbWithExc.status, 0, "rollback must abort when late_payment_exceptions has rows");
        assert.match(rbWithExc.stderr, /rollback_aborted_late_payment_exceptions_not_empty/);
        const stillThere = runPsql(container, scratchDb, {
          sql: "select count(*) from public.late_payment_exceptions;",
        });
        assert.equal(stillThere.stdout.trim(), "1", "late_payment_exceptions row must survive aborted rollback");

        // Test B: Rollback MUST also abort when contributions_closed_at / contributions_close_at has data
        assert.equal(runPsql(container, scratchDb, { sql: "delete from public.late_payment_exceptions;" }).status, 0);
        const rbWithClose = runPsql(container, scratchDb, {
          file: path.join(root, "supabase/single-voucher-enforcement-rollback.sql"),
        });
        assert.notEqual(rbWithClose.status, 0, "rollback must abort when contributions_closed_at/close_at has data");
        assert.match(rbWithClose.stderr, /rollback_aborted_contributions_close_data_exists/);

        // Test C: Clean rollback succeeds AND preserves PR #46 hardening (search_path = "" & strict ACLs)
        assert.equal(
          runPsql(container, scratchDb, {
            sql: "update public.event_gifts set contributions_closed_at = null, contributions_closed_by = null, contributions_close_at = null;",
          }).status,
          0,
        );
        const rbClean = runPsql(container, scratchDb, {
          file: path.join(root, "supabase/single-voucher-enforcement-rollback.sql"),
        });
        assert.equal(rbClean.status, 0, `clean rollback failed: ${rbClean.stderr}`);

        // Audit PR #46 hardening on restored functions: search_path="" AND 0 public/anon/authenticated EXECUTE
        const auditRes = runPsql(container, scratchDb, {
          sql: `
            select count(*) from pg_proc p
            join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public'
              and p.proname in ('vouchers_guard_issue', 'issue_gift_voucher', 'voucher_issue_payload')
              and (
                coalesce(array_to_string(p.proconfig, ','), '') not like '%search_path=%'
                or coalesce(array_to_string(p.proconfig, ','), '') like '%search_path=public%'
                or has_function_privilege('public', p.oid, 'EXECUTE')
                or has_function_privilege('anon', p.oid, 'EXECUTE')
                or has_function_privilege('authenticated', p.oid, 'EXECUTE')
              );
          `,
        });
        assert.equal(auditRes.status, 0, auditRes.stderr);
        assert.equal(auditRes.stdout.trim(), "0", "PR #46 search_path and ACL hardening must remain 100% intact after rollback");

        // Test D: Re-apply single-voucher-enforcement.sql twice (idempotency)
        for (let pass = 0; pass < 2; pass += 1) {
          const reapply = runPsql(container, scratchDb, {
            file: path.join(root, "supabase/single-voucher-enforcement.sql"),
          });
          assert.equal(reapply.status, 0, `re-apply pass ${pass + 1} failed: ${reapply.stderr}`);
        }
      } finally {
        runPsql(container, "postgres", { sql: `drop database if exists ${scratchDb} with (force);` });
      }
    });
  },
);
