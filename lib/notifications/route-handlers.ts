import { NextResponse } from "next/server";
import { getAdminSession } from "@/lib/admin/session";
import { isUuid, jsonAdminError, parseListLimit } from "./http";
import { listNotificationMessages, SupabaseNotificationStore } from "./repository";
import {
  NotificationRetryError,
  retryNotificationMessage,
  type NotificationRetryDeps,
} from "./retry";
import {
  NOTIFICATION_STATUSES,
  type NotificationMessage,
  type NotificationStatus,
} from "./types";

function parseStatus(raw: string | null): NotificationStatus | undefined {
  if (!raw) {
    return undefined;
  }
  return NOTIFICATION_STATUSES.find((status) => status === raw);
}

export async function handleNotificationsList(
  request: Request,
  deps?: {
    listMessages?: (query: {
      limit: number;
      orderId?: string;
      status?: NotificationStatus;
    }) => Promise<NotificationMessage[]>;
  },
) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const url = new URL(request.url);
  const statusRaw = url.searchParams.get("status");
  const status = parseStatus(statusRaw);
  if (statusRaw && !status) {
    return NextResponse.json({ error: "סטטוס לא מוכר." }, { status: 400 });
  }

  const orderId = url.searchParams.get("orderId")?.trim() ?? "";
  if (orderId && !isUuid(orderId)) {
    return NextResponse.json({ error: "מזהה הזמנה אינו תקין." }, { status: 400 });
  }

  try {
    const listFn = deps?.listMessages ?? listNotificationMessages;
    const messages = await listFn({
      limit: parseListLimit(url.searchParams.get("limit")),
      orderId: orderId || undefined,
      status,
    });
    return NextResponse.json({ messages });
  } catch (error) {
    return jsonAdminError(error, "טעינת יומן ההודעות נכשלה.");
  }
}

export async function handleNotificationRetry(
  notificationId: string,
  deps?: NotificationRetryDeps,
) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "אין הרשאה." }, { status: 401 });
  }

  const id = notificationId.trim();
  if (!isUuid(id)) {
    return NextResponse.json({ error: "מזהה הודעה אינו תקין." }, { status: 400 });
  }

  try {
    const resolved: NotificationRetryDeps = deps ?? {
      store: new SupabaseNotificationStore(),
    };
    const result = await retryNotificationMessage(id, resolved);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof NotificationRetryError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    return jsonAdminError(error, "ניסיון השליחה החוזר נכשל.");
  }
}
