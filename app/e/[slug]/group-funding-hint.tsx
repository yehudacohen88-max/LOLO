"use client";

import { CheckIcon } from "./group-funding-check";
import {
  giftFundingSnapshot,
  guestContributionFeedback,
  guestTargetBadge,
  previewContribution,
  topUpChipLabel,
} from "@/lib/gifts/funding";
import styles from "./group-funding.module.css";

type Props = {
  targetAmount: number | null;
  /** Paid amount so far. Null when funding progress is not available. */
  fundedAmount: number | null;
  /** Amount the guest currently chose for this gift, if any. */
  selectedAmount: number | null;
  onTopUp?: (amount: number) => void;
  /** Render only the status badge (above the amount buttons). */
  part: "badge" | "actions";
};

export default function GroupFundingHint({
  targetAmount,
  fundedAmount,
  selectedAmount,
  onTopUp,
  part,
}: Props) {
  if (fundedAmount == null) {
    return null;
  }
  const snapshot = giftFundingSnapshot({ targetAmount, fundedAmount });
  if (snapshot.status === "no_target") {
    return null;
  }

  if (part === "badge") {
    const badge = guestTargetBadge(snapshot);
    if (!badge) {
      return null;
    }
    return (
      <p className={styles.fundingBadge} data-funding="target-badge" data-funding-status={snapshot.status}>
        <span className={styles.fundingBadgeMain}>{badge.main}</span>
        {badge.extra ? <span className={styles.fundingBadgeExtra}>{badge.extra}</span> : null}
      </p>
    );
  }

  const topUp = snapshot.topUpSuggestion;
  const topUpSelected = topUp != null && selectedAmount != null && selectedAmount === topUp;
  const feedback =
    selectedAmount != null && selectedAmount > 0
      ? guestContributionFeedback(
          previewContribution({
            targetAmount,
            fundedAmount,
            contributionAmount: selectedAmount,
          }),
        )
      : null;

  if (topUp == null && !feedback) {
    return null;
  }

  return (
    <div data-funding="actions">
      {topUp != null && onTopUp ? (
        <div className={styles.topUpRow}>
          <button
            type="button"
            aria-pressed={topUpSelected}
            data-funding="top-up"
            data-selected={topUpSelected ? "true" : "false"}
            onClick={() => onTopUp(topUp)}
            className={`${styles.topUp} ${topUpSelected ? styles.topUpOn : ""}`}
          >
            {topUpSelected ? <CheckIcon /> : null}
            {topUpChipLabel(topUp)}
          </button>
        </div>
      ) : null}
      {feedback ? (
        <p className={styles.fundingFeedback} role="status" aria-live="polite" data-funding="feedback">
          {feedback}
        </p>
      ) : null}
    </div>
  );
}
