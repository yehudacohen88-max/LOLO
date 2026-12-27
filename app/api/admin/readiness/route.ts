import { NextResponse } from "next/server";
import { forbidden, requireAdmin } from "@/lib/desk/http";
import { loadCommercialReadiness } from "@/lib/readiness/load";

export const dynamic = "force-dynamic";

const ROUTE = "/api/admin/readiness";
const NO_STORE = { "Cache-Control": "no-store" };

export async function handleAdminReadiness(
  load: typeof loadCommercialReadiness = loadCommercialReadiness,
) {
  if (!(await requireAdmin())) {
    const response = forbidden(ROUTE);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  try {
    const readiness = await load();
    return NextResponse.json(readiness, { status: 200, headers: NO_STORE });
  } catch {
    return NextResponse.json(
      { error: "טעינת המוכנות המסחרית נכשלה." },
      { status: 503, headers: NO_STORE },
    );
  }
}

export function GET() {
  return handleAdminReadiness();
}
