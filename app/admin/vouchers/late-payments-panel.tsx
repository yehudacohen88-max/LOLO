import Link from "next/link";
import { listLatePaymentExceptions } from "@/lib/vouchers/late-payment-exceptions";
import { loadAdminLatePaymentReconciliations } from "@/lib/vouchers/reconciliation-load";
import {
  adminLatePaymentBadge,
  formatReconciliationMoney,
} from "@/lib/vouchers/reconciliation";
import ExceptionsQueue from "./exceptions-queue";

/** Admin overview of late-payment exceptions and issued vouchers with post-issuance payments. */
export default async function AdminLatePaymentsPanel() {
  let exceptions: Awaited<ReturnType<typeof listLatePaymentExceptions>> = {
    ready: false,
    items: [],
  };
  let rows: Awaited<ReturnType<typeof loadAdminLatePaymentReconciliations>> = [];
  try {
    [exceptions, rows] = await Promise.all([
      listLatePaymentExceptions(),
      loadAdminLatePaymentReconciliations(),
    ]);
  } catch (error) {
    console.error("[LOLO] admin voucher reconciliation", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }

  if (exceptions.items.length === 0 && rows.length === 0) {
    return null;
  }

  return (
    <section
      className="mt-6 rounded-3xl border border-amber-300 bg-amber-50 p-5"
      data-admin-late-payments={exceptions.items.length || rows.length}
    >
      <h2 className="text-lg font-bold">חריגי תשלומים מאוחרים (אחרי הנפקת שובר יחיד)</h2>
      <p className="mt-1 text-sm text-muted">
        לא מונפק שובר שני לאותה מתנה, ולא נשאר כסף ללא שיוך. כל תשלום שאושר באיחור נכנס
        למסלול בדיקה ואישור לפני החזר חי.
      </p>

      {exceptions.items.length > 0 ? <ExceptionsQueue items={exceptions.items} /> : null}

      {exceptions.items.length === 0 && rows.length > 0 ? (
        <ul className="mt-3 flex flex-col gap-2">
          {rows.map((row) => (
            <li key={row.eventId + "-" + row.giftId} className="rounded-2xl bg-white px-4 py-3 text-sm">
              <span className="inline-flex rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-900">
                {adminLatePaymentBadge(row)}
              </span>
              <p className="mt-2 font-semibold">
                {row.giftTitle} · {row.eventTitle || "אירוע"}
                {row.storeName ? " · " + row.storeName : ""}
              </p>
              <p className="mt-1 text-muted">
                שולם {formatReconciliationMoney(row.totalPaidAmount)} · בשובר{" "}
                {formatReconciliationMoney(row.voucheredAmount)} ·{" "}
                {row.lateOrdersCount.toLocaleString("he-IL")} השתתפויות אחרי ההנפקה
              </p>
              <Link
                href={"/admin/events/" + encodeURIComponent(row.eventId)}
                className="mt-2 inline-flex font-semibold text-brand"
              >
                פרטי האירוע
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
