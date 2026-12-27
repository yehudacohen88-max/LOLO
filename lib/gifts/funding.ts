import { formatGiftAmount } from "@/lib/guest-draft";
import { roundMoney } from "@/lib/money";

/**
 * Pure group-gift funding math for the guest page and the host dashboard.
 *
 * A target is a goal, never a cap: guests may keep contributing after a gift
 * reaches its target, and every paid shekel (including amounts above the
 * target) joins the celebrant's store voucher. Nothing here blocks funding.
 *
 * Amounts follow the existing LOLO money rules: rounded to agorot
 * (roundMoney), decimals are accepted by checkout validation
 * (lib/orders/guest-input.ts only checks finite, >= 0 and <= 100,000).
 */

export type GiftFundingStatus =
  | "unfunded"
  | "in_progress"
  | "funded"
  | "over_target"
  | "no_target";

/** Largest single contribution checkout accepts (GUEST_MONEY_LIMITS.amount). */
export const GUEST_CONTRIBUTION_MAX = 100_000;

export type GiftFundingSnapshot = {
  status: GiftFundingStatus;
  targetAmount: number | null;
  fundedAmount: number;
  /** Amount still missing to reach the target. 0 when met, exceeded, or no target. */
  remainingToTarget: number;
  /** Amount funded above the target. 0 otherwise. */
  overTargetAmount: number;
  /** Exact percentage of the target (may exceed 100). Null without a target. */
  percentFunded: number | null;
  /** Progress bar width, capped to 0..100. Null without a target. */
  barPercent: number | null;
  /**
   * One-tap "complete the difference" amount: exactly remainingToTarget when
   * it is positive and checkout would accept it. Null otherwise.
   */
  topUpSuggestion: number | null;
};

export type ContributionPreviewOutcome =
  | "invalid"
  | "no_target"
  | "still_short"
  | "completes_target"
  | "over_target"
  | "already_complete";

export type ContributionPreview = {
  outcome: ContributionPreviewOutcome;
  contributionAmount: number;
  projectedFunded: number;
  /** Missing to the target after this contribution. */
  remainingAfter: number;
  /** Amount above the target after this contribution. */
  overTargetAfter: number;
  /** How much of this contribution lands above the target. */
  contributionAboveTarget: number;
  projected: GiftFundingSnapshot;
};

export type EventFundingSummary = {
  giftCount: number;
  targetedGiftCount: number;
  totalTarget: number;
  /** Paid amount across every gift, including gifts without a target. */
  totalFunded: number;
  /** Paid amount on gifts that have a target. */
  targetedFunded: number;
  /** Sum of per-gift shortfalls (a surplus on one gift never covers another). */
  totalRemainingToTargets: number;
  /** Sum of per-gift amounts above target. */
  totalOverTarget: number;
  counts: Record<GiftFundingStatus, number>;
  /** True when every targeted gift reached its target. */
  allTargetsMet: boolean;
};

function toTarget(value: number | null | undefined) {
  if (value == null) {
    return null;
  }
  const target = Number(value);
  if (!Number.isFinite(target) || target <= 0) {
    return null;
  }
  const rounded = roundMoney(target);
  return rounded > 0 ? rounded : null;
}

function toFunded(value: number | null | undefined) {
  const funded = Number(value);
  if (!Number.isFinite(funded) || funded <= 0) {
    return 0;
  }
  return roundMoney(funded);
}

export function giftFundingSnapshot(input: {
  targetAmount: number | null | undefined;
  fundedAmount: number | null | undefined;
}): GiftFundingSnapshot {
  const targetAmount = toTarget(input.targetAmount);
  const fundedAmount = toFunded(input.fundedAmount);

  if (targetAmount == null) {
    return {
      status: "no_target",
      targetAmount: null,
      fundedAmount,
      remainingToTarget: 0,
      overTargetAmount: 0,
      percentFunded: null,
      barPercent: null,
      topUpSuggestion: null,
    };
  }

  const remainingToTarget = Math.max(0, roundMoney(targetAmount - fundedAmount));
  const overTargetAmount = Math.max(0, roundMoney(fundedAmount - targetAmount));
  const percentFunded = roundMoney((fundedAmount / targetAmount) * 100);
  const barPercent = Math.min(100, Math.max(0, percentFunded));

  let status: GiftFundingStatus;
  if (overTargetAmount > 0) {
    status = "over_target";
  } else if (remainingToTarget === 0) {
    status = "funded";
  } else if (fundedAmount === 0) {
    status = "unfunded";
  } else {
    status = "in_progress";
  }

  const topUpSuggestion =
    remainingToTarget > 0 && remainingToTarget <= GUEST_CONTRIBUTION_MAX
      ? remainingToTarget
      : null;

  return {
    status,
    targetAmount,
    fundedAmount,
    remainingToTarget,
    overTargetAmount,
    percentFunded,
    barPercent,
    topUpSuggestion,
  };
}

export function previewContribution(input: {
  targetAmount: number | null | undefined;
  fundedAmount: number | null | undefined;
  contributionAmount: number | null | undefined;
}): ContributionPreview {
  const before = giftFundingSnapshot(input);
  const raw = Number(input.contributionAmount);
  const contributionAmount =
    Number.isFinite(raw) && raw > 0 ? roundMoney(raw) : 0;
  const projectedFunded = roundMoney(before.fundedAmount + contributionAmount);
  const projected = giftFundingSnapshot({
    targetAmount: before.targetAmount,
    fundedAmount: projectedFunded,
  });

  let outcome: ContributionPreviewOutcome;
  if (!(contributionAmount > 0)) {
    outcome = "invalid";
  } else if (before.targetAmount == null) {
    outcome = "no_target";
  } else if (before.remainingToTarget === 0) {
    outcome = "already_complete";
  } else if (projected.remainingToTarget > 0) {
    outcome = "still_short";
  } else if (projected.overTargetAmount > 0) {
    outcome = "over_target";
  } else {
    outcome = "completes_target";
  }

  const contributionAboveTarget =
    before.targetAmount == null
      ? 0
      : Math.max(
          0,
          roundMoney(projected.overTargetAmount - before.overTargetAmount),
        );

  return {
    outcome,
    contributionAmount,
    projectedFunded,
    remainingAfter: projected.remainingToTarget,
    overTargetAfter: projected.overTargetAmount,
    contributionAboveTarget,
    projected,
  };
}

export function summarizeEventFunding(
  gifts: Array<{
    targetAmount: number | null | undefined;
    fundedAmount: number | null | undefined;
  }>,
): EventFundingSummary {
  const counts: Record<GiftFundingStatus, number> = {
    unfunded: 0,
    in_progress: 0,
    funded: 0,
    over_target: 0,
    no_target: 0,
  };
  let totalTarget = 0;
  let totalFunded = 0;
  let targetedFunded = 0;
  let totalRemainingToTargets = 0;
  let totalOverTarget = 0;
  let targetedGiftCount = 0;

  for (const gift of gifts) {
    const snapshot = giftFundingSnapshot(gift);
    counts[snapshot.status] += 1;
    totalFunded = roundMoney(totalFunded + snapshot.fundedAmount);
    if (snapshot.targetAmount != null) {
      targetedGiftCount += 1;
      totalTarget = roundMoney(totalTarget + snapshot.targetAmount);
      targetedFunded = roundMoney(targetedFunded + snapshot.fundedAmount);
      totalRemainingToTargets = roundMoney(
        totalRemainingToTargets + snapshot.remainingToTarget,
      );
      totalOverTarget = roundMoney(totalOverTarget + snapshot.overTargetAmount);
    }
  }

  return {
    giftCount: gifts.length,
    targetedGiftCount,
    totalTarget,
    totalFunded,
    targetedFunded,
    totalRemainingToTargets,
    totalOverTarget,
    counts,
    allTargetsMet: targetedGiftCount > 0 && totalRemainingToTargets === 0,
  };
}

/* ---------- Hebrew copy (RTL) ---------- */

export const TOP_UP_LABEL_PREFIX = "השלמת ההפרש";
export const FULL_AMOUNT_JOINS_VOUCHER =
  "כל סכום, כולל מה שמעל היעד, מצטרף במלואו לשובר המתנה.";

export function topUpChipLabel(amount: number) {
  return `${TOP_UP_LABEL_PREFIX} (${formatGiftAmount(amount)})`;
}

/** Guest badge for a gift that already reached or passed its target. */
export function guestTargetBadge(snapshot: GiftFundingSnapshot) {
  if (snapshot.status === "over_target") {
    return {
      main: "היעד הושלם · כל שקל נוסף מצטרף לשובר",
      extra: `+${formatGiftAmount(snapshot.overTargetAmount)} מעל היעד`,
    };
  }
  if (snapshot.status === "funded") {
    return { main: "היעד הושלם · כל שקל נוסף מצטרף לשובר", extra: null };
  }
  return null;
}

/** Live guest feedback for the amount currently chosen on a gift. */
export function guestContributionFeedback(preview: ContributionPreview) {
  switch (preview.outcome) {
    case "completes_target":
      return "מעולה! עם הסכום הזה היעד של המתנה יושלם. כל הסכום מצטרף לשובר המתנה.";
    case "over_target":
      return `עם הסכום הזה היעד יושלם, ועוד ${formatGiftAmount(preview.contributionAboveTarget)} מעבר ליעד. ${FULL_AMOUNT_JOINS_VOUCHER}`;
    case "already_complete":
      return `היעד של המתנה כבר הושלם. ${FULL_AMOUNT_JOINS_VOUCHER}`;
    case "still_short":
      return `אחרי ההשתתפות הזו יישארו ${formatGiftAmount(preview.remainingAfter)} להשלמת היעד.`;
    case "no_target":
      return "כל הסכום מצטרף לשובר המתנה.";
    default:
      return null;
  }
}

/** Host per-gift status line. */
export function hostGiftFundingStatus(snapshot: GiftFundingSnapshot) {
  switch (snapshot.status) {
    case "over_target":
      return {
        tone: "over" as const,
        text: `${formatGiftAmount(snapshot.overTargetAmount)} מעל היעד — ייכלל בשובר`,
      };
    case "funded":
      return { tone: "met" as const, text: "היעד הושלם" };
    case "in_progress":
    case "unfunded":
      return {
        tone: "short" as const,
        text: `חסרים ${formatGiftAmount(snapshot.remainingToTarget)} להשלמת היעד`,
      };
    default:
      return { tone: "none" as const, text: "בלי יעד — כל השתתפות מצטרפת לשובר" };
  }
}

export const HOST_VOUCHER_CONTEXT =
  "כל ההשתתפויות ששולמו, כולל סכומים מעל היעד, נכללות בשובר של בית העסק. אפשר להמשיך להשתתף גם אחרי שהיעד הושלם.";

export function hostEventFundingLines(summary: EventFundingSummary) {
  if (summary.targetedGiftCount === 0) {
    return {
      headline: `נאסף ${formatGiftAmount(summary.totalFunded)}`,
      detail: "לא הוגדרו יעדים למתנות באירוע.",
    };
  }
  const headline = `נאסף ${formatGiftAmount(summary.targetedFunded)} מתוך יעד כולל של ${formatGiftAmount(summary.totalTarget)}`;
  const parts: string[] = [];
  if (summary.totalRemainingToTargets > 0) {
    parts.push(
      `חסרים ${formatGiftAmount(summary.totalRemainingToTargets)} להשלמת כל היעדים`,
    );
  } else {
    parts.push("כל היעדים הושלמו");
  }
  if (summary.totalOverTarget > 0) {
    parts.push(
      `${formatGiftAmount(summary.totalOverTarget)} מעל היעד — ייכלל בשובר`,
    );
  }
  return { headline, detail: parts.join(" · ") };
}
