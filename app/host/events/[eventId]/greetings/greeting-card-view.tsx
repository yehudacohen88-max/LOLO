"use client";

import Link from "next/link";
import type { GreetingCardData } from "@/lib/greetings/card";
import styles from "./greetings.module.css";

function formatEventDate(date: string) {
  if (!date) {
    return "לא צוין תאריך";
  }
  const parsed = new Date(`${date}T00:00`);
  if (Number.isNaN(parsed.getTime())) {
    return date;
  }
  return parsed.toLocaleDateString("he-IL", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function formatEntryDate(value: string) {
  if (!value) {
    return "";
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }
  return parsed.toLocaleDateString("he-IL", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function greetingsCountLabel(count: number) {
  if (count === 0) return "אין ברכות עדיין";
  if (count === 1) return "ברכה אחת";
  return `${count.toLocaleString("he-IL")} ברכות`;
}

export default function GreetingCardView({ data }: { data: GreetingCardData }) {
  const baseHref = `/host/events/${encodeURIComponent(data.eventId)}/greetings`;
  const pdfHref = data.selectedGiftId
    ? `/api/host/events/${encodeURIComponent(data.eventId)}/greetings/pdf?giftId=${encodeURIComponent(data.selectedGiftId)}`
    : `/api/host/events/${encodeURIComponent(data.eventId)}/greetings/pdf`;

  return (
    <main className={styles.page} dir="rtl" data-host-greetings="">
      <div className={styles.topBar}>
        <Link
          href={`/host/events/${encodeURIComponent(data.eventId)}`}
          className={styles.backLink}
        >
          ← חזרה לניהול האירוע
        </Link>
        <div className={styles.actions}>
          <a href={pdfHref} download className={styles.pdfButton}>
            הורדת PDF
          </a>
          <button
            type="button"
            className={styles.printButton}
            onClick={() => window.print()}
          >
            הדפסה
          </button>
        </div>
      </div>

      <header className={styles.hero}>
        <div className={styles.heroTop}>
          <p className={styles.kicker}>כרטיס ברכות</p>
          <span className={styles.brandBadge}>LOLO</span>
        </div>
        <h1 className={styles.title} dir="auto">
          {data.eventTitle}
        </h1>
        <ul className={styles.meta}>
          {data.hostName ? <li dir="auto">מארח/ת: {data.hostName}</li> : null}
          <li>{formatEventDate(data.eventDate)}</li>
          <li>{greetingsCountLabel(data.entries.length)}</li>
          {data.selectedGiftTitle ? (
            <li dir="auto">סינון מתנה: {data.selectedGiftTitle}</li>
          ) : null}
        </ul>
      </header>

      {data.gifts.length > 0 ? (
        <section className={styles.filterCard} aria-label="סינון ברכות לפי מתנה">
          <p className={styles.filterLabel}>סינון לפי מתנה</p>
          <div className={styles.filterList}>
            <Link
              href={baseHref}
              className={
                data.selectedGiftId === null
                  ? `${styles.filterPill} ${styles.filterPillActive}`
                  : styles.filterPill
              }
            >
              כל המתנות ({data.totalGreetings.toLocaleString("he-IL")})
            </Link>
            {data.gifts.map((gift) => {
              const active = data.selectedGiftId === gift.id;
              return (
                <Link
                  key={gift.id}
                  href={`${baseHref}?giftId=${encodeURIComponent(gift.id)}`}
                  className={
                    active
                      ? `${styles.filterPill} ${styles.filterPillActive}`
                      : styles.filterPill
                  }
                >
                  <span dir="auto">{gift.title}</span> ({gift.count.toLocaleString("he-IL")})
                </Link>
              );
            })}
          </div>
        </section>
      ) : null}

      {data.entries.length === 0 ? (
        <section className={styles.empty}>
          <h2>
            {data.selectedGiftTitle
              ? `עדיין אין ברכות עבור "${data.selectedGiftTitle}"`
              : "עדיין לא התקבלו ברכות לאירוע זה"}
          </h2>
          <p>
            כשאורחים ישלימו השתתפות במתנה ויוסיפו ברכה, כל הברכות ירוכזו כאן
            ויהיו זמינות להורדה כקובץ PDF או להדפסה.
          </p>
        </section>
      ) : (
        <ul className={styles.grid}>
          {data.entries.map((entry) => (
            <li key={entry.id} className={styles.greetingCard}>
              <p className={styles.greetingText} dir="auto">
                {entry.greetingText}
              </p>
              <footer className={styles.cardFooter}>
                <p className={styles.guestName} dir="auto">
                  מאת: {entry.guestName}
                </p>
                <div className={styles.cardMeta}>
                  {entry.giftTitles.map((title, idx) => (
                    <span key={`${entry.id}-gift-${idx}`} className={styles.giftTag} dir="auto">
                      {title}
                    </span>
                  ))}
                  {entry.createdAt ? (
                    <span>{formatEntryDate(entry.createdAt)}</span>
                  ) : null}
                </div>
              </footer>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
