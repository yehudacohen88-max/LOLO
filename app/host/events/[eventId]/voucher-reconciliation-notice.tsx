import { loadEventVoucherReconciliation } from "@/lib/vouchers/reconciliation-load";
import { hostLatePaymentNotice } from "@/lib/vouchers/reconciliation";
import styles from "./voucher-reconciliation-notice.module.css";

/**
 * Host-only notice: paid contributions that arrived after the gift's store
 * voucher was issued. Read-only. It never changes a voucher.
 */
export default async function VoucherReconciliationNotice({ eventId }: { eventId: string }) {
  let items: Awaited<ReturnType<typeof loadEventVoucherReconciliation>> = [];
  try {
    items = await loadEventVoucherReconciliation(eventId);
  } catch (error) {
    console.error("[LOLO] voucher reconciliation", {
      message: error instanceof Error ? error.message : "unknown",
    });
    return null;
  }
  const late = items.filter((item) => item.hasLatePayments);
  if (late.length === 0) {
    return null;
  }
  return (
    <div className={styles.notice} role="status" data-voucher-reconciliation="late">
      {late.map((item) => {
        const notice = hostLatePaymentNotice(item);
        if (!notice) {
          return null;
        }
        return (
          <div key={item.giftId} className={styles.item}>
            <p className={styles.title}>{notice.title}</p>
            <p className={styles.gift}>
              {item.giftTitle}
              {item.storeName ? ` · ${item.storeName}` : ""}
              {item.demoOnly ? " · שובר הדגמה" : ""}
            </p>
            <p className={styles.text}>{notice.summary}</p>
            <p className={styles.text}>{notice.unchanged}</p>
          </div>
        );
      })}
    </div>
  );
}
