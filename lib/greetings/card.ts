import "server-only";
import { cookies } from "next/headers";
import { readStoredSessionVersion } from "@/lib/host/access-version";
import { HOST_SESSION_COOKIE, readHostSessionToken } from "@/lib/host/session";
import {
  hostSessionVersionMatches,
  type StoredSessionVersion,
} from "@/lib/host/session-version";
import { getSupabaseServiceClient } from "@/lib/supabase/server";

export type GreetingGiftOption = {
  id: string;
  title: string;
  count: number;
};

export type GreetingCardEntry = {
  id: string;
  guestName: string;
  greetingText: string;
  giftIds: string[];
  giftTitles: string[];
  createdAt: string;
};

export type GreetingCardData = {
  eventId: string;
  eventTitle: string;
  eventType: string;
  eventDate: string;
  hostName: string;
  selectedGiftId: string | null;
  selectedGiftTitle: string | null;
  gifts: GreetingGiftOption[];
  totalPaidOrders: number;
  totalGreetings: number;
  entries: GreetingCardEntry[];
};

export class GreetingCardError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "GreetingCardError";
    this.status = status;
  }
}

export type RawGreetingEventRow = {
  id: string;
  title?: string | null;
  event_type?: string | null;
  event_date?: string | null;
  host_name?: string | null;
};

export type RawGreetingGiftRow = {
  id: string;
  title?: string | null;
  priority?: number | null;
};

export type RawGreetingOrderRow = {
  id: string;
  event_id: string;
  guest_name?: string | null;
  greeting_text?: string | null;
  payment_status?: string | null;
  created_at?: string | null;
};

export type RawGreetingItemRow = {
  order_id: string;
  gift_id: string;
};

export type HostGreetingAuthResult =
  | { ok: true; eventId: string }
  | { ok: false; status: 401 | 403 };

export type HostGreetingAuthDeps = {
  readCookieToken?: () => Promise<string | undefined>;
  readSessionVersion?: (eventId: string) => Promise<StoredSessionVersion>;
};

export async function authorizeHostForGreetings(
  eventId: string,
  deps?: HostGreetingAuthDeps,
): Promise<HostGreetingAuthResult> {
  const token = deps?.readCookieToken
    ? await deps.readCookieToken()
    : (await cookies()).get(HOST_SESSION_COOKIE)?.value;

  const session = readHostSessionToken(token);
  if (!session) {
    return { ok: false, status: 401 };
  }
  if (session.eventId !== eventId) {
    return { ok: false, status: 403 };
  }

  const readVersion = deps?.readSessionVersion ?? readStoredSessionVersion;
  const stored = await readVersion(eventId);
  if (!hostSessionVersionMatches(session, stored)) {
    return { ok: false, status: 401 };
  }

  return { ok: true, eventId: session.eventId };
}

function cleanText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function buildGreetingCardData(input: {
  event: RawGreetingEventRow;
  gifts: RawGreetingGiftRow[];
  orders: RawGreetingOrderRow[];
  items: RawGreetingItemRow[];
  giftId?: string | null;
}): GreetingCardData {
  const eventId = String(input.event.id);
  const giftMap = new Map<string, { id: string; title: string }>();
  const orderedGifts: Array<{ id: string; title: string }> = [];

  for (const row of input.gifts) {
    const id = String(row.id);
    const title = cleanText(row.title) || "מתנה";
    if (!giftMap.has(id)) {
      const entry = { id, title };
      giftMap.set(id, entry);
      orderedGifts.push(entry);
    }
  }

  const requestedGiftId = cleanText(input.giftId);
  let selectedGiftId: string | null = null;
  let selectedGiftTitle: string | null = null;

  if (requestedGiftId) {
    const match = giftMap.get(requestedGiftId);
    if (!match) {
      throw new GreetingCardError("המתנה המבוקשת לא נמצאה באירוע זה.", 404);
    }
    selectedGiftId = match.id;
    selectedGiftTitle = match.title;
  }

  const paidOrders = input.orders.filter(
    (order) =>
      String(order.event_id) === eventId &&
      cleanText(order.payment_status).toLowerCase() === "paid",
  );

  const giftIdsByOrder = new Map<string, string[]>();
  for (const item of input.items) {
    const orderId = String(item.order_id);
    const gId = String(item.gift_id);
    if (!giftMap.has(gId)) {
      continue;
    }
    const existing = giftIdsByOrder.get(orderId) ?? [];
    if (!existing.includes(gId)) {
      existing.push(gId);
      giftIdsByOrder.set(orderId, existing);
    }
  }

  const countByGift = new Map<string, number>();
  const allEntries: GreetingCardEntry[] = [];

  for (const order of paidOrders) {
    const greetingText = cleanText(order.greeting_text);
    if (!greetingText) {
      continue;
    }
    const orderId = String(order.id);
    const giftIds = giftIdsByOrder.get(orderId) ?? [];
    const giftTitles = giftIds.map((gId) => giftMap.get(gId)?.title ?? "מתנה");
    for (const gId of giftIds) {
      countByGift.set(gId, (countByGift.get(gId) ?? 0) + 1);
    }
    allEntries.push({
      id: orderId,
      guestName: cleanText(order.guest_name) || "אורח/ת",
      greetingText,
      giftIds,
      giftTitles,
      createdAt: cleanText(order.created_at),
    });
  }

  const filteredEntries = selectedGiftId
    ? allEntries.filter((entry) => entry.giftIds.includes(selectedGiftId!))
    : allEntries;

  return {
    eventId,
    eventTitle: cleanText(input.event.title) || "האירוע",
    eventType: cleanText(input.event.event_type),
    eventDate: cleanText(input.event.event_date),
    hostName: cleanText(input.event.host_name),
    selectedGiftId,
    selectedGiftTitle,
    gifts: orderedGifts.map((gift) => ({
      id: gift.id,
      title: gift.title,
      count: countByGift.get(gift.id) ?? 0,
    })),
    totalPaidOrders: paidOrders.length,
    totalGreetings: allEntries.length,
    entries: filteredEntries,
  };
}

export type GreetingsDbClient = Pick<
  ReturnType<typeof getSupabaseServiceClient>,
  "from"
>;

export async function loadHostGreetingCardData(
  eventId: string,
  options?: {
    giftId?: string | null;
    client?: () => GreetingsDbClient;
  },
): Promise<GreetingCardData | null> {
  const supabase = (options?.client ?? getSupabaseServiceClient)();

  const { data: event, error: eventError } = await supabase
    .from("events")
    .select("id, title, event_type, event_date, host_name")
    .eq("id", eventId)
    .maybeSingle();

  if (eventError || !event) {
    return null;
  }

  const { data: giftRows, error: giftError } = await supabase
    .from("event_gifts")
    .select("id, title, priority")
    .eq("event_id", eventId)
    .order("priority", { ascending: true });

  if (giftError) {
    throw new GreetingCardError("טעינת מתנות האירוע נכשלה.", 500);
  }

  const { data: orderRows, error: orderError } = await supabase
    .from("orders")
    .select("id, event_id, guest_name, greeting_text, payment_status, created_at")
    .eq("event_id", eventId)
    .eq("payment_status", "paid")
    .order("created_at", { ascending: false });

  if (orderError) {
    throw new GreetingCardError("טעינת הברכות נכשלה.", 500);
  }

  const paidOrders = (orderRows ?? []) as RawGreetingOrderRow[];
  const orderIds = paidOrders.map((order) => String(order.id));

  let itemRows: RawGreetingItemRow[] = [];
  if (orderIds.length > 0) {
    const { data: items, error: itemsError } = await supabase
      .from("order_items")
      .select("order_id, gift_id")
      .in("order_id", orderIds);
    if (itemsError) {
      throw new GreetingCardError("טעינת פרטי המתנות נכשלה.", 500);
    }
    itemRows = (items ?? []) as RawGreetingItemRow[];
  }

  return buildGreetingCardData({
    event: event as RawGreetingEventRow,
    gifts: (giftRows ?? []) as RawGreetingGiftRow[],
    orders: paidOrders,
    items: itemRows,
    giftId: options?.giftId ?? null,
  });
}
