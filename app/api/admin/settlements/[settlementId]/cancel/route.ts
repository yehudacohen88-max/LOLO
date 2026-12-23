import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import { requireCriticalAuditWriteAhead } from "@/lib/audit/critical";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import { jsonFromSettlementError, settlementPilotUnavailable } from "@/lib/settlements/http";
import { cancelSettlement } from "@/lib/settlements/repository";
import { isUuid } from "@/lib/vouchers/input";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ settlementId: string }>;
};

export async function POST(_request: Request, context: RouteContext) {
  const closed = settlementPilotUnavailable();
  if (closed) {
    return closed;
  }

  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/settlements/[settlementId]/cancel",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const { settlementId } = await context.params;
  if (!isUuid(settlementId)) {
    return NextResponse.json({ error: "ההתחשבנות לא נמצאה." }, { status: 404 });
  }

  try {
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementCancel,
      subject: auditSubject("settlement", settlementId),
      metadata: { settlementId },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const result = await cancelSettlement(settlementId);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementCancel,
      subject: auditSubject("settlement", settlementId),
      metadata: {
        settlementId,
        status: result.status,
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    return jsonFromSettlementError(error, "ביטול ההתחשבנות נכשל.");
  }
}
