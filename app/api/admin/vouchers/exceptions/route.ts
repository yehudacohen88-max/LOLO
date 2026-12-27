import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import { listLatePaymentExceptions } from "@/lib/vouchers/late-payment-exceptions";

export const dynamic = "force-dynamic";

export async function GET() {
  const session = await getAdminSession();
  if (!session) {
    logAccessDenied({
      scope: "admin",
      route: "/api/admin/vouchers/exceptions",
      status: 401,
    });
    return NextResponse.json({ error: "נדרשת כניסת מנהל." }, { status: 401 });
  }

  try {
    const result = await listLatePaymentExceptions();
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "טעינת החריגים נכשלה." },
      { status: 500 },
    );
  }
}
