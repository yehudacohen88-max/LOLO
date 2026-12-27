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
import {
  isUuid,
  parseOptionalAmount,
  parseOptionalReference,
} from "@/lib/vouchers/input";
import { VoucherActionError } from "@/lib/vouchers/messages";
import { getAdminVoucherDetail, redeemVoucher } from "@/lib/vouchers/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ voucherId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/vouchers/[voucherId]/redeem",
      status: 401,
    });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const { voucherId } = await context.params;
  if (!isUuid(voucherId)) {
    return NextResponse.json({ error: "השובר לא נמצא." }, { status: 404 });
  }

  try {
    const body = (await request.json()) as { amount?: unknown; reference?: unknown };
    const amount = parseOptionalAmount(body.amount);
    const reference = parseOptionalReference(body.reference);
    const voucher = await getAdminVoucherDetail(voucherId, "");
    if (!voucher) {
      throw new VoucherActionError("השובר לא נמצא.", 404);
    }

    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.voucherRedeem,
      subject: auditSubject("voucher", voucherId),
      metadata: {
        voucherId,
        storeId: voucher.storeId,
        channel: "admin",
        amount,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }

    const result = await redeemVoucher({
      storeId: voucher.storeId,
      channel: "admin",
      redeemedBy: "admin",
      amount,
      reference,
      voucherId,
    });
    await recordSensitiveAudit({
      actor: auditActor("admin"),
      action: AUDIT_ACTIONS.voucherRedeem,
      subject: auditSubject("voucher", result.voucherId),
      metadata: {
        voucherId: result.voucherId,
        redemptionId: result.redemptionId,
        storeId: voucher.storeId,
        channel: "admin",
        amount: result.amount,
        remainingAmount: result.remainingAmount,
        status: result.status,
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    return jsonFromError(error, "המימוש נכשל.");
  }
}
