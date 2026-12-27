import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import { parseAdminStoreInput } from "@/lib/admin/store-input";
import { createAdminStore } from "@/lib/admin/stores";
import { requireCriticalAuditWriteAhead } from "@/lib/audit/critical";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { logAccessDenied } from "@/lib/monitoring/access-log";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({ scope: "admin", route: "/api/admin/stores", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const parsed = parseAdminStoreInput(await request.json());
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeCreate,
      subject: auditSubject("store", "new"),
      metadata: {
        active: parsed.active,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const store = await createAdminStore(parsed);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeCreate,
      subject: auditSubject("store", store.id),
      metadata: {
        storeId: store.id,
        active: store.active,
      },
    });
    return NextResponse.json({ id: store.id });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "שמירת בית העסק נכשלה.";
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
