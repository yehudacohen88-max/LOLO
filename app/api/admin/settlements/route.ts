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
import { parseCreateSettlementInput } from "@/lib/settlements/input";
import { createStoreSettlement } from "@/lib/settlements/repository";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const closed = settlementPilotUnavailable();
  if (closed) {
    return closed;
  }

  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({ scope: "admin", route: "/api/admin/settlements", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const input = parseCreateSettlementInput(await request.json());
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementCreate,
      subject: auditSubject("store", input.storeId),
      metadata: {
        storeId: input.storeId,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const result = await createStoreSettlement(input.storeId, input.idempotencyKey);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settlementCreate,
      subject: auditSubject("settlement", result.id),
      metadata: {
        settlementId: result.id,
        storeId: input.storeId,
        status: result.status,
        idempotent: result.idempotent,
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    return jsonFromSettlementError(error, "יצירת ההתחשבנות נכשלה.");
  }
}
