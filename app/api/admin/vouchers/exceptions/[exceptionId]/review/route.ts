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
import { reviewLatePaymentException } from "@/lib/vouchers/late-payment-exceptions";
import { isLatePaymentReviewAction } from "@/lib/vouchers/single-voucher-rules";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ exceptionId: string }>;
};

export async function POST(request: Request, context: RouteContext) {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/vouchers/exceptions/[exceptionId]/review",
      status: 401,
    });
    return NextResponse.json({ error: "נדרשת כניסת מנהל." }, { status: 401 });
  }

  const { exceptionId } = await context.params;
  const body = (await request.json().catch(() => ({}))) as {
    action?: unknown;
    reviewNote?: unknown;
    executeLiveRefund?: unknown;
  };

  if (!isLatePaymentReviewAction(body.action)) {
    return NextResponse.json(
      { error: "פעולת הבדיקה אינה תקינה.", code: "INVALID_ACTION" },
      { status: 400 },
    );
  }

  const reviewNote = typeof body.reviewNote === "string" ? body.reviewNote : "";
  const executeLiveRefund = body.executeLiveRefund === true;

  const writeAhead = await requireCriticalAuditWriteAhead({
    actor: auditActor("admin"),
    action: AUDIT_ACTIONS.latePaymentExceptionReview,
    subject: auditSubject("late-payment-exception", exceptionId),
    metadata: {
      exceptionId,
      action: body.action,
      executeLiveRefund,
    },
  });
  if (!writeAhead.ok) {
    return writeAhead.response;
  }

  const result = await reviewLatePaymentException({
    id: exceptionId,
    action: body.action,
    reviewNote,
    reviewedBy: auditActor("admin"),
    executeLiveRefund,
  });

  if (!result.ok) {
    return NextResponse.json(
      { error: result.error, code: result.code },
      { status: result.status },
    );
  }

  await recordSensitiveAudit({
    actor: auditActor("admin"),
    action: AUDIT_ACTIONS.latePaymentExceptionReview,
    subject: auditSubject("late-payment-exception", exceptionId),
    metadata: {
      exceptionId,
      status: result.item.status,
      orderId: result.item.order_id,
      voucherId: result.item.voucher_id,
    },
  });

  return NextResponse.json({ ok: true, exception: result.item });
}
