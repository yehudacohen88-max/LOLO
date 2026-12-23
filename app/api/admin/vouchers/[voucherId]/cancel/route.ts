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
import { jsonFromError } from "@/lib/vouchers/http";
import { isUuid } from "@/lib/vouchers/input";
import { cancelVoucher } from "@/lib/vouchers/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ voucherId: string }>;
};

export async function POST(_request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/vouchers/[voucherId]/cancel",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const { voucherId } = await context.params;
  if (!isUuid(voucherId)) {
    return NextResponse.json({ error: "השובר לא נמצא." }, { status: 404 });
  }

  try {
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.voucherCancel,
      subject: auditSubject("voucher", voucherId),
      metadata: { voucherId },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    await cancelVoucher(voucherId);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.voucherCancel,
      subject: auditSubject("voucher", voucherId),
      metadata: {
        voucherId,
      },
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    return jsonFromError(error, "ביטול השובר נכשל.");
  }
}
