import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { requireCriticalAuditWriteAhead } from "@/lib/audit/critical";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { readStoredSessionVersion } from "@/lib/host/access-version";
import { HOST_SESSION_COOKIE, readHostSessionToken } from "@/lib/host/session";
import { hostSessionVersionMatches } from "@/lib/host/session-version";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import { jsonFromError } from "@/lib/vouchers/http";
import {
  closeGiftContributions,
  scheduleGiftContributionsClose,
} from "@/lib/vouchers/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ eventId: string; giftId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const { eventId, giftId } = await context.params;
  const jar = await cookies();
  const session = readHostSessionToken(jar.get(HOST_SESSION_COOKIE)?.value);
  if (!session || session.eventId !== eventId) {
    logAccessDenied({
      scope: "host",
      route: "/api/host/events/[eventId]/gifts/[giftId]/close-contributions",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const stored = await readStoredSessionVersion(eventId);
    if (!hostSessionVersionMatches(session, stored)) {
      logAccessDenied({
        scope: "host",
        route: "/api/host/events/[eventId]/gifts/[giftId]/close-contributions",
        status: 401,
      });
      return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      closeAt?: string | null;
    };
    const isSchedule = Object.prototype.hasOwnProperty.call(body, "closeAt");

    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.giftContributionsClose,
      subject: auditSubject("gift", giftId),
      metadata: {
        eventId,
        giftId,
        mode: isSchedule ? "schedule" : "manual_now",
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    if (isSchedule) {
      const result = await scheduleGiftContributionsClose({
        eventId,
        giftId,
        closeAt: typeof body.closeAt === "string" ? body.closeAt : null,
      });

      await recordSensitiveAudit({
        actor: auditActor("host", eventId),
        action: AUDIT_ACTIONS.giftContributionsClose,
        subject: auditSubject("gift", giftId),
        metadata: {
          eventId,
          giftId,
          mode: "schedule",
          scheduled: Boolean(result.contributionsCloseAt),
          pendingOrderCount: result.pendingOrderCount,
        },
      });

      return NextResponse.json({ ok: true, ...result });
    }

    const result = await closeGiftContributions({
      eventId,
      giftId,
      closedBy: auditActor("host", eventId),
    });

    await recordSensitiveAudit({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.giftContributionsClose,
      subject: auditSubject("gift", giftId),
      metadata: {
        eventId,
        giftId,
        mode: "manual_now",
        alreadyClosed: result.alreadyClosed,
        pendingOrderCount: result.pendingOrderCount,
      },
    });

    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return jsonFromError(error, "עדכון סגירת ההשתתפויות נכשל.");
  }
}
