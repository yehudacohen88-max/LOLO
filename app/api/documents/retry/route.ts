import { handleDocumentRetry } from "@/lib/invoices/route-handlers";

export const dynamic = "force-dynamic";

export function POST(request: Request) {
  return handleDocumentRetry(request);
}
