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
import { isUuid } from "@/lib/vouchers/input";
import { jsonFromError } from "@/lib/vouchers/http";
import {
  getStoreAccessStatus,
  rotateStoreAccessCode,
} from "@/lib/vouchers/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ storeId: string }>;
};

export async function GET(_request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/stores/[storeId]/redemption-code",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }
  const { storeId } = await context.params;
  if (!isUuid(storeId)) {
    return NextResponse.json({ error: "בית העסק לא נמצא." }, { status: 404 });
  }

  try {
    return NextResponse.json(await getStoreAccessStatus(storeId));
  } catch (error) {
    return jsonFromError(error, "טעינת קוד הכניסה נכשלה.");
  }
}

export async function POST(_request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/stores/[storeId]/redemption-code",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }
  const { storeId } = await context.params;
  if (!isUuid(storeId)) {
    return NextResponse.json({ error: "בית העסק לא נמצא." }, { status: 404 });
  }

  try {
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeRedemptionCodeRotate,
      subject: auditSubject("store", storeId),
      metadata: { storeId },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const code = await rotateStoreAccessCode(storeId);
    const completion = await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeRedemptionCodeRotate,
      subject: auditSubject("store", storeId),
      metadata: {
        storeId,
      },
    });
    if (!completion.recorded) {
      return NextResponse.json({ code, auditCompletionRecorded: false });
    }
    return NextResponse.json({ code });
  } catch (error) {
    return jsonFromError(error, "יצירת קוד הכניסה נכשלה.");
  }
}
