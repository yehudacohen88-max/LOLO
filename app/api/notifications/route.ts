import { handleNotificationsList } from "@/lib/notifications/route-handlers";

export const dynamic = "force-dynamic";

export function GET(request: Request) {
  return handleNotificationsList(request);
}
