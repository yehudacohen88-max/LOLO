import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { handleAdminAudit } from "../app/api/admin/audit/route";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../lib/admin/session";
import type { AuditWriter } from "../lib/audit/record";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "../lib/audit/sensitive";
import type { Db } from "../lib/desk/db";
import { HOST_SESSION_COOKIE, createHostSessionToken } from "../lib/host/session";
import { MemoryDocumentStore } from "../lib/invoices/memory-store";
import { SimulatedDocumentProvider } from "../lib/invoices/providers";
import { handleDocumentRetry } from "../lib/invoices/route-handlers";
import type { DocumentOrder, DocumentSettings } from "../lib/invoices/types";
import { MemoryNotificationStore } from "../lib/notifications/memory-store";
import { SimulatedChannelProvider } from "../lib/notifications/providers";
import { handleNotificationRetry } from "../lib/notifications/route-handlers";
import { STORE_SESSION_COOKIE, createStoreSessionToken } from "../lib/store/session";
import { __clearTestCookies, __setTestCookies } from "./next-headers-stub.mjs";

const ACTOR_RE = /^[a-z][a-z0-9._:-]{0,79}$/;
const ACTION_RE = /^[a-z][a-z0-9._-]{0,79}$/;
const SUBJECT_RE = /^[a-z0-9][a-z0-9:._/-]{0,159}$/;

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";
const STORE_ID = "55555555-5555-4555-8555-555555555555";

function memoryAuditWriter(options?: { fail?: "error" | "throw" }) {
  const rows: Array<Record<string, unknown>> = [];
  const writer: AuditWriter = {
    from(table) {
      assert.equal(table, "audit_events");
      return {
        async insert(row) {
          if (options?.fail === "throw") {
            throw new Error("audit_events connection failed");
          }
          if (options?.fail === "error") {
            return { error: { code: "42P01", message: "relation audit_events does not exist" } };
          }
          rows.push(row);
          return { error: null };
        },
      };
    },
  };
  return { rows, writer };
}

function sampleOrder(): DocumentOrder {
  return {
    id: ORDER_ID,
    eventTitle: "יום הולדת 30",
    guestName: "דנה לוי",
    contributionAmount: 200,
    feeAmount: 5,
    chargedAmount: 205,
    paymentProvider: "demo",
    paymentReference: "demo-audit-001",
    paymentStatus: "paid",
  };
}

function configuredDocSettings(): DocumentSettings {
  return {
    vatRatePercent: 18,
    vatIncluded: true,
    documentKind: "receipt",
    currency: "ILS",
  };
}

function stubAuditDb(): Db {
  return {
    from(table: string) {
      assert.equal(table, "audit_events");
      return {
        select() {
          return this;
        },
        order() {
          return this;
        },
        limit() {
          return Promise.resolve({
            data: [
              {
                id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                actor: "admin",
                action: AUDIT_ACTIONS.notificationRetry,
                subject: `notification:${ORDER_ID}`,
                at: "2026-12-23T09:00:00.000Z",
                metadata: { status: "simulated" },
              },
            ],
            error: null,
          });
        },
      } as unknown as ReturnType<Db["from"]>;
    },
  };
}

describe("audit sensitive helpers and schema invariants", () => {
  it("keeps every action, actor, and subject within audit_events DB constraints", () => {
    for (const action of Object.values(AUDIT_ACTIONS)) {
      assert.match(action, ACTION_RE, `invalid action: ${action}`);
    }

    const actors = [
      auditActor("admin"),
      auditActor("guest"),
      auditActor("anonymous"),
      auditActor("host", EVENT_ID.toUpperCase()),
      auditActor("store", STORE_ID.toUpperCase()),
    ];
    for (const actor of actors) {
      assert.match(actor, ACTOR_RE, `invalid actor: ${actor}`);
    }

    const subjects = [
      auditSubject("notification", ORDER_ID.toUpperCase()),
      auditSubject("order", ORDER_ID),
      auditSubject("voucher", EVENT_ID),
      auditSubject("store", STORE_ID),
      auditSubject("settlement", ORDER_ID),
      auditSubject("settings", "platform"),
      auditSubject("auth", "admin"),
      auditSubject("store-slug", "My_Store Slug!"),
    ];
    for (const subject of subjects) {
      assert.match(subject, SUBJECT_RE, `invalid subject: ${subject}`);
    }
  });

  it("scrubs secrets and forbidden keys before inserting", async () => {
    const prevSecret = process.env.LOLO_TEST_AUDIT_SECRET;
    process.env.LOLO_TEST_AUDIT_SECRET = "super-secret-value-987654321";
    try {
      const { rows, writer } = memoryAuditWriter();
      const result = await recordSensitiveAudit(
        {
          actor: auditActor("admin"),
          action: AUDIT_ACTIONS.storeRedemptionCodeRotate,
          subject: auditSubject("store", STORE_ID),
          metadata: {
            storeId: STORE_ID,
            password: "raw-password",
            accessCode: "123456",
            redemptionCode: "ABCD-EFGH",
            token: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
            cookie: "lolo_admin=abc",
            code: "RAW-CODE",
            note: "leaked super-secret-value-987654321",
            hashVal: "pbkdf2$sha256$1000$aa$bb",
          },
        },
        { writer },
      );

      assert.equal(result.recorded, true);
      assert.equal(rows.length, 1);
      const metadata = rows[0].metadata as Record<string, unknown>;
      assert.equal(metadata.storeId, STORE_ID);
      assert.equal("password" in metadata, false);
      assert.equal("accessCode" in metadata, false);
      assert.equal("redemptionCode" in metadata, false);
      assert.equal("token" in metadata, false);
      assert.equal("cookie" in metadata, false);
      assert.equal("code" in metadata, false);
      assert.equal(metadata.note, "[redacted]");
      assert.equal(metadata.hashVal, "[redacted]");
    } finally {
      if (prevSecret === undefined) {
        delete process.env.LOLO_TEST_AUDIT_SECRET;
      } else {
        process.env.LOLO_TEST_AUDIT_SECRET = prevSecret;
      }
    }
  });

  it("is fail-safe when the audit writer errors or throws", async () => {
    const errWriter = memoryAuditWriter({ fail: "error" }).writer;
    const errRes = await recordSensitiveAudit(
      {
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.settingsGuestFeeUpdate,
        subject: auditSubject("settings", "platform"),
        metadata: { guestFeeEnabled: false },
      },
      { writer: errWriter },
    );
    assert.deepEqual(errRes, { recorded: false, reason: "unavailable" });

    const throwWriter = memoryAuditWriter({ fail: "throw" }).writer;
    const throwRes = await recordSensitiveAudit(
      {
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.settingsGuestFeeUpdate,
        subject: auditSubject("settings", "platform"),
        metadata: { guestFeeEnabled: false },
      },
      { writer: throwWriter },
    );
    assert.deepEqual(throwRes, { recorded: false, reason: "unavailable" });
  });
});

describe("audit wiring on notification and document retries", () => {
  const prevAdminSecret = process.env.ADMIN_SESSION_SECRET;
  const prevHostSecret = process.env.HOST_SESSION_SECRET;
  const prevStoreSecret = process.env.STORE_SESSION_SECRET;

  beforeEach(() => {
    process.env.ADMIN_SESSION_SECRET = "test-admin-secret-for-audit-wiring-32ch";
    process.env.HOST_SESSION_SECRET = "test-host-secret-for-audit-wiring-32ch!";
    process.env.STORE_SESSION_SECRET = "test-store-secret-for-audit-wiring-32c";
    __clearTestCookies();
  });

  afterEach(() => {
    __clearTestCookies();
    if (prevAdminSecret === undefined) delete process.env.ADMIN_SESSION_SECRET;
    else process.env.ADMIN_SESSION_SECRET = prevAdminSecret;
    if (prevHostSecret === undefined) delete process.env.HOST_SESSION_SECRET;
    else process.env.HOST_SESSION_SECRET = prevHostSecret;
    if (prevStoreSecret === undefined) delete process.env.STORE_SESSION_SECRET;
    else process.env.STORE_SESSION_SECRET = prevStoreSecret;
  });

  it("records notification.retry on admin retry and stays fail-safe if audit fails", async () => {
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const store = new MemoryNotificationStore();
    const queued1 = await store.insertQueued({
      templateId: "tpl-1",
      eventType: "purchase_confirmed",
      entityId: ORDER_ID,
      recipient: "guest@example.com",
      channel: "email",
      provider: "simulated",
      relatedOrderId: ORDER_ID,
      simulated: true,
      subject: "אישור",
      body: "תוכן",
    });
    if (!("inserted" in queued1) || !queued1.inserted) {
      throw new Error("expected inserted notification");
    }
    const created = await store.markFailed(queued1.inserted.id, "simulated", "simulated timeout");

    const { rows, writer } = memoryAuditWriter();
    const res = await handleNotificationRetry(created.id, {
      store,
      providers: { email: new SimulatedChannelProvider("email") },
      auditWriter: writer,
    });
    assert.equal(res.status, 200);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, "admin");
    assert.equal(rows[0].action, AUDIT_ACTIONS.notificationRetry);
    assert.equal(rows[0].subject, `notification:${created.id}`);
    const meta = rows[0].metadata as Record<string, unknown>;
    assert.equal(meta.entityId, ORDER_ID);
    assert.equal(meta.eventType, "purchase_confirmed");
    assert.equal(meta.channel, "email");
    assert.equal("recipient" in meta, false);

    // Fail-safe check: throwing audit writer must not break the 200 retry response.
    const queued2 = await store.insertQueued({
      templateId: "tpl-1",
      eventType: "purchase_confirmed",
      entityId: EVENT_ID,
      recipient: "guest2@example.com",
      channel: "email",
      provider: "simulated",
      relatedOrderId: ORDER_ID,
      simulated: true,
      subject: "אישור",
      body: "תוכן",
    });
    if (!("inserted" in queued2) || !queued2.inserted) {
      throw new Error("expected inserted notification");
    }
    const created2 = await store.markFailed(queued2.inserted.id, "simulated", "simulated timeout");
    const res2 = await handleNotificationRetry(created2.id, {
      store,
      providers: { email: new SimulatedChannelProvider("email") },
      auditWriter: memoryAuditWriter({ fail: "throw" }).writer,
    });
    assert.equal(res2.status, 200);
  });

  it("records document.retry on admin retry and stays fail-safe if audit fails", async () => {
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const docStore = new MemoryDocumentStore();
    const { rows, writer } = memoryAuditWriter();
    const req = new Request("http://localhost/api/documents/retry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: ORDER_ID, action: "issue" }),
    });

    const res = await handleDocumentRetry(req, {
      store: docStore,
      provider: new SimulatedDocumentProvider(),
      loadOrder: async () => sampleOrder(),
      loadSettings: async () => configuredDocSettings(),
      hasRecordedRefund: async () => false,
      auditWriter: writer,
    });
    assert.equal(res.status, 200);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actor, "admin");
    assert.equal(rows[0].action, AUDIT_ACTIONS.documentRetry);
    assert.equal(rows[0].subject, `order:${ORDER_ID}`);
    const meta = rows[0].metadata as Record<string, unknown>;
    assert.equal(meta.retryAction, "issue");
    assert.equal(meta.kind, "receipt");
    assert.equal("guestName" in meta, false);

    // Fail-safe check: throwing audit writer must not break the 200 retry response.
    const req2 = new Request("http://localhost/api/documents/retry", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: ORDER_ID, action: "issue" }),
    });
    const res2 = await handleDocumentRetry(req2, {
      store: docStore,
      provider: new SimulatedDocumentProvider(),
      loadOrder: async () => sampleOrder(),
      loadSettings: async () => configuredDocSettings(),
      hasRecordedRefund: async () => false,
      auditWriter: memoryAuditWriter({ fail: "throw" }).writer,
    });
    assert.equal(res2.status, 200);
  });

  it("keeps /api/admin/audit and retry endpoints strictly admin-only", async () => {
    const db = stubAuditDb();
    const { rows, writer } = memoryAuditWriter();

    const nonAdminSessions: Array<Record<string, string>> = [
      {},
      { [HOST_SESSION_COOKIE]: createHostSessionToken(EVENT_ID) },
      { [STORE_SESSION_COOKIE]: createStoreSessionToken(STORE_ID) },
    ];

    for (const cookieSet of nonAdminSessions) {
      __clearTestCookies();
      __setTestCookies(cookieSet);

      const auditRes = await handleAdminAudit(db);
      assert.equal(auditRes.status, 401);

      const notifRes = await handleNotificationRetry(ORDER_ID, {
        store: new MemoryNotificationStore(),
        auditWriter: writer,
      });
      assert.equal(notifRes.status, 401);

      const docRes = await handleDocumentRetry(
        new Request("http://localhost/api/documents/retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId: ORDER_ID, action: "issue" }),
        }),
        {
          store: new MemoryDocumentStore(),
          loadOrder: async () => sampleOrder(),
          loadSettings: async () => configuredDocSettings(),
          hasRecordedRefund: async () => false,
          auditWriter: writer,
        },
      );
      assert.equal(docRes.status, 401);
    }

    assert.equal(rows.length, 0, "unauthorized retry attempts must not write audit rows");

    __clearTestCookies();
    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });
    const adminAuditRes = await handleAdminAudit(db);
    assert.equal(adminAuditRes.status, 200);
  });
});

describe("static coverage of sensitive route audit wiring", () => {
  const root = process.cwd();
  const expectations: Array<{ file: string; actions: string[] }> = [
    { file: "lib/notifications/route-handlers.ts", actions: ["AUDIT_ACTIONS.notificationRetry"] },
    { file: "lib/invoices/route-handlers.ts", actions: ["AUDIT_ACTIONS.documentRetry"] },
    { file: "app/api/admin/settings/route.ts", actions: ["AUDIT_ACTIONS.settingsGuestFeeUpdate"] },
    {
      file: "app/api/admin/settings/settlement/route.ts",
      actions: ["AUDIT_ACTIONS.settingsSettlementUpdate"],
    },
    { file: "app/api/admin/stores/route.ts", actions: ["AUDIT_ACTIONS.storeCreate"] },
    {
      file: "app/api/admin/stores/[storeId]/route.ts",
      actions: ["AUDIT_ACTIONS.storeActiveToggle", "AUDIT_ACTIONS.storeUpdate"],
    },
    {
      file: "app/api/admin/stores/[storeId]/redemption-code/route.ts",
      actions: ["AUDIT_ACTIONS.storeRedemptionCodeRotate"],
    },
    { file: "app/api/payments/refund/route.ts", actions: ["AUDIT_ACTIONS.orderRefund"] },
    { file: "app/api/payments/cancel/route.ts", actions: ["AUDIT_ACTIONS.orderCancel"] },
    {
      file: "app/api/host/events/[eventId]/vouchers/route.ts",
      actions: ["AUDIT_ACTIONS.voucherIssue"],
    },
    { file: "app/api/store/redeem/route.ts", actions: ["AUDIT_ACTIONS.voucherRedeem"] },
    {
      file: "app/api/admin/vouchers/[voucherId]/redeem/route.ts",
      actions: ["AUDIT_ACTIONS.voucherRedeem"],
    },
    {
      file: "app/api/admin/vouchers/[voucherId]/cancel/route.ts",
      actions: ["AUDIT_ACTIONS.voucherCancel"],
    },
    { file: "app/api/admin/settlements/route.ts", actions: ["AUDIT_ACTIONS.settlementCreate"] },
    {
      file: "app/api/admin/settlements/[settlementId]/pay/route.ts",
      actions: ["AUDIT_ACTIONS.settlementPay"],
    },
    {
      file: "app/api/admin/settlements/[settlementId]/cancel/route.ts",
      actions: ["AUDIT_ACTIONS.settlementCancel"],
    },
    {
      file: "app/api/admin/login/route.ts",
      actions: ["AUDIT_ACTIONS.authAdminLogin", "AUDIT_ACTIONS.authAdminLoginFailed"],
    },
    { file: "app/api/admin/logout/route.ts", actions: ["AUDIT_ACTIONS.authAdminLogout"] },
    {
      file: "app/api/store/login/route.ts",
      actions: ["AUDIT_ACTIONS.authStoreLogin", "AUDIT_ACTIONS.authStoreLoginFailed"],
    },
    {
      file: "app/api/host/login/route.ts",
      actions: ["AUDIT_ACTIONS.authHostLogin", "AUDIT_ACTIONS.authHostLoginFailed"],
    },
  ];

  it("wires recordSensitiveAudit into every sensitive route", () => {
    for (const item of expectations) {
      const source = readFileSync(path.join(root, item.file), "utf8");
      assert.equal(source.includes("recordSensitiveAudit("), true, `missing recordSensitiveAudit in ${item.file}`);
      for (const action of item.actions) {
        assert.equal(
          source.includes(action),
          true,
          `missing ${action} in ${item.file}`,
        );
      }
    }
  });

  it("never passes secrets into redemption-code rotation audit metadata", () => {
    const source = readFileSync(
      path.join(root, "app/api/admin/stores/[storeId]/redemption-code/route.ts"),
      "utf8",
    );
    const callIdx = source.indexOf("recordSensitiveAudit(");
    assert.ok(callIdx >= 0);
    const endIdx = source.indexOf("});", callIdx);
    assert.ok(endIdx > callIdx);
    const callSnippet = source.slice(callIdx, endIdx);
    assert.equal(/\bcode\b/.test(callSnippet), false);
  });
});
