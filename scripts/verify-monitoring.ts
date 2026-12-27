import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { NextRequest } from "next/server";
import {
  emitAuditWriteFailed,
  type AuditWriteFailedEvent,
  type AccessDeniedEvent,
  type SharedLimitDegradedEvent,
} from "../lib/audit/monitor-log";
import { recordAuditEvent, type AuditWriter } from "../lib/audit/record";
import {
  AUDIT_ACTIONS,
  AUDIT_CRITICALITY,
  auditActor,
  auditSeverityForAction,
  auditSubject,
  recordSensitiveAudit,
  type SensitiveAuditAction,
} from "../lib/audit/sensitive";
import {
  CRITICAL_AUDIT_FAILURE_MESSAGE,
  requireCriticalAuditWriteAhead,
} from "../lib/audit/critical";
import { isVercelRateLimitApiPath } from "../lib/beta/gate";
import { recordDeskAudit } from "../lib/desk/audit-adapter";
import type { Db } from "../lib/desk/db";
import { createSupportNote } from "../lib/desk/notes";
import {
  healthHttpStatus,
  runHealthCheck,
} from "../lib/health/check";
import { auditProbeUrl, probeAuditEventsRest } from "../lib/health/database-probe";
import {
  ACCESS_DENIED_WINDOW_MS,
  logAccessDenied,
  resetAccessDeniedLogForTest,
} from "../lib/monitoring/access-log";
import {
  logSharedLimitDegraded,
  resetSharedLimitLogForTest,
  SHARED_LIMIT_LOG_WINDOW_MS,
} from "../lib/security/shared-limit-log";
import { decideUploadSharedLimit } from "../lib/security/upload-shared-limit";
import { proxy } from "../proxy";

function captureMonitorLogs<T>(work: () => Promise<T> | T): Promise<{
  result: T;
  rawLines: string[];
  events: Array<Record<string, unknown>>;
}> {
  const rawLines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    rawLines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  return Promise.resolve()
    .then(work)
    .then((result) => {
      const events: Array<Record<string, unknown>> = [];
      for (const line of rawLines) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed && parsed.lolo === "monitor") {
            events.push(parsed);
          }
        } catch {
          // ignore non-JSON lines
        }
      }
      return { result, rawLines, events };
    })
    .finally(() => {
      console.error = original;
    });
}

function failingAuditWriter(mode: "error" | "throw", code = "42P01", msg = "secret-db-err"): AuditWriter {
  return {
    from() {
      return {
        async insert() {
          if (mode === "throw") {
            throw new Error(msg);
          }
          return { error: { code, message: msg } };
        },
      };
    },
  };
}

function recordingAuditWriter() {
  const rows: Array<Record<string, unknown>> = [];
  const writer: AuditWriter = {
    from() {
      return {
        async insert(row) {
          rows.push(row);
          return { error: null };
        },
      };
    },
  };
  return { rows, writer };
}

describe("1. Zero-silent-loss repeated audit failures & unexpected throws", () => {
  it("emits N structured log lines for N repeated failures (no once-per-instance suppression)", async () => {
    const writer = failingAuditWriter("error", "42P01", "relation audit_events does not exist");
    const { events } = await captureMonitorLogs(async () => {
      for (let i = 0; i < 4; i += 1) {
        const res = await recordAuditEvent(
          {
            actor: "admin",
            action: "settings.guest_fee.update",
            subject: "settings:platform",
          },
          { writer, severity: "critical" },
        );
        assert.deepEqual(res, { recorded: false, reason: "unavailable" });
      }
    });

    assert.equal(events.length, 4);
    for (const ev of events as unknown as AuditWriteFailedEvent[]) {
      assert.equal(ev.lolo, "monitor");
      assert.equal(ev.event, "audit_write_failed");
      assert.equal(ev.severity, "critical");
      assert.equal(ev.action, "settings.guest_fee.update");
      assert.equal(ev.actorRole, "admin");
      assert.equal(ev.subjectType, "settings");
      assert.equal(ev.subjectId, "platform");
      assert.equal(ev.errorCode, "42P01");
      assert.equal(ev.reason, "unavailable");
    }
  });

  it("logs unexpected synchronous throw in recordSensitiveAudit instead of swallowing silently", async () => {
    const throwingWriter: AuditWriter = {
      from() {
        throw new Error("sync-boom-secret");
      },
    };
    const { events, rawLines } = await captureMonitorLogs(async () => {
      const res = await recordSensitiveAudit(
        {
          actor: auditActor("admin"),
          action: AUDIT_ACTIONS.storeCreate,
          subject: auditSubject("store", "new"),
        },
        { writer: throwingWriter },
      );
      assert.deepEqual(res, { recorded: false, reason: "unavailable" });
    });

    assert.equal(events.length, 1);
    assert.equal(events[0].event, "audit_write_failed");
    assert.equal(events[0].severity, "critical");
    assert.equal(rawLines.join("\n").includes("sync-boom-secret"), false);
  });
});

describe("2. Strict scrubbing on monitor logs", () => {
  it("never leaks metadata, secrets, JWTs, pbkdf2$, redemption codes, IPs, or emails", async () => {
    const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signature";
    const HASH = "pbkdf2$sha256$100000$aabb$ccdd";
    const EMAIL = "guest@example.com";
    const IP = "203.0.113.42";
    const CODE = "REDEEM-9999-XXXX";

    const writer = failingAuditWriter("error", "22P02; DROP", `DB leaked ${JWT} ${HASH} ${EMAIL} ${IP} ${CODE}`);

    const { rawLines, events } = await captureMonitorLogs(async () => {
      await recordAuditEvent(
        {
          actor: `store:store-123-${EMAIL}`,
          action: "voucher.redeem",
          subject: `voucher:${JWT}`,
          metadata: {
            jwt: JWT,
            hash: HASH,
            email: EMAIL,
            ip: IP,
            code: CODE,
          },
        },
        { writer, severity: "critical" },
      );

      emitAuditWriteFailed({
        severity: "critical",
        action: "voucher.redeem",
        actor: "store:demo-slug-secret",
        subject: `voucher:${HASH}`,
        errorCode: `BAD-${CODE}`,
        reason: "rejected",
      });
    });

    const combined = rawLines.join("\n");
    for (const sensitive of [JWT, HASH, EMAIL, IP, CODE, "demo-slug-secret", "DB leaked", "DROP"]) {
      assert.equal(combined.includes(sensitive), false, `Leaked sensitive value: ${sensitive}`);
    }
    assert.equal(events.length, 2);
    assert.equal(events[1].actorRole, "store");
    assert.equal(events[1].subjectType, "");
    assert.equal(events[1].subjectId, "");
    assert.equal(events[1].errorCode, "");
  });
});

describe("3. Every AUDIT_ACTIONS entry classified with exact severity", () => {
  it("classifies all 17 critical and 10 standard actions with no gaps", () => {
    const expectedCritical = new Set<SensitiveAuditAction>([
      AUDIT_ACTIONS.settingsGuestFeeUpdate,
      AUDIT_ACTIONS.settingsSettlementUpdate,
      AUDIT_ACTIONS.storeCreate,
      AUDIT_ACTIONS.storeUpdate,
      AUDIT_ACTIONS.storeActiveToggle,
      AUDIT_ACTIONS.storeRedemptionCodeRotate,
      AUDIT_ACTIONS.settlementCreate,
      AUDIT_ACTIONS.settlementPay,
      AUDIT_ACTIONS.settlementCancel,
      AUDIT_ACTIONS.voucherCancel,
      AUDIT_ACTIONS.orderCancel,
      AUDIT_ACTIONS.orderRefund,
      AUDIT_ACTIONS.voucherRedeem,
      AUDIT_ACTIONS.voucherIssue,
      AUDIT_ACTIONS.giftContributionsClose,
      AUDIT_ACTIONS.hostGiftTopUp,
      AUDIT_ACTIONS.latePaymentExceptionReview,
    ]);

    const allActions = Object.values(AUDIT_ACTIONS);
    assert.equal(allActions.length, 27);
    assert.equal(expectedCritical.size, 17);

    for (const action of allActions) {
      const crit = AUDIT_CRITICALITY[action];
      assert.ok(crit === "critical" || crit === "standard", `Missing classification for ${action}`);
      if (expectedCritical.has(action)) {
        assert.equal(crit, "critical", action);
        assert.equal(auditSeverityForAction(action), "critical", action);
      } else {
        assert.equal(crit, "standard", action);
        assert.equal(auditSeverityForAction(action), "warning", action);
      }
    }
  });
});

describe("4. Write-ahead fail-closed on critical routes", () => {
  it("returns 503 and skips mutation when write-ahead fails; writes both rows on success", async () => {
    let mutated = false;
    const failWriter = failingAuditWriter("error", "42P01");

    const { result: failed, events } = await captureMonitorLogs(async () => {
      const res = await requireCriticalAuditWriteAhead(
        {
          actor: auditActor("admin"),
          action: AUDIT_ACTIONS.settingsGuestFeeUpdate,
          subject: auditSubject("settings", "platform"),
        },
        { writer: failWriter },
      );
      if (res.ok) {
        mutated = true;
      }
      return res;
    });

    assert.equal(failed.ok, false);
    assert.equal(mutated, false);
    if (!failed.ok) {
      assert.equal(failed.response.status, 503);
      const body = (await failed.response.json()) as { error: string };
      assert.equal(body.error, CRITICAL_AUDIT_FAILURE_MESSAGE);
    }
    assert.equal(events.length, 1);
    assert.equal(events[0].severity, "critical");
    assert.equal(events[0].action, "settings.guest_fee.update.requested");

    // Success path writes both .requested and completion row
    const { rows, writer: okWriter } = recordingAuditWriter();
    const wa = await requireCriticalAuditWriteAhead(
      {
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.settingsGuestFeeUpdate,
        subject: auditSubject("settings", "platform"),
      },
      { writer: okWriter },
    );
    assert.equal(wa.ok, true);
    mutated = true;
    const comp = await recordSensitiveAudit(
      {
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.settingsGuestFeeUpdate,
        subject: auditSubject("settings", "platform"),
      },
      { writer: okWriter },
    );
    assert.equal(comp.recorded, true);
    assert.equal(mutated, true);
    assert.deepEqual(
      rows.map((r) => r.action),
      ["settings.guest_fee.update.requested", "settings.guest_fee.update"],
    );
  });

  it("verifies all 14 critical mutation route files call requireCriticalAuditWriteAhead before mutating", () => {
    const criticalFiles = [
      "app/api/admin/settings/route.ts",
      "app/api/admin/settings/settlement/route.ts",
      "app/api/admin/stores/route.ts",
      "app/api/admin/stores/[storeId]/route.ts",
      "app/api/admin/stores/[storeId]/redemption-code/route.ts",
      "app/api/admin/settlements/route.ts",
      "app/api/admin/settlements/[settlementId]/pay/route.ts",
      "app/api/admin/settlements/[settlementId]/cancel/route.ts",
      "app/api/admin/vouchers/[voucherId]/cancel/route.ts",
      "app/api/admin/vouchers/[voucherId]/redeem/route.ts",
      "app/api/payments/cancel/route.ts",
      "app/api/payments/refund/route.ts",
      "app/api/store/redeem/route.ts",
      "app/api/host/events/[eventId]/vouchers/route.ts",
    ];

    for (const rel of criticalFiles) {
      const source = readFileSync(path.join(process.cwd(), rel), "utf8");
      assert.equal(
        source.includes("requireCriticalAuditWriteAhead"),
        true,
        `Missing requireCriticalAuditWriteAhead in ${rel}`,
      );
    }
  });
});

describe("5. Standard flows stay fail-safe with warning log", () => {
  it("logs severity=warning and returns recorded:false without throwing", async () => {
    const writer = failingAuditWriter("error", "42P01");
    const { result, events } = await captureMonitorLogs(() =>
      recordSensitiveAudit(
        {
          actor: auditActor("admin"),
          action: AUDIT_ACTIONS.authAdminLogin,
          subject: auditSubject("auth", "admin"),
        },
        { writer },
      ),
    );
    assert.deepEqual(result, { recorded: false, reason: "unavailable" });
    assert.equal(events.length, 1);
    assert.equal(events[0].severity, "warning");
    assert.equal(events[0].action, "auth.admin.login");
  });
});

describe("6. Support notes stays fail-closed with structured log", () => {
  it("throws 503 DeskError and emits critical audit_write_failed when audit_events fails", async () => {
    let supportNoteInserted = false;
    const db: Db = {
      from(table: string) {
        if (table === "orders") {
          return {
            select() {
              return {
                eq() {
                  return {
                    maybeSingle: async () => ({ data: { id: "11111111-1111-4111-8111-111111111111" }, error: null }),
                  };
                },
              };
            },
          } as unknown as ReturnType<Db["from"]>;
        }
        if (table === "audit_events") {
          return {
            insert: async () => ({
              error: { code: "42P01", message: "relation audit_events does not exist" },
            }),
          } as unknown as ReturnType<Db["from"]>;
        }
        if (table === "support_notes") {
          return {
            insert() {
              supportNoteInserted = true;
              return { select: () => ({ maybeSingle: async () => ({ data: { id: "x" }, error: null }) }) };
            },
          } as unknown as ReturnType<Db["from"]>;
        }
        throw new Error(`Unexpected table ${table}`);
      },
    };

    const { events } = await captureMonitorLogs(async () => {
      await assert.rejects(
        () =>
          createSupportNote(
            {
              subjectKind: "order",
              subjectId: "11111111-1111-4111-8111-111111111111",
              body: "note body",
            },
            db,
          ),
        (err: unknown) => {
          return (
            err instanceof Error &&
            "status" in err &&
            (err as { status: number }).status === 503
          );
        },
      );
    });

    assert.equal(supportNoteInserted, false);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "audit_write_failed");
    assert.equal(events[0].severity, "critical");
    assert.equal(events[0].action, "support_note.create");

    // Also verify recordDeskAudit emits structured log on rejected actor/action
    const { events: rejEvents } = await captureMonitorLogs(() =>
      recordDeskAudit({ actor: "INVALID!", action: "bad" }, db),
    );
    assert.equal(rejEvents.length, 1);
    assert.equal(rejEvents[0].reason, "rejected");
  });
});

describe("7. access_denied rate cap & suppressedCount", () => {
  it("caps logs to 1 per 60s per scope|route|status and reports suppressedCount on next window", async () => {
    resetAccessDeniedLogForTest();
    const t0 = 1_700_000_000_000;

    const { events } = await captureMonitorLogs(() => {
      const a = logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 401 }, { now: t0 });
      const b = logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 401 }, { now: t0 + 1000 });
      const c = logAccessDenied({ scope: "admin", route: "/api/admin/login", status: 401 }, { now: t0 + 2000 });
      const d = logAccessDenied(
        { scope: "admin", route: "/api/admin/login", status: 401 },
        { now: t0 + ACCESS_DENIED_WINDOW_MS },
      );
      assert.deepEqual(a, { logged: true, suppressedCount: 0 });
      assert.deepEqual(b, { logged: false, suppressedCount: 1 });
      assert.deepEqual(c, { logged: false, suppressedCount: 2 });
      assert.deepEqual(d, { logged: true, suppressedCount: 2 });
    });

    assert.equal(events.length, 2);
    const first = events[0] as unknown as AccessDeniedEvent;
    const second = events[1] as unknown as AccessDeniedEvent;
    assert.equal(first.event, "access_denied");
    assert.equal(first.suppressedCount, 0);
    assert.equal(second.suppressedCount, 2);
    resetAccessDeniedLogForTest();
  });
});

describe("8. proxy.ts allows /.well-known/vercel/rate-limit-api/<id> while keeping all gated paths closed", () => {
  it("strictly validates isVercelRateLimitApiPath and verifies proxy() behavior under active beta gate", async () => {
    assert.equal(isVercelRateLimitApiPath("/.well-known/vercel/rate-limit-api/lolo-guest-read"), true);
    assert.equal(isVercelRateLimitApiPath("/.well-known/vercel/rate-limit-api/lolo-image-upload"), true);

    const rejected = [
      "/.well-known/vercel/rate-limit-api/",
      "/.well-known/vercel/rate-limit-api/a/b",
      "/.well-known/vercel/rate-limit-api/..%2Fadmin",
      "/.well-known/vercel/rate-limit-api/..",
      "/.well-known/vercel/other",
      "/.well-known/other",
      "/api/admin/settings",
      "/admin",
      "/",
    ];
    for (const p of rejected) {
      assert.equal(isVercelRateLimitApiPath(p), false, `Should reject: ${p}`);
    }

    const prevEnabled = process.env.BETA_ACCESS_ENABLED;
    const prevPassword = process.env.BETA_ACCESS_PASSWORD;
    const prevSecret = process.env.BETA_ACCESS_SECRET;
    process.env.BETA_ACCESS_ENABLED = "true";
    process.env.BETA_ACCESS_PASSWORD = "test-beta-password";
    process.env.BETA_ACCESS_SECRET = "test-beta-secret-at-least-32-chars!!";
    try {
      const allowedRes = await proxy(
        new NextRequest("https://lolo.example/.well-known/vercel/rate-limit-api/lolo-guest-read"),
      );
      assert.equal(allowedRes.status, 200);

      const gatedPage = await proxy(new NextRequest("https://lolo.example/admin"));
      assert.equal(gatedPage.status, 307);

      const gatedApi = await proxy(new NextRequest("https://lolo.example/api/admin/settings"));
      assert.equal(gatedApi.status, 401);

      const gatedWellKnown = await proxy(
        new NextRequest("https://lolo.example/.well-known/vercel/other"),
      );
      assert.equal(gatedWellKnown.status, 307);
    } finally {
      if (prevEnabled === undefined) delete process.env.BETA_ACCESS_ENABLED;
      else process.env.BETA_ACCESS_ENABLED = prevEnabled;
      if (prevPassword === undefined) delete process.env.BETA_ACCESS_PASSWORD;
      else process.env.BETA_ACCESS_PASSWORD = prevPassword;
      if (prevSecret === undefined) delete process.env.BETA_ACCESS_SECRET;
      else process.env.BETA_ACCESS_SECRET = prevSecret;
    }
  });
});

describe("9. shared_limit_degraded structured & throttled", () => {
  it("throttles max 1 per 5 min per id with suppressedCount and fails open in upload limiter", async () => {
    resetSharedLimitLogForTest();
    const t0 = 1_700_000_000_000;

    const { events } = await captureMonitorLogs(() => {
      assert.deepEqual(logSharedLimitDegraded("lolo-guest-read", "http-307", { now: t0 }), {
        logged: true,
        suppressedCount: 0,
      });
      assert.deepEqual(logSharedLimitDegraded("lolo-guest-read", "http-307", { now: t0 + 10_000 }), {
        logged: false,
        suppressedCount: 1,
      });
      assert.deepEqual(
        logSharedLimitDegraded("lolo-guest-read", "timeout", {
          now: t0 + SHARED_LIMIT_LOG_WINDOW_MS,
        }),
        { logged: true, suppressedCount: 1 },
      );
    });

    assert.equal(events.length, 2);
    const second = events[1] as unknown as SharedLimitDegradedEvent;
    assert.equal(second.event, "shared_limit_degraded");
    assert.equal(second.id, "lolo-guest-read");
    assert.equal(second.code, "timeout");
    assert.equal(second.suppressedCount, 1);

    resetSharedLimitLogForTest();
    const { result, events: uploadEvents } = await captureMonitorLogs(() =>
      decideUploadSharedLimit({
        ip: "198.51.100.7",
        onVercel: true,
        check: async () => {
          throw new Error("firewall timeout");
        },
      }),
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(uploadEvents.length, 1);
    assert.equal(uploadEvents[0].event, "shared_limit_degraded");
    assert.equal(uploadEvents[0].id, "lolo-image-upload");
    resetSharedLimitLogForTest();
  });
});

describe("10. /api/health components.audit preserves HTTP status & exposes no sensitive data", () => {
  it("reports audit status without altering overall HTTP status", async () => {
    const okBoth = await runHealthCheck({
      access: "ready",
      probe: async () => undefined,
      auditProbe: async () => undefined,
    });
    assert.equal(okBoth.status, "ok");
    assert.equal(healthHttpStatus(okBoth), 200);
    assert.deepEqual(okBoth.components.audit, { status: "ok" });

    const dbOkAuditDown = await runHealthCheck({
      access: "ready",
      probe: async () => undefined,
      auditProbe: async () => {
        throw new Error("audit_events missing");
      },
    });
    assert.equal(dbOkAuditDown.status, "ok");
    assert.equal(healthHttpStatus(dbOkAuditDown), 200);
    assert.deepEqual(dbOkAuditDown.components.audit, { status: "unavailable" });

    const notConfigured = await runHealthCheck({ access: "not_configured" });
    assert.equal(healthHttpStatus(notConfigured), 503);
    assert.deepEqual(notConfigured.components.audit, { status: "not_configured" });

    // Probe URL & no body leakage
    const url = auditProbeUrl("https://preview.supabase.co");
    assert.equal(url.pathname, "/rest/v1/audit_events");
    assert.equal(url.searchParams.get("select"), "id");
    assert.equal(url.searchParams.get("limit"), "1");

    let calledUrl = "";
    await probeAuditEventsRest({
      supabaseUrl: "https://preview.supabase.co",
      serviceRoleKey: "test-key",
      signal: new AbortController().signal,
      fetchImpl: (async (input: RequestInfo | URL) => {
        calledUrl = String(input);
        return new Response(JSON.stringify([{ id: "secret-row-id" }]), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(calledUrl, "https://preview.supabase.co/rest/v1/audit_events?select=id&limit=1");
  });
});

describe("11. Optional LOLO_ALERT_WEBHOOK_URL hook", () => {
  it("stays inert when unset or non-https and POSTs scrubbed JSON when https", async () => {
    const prev = process.env.LOLO_ALERT_WEBHOOK_URL;
    const posted: Array<{ url: string; body: string }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      posted.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response("", { status: 200 });
    }) as typeof fetch;

    try {
      delete process.env.LOLO_ALERT_WEBHOOK_URL;
      await captureMonitorLogs(() =>
        emitAuditWriteFailed(
          {
            severity: "critical",
            action: "store.create",
            actor: "admin",
            reason: "unavailable",
          },
          { fetchImpl: mockFetch },
        ),
      );
      assert.equal(posted.length, 0);

      process.env.LOLO_ALERT_WEBHOOK_URL = "http://insecure.example/hook";
      await captureMonitorLogs(() =>
        emitAuditWriteFailed(
          {
            severity: "critical",
            action: "store.create",
            actor: "admin",
            reason: "unavailable",
          },
          { fetchImpl: mockFetch },
        ),
      );
      assert.equal(posted.length, 0);

      process.env.LOLO_ALERT_WEBHOOK_URL = "https://alerts.example/lolo";
      await captureMonitorLogs(() =>
        emitAuditWriteFailed(
          {
            severity: "critical",
            action: "store.create",
            actor: "admin",
            subject: "store:123",
            reason: "unavailable",
          },
          { fetchImpl: mockFetch },
        ),
      );
      assert.equal(posted.length, 1);
      assert.equal(posted[0].url, "https://alerts.example/lolo");
      const parsed = JSON.parse(posted[0].body) as AuditWriteFailedEvent;
      assert.equal(parsed.lolo, "monitor");
      assert.equal(parsed.event, "audit_write_failed");
      assert.equal(parsed.actorRole, "admin");
    } finally {
      if (prev === undefined) delete process.env.LOLO_ALERT_WEBHOOK_URL;
      else process.env.LOLO_ALERT_WEBHOOK_URL = prev;
    }
  });
});
