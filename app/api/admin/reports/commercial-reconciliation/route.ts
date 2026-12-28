import { NextResponse, type NextRequest } from "next/server";
import { forbidden, requireAdmin } from "@/lib/desk/http";
import { commercialReconciliationCsv } from "@/lib/reports/commercial-reconciliation";
import { loadCommercialReconciliationReport } from "@/lib/reports/commercial-reconciliation-load";

export const dynamic = "force-dynamic";

const ROUTE = "/api/admin/reports/commercial-reconciliation";
const NO_STORE = { "Cache-Control": "no-store" };

type Loader = typeof loadCommercialReconciliationReport;

/**
 * Read-only admin export: guest payments -> single voucher -> partial/full
 * redemptions -> commission and net store payout, with linked documents and
 * late-payment exceptions. ?format=csv (default) or ?format=json.
 */
export async function handleCommercialReconciliationExport(
  request: Request,
  load: Loader = loadCommercialReconciliationReport,
) {
  if (!(await requireAdmin())) {
    const response = forbidden(ROUTE);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }

  const format = (new URL(request.url).searchParams.get("format") ?? "csv").toLowerCase();
  if (format !== "csv" && format !== "json") {
    return NextResponse.json(
      { error: "פורמט לא נתמך. יש לבחור csv או json." },
      { status: 400, headers: NO_STORE },
    );
  }

  try {
    const { report, availability } = await load();
    if (format === "json") {
      return NextResponse.json({ ...report, availability }, { status: 200, headers: NO_STORE });
    }
    return new NextResponse(commercialReconciliationCsv(report), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="lolo-commercial-reconciliation.csv"',
        "Cache-Control": "no-store",
      },
    });
  } catch {
    // No row data, identifiers or secrets are logged.
    console.error("[LOLO] commercial reconciliation export failed");
    return NextResponse.json(
      { error: "הפקת דוח ההתאמה נכשלה." },
      { status: 503, headers: NO_STORE },
    );
  }
}

export function GET(request: NextRequest) {
  return handleCommercialReconciliationExport(request);
}
