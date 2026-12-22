import { createDocumentProvider } from "@/lib/invoices/providers";
import { creditDocument, issueOrderDocument } from "@/lib/invoices/service";
import { DocumentConfigError } from "@/lib/invoices/settings";
import type {
  DocumentOrder,
  DocumentProvider,
  DocumentSettings,
  DocumentStore,
  StoredDocument,
} from "@/lib/invoices/types";
import {
  sendContributionNotice,
  sendPurchaseNotice,
  sendVoucherIssuedNotice,
  sendVoucherRedeemedNotice,
  type NotificationDeps,
} from "./send";
import type { NotifyResult } from "./types";

export type SafeNotificationOutcome =
  | { ok: true; result: NotifyResult }
  | { ok: false; error: string };

export type SafeDocumentOutcome =
  | { status: "issued"; document: StoredDocument; idempotent: boolean }
  | { status: "credited"; document: StoredDocument; idempotent: boolean }
  | { status: "skipped"; reason: "settings_unconfigured" | "order_not_found" | "no_open_document"; detail?: string }
  | { status: "failed"; error: string };

export type PaymentCompletedDeps = {
  notifications: NotificationDeps;
  loadHostEmail?: (orderId: string) => Promise<string>;
  documents?: {
    store: DocumentStore;
    provider?: DocumentProvider;
    env?: Record<string, string | undefined>;
    loadOrder: (orderId: string) => Promise<DocumentOrder | null>;
    loadSettings: () => Promise<DocumentSettings>;
  };
  onError?: (stage: string, error: unknown) => void;
};

export type RefundRecordedDeps = {
  notifications: NotificationDeps;
  documents?: {
    store: DocumentStore;
    provider?: DocumentProvider;
    env?: Record<string, string | undefined>;
    loadOrder?: (orderId: string) => Promise<DocumentOrder | null>;
  };
  onError?: (stage: string, error: unknown) => void;
};

export type VoucherEventDeps = {
  notifications: NotificationDeps;
  loadHostEmail?: (entityId: string) => Promise<string>;
  onError?: (stage: string, error: unknown) => void;
};

export type PaymentCompletedEffects = {
  purchaseNotification: SafeNotificationOutcome;
  hostNotification: SafeNotificationOutcome;
  document: SafeDocumentOutcome;
};

export type RefundRecordedEffects = {
  refundNotification: SafeNotificationOutcome;
  creditDocument: SafeDocumentOutcome;
};

export type VoucherIssuedEffects = {
  voucherNotification: SafeNotificationOutcome;
};

export type VoucherRedeemedEffects = {
  redemptionNotification: SafeNotificationOutcome;
};

function shortError(error: unknown) {
  const message = error instanceof Error && error.message ? error.message : "unknown";
  return message.replace(/\s+/g, " ").trim().slice(0, 300);
}

function reportError(
  onError: ((stage: string, error: unknown) => void) | undefined,
  stage: string,
  error: unknown,
) {
  if (onError) {
    onError(stage, error);
    return;
  }
  console.error(`[LOLO] ${stage}`, { message: shortError(error) });
}

async function runNotificationSafely(
  stage: string,
  fn: () => Promise<NotifyResult>,
  onError?: (stage: string, error: unknown) => void,
): Promise<SafeNotificationOutcome> {
  try {
    const result = await fn();
    return { ok: true, result };
  } catch (error) {
    reportError(onError, stage, error);
    return { ok: false, error: shortError(error) };
  }
}

/**
 * Payment completed side effects (simulated-only, fail-safe, idempotent):
 * 1. Guest purchase confirmation notification (if wantsConfirmation & recipient exist)
 * 2. Host contribution update notification (if host email is linked)
 * 3. Simulated watermarked order document (only if VAT/kind/currency are configured;
 *    never invents missing commercial settings and never fails the payment)
 */
export async function onPaymentCompleted(
  orderId: string,
  deps: PaymentCompletedDeps,
): Promise<PaymentCompletedEffects> {
  const purchaseNotification = await runNotificationSafely(
    "payment.purchase_notification",
    async () => {
      const notice = deps.notifications.loadPurchase
        ? await deps.notifications.loadPurchase(orderId)
        : null;
      if (!notice) {
        throw new Error("ההזמנה לא נמצאה.");
      }
      return sendPurchaseNotice(notice, "purchase_confirmed", deps.notifications);
    },
    deps.onError,
  );

  const hostNotification = await runNotificationSafely(
    "payment.host_notification",
    async () => {
      const recipient = deps.loadHostEmail ? await deps.loadHostEmail(orderId) : "";
      if (!recipient) {
        return { skipped: true, reason: "missing_recipient", messages: [] };
      }
      const notice = deps.notifications.loadPurchase
        ? await deps.notifications.loadPurchase(orderId)
        : null;
      if (!notice) {
        throw new Error("ההזמנה לא נמצאה.");
      }
      return sendContributionNotice(notice, recipient, deps.notifications);
    },
    deps.onError,
  );

  let documentOutcome: SafeDocumentOutcome = {
    status: "skipped",
    reason: "settings_unconfigured",
  };
  if (deps.documents) {
    try {
      const order = await deps.documents.loadOrder(orderId);
      if (!order) {
        documentOutcome = { status: "skipped", reason: "order_not_found" };
      } else {
        const settings = await deps.documents.loadSettings();
        const provider = deps.documents.provider ?? createDocumentProvider(deps.documents.env);
        const existing =
          settings.documentKind != null
            ? await deps.documents.store.findOpen(order.id, settings.documentKind)
            : null;
        if (existing) {
          documentOutcome = { status: "issued", document: existing, idempotent: true };
        } else {
          const issued = await issueOrderDocument(order, settings, {
            store: deps.documents.store,
            provider,
          });
          documentOutcome = { status: "issued", document: issued, idempotent: false };
        }
      }
    } catch (error) {
      if (error instanceof DocumentConfigError) {
        documentOutcome = {
          status: "skipped",
          reason: "settings_unconfigured",
          detail: error.message,
        };
      } else {
        reportError(deps.onError, "payment.document_issue", error);
        documentOutcome = { status: "failed", error: shortError(error) };
      }
    }
  }

  return {
    purchaseNotification,
    hostNotification,
    document: documentOutcome,
  };
}

/**
 * Demo refund side effects (simulated-only, fail-safe, idempotent):
 * 1. Guest refund notification (if wantsConfirmation & recipient exist)
 * 2. Simulated credit document cancelling the open receipt/invoice if one exists
 */
export async function onRefundRecorded(
  orderId: string,
  deps: RefundRecordedDeps,
): Promise<RefundRecordedEffects> {
  const refundNotification = await runNotificationSafely(
    "refund.guest_notification",
    async () => {
      const notice = deps.notifications.loadPurchase
        ? await deps.notifications.loadPurchase(orderId)
        : null;
      if (!notice) {
        throw new Error("ההזמנה לא נמצאה.");
      }
      return sendPurchaseNotice(notice, "refund", deps.notifications);
    },
    deps.onError,
  );

  let creditOutcome: SafeDocumentOutcome = {
    status: "skipped",
    reason: "no_open_document",
  };
  if (deps.documents) {
    try {
      const existingDocs = await deps.documents.store.list({ limit: 20, orderId });
      const existingCredit = existingDocs.find((doc) => doc.kind === "credit");
      if (existingCredit) {
        creditOutcome = { status: "credited", document: existingCredit, idempotent: true };
      } else {
        const open = await deps.documents.store.findOpenByOrder(orderId);
        if (!open) {
          creditOutcome = { status: "skipped", reason: "no_open_document" };
        } else {
          const provider = deps.documents.provider ?? createDocumentProvider(deps.documents.env);
          const order = deps.documents.loadOrder ? await deps.documents.loadOrder(orderId) : null;
          const credit = await creditDocument(open.id, {
            store: deps.documents.store,
            provider,
            order,
          });
          creditOutcome = { status: "credited", document: credit, idempotent: false };
        }
      }
    } catch (error) {
      reportError(deps.onError, "refund.document_credit", error);
      creditOutcome = { status: "failed", error: shortError(error) };
    }
  }

  return {
    refundNotification,
    creditDocument: creditOutcome,
  };
}

/**
 * Voucher issued side effect (simulated-only, fail-safe, idempotent):
 * Sends simulated voucher_issued notification to linked host email if present.
 */
export async function onVoucherIssued(
  voucherId: string,
  deps: VoucherEventDeps,
): Promise<VoucherIssuedEffects> {
  const voucherNotification = await runNotificationSafely(
    "voucher.issued_notification",
    async () => {
      const recipient = deps.loadHostEmail ? await deps.loadHostEmail(voucherId) : "";
      if (!recipient) {
        return { skipped: true, reason: "missing_recipient", messages: [] };
      }
      const notice = deps.notifications.loadVoucher
        ? await deps.notifications.loadVoucher(voucherId)
        : null;
      if (!notice) {
        throw new Error("השובר לא נמצא.");
      }
      return sendVoucherIssuedNotice(notice, recipient, deps.notifications);
    },
    deps.onError,
  );
  return { voucherNotification };
}

/**
 * Voucher redeemed side effect (simulated-only, fail-safe, idempotent):
 * Sends simulated voucher_redeemed notification to linked host email if present.
 */
export async function onVoucherRedeemed(
  redemptionId: string,
  deps: VoucherEventDeps,
): Promise<VoucherRedeemedEffects> {
  const redemptionNotification = await runNotificationSafely(
    "voucher.redeemed_notification",
    async () => {
      const recipient = deps.loadHostEmail ? await deps.loadHostEmail(redemptionId) : "";
      if (!recipient) {
        return { skipped: true, reason: "missing_recipient", messages: [] };
      }
      const notice = deps.notifications.loadRedemption
        ? await deps.notifications.loadRedemption(redemptionId)
        : null;
      if (!notice) {
        throw new Error("המימוש לא נמצא.");
      }
      return sendVoucherRedeemedNotice(notice, recipient, deps.notifications);
    },
    deps.onError,
  );
  return { redemptionNotification };
}
