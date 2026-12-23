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
import { parsePaySettlementInput } from "@/lib/settlements/input";
import { markSettlementPaid } from "@/lib/settlements/repository";
import { isUuid } from "@/lib/vouchers/input";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ settlementId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const closed = settlementPilotUnavailable();
  if (closed) {
    return closed;
  }

  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/settlements/[settlementId]/pay",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const { settlementId } = await context.params;
  if (!isUuid(settlementId)) {
    return NextResponse.json({ error: "ההתחשבנות לא נמצאה." }, { status: 404 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const input = parsePaySettlementInput(body);
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementPay,
      subject: auditSubject("settlement", settlementId),
      metadata: {
        settlementId,
        method: input.method,
        hasReference: Boolean(input.reference),
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const result = await markSettlementPaid(settlementId, input.reference, input.method);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementPay,
      subject: auditSubject("settlement", settlementId),
      metadata: {
        settlementId,
        status: result.status,
        method: input.method,
        hasReference: Boolean(input.reference),
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    return jsonFromSettlementError(error, "סימון התשלום נכשל.");
  }
}
