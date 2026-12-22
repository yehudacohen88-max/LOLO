import { handleNotificationRetry } from "@/lib/notifications/route-handlers";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ notificationId: string }>;
};

export async function POST(_request: Request, context: RouteContext) {
  const { notificationId } = await context.params;
  return handleNotificationRetry(notificationId);
}
