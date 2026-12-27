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
import { parseSettlementPolicyInput } from "@/lib/settlements/policy-input";
import { jsonFromSettlementError, settlementPilotUnavailable } from "@/lib/settlements/http";
import { readSettlementPolicy, saveSettlementPolicy } from "@/lib/settlements/reports";

export const dynamic = "force-dynamic";

function payload(policy: Awaited<ReturnType<typeof readSettlementPolicy>>) {
  return {
    defaultCommissionPercent: policy.fallbackCommissionPercent,
    defaultPaymentTermsDays: policy.fallbackPaymentTermsDays,
    moneyRounding: policy.rounding,
  };
}

export async function GET() {
  const closed = settlementPilotUnavailable();
  if (closed) {
    return closed;
  }

  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({ scope: "admin", route: "/api/admin/settings/settlement", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    return NextResponse.json(payload(await readSettlementPolicy()));
  } catch (error) {
    return jsonFromSettlementError(error, "טעינת הגדרות ההתחשבנות נכשלה.");
  }
}

export async function PUT(request: Request) {
  const closed = settlementPilotUnavailable();
  if (closed) {
    return closed;
  }

  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({ scope: "admin", route: "/api/admin/settings/settlement", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const policy = parseSettlementPolicyInput(await request.json());
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settingsSettlementUpdate,
      subject: auditSubject("settings", "settlement"),
      metadata: payload(policy),
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    await saveSettlementPolicy(policy);
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.settingsSettlementUpdate,
      subject: auditSubject("settings", "settlement"),
      metadata: payload(policy),
    });
    return NextResponse.json(payload(policy));
  } catch (error) {
    return jsonFromSettlementError(error, "שמירת הגדרות ההתחשבנות נכשלה.");
  }
}
