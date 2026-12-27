"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { LatePaymentExceptionItem } from "@/lib/vouchers/late-payment-exceptions";
import {
  latePaymentStatusLabel,
  providerCapabilityLabel,
  type LatePaymentReviewAction,
} from "@/lib/vouchers/single-voucher-rules";
import { formatReconciliationMoney } from "@/lib/vouchers/reconciliation";

export default function ExceptionsQueue({
  items,
}: {
  items: LatePaymentExceptionItem[];
}) {
  const router = useRouter();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  async function submitReview(id: string, action: LatePaymentReviewAction) {
    const note = (notes[id] ?? "").trim();
    if (note.length < 3) {
      setErrorById((prev) => ({
        ...prev,
        [id]: "יש להזין הערת בדיקה (לפחות 3 תווים) לפני אישור או סגירה.",
      }));
      return;
    }
    setBusyId(id);
    setErrorById((prev) => ({ ...prev, [id]: "" }));
    try {
      const response = await fetch("/api/admin/vouchers/exceptions/" + id + "/review", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, reviewNote: note }),
      });
      const payload = (await response.json()) as { ok?: boolean; error?: string };
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error || "עדכון החריג נכשל.");
      }
      router.refresh();
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [id]: err instanceof Error ? err.message : "עדכון החריג נכשל.",
      }));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <ul className="mt-4 flex flex-col gap-3">
      {items.map((item) => {
        const closed =
          item.status === "refund_executed" ||
          item.status === "resolved_manually" ||
          item.status === "dismissed";
        return (
          <li
            key={item.id}
            className="rounded-2xl border border-amber-200 bg-white p-4 text-sm"
            data-exception-status={item.status}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-bold text-foreground">
                {item.giftTitle} · {item.eventTitle}
                {item.storeName ? " · " + item.storeName : ""}
              </p>
              <div className="flex flex-wrap gap-2">
                <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-950">
                  {latePaymentStatusLabel(item.status)}
                </span>
                <span className="rounded-full bg-neutral-100 px-3 py-1 text-xs font-semibold text-neutral-800">
                  {providerCapabilityLabel(item.providerCapability)}
                </span>
              </div>
            </div>
            <p className="mt-2 font-semibold text-foreground">
              סכום חריג: {formatReconciliationMoney(item.amount)} · ספק: {item.paymentProvider}
              {item.voucherCode ? " · שובר קיים: " + item.voucherCode : ""}
            </p>
            <p className="mt-1 text-muted">{item.recommendedAction}</p>
            {item.reviewNote ? (
              <p className="mt-2 rounded-xl bg-neutral-50 px-3 py-2 text-xs text-muted">
                הערת בדיקה: {item.reviewNote}
              </p>
            ) : null}
            {!closed ? (
              <div className="mt-3 flex flex-col gap-2">
                <input
                  type="text"
                  placeholder="הערת בדיקה ואישור (חובה)"
                  value={notes[item.id] ?? ""}
                  onChange={(e) =>
                    setNotes((prev) => ({ ...prev, [item.id]: e.target.value }))
                  }
                  className="h-10 rounded-xl border border-border px-3 text-sm"
                />
                {errorById[item.id] ? (
                  <p className="text-xs text-brand">{errorById[item.id]}</p>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => submitReview(item.id, "approved_for_refund")}
                    className="inline-flex h-9 items-center rounded-full bg-brand px-4 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    אישור להחזר
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => submitReview(item.id, "resolved_manually")}
                    className="inline-flex h-9 items-center rounded-full border border-border bg-white px-4 text-xs font-semibold disabled:opacity-50"
                  >
                    טופל ידנית
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.id}
                    onClick={() => submitReview(item.id, "dismissed")}
                    className="inline-flex h-9 items-center rounded-full border border-border bg-white px-4 text-xs font-semibold text-muted disabled:opacity-50"
                  >
                    סגירה ללא החזר
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
