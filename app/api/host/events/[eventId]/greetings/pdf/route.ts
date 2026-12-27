import { NextResponse } from "next/server";
import {
  GreetingCardError,
  authorizeHostForGreetings,
  loadHostGreetingCardData,
  type GreetingCardData,
  type HostGreetingAuthDeps,
} from "@/lib/greetings/card";
import { buildGreetingCardPdf, greetingPdfFilename } from "@/lib/greetings/pdf";
import { logAccessDenied } from "@/lib/monitoring/access-log";
import { caughtErrorBody } from "@/lib/security/required-secret";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const ROUTE_LABEL = "/api/host/events/[eventId]/greetings/pdf";

type RouteContext = {
  params: Promise<{ eventId: string }>;
};

export type HostGreetingsPdfDeps = HostGreetingAuthDeps & {
  loadData?: (
    eventId: string,
    options?: { giftId?: string | null },
  ) => Promise<GreetingCardData | null>;
  renderPdf?: (data: GreetingCardData) => Promise<Uint8Array>;
};

export async function handleHostGreetingsPdf(
  request: Request,
  eventId: string,
  deps?: HostGreetingsPdfDeps,
): Promise<NextResponse> {
  try {
    const auth = await authorizeHostForGreetings(eventId, deps);
    if (!auth.ok) {
      logAccessDenied({
        scope: "host",
        route: ROUTE_LABEL,
        status: auth.status,
      });
      return NextResponse.json(
        { error: auth.status === 403 ? "אין הרשאה לאירוע זה." : "אין הרשאה." },
        { status: auth.status },
      );
    }

    const url = new URL(request.url);
    const giftId = url.searchParams.get("giftId")?.trim() || null;

    const loadData = deps?.loadData ?? loadHostGreetingCardData;
    const data = await loadData(eventId, { giftId });
    if (!data) {
      return NextResponse.json({ error: "האירוע לא נמצא." }, { status: 404 });
    }

    const renderPdf = deps?.renderPdf ?? buildGreetingCardPdf;
    const pdfBytes = await renderPdf(data);
    const filename = greetingPdfFilename(data);

    return new NextResponse(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof GreetingCardError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status },
      );
    }
    const body = caughtErrorBody(error, "יצירת קובץ ה-PDF נכשלה.");
    return NextResponse.json({ error: body.error }, { status: body.status });
  }
}

export async function GET(request: Request, context: RouteContext) {
  const { eventId } = await context.params;
  return handleHostGreetingsPdf(request, eventId);
}
