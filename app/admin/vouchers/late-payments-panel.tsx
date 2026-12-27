import Link from "next/link";
import { loadAdminLatePaymentReconciliations } from "@/lib/vouchers/reconciliation-load";
import {
  adminLatePaymentBadge,
  formatReconciliationMoney,
} from "@/lib/vouchers/reconciliation";

/** Admin overview of issued vouchers that received paid contributions after issuance. */
export default async function AdminLatePaymentsPanel() {
  let rows: Awaited<ReturnType<typeof loadAdminLatePaymentReconciliations>> = [];
  try {
    rows = await loadAdminLatePaymentReconciliations();
  } catch (error) {
    console.error("[LOLO] admin voucher reconciliation", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
  if (rows.length === 0) {
    return null;
  }
  return (
    <section
      className="mt-6 rounded-3xl border border-amber-300 bg-amber-50 p-5"
      data-admin-late-payments={rows.length}
    >
      <h2 className="text-lg font-bold">תשלומים שהתקבלו אחרי הנפקת שובר</h2>
      <p className="mt-1 text-sm text-muted">
        סכום השובר שהונפק לא שונה אוטומטית. הרשימה מציגה את ההפרש לטיפול ידני מול המארח ובית העסק.
      </p>
      <ul className="mt-3 flex flex-col gap-2">
        {rows.map((row) => (
          <li key={`${row.eventId}-${row.giftId}`} className="rounded-2xl bg-white px-4 py-3 text-sm">
            <span className="inline-flex rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-900">
              {adminLatePaymentBadge(row)}
            </span>
            <p className="mt-2 font-semibold">
              {row.giftTitle} · {row.eventTitle || "אירוע"}
              {row.storeName ? ` · ${row.storeName}` : ""}
            </p>
            <p className="mt-1 text-muted">
              שולם {formatReconciliationMoney(row.totalPaidAmount)} · בשובר{" "}
              {formatReconciliationMoney(row.voucheredAmount)} ·{" "}
              {row.lateOrdersCount.toLocaleString("he-IL")} השתתפויות אחרי ההנפקה
            </p>
            <Link
              href={`/admin/events/${encodeURIComponent(row.eventId)}`}
              className="mt-2 inline-flex font-semibold text-brand"
            >
              פרטי האירוע
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
