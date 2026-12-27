import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { formatGiftAmount } from "@/lib/guest-draft";
import { guestItemsProblem } from "@/lib/orders/guest-input";
import {
  giftFundingSnapshot,
  guestContributionFeedback,
  guestTargetBadge,
  hostEventFundingLines,
  hostGiftFundingStatus,
  previewContribution,
  summarizeEventFunding,
  topUpChipLabel,
  GUEST_CONTRIBUTION_MAX,
} from "@/lib/gifts/funding";

const HEBREW = /[\u0590-\u05FF]/;

test("gift funding status covers every stage", async (t) => {
  await t.test("no target: null, 0, negative, or invalid targets", () => {
    for (const target of [null, undefined, 0, -50, Number.NaN, Number.POSITIVE_INFINITY]) {
      const snap = giftFundingSnapshot({ targetAmount: target as number | null, fundedAmount: 300 });
      assert.equal(snap.status, "no_target");
      assert.equal(snap.targetAmount, null);
      assert.equal(snap.remainingToTarget, 0);
      assert.equal(snap.overTargetAmount, 0);
      assert.equal(snap.percentFunded, null);
      assert.equal(snap.barPercent, null);
      assert.equal(snap.topUpSuggestion, null);
      assert.equal(snap.fundedAmount, 300);
    }
  });

  await t.test("unfunded when nothing was paid yet", () => {
    const snap = giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 0 });
    assert.equal(snap.status, "unfunded");
    assert.equal(snap.remainingToTarget, 1000);
    assert.equal(snap.percentFunded, 0);
    assert.equal(snap.barPercent, 0);
    assert.equal(snap.topUpSuggestion, 1000);
  });

  await t.test("negative or invalid funded amounts count as zero", () => {
    for (const funded of [-10, Number.NaN, null, undefined]) {
      const snap = giftFundingSnapshot({ targetAmount: 500, fundedAmount: funded as number });
      assert.equal(snap.fundedAmount, 0);
      assert.equal(snap.status, "unfunded");
    }
  });

  await t.test("partial funding is in progress with the exact shortfall", () => {
    const snap = giftFundingSnapshot({ targetAmount: 4800, fundedAmount: 3600 });
    assert.equal(snap.status, "in_progress");
    assert.equal(snap.remainingToTarget, 1200);
    assert.equal(snap.overTargetAmount, 0);
    assert.equal(snap.percentFunded, 75);
    assert.equal(snap.barPercent, 75);
    assert.equal(snap.topUpSuggestion, 1200);
  });

  await t.test("exact completion is funded with no top-up", () => {
    const snap = giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 1000 });
    assert.equal(snap.status, "funded");
    assert.equal(snap.remainingToTarget, 0);
    assert.equal(snap.overTargetAmount, 0);
    assert.equal(snap.percentFunded, 100);
    assert.equal(snap.topUpSuggestion, null);
  });

  await t.test("over-target funding keeps the surplus and caps the bar", () => {
    const snap = giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 1350 });
    assert.equal(snap.status, "over_target");
    assert.equal(snap.remainingToTarget, 0);
    assert.equal(snap.overTargetAmount, 350);
    assert.equal(snap.percentFunded, 135);
    assert.equal(snap.barPercent, 100);
    assert.equal(snap.topUpSuggestion, null);
  });
});

test("agorot and floating-point precision", async (t) => {
  await t.test("0.1 + 0.2 style remainders round to agorot", () => {
    const snap = giftFundingSnapshot({ targetAmount: 0.3, fundedAmount: 0.1 });
    assert.equal(snap.remainingToTarget, 0.2);
    assert.equal(snap.topUpSuggestion, 0.2);
  });

  await t.test("decimal targets and funded amounts", () => {
    const snap = giftFundingSnapshot({ targetAmount: 100.5, fundedAmount: 33.33 });
    assert.equal(snap.remainingToTarget, 67.17);
    assert.equal(snap.status, "in_progress");
  });

  await t.test("a sub-agora gap does not leave a phantom shortfall", () => {
    const snap = giftFundingSnapshot({ targetAmount: 100, fundedAmount: 99.999 });
    assert.equal(snap.remainingToTarget, 0);
    assert.equal(snap.status, "funded");
    assert.equal(snap.topUpSuggestion, null);
  });

  await t.test("percent keeps two decimals", () => {
    const snap = giftFundingSnapshot({ targetAmount: 3, fundedAmount: 1 });
    assert.equal(snap.percentFunded, 33.33);
  });
});

test("top-up suggestion is accepted by guest checkout validation", async (t) => {
  const cases: Array<[number, number]> = [
    [1000, 0],
    [4800, 3600],
    [100.5, 33.33],
    [0.3, 0.1],
    [250, 249.5],
  ];
  for (const [target, funded] of cases) {
    await t.test(`target ${target}, funded ${funded}`, () => {
      const snap = giftFundingSnapshot({ targetAmount: target, fundedAmount: funded });
      assert.ok(snap.topUpSuggestion != null);
      assert.equal(snap.topUpSuggestion, snap.remainingToTarget);
      assert.equal(
        guestItemsProblem([{ giftId: "gift-1", amount: snap.topUpSuggestion }]),
        null,
      );
      const after = previewContribution({
        targetAmount: target,
        fundedAmount: funded,
        contributionAmount: snap.topUpSuggestion,
      });
      assert.equal(after.outcome, "completes_target");
      assert.equal(after.projected.status, "funded");
    });
  }

  await t.test("a shortfall above the checkout limit is not offered as a chip", () => {
    const snap = giftFundingSnapshot({
      targetAmount: GUEST_CONTRIBUTION_MAX + 5000,
      fundedAmount: 0,
    });
    assert.equal(snap.remainingToTarget, GUEST_CONTRIBUTION_MAX + 5000);
    assert.equal(snap.topUpSuggestion, null);
  });

  await t.test("over-target contributions are still accepted by checkout", () => {
    assert.equal(guestItemsProblem([{ giftId: "gift-1", amount: 5000 }]), null);
    assert.equal(guestItemsProblem([{ giftId: "gift-1", amount: 1200.5 }]), null);
  });
});

test("post-contribution preview moves from shortfall to completion to over target", () => {
  const base = { targetAmount: 1000, fundedAmount: 700 };

  const short = previewContribution({ ...base, contributionAmount: 100 });
  assert.equal(short.outcome, "still_short");
  assert.equal(short.remainingAfter, 200);
  assert.equal(short.projectedFunded, 800);

  const exact = previewContribution({ ...base, contributionAmount: 300 });
  assert.equal(exact.outcome, "completes_target");
  assert.equal(exact.remainingAfter, 0);
  assert.equal(exact.overTargetAfter, 0);

  const over = previewContribution({ ...base, contributionAmount: 450 });
  assert.equal(over.outcome, "over_target");
  assert.equal(over.overTargetAfter, 150);
  assert.equal(over.contributionAboveTarget, 150);

  const already = previewContribution({
    targetAmount: 1000,
    fundedAmount: 1100,
    contributionAmount: 50,
  });
  assert.equal(already.outcome, "already_complete");
  assert.equal(already.overTargetAfter, 150);
  assert.equal(already.contributionAboveTarget, 50);

  const none = previewContribution({ targetAmount: null, fundedAmount: 20, contributionAmount: 30 });
  assert.equal(none.outcome, "no_target");

  for (const amount of [0, -5, Number.NaN, null]) {
    const invalid = previewContribution({ ...base, contributionAmount: amount as number });
    assert.equal(invalid.outcome, "invalid");
    assert.equal(guestContributionFeedback(invalid), null);
  }
});

test("event-level summary aggregates per gift without netting surplus against shortfall", () => {
  const summary = summarizeEventFunding([
    { targetAmount: 1000, fundedAmount: 0 },
    { targetAmount: 2000, fundedAmount: 500 },
    { targetAmount: 500, fundedAmount: 500 },
    { targetAmount: 800, fundedAmount: 950 },
    { targetAmount: null, fundedAmount: 120 },
  ]);
  assert.equal(summary.giftCount, 5);
  assert.equal(summary.targetedGiftCount, 4);
  assert.equal(summary.totalTarget, 4300);
  assert.equal(summary.totalFunded, 2070);
  assert.equal(summary.targetedFunded, 1950);
  assert.equal(summary.totalRemainingToTargets, 2500);
  assert.equal(summary.totalOverTarget, 150);
  assert.deepEqual(summary.counts, {
    unfunded: 1,
    in_progress: 1,
    funded: 1,
    over_target: 1,
    no_target: 1,
  });
  assert.equal(summary.allTargetsMet, false);

  const done = summarizeEventFunding([
    { targetAmount: 100, fundedAmount: 100 },
    { targetAmount: 200, fundedAmount: 260 },
  ]);
  assert.equal(done.allTargetsMet, true);
  assert.equal(done.totalRemainingToTargets, 0);
  assert.equal(done.totalOverTarget, 60);

  const empty = summarizeEventFunding([]);
  assert.equal(empty.giftCount, 0);
  assert.equal(empty.allTargetsMet, false);

  const noTargets = summarizeEventFunding([{ targetAmount: 0, fundedAmount: 40 }]);
  assert.equal(noTargets.targetedGiftCount, 0);
  assert.equal(noTargets.totalFunded, 40);
  assert.match(hostEventFundingLines(noTargets).detail, /לא הוגדרו יעדים/);
});

test("RTL Hebrew copy is clear for guests and hosts", async (t) => {
  await t.test("top-up chip label", () => {
    const label = topUpChipLabel(1200);
    assert.equal(label, `השלמת ההפרש (${formatGiftAmount(1200)})`);
    assert.match(label, HEBREW);
  });

  await t.test("guest badges for completed and over-target gifts", () => {
    const met = guestTargetBadge(giftFundingSnapshot({ targetAmount: 100, fundedAmount: 100 }));
    assert.equal(met?.main, "היעד הושלם · כל שקל נוסף מצטרף לשובר");
    assert.equal(met?.extra, null);
    const over = guestTargetBadge(giftFundingSnapshot({ targetAmount: 100, fundedAmount: 140 }));
    assert.equal(over?.main, "היעד הושלם · כל שקל נוסף מצטרף לשובר");
    assert.equal(over?.extra, `+${formatGiftAmount(40)} מעל היעד`);
    assert.equal(
      guestTargetBadge(giftFundingSnapshot({ targetAmount: 100, fundedAmount: 40 })),
      null,
    );
  });

  await t.test("guest live feedback explains completion and surplus", () => {
    const base = { targetAmount: 1000, fundedAmount: 700 };
    assert.match(
      guestContributionFeedback(previewContribution({ ...base, contributionAmount: 300 })) ?? "",
      /היעד של המתנה יושלם/,
    );
    const over =
      guestContributionFeedback(previewContribution({ ...base, contributionAmount: 450 })) ?? "";
    assert.ok(over.includes(formatGiftAmount(150)));
    assert.match(over, /מצטרף במלואו לשובר המתנה/);
    assert.match(
      guestContributionFeedback(previewContribution({ ...base, contributionAmount: 100 })) ?? "",
      /יישארו/,
    );
  });

  await t.test("host per-gift status lines", () => {
    assert.equal(
      hostGiftFundingStatus(giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 400 })).text,
      `חסרים ${formatGiftAmount(600)} להשלמת היעד`,
    );
    assert.equal(
      hostGiftFundingStatus(giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 1000 })).text,
      "היעד הושלם",
    );
    assert.equal(
      hostGiftFundingStatus(giftFundingSnapshot({ targetAmount: 1000, fundedAmount: 1250 })).text,
      `${formatGiftAmount(250)} מעל היעד — ייכלל בשובר`,
    );
  });

  await t.test("host event summary lines", () => {
    const lines = hostEventFundingLines(
      summarizeEventFunding([
        { targetAmount: 1000, fundedAmount: 400 },
        { targetAmount: 500, fundedAmount: 650 },
      ]),
    );
    assert.ok(lines.headline.includes(formatGiftAmount(1050)));
    assert.ok(lines.headline.includes(formatGiftAmount(1500)));
    assert.ok(lines.detail.includes(`חסרים ${formatGiftAmount(600)} להשלמת כל היעדים`));
    assert.ok(lines.detail.includes(`${formatGiftAmount(150)} מעל היעד — ייכלל בשובר`));
  });
});

test("guest and host screens wire the funding helpers without blocking contributions", () => {
  const guest = readFileSync(new URL("../app/e/[slug]/guest-event-view.tsx", import.meta.url), "utf8");
  assert.match(guest, /GroupFundingHint/);
  assert.match(guest, /onTopUp=\{\(amount\) => selectSuggested\(gift, amount\)\}/);
  const hint = readFileSync(new URL("../app/e/[slug]/group-funding-hint.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(hint, /disabled/);
  const host = readFileSync(
    new URL("../app/host/events/[eventId]/host-dashboard.tsx", import.meta.url),
    "utf8",
  );
  assert.match(host, /<HostEventFundingSummary gifts=\{data\.gifts\} \/>/);
  assert.match(host, /<HostGiftFundingStatus gift=\{gift\} \/>/);
});
