"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { formatGiftAmount } from "@/lib/guest-draft";
import { formatFundingPercent } from "@/lib/funding/labels";
import {
  methodTermLabel,
  partialTermLabel,
  topupTermLabel,
  validityTermLabel,
  voucherStatusLabel,
} from "@/lib/vouchers/labels";
import { BETA_CLARITY } from "@/app/design/beta-notice";
import { DEMO_VOUCHER_LABEL } from "@/lib/vouchers/demo-funding";
import { visibleHostStores } from "@/app/design/host-stores";
import { userFacingMessage } from "@/app/design/user-error";
import { isGiftContributionsClosed } from "@/lib/vouchers/single-voucher-rules";
import type { HostDashboardGift } from "@/lib/host/dashboard";
import type { VoucherStoreOption } from "@/lib/vouchers/types";

type IssueVoucherPanelProps = {
  eventId: string;
  gift: HostDashboardGift;
  stores: VoucherStoreOption[];
  disabled?: boolean;
};

export default function IssueVoucherPanel({
  eventId,
  gift,
  stores,
  disabled = false,
}: IssueVoucherPanelProps) {
  const router = useRouter();
  const hostStores = visibleHostStores(stores);
  const fixedStore = gift.storeId
    ? hostStores.find((store) => store.id === gift.storeId) ?? null
    : null;
  const [storeId, setStoreId] = useState(fixedStore?.id ?? "");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [closing, setClosing] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [closeAtDraft, setCloseAtDraft] = useState(() => {
    if (!gift.contributionsCloseAt) return "";
    const d = new Date(gift.contributionsCloseAt);
    if (!Number.isFinite(d.getTime())) return "";
    const pad = (n: number) => String(n).padStart(2, "0");
    return (
      d.getFullYear() +
      "-" +
      pad(d.getMonth() + 1) +
      "-" +
      pad(d.getDate()) +
      "T" +
      pad(d.getHours()) +
      ":" +
      pad(d.getMinutes())
    );
  });
  const [toppingUp, setToppingUp] = useState(false);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const shortfall =
    gift.targetAmount != null && gift.targetAmount > gift.paidAmount
      ? Math.round((gift.targetAmount - gift.paidAmount) * 100) / 100
      : 0;
  const [topUpAmount, setTopUpAmount] = useState(shortfall > 0 ? String(shortfall) : "");
  const idempotencyKey = useRef("");
  const topUpKey = useRef("");

  const selected = fixedStore ?? hostStores.find((store) => store.id === storeId) ?? null;
  const needsChoice = !fixedStore;
  const realPaid = gift.realPaidAmount ?? gift.paidAmount;
  const simulatedPaid = gift.simulatedPaidAmount ?? 0;
  const demoIssue = simulatedPaid > 0 && realPaid <= 0;
  const issueAmount = demoIssue ? (gift.demoAvailableAmount ?? 0) : gift.availableAmount;
  const hasActiveVoucher = gift.vouchers.some((v) => v.status !== "CANCELLED");
  const isClosed = isGiftContributionsClosed({
    contributionsClosedAt: gift.contributionsClosedAt,
    contributionsCloseAt: gift.contributionsCloseAt,
  });
  const pendingCount = gift.pendingOrderCount ?? (gift.pendingAmount > 0 ? 1 : 0);
  const hasPending = pendingCount > 0 || gift.pendingAmount > 0;
  const canIssueNow =
    !hasActiveVoucher &&
    isClosed &&
    !hasPending &&
    issueAmount > 0 &&
    (Boolean(fixedStore) || hostStores.length > 0);
  const awaitingStore =
    !hasActiveVoucher && issueAmount > 0 && needsChoice && hostStores.length === 0;

  function openConfirmation() {
    if (disabled || !canIssueNow) {
      return;
    }
    if (!idempotencyKey.current) {
      idempotencyKey.current = crypto.randomUUID();
    }
    setError("");
    setNotice("");
    setOpen(true);
  }

  async function closeContributions() {
    if (disabled || closing || hasActiveVoucher) {
      return;
    }
    setClosing(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(
        "/api/host/events/" + eventId + "/gifts/" + gift.id + "/close-contributions",
        { method: "POST" },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        pendingOrderCount?: number;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "סגירת ההשתתפויות נכשלה.");
      }
      setNotice(
        (payload.pendingOrderCount ?? 0) > 0
          ? "ההשתתפויות נסגרו לאורחים חדשים. ממתינים להכרעה בתשלומים שכבר החלו לפני הנפקת השובר."
          : "ההשתתפויות נסגרו. כעת ניתן להנפיק שובר יחיד למתנה זו.",
      );
      router.refresh();
    } catch (nextError) {
      setError(userFacingMessage(nextError, "סגירת ההשתתפויות נכשלה."));
    } finally {
      setClosing(false);
    }
  }

  async function saveCloseSchedule(nextCloseAt: string | null) {
    if (disabled || scheduling || hasActiveVoucher) {
      return;
    }
    setScheduling(true);
    setError("");
    setNotice("");
    try {
      let iso: string | null = null;
      if (nextCloseAt) {
        const parsed = new Date(nextCloseAt);
        if (!Number.isFinite(parsed.getTime())) {
          throw new Error("מועד הסגירה האוטומטית אינו תקין.");
        }
        iso = parsed.toISOString();
      }
      const response = await fetch(
        "/api/host/events/" + eventId + "/gifts/" + gift.id + "/close-contributions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ closeAt: iso }),
        },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        contributionsCloseAt?: string | null;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "שמירת מועד הסגירה נכשלה.");
      }
      if (!iso) {
        setCloseAtDraft("");
        setNotice("מועד הסגירה האוטומטית בוטל.");
      } else {
        setNotice("נקבע מועד סגירה אוטומטית להשתתפויות. עם הגעת המועד ההשתתפויות ייסגרו אוטומטית.");
      }
      router.refresh();
    } catch (nextError) {
      setError(userFacingMessage(nextError, "שמירת מועד הסגירה נכשלה."));
    } finally {
      setScheduling(false);
    }
  }

  async function submitHostTopUp(exactAmount?: number) {
    if (disabled || toppingUp || hasActiveVoucher) {
      return;
    }
    const parsed = exactAmount ?? Number(topUpAmount);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      setError("יש להזין סכום השלמה גדול מ-0.");
      return;
    }
    if (!topUpKey.current) {
      topUpKey.current = crypto.randomUUID();
    }
    setToppingUp(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(
        "/api/host/events/" + eventId + "/gifts/" + gift.id + "/top-up",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            amount: parsed,
            idempotencyKey: topUpKey.current,
          }),
        },
      );
      const payload = (await response.json()) as {
        ok?: boolean;
        amount?: number;
        error?: string;
      };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "השלמת ההפרש נכשלה.");
      }
      topUpKey.current = "";
      setTopUpOpen(false);
      setNotice("השלמת ההפרש (" + formatGiftAmount(payload.amount ?? parsed) + ") נקלטה ותיכלל בשובר היחיד.");
      router.refresh();
    } catch (nextError) {
      setError(userFacingMessage(nextError, "השלמת ההפרש נכשלה."));
    } finally {
      setToppingUp(false);
    }
  }

  async function issue() {
    if (!selected) {
      setError("יש לבחור בית עסק פעיל.");
      return;
    }
    if (!selected.terms) {
      setError(selected.termsMessage || "תנאי השובר לא הוגדרו, ולכן אי אפשר להנפיק אותו.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/host/events/" + eventId + "/vouchers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          giftId: gift.id,
          storeId: selected.id,
          expectedAmount: issueAmount,
          idempotencyKey: idempotencyKey.current,
          validityDays: selected.terms.validityDays,
          allowPartialRedemption: selected.terms.allowPartialRedemption,
          allowCustomerTopup: selected.terms.allowCustomerTopup,
          redemptionMethod: selected.terms.redemptionMethod,
        }),
      });
      const payload = (await response.json()) as { id?: string; error?: string };
      if (!response.ok || !payload.id) {
        throw new Error(payload.error || "הנפקת השובר נכשלה.");
      }
      router.push("/host/events/" + eventId + "/vouchers/" + payload.id);
      router.refresh();
    } catch (nextError) {
      setError(
        userFacingMessage(nextError, "הנפקת השובר נכשלה. בדקו את החיבור ונסו שוב."),
      );
      setSaving(false);
    }
  }

  return (
    <div className="mt-4 border-t border-border pt-4" data-single-voucher-panel={gift.id}>
      <p className="text-sm text-foreground">
        {demoIssue ? (
          <>
            {DEMO_VOUCHER_LABEL}
            {" · "}
            {formatGiftAmount(simulatedPaid)}
          </>
        ) : (
          <>
            שולם {formatGiftAmount(gift.paidAmount)}
            {" · "}
            בשובר {formatGiftAmount(gift.voucheredAmount)}
            {!hasActiveVoucher ? " · זמין להנפקה " + formatGiftAmount(gift.availableAmount) : ""}
          </>
        )}
      </p>
      <p className="mt-1 text-sm leading-relaxed text-muted">
        {hasActiveVoucher
          ? "הונפק שובר יחיד למתנה זו. לא ניתן להנפיק שובר נוסף לאותה מתנה."
          : isClosed
            ? hasPending
              ? "ההשתתפויות נסגרו. ממתינים להכרעה בכל התשלומים שכבר החלו לפני הנפקת השובר היחיד."
              : "ההשתתפויות נסגרו וההתאמה הכספית מוכנה. ניתן להנפיק שובר יחיד לבית העסק הנבחר."
            : "מונפק שובר אחד בלבד לכל מתנה. לפני ההנפקה יש לסגור את ההשתתפויות (ואפשר להשלים את ההפרש בעצמכם אם חסר)."}
      </p>

      {gift.vouchers.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2">
          {gift.vouchers.map((voucher) => (
            <li key={voucher.id}>
              <Link
                href={"/host/events/" + eventId + "/vouchers/" + voucher.id}
                className="flex items-center justify-between gap-3 rounded-2xl bg-brand-soft/50 px-4 py-3 text-sm"
              >
                <span className="font-semibold">{formatGiftAmount(voucher.amount)}</span>
                <span className="text-end text-muted">
                  {voucher.storeName} · {voucherStatusLabel(voucher.status)} · פתיחת הכרטיס
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}

      {notice ? (
        <p className="mt-3 rounded-2xl bg-emerald-50 px-4 py-3 text-sm font-medium text-emerald-900">
          {notice}
        </p>
      ) : null}
      {error && !open ? <p className="mt-3 text-sm text-brand">{error}</p> : null}

      {!hasActiveVoucher ? (
        <div className="mt-3 flex flex-col gap-2">
          {shortfall > 0 ? (
            <div className="rounded-2xl border border-border bg-neutral-50 p-3" data-host-topup-box="true">
              <p className="text-sm font-semibold text-foreground">
                השלמת הפרש על ידי בעלי השמחה (חסרים {formatGiftAmount(shortfall)})
              </p>
              <p className="mt-1 text-xs text-muted">
                אפשר להשלים את ההפרש ישירות מכאן כדי שכל הסכום ייכלל בשובר היחיד.
              </p>
              {!topUpOpen ? (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={disabled || toppingUp}
                    onClick={() => submitHostTopUp(shortfall)}
                    className="inline-flex h-10 items-center justify-center rounded-full bg-foreground px-4 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {toppingUp
                      ? "משלימים..."
                      : "השלמת ההפרש (" + formatGiftAmount(shortfall) + ")"}
                  </button>
                  <button
                    type="button"
                    disabled={disabled || toppingUp}
                    onClick={() => {
                      setTopUpAmount(String(shortfall));
                      setTopUpOpen(true);
                    }}
                    className="inline-flex h-10 items-center justify-center rounded-full border border-border bg-white px-4 text-sm font-semibold text-foreground disabled:opacity-50"
                  >
                    סכום אחר
                  </button>
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input
                    type="number"
                    min="1"
                    step="1"
                    dir="ltr"
                    aria-label="סכום השלמת הפרש"
                    value={topUpAmount}
                    onChange={(e) => setTopUpAmount(e.target.value)}
                    className="h-10 w-32 rounded-full border border-border bg-white px-3 text-sm"
                  />
                  <button
                    type="button"
                    disabled={disabled || toppingUp}
                    onClick={() => submitHostTopUp()}
                    className="inline-flex h-10 items-center justify-center rounded-full bg-foreground px-4 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {toppingUp ? "משלימים..." : "אישור השלמה"}
                  </button>
                  <button
                    type="button"
                    disabled={toppingUp}
                    onClick={() => setTopUpOpen(false)}
                    className="inline-flex h-10 items-center justify-center rounded-full border border-border bg-white px-3 text-sm font-semibold"
                  >
                    ביטול
                  </button>
                </div>
              )}
            </div>
          ) : null}

          {!isClosed ? (
            <>
              <div className="rounded-2xl border border-border bg-white p-3" data-auto-close-box="true">
                <label className="flex flex-col gap-1 text-xs font-semibold text-foreground">
                  מועד סגירה אוטומטי להשתתפויות
                  <input
                    type="datetime-local"
                    dir="ltr"
                    value={closeAtDraft}
                    onChange={(e) => setCloseAtDraft(e.target.value)}
                    disabled={disabled || scheduling}
                    className="h-10 rounded-xl border border-border bg-white px-3 text-sm font-normal"
                  />
                </label>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={disabled || scheduling || !closeAtDraft}
                    onClick={() => saveCloseSchedule(closeAtDraft)}
                    className="inline-flex h-9 items-center justify-center rounded-full border border-foreground bg-white px-4 text-xs font-semibold text-foreground disabled:opacity-50"
                  >
                    {scheduling ? "שומרים..." : "שמירת מועד סגירה אוטומטי"}
                  </button>
                  {gift.contributionsCloseAt ? (
                    <button
                      type="button"
                      disabled={disabled || scheduling}
                      onClick={() => saveCloseSchedule(null)}
                      className="inline-flex h-9 items-center justify-center rounded-full border border-border bg-white px-3 text-xs font-semibold text-muted disabled:opacity-50"
                    >
                      ביטול מועד
                    </button>
                  ) : null}
                </div>
              </div>
              <button
                type="button"
                onClick={closeContributions}
                disabled={disabled || closing}
                data-close-contributions-btn="true"
                className="inline-flex h-11 w-full items-center justify-center rounded-full border border-foreground bg-white px-5 text-sm font-semibold text-foreground hover:bg-neutral-50 disabled:opacity-50"
              >
                {closing ? "סוגרים השתתפויות..." : "סגירת השתתפויות למתנה"}
              </button>
            </>
          ) : hasPending ? (
            <p className="rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-950">
              ההנפקה ממתינה להכרעה ב-{pendingCount} תשלומים שבתהליך ({formatGiftAmount(gift.pendingAmount)}).
            </p>
          ) : null}
        </div>
      ) : null}

      {!hasActiveVoucher && issueAmount <= 0 ? (
        <p className="mt-3 text-sm text-muted">עדיין אין סכום ששולם להנפקה.</p>
      ) : null}

      {awaitingStore ? (
        <p className="mt-4 rounded-2xl bg-brand-soft px-4 py-3 text-sm font-medium leading-relaxed text-brand">
          {BETA_CLARITY}
        </p>
      ) : !hasActiveVoucher ? (
        <p className="mt-4 rounded-2xl bg-brand-soft px-4 py-3 text-sm font-semibold leading-relaxed text-brand">
          זוהי סביבת התנסות. השובר שיונפק אינו בעל ערך כספי ולא ניתן לממשו בחנות
        </p>
      ) : null}

      {canIssueNow && !open ? (
        <button
          type="button"
          onClick={openConfirmation}
          disabled={disabled}
          className="mt-4 inline-flex h-12 w-full items-center justify-center rounded-full bg-brand px-6 text-base font-semibold text-white hover:bg-brand-hover disabled:cursor-not-allowed disabled:bg-brand/40"
        >
          הנפקת שובר יחיד
        </button>
      ) : null}

      {open ? (
        <section className="mt-4 rounded-3xl border border-brand/30 bg-brand-soft/30 p-4">
          <h3 className="text-base font-bold text-foreground">אישור הנפקת שובר יחיד</h3>
          <p className="mt-2 text-sm font-semibold leading-relaxed text-brand">
            זוהי סביבת התנסות. השובר שיונפק אינו בעל ערך כספי ולא ניתן לממשו בחנות
          </p>
          <p className="mt-3 text-3xl font-bold text-brand">
            {formatGiftAmount(issueAmount)}
          </p>
          {demoIssue ? (
            <p className="mt-1 text-sm font-semibold text-brand">{DEMO_VOUCHER_LABEL}</p>
          ) : null}
          {demoIssue ? null : gift.targetAmount ? (
            <p className="mt-1 text-sm text-muted">
              מתוך יעד {formatGiftAmount(gift.targetAmount)}
              {gift.percentOfTarget != null
                ? " (" + formatFundingPercent(gift.percentOfTarget) + ")"
                : ""}
            </p>
          ) : null}

          {needsChoice ? (
            <label className="mt-4 flex flex-col gap-2 text-sm font-semibold">
              בית עסק למימוש
              <select
                value={storeId}
                onChange={(event) => setStoreId(event.target.value)}
                disabled={saving}
                className="h-12 rounded-2xl border border-border bg-white px-4 font-normal"
              >
                <option value="">בחרו בית עסק</option>
                {hostStores.map((store) => (
                  <option key={store.id} value={store.id}>
                    {store.name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <p className="mt-3 text-sm font-semibold">בית עסק: {fixedStore?.name}</p>
          )}

          {selected?.terms ? (
            <ul className="mt-4 flex flex-col gap-1 rounded-2xl bg-white p-4 text-sm text-muted">
              <li>תוקף: {validityTermLabel(selected.terms)} מההנפקה</li>
              <li>{partialTermLabel(selected.terms)}</li>
              <li>{topupTermLabel(selected.terms)}</li>
              <li>דרך מימוש: {methodTermLabel(selected.terms)}</li>
            </ul>
          ) : selected ? (
            <p className="mt-4 text-sm text-brand">
              {selected.termsMessage || "תנאי השובר לא הוגדרו, ולכן אי אפשר להנפיק אותו."}
            </p>
          ) : (
            <p className="mt-4 text-sm text-muted">בחרו בית עסק כדי לראות את תנאי השובר.</p>
          )}
          <p className="mt-3 text-sm text-muted">
            {demoIssue
              ? DEMO_VOUCHER_LABEL
              : "מונפק שובר אחד בלבד למתנה זו. תשלום חריג שיאושר באיחור יעבור לטיפול חריגים ולא ינפיק שובר נוסף."}
          </p>

          {error ? <p className="mt-3 text-sm text-brand">{error}</p> : null}
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={issue}
              disabled={saving || disabled || !selected?.terms}
              className="inline-flex h-12 flex-1 items-center justify-center rounded-full bg-brand px-5 text-base font-semibold text-white hover:bg-brand-hover disabled:opacity-60"
            >
              {saving ? "מנפיקים..." : "אישור והנפקת שובר יחיד"}
            </button>
            <button
              type="button"
              onClick={() => setOpen(false)}
              disabled={saving}
              className="inline-flex h-12 flex-1 items-center justify-center rounded-full border border-border bg-white px-5 text-base font-semibold"
            >
              ביטול
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
