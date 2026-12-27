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
import { hostTopUpGift } from "@/lib/vouchers/host-top-up";
import { jsonFromError } from "@/lib/vouchers/http";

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
      route: "/api/host/events/[eventId]/gifts/[giftId]/top-up",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const stored = await readStoredSessionVersion(eventId);
    if (!hostSessionVersionMatches(session, stored)) {
      logAccessDenied({
        scope: "host",
        route: "/api/host/events/[eventId]/gifts/[giftId]/top-up",
        status: 401,
      });
      return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      amount?: number;
      idempotencyKey?: string;
    };

    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.hostGiftTopUp,
      subject: auditSubject("gift", giftId),
      metadata: {
        eventId,
        giftId,
        amount: Number(body.amount) || 0,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const result = await hostTopUpGift({
      eventId,
      giftId,
      amount: Number(body.amount),
      idempotencyKey: typeof body.idempotencyKey === "string" ? body.idempotencyKey : undefined,
    });

    await recordSensitiveAudit({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.hostGiftTopUp,
      subject: auditSubject("order", result.orderId),
      metadata: {
        eventId,
        giftId,
        orderId: result.orderId,
        amount: result.amount,
        simulated: result.simulated,
      },
    });

    return NextResponse.json({ ok: true, ...result }, { status: 201 });
  } catch (error) {
    return jsonFromError(error, "השלמת ההפרש נכשלה.");
  }
}
