import type { HostDashboardGift } from "@/lib/host/dashboard";
import {
  giftFundingSnapshot,
  hostEventFundingLines,
  hostGiftFundingStatus,
  summarizeEventFunding,
  HOST_VOUCHER_CONTEXT,
} from "@/lib/gifts/funding";
import styles from "./host-funding-status.module.css";

type GiftFigures = Pick<HostDashboardGift, "targetAmount" | "paidAmount">;

function countLabel(count: number, one: string, many: string) {
  return count === 1 ? one : `${count.toLocaleString("he-IL")} ${many}`;
}

export function HostGiftFundingStatus({ gift }: { gift: GiftFigures }) {
  const snapshot = giftFundingSnapshot({
    targetAmount: gift.targetAmount,
    fundedAmount: gift.paidAmount,
  });
  const status = hostGiftFundingStatus(snapshot);
  return (
    <p
      className={`${styles.pill} ${styles[status.tone]}`}
      data-host-funding="gift"
      data-funding-status={snapshot.status}
    >
      {status.text}
    </p>
  );
}

export function HostEventFundingSummary({ gifts }: { gifts: GiftFigures[] }) {
  if (gifts.length === 0) {
    return null;
  }
  const summary = summarizeEventFunding(
    gifts.map((gift) => ({
      targetAmount: gift.targetAmount,
      fundedAmount: gift.paidAmount,
    })),
  );
  const lines = hostEventFundingLines(summary);
  const chips = [
    summary.counts.funded > 0
      ? countLabel(summary.counts.funded, "מתנה אחת השלימה את היעד", "מתנות השלימו את היעד")
      : "",
    summary.counts.over_target > 0
      ? countLabel(summary.counts.over_target, "מתנה אחת מעל היעד", "מתנות מעל היעד")
      : "",
    summary.counts.in_progress + summary.counts.unfunded > 0
      ? countLabel(
          summary.counts.in_progress + summary.counts.unfunded,
          "מתנה אחת בדרך ליעד",
          "מתנות בדרך ליעד",
        )
      : "",
  ].filter(Boolean);

  return (
    <div className={styles.strip} data-host-funding="event">
      <p className={styles.stripTitle}>מצב מימון המתנות</p>
      <p className={styles.stripDetail}>{lines.headline}</p>
      <p className={styles.stripDetail}>{lines.detail}</p>
      {chips.length > 0 ? (
        <ul className={styles.counts}>
          {chips.map((chip) => (
            <li key={chip}>{chip}</li>
          ))}
        </ul>
      ) : null}
      <p className={styles.stripNote}>{HOST_VOUCHER_CONTEXT}</p>
    </div>
  );
}
