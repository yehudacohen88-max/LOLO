import type { Metadata } from "next";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import styles from "@/app/design/bold-host.module.css";
import {
  GreetingCardError,
  loadHostGreetingCardData,
} from "@/lib/greetings/card";
import { readStoredSessionVersion } from "@/lib/host/access-version";
import { HOST_SESSION_COOKIE, readHostSessionToken } from "@/lib/host/session";
import { hostSessionVersionMatches } from "@/lib/host/session-version";
import GreetingCardView from "./greeting-card-view";

type HostGreetingsPageProps = {
  params: Promise<{ eventId: string }>;
  searchParams: Promise<{ giftId?: string | string[] }>;
};

export const metadata: Metadata = {
  title: "כרטיס ברכות | LOLO",
};

export default async function HostEventGreetingsPage({
  params,
  searchParams,
}: HostGreetingsPageProps) {
  const { eventId } = await params;
  const resolvedSearch = await searchParams;
  const rawGiftId = Array.isArray(resolvedSearch.giftId)
    ? resolvedSearch.giftId[0]
    : resolvedSearch.giftId;
  const giftId = rawGiftId?.trim() || null;

  const jar = await cookies();
  const session = readHostSessionToken(jar.get(HOST_SESSION_COOKIE)?.value);

  if (!session || session.eventId !== eventId) {
    redirect("/host");
  }

  let storedVersion: Awaited<ReturnType<typeof readStoredSessionVersion>>;
  try {
    storedVersion = await readStoredSessionVersion(session.eventId);
  } catch (error) {
    console.error("[LOLO] host greetings session version", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return (
      <main className={styles.unavailable}>
        <p>השירות אינו זמין כרגע. נסו שוב מאוחר יותר.</p>
      </main>
    );
  }
  if (!hostSessionVersionMatches(session, storedVersion)) {
    redirect("/host");
  }

  let data: Awaited<ReturnType<typeof loadHostGreetingCardData>>;
  try {
    data = await loadHostGreetingCardData(session.eventId, { giftId });
  } catch (error) {
    if (error instanceof GreetingCardError && error.status === 404 && giftId) {
      redirect(`/host/events/${encodeURIComponent(session.eventId)}/greetings`);
    }
    console.error("[LOLO] host greetings load failed", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return (
      <main className={styles.unavailable}>
        <p>השירות אינו זמין כרגע. נסו שוב מאוחר יותר.</p>
      </main>
    );
  }

  if (!data || data.eventId !== session.eventId) {
    notFound();
  }

  return <GreetingCardView data={data} />;
}
