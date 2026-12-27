import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { requireCriticalAuditWriteAhead } from "@/lib/audit/critical";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import {
  AUDIT_ACTIONS,
  auditActor,
  auditSubject,
  recordSensitiveAudit,
} from "@/lib/audit/sensitive";
import { readStoredSessionVersion } from "@/lib/host/access-version";
import {
  HOST_SESSION_COOKIE,
  readHostSessionToken,
} from "@/lib/host/session";
import { hostSessionVersionMatches } from "@/lib/host/session-version";
import { jsonFromError } from "@/lib/vouchers/http";
import { parseIssueVoucherInput } from "@/lib/vouchers/input";
import { voucherErrorMessage, VoucherActionError } from "@/lib/vouchers/messages";
import {
  confirmedTermsDiffer,
  issueGiftVoucher,
  listEventVoucherBalances,
  resolveIssueStore,
} from "@/lib/vouchers/repository";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ eventId: string }>;
};

export async function GET(_request: Request, context: RouteContext) {
  const { eventId } = await context.params;
  const jar = await cookies();
  const session = readHostSessionToken(jar.get(HOST_SESSION_COOKIE)?.value);
  if (!session || session.eventId !== eventId) {
    logAccessDenied({ scope: "host", route: "/api/host/events/[eventId]/vouchers", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const stored = await readStoredSessionVersion(eventId);
    if (!hostSessionVersionMatches(session, stored)) {
      logAccessDenied({ scope: "host", route: "/api/host/events/[eventId]/vouchers", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
    }
    const vouchers = await listEventVoucherBalances(eventId);
    return NextResponse.json({ vouchers });
  } catch (error) {
    return jsonFromError(error, "לא ניתן לטעון את יתרות השוברים.");
  }
}

export async function POST(request: Request, context: RouteContext) {
  const { eventId } = await context.params;
  const jar = await cookies();
  const session = readHostSessionToken(jar.get(HOST_SESSION_COOKIE)?.value);
  if (!session || session.eventId !== eventId) {
    logAccessDenied({ scope: "host", route: "/api/host/events/[eventId]/vouchers", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  try {
    const stored = await readStoredSessionVersion(eventId);
    if (!hostSessionVersionMatches(session, stored)) {
      logAccessDenied({ scope: "host", route: "/api/host/events/[eventId]/vouchers", status: 401 });
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
    }
    const input = parseIssueVoucherInput(await request.json());
    const store = await resolveIssueStore(eventId, input.giftId, input.storeId);
    if (confirmedTermsDiffer(input, store.terms)) {
      throw new VoucherActionError(voucherErrorMessage("voucher_terms_changed"), 409);
    }
    const writeAhead = await requireCriticalAuditWriteAhead({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.voucherIssue,
      subject: auditSubject("event", eventId),
      metadata: {
        eventId,
        giftId: input.giftId,
        storeId: store.id,
      },
    });
    if (!writeAhead.ok) {
      return writeAhead.response;
    }
    const issued = await issueGiftVoucher({
      eventId,
      giftId: input.giftId,
      storeId: store.id,
      expectedAmount: input.expectedAmount,
      idempotencyKey: input.idempotencyKey,
      terms: store.terms,
    });
    await recordSensitiveAudit({
      actor: auditActor("host", eventId),
      action: AUDIT_ACTIONS.voucherIssue,
      subject: auditSubject("voucher", issued.id),
      metadata: {
        voucherId: issued.id,
        eventId,
        giftId: input.giftId,
        storeId: store.id,
        amount: issued.amount,
        idempotent: issued.idempotent,
      },
    });
    return NextResponse.json(issued);
  } catch (error) {
    return jsonFromError(error, "הנפקת השובר נכשלה.");
  }
}
