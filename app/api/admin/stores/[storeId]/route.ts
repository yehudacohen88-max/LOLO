import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import { parseActiveFlag, parseAdminStoreInput } from "@/lib/admin/store-input";
import { setAdminStoreActive, updateAdminStore } from "@/lib/admin/stores";
import { requireCriticalAuditWriteAhead } from "@/lib/audit/critical";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { logAccessDenied } from "@/lib/monitoring/access-log";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ storeId: string }>;
};

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export async function PATCH(request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({ scope: "admin", route: "/api/admin/stores/[storeId]", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const { storeId } = await context.params;
  if (!isUuid(storeId)) {
    return NextResponse.json({ error: "בית העסק לא נמצא." }, { status: 404 });
  }

  try {
    const body = (await request.json()) as Record<string, unknown>;
    const keys = Object.keys(body);
    if (keys.length === 1 && keys[0] === "active") {
      const active = parseActiveFlag(body);
      const writeAhead = await requireCriticalAuditWriteAhead({
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.storeActiveToggle,
        subject: auditSubject("store", storeId),
        metadata: {
          storeId,
          active,
        },
      });
      if (!writeAhead.ok) {
        return writeAhead.response;
      }

      await setAdminStoreActive(storeId, active);
      await recordSensitiveAudit({
        actor: auditActor("admin"),
        action: AUDIT_ACTIONS.storeActiveToggle,
        subject: auditSubject("store", storeId),
        metadata: {
          storeId,
          active,
        },
      });
      return NextResponse.json({ ok: true });
    }

    const parsed = parseAdminStoreInput(body);
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeUpdate,
      subject: auditSubject("store", storeId),
      metadata: {
        storeId,
        active: parsed.active,
        commissionPercent: parsed.commissionPercent,
        paymentTermsDays: parsed.paymentTermsDays,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const store = await updateAdminStore(storeId, parsed);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.storeUpdate,
      subject: auditSubject("store", store.id),
      metadata: {
        storeId: store.id,
        active: store.active,
        commissionPercent: store.commissionPercent,
        paymentTermsDays: store.paymentTermsDays,
      },
    });
    return NextResponse.json({ id: store.id });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "עדכון בית העסק נכשל.";
    const status = message === "בית העסק לא נמצא." ? 404 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
