import { handleDocumentsList } from "@/lib/invoices/route-handlers";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleDocumentsList(request);
}
