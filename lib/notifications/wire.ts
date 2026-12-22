import "server-only";
import { createDocumentProvider } from "@/lib/invoices/providers";
import {
  loadDocumentOrder,
  loadDocumentSettings,
  SupabaseDocumentStore,
} from "@/lib/invoices/repository";
import {
  onPaymentCompleted,
  onRefundRecorded,
  onVoucherIssued,
  onVoucherRedeemed,
} from "./events";
import { defaultNotificationDeps } from "./hooks";
import {
  loadOrderHostEmail,
  loadRedemptionHostEmail,
  loadVoucherHostEmail,
} from "./repository";
import { NotificationSchemaMissingError } from "./schema-error";

let docStore: SupabaseDocumentStore | null = null;

function documentStore() {
  docStore ??= new SupabaseDocumentStore();
  return docStore;
}

function logWireError(stage: string, error: unknown) {
  if (error instanceof NotificationSchemaMissingError) {
    return;
  }
  console.error(`[LOLO] ${stage}`, {
    message: error instanceof Error ? error.message : "unknown",
  });
}

export async function triggerPaymentCompletedEffects(orderId: string) {
  try {
    const notifications = await defaultNotificationDeps();
    return await onPaymentCompleted(orderId, {
      notifications,
      loadHostEmail: loadOrderHostEmail,
      documents: {
        store: documentStore(),
        provider: createDocumentProvider(),
        loadOrder: loadDocumentOrder,
        loadSettings: loadDocumentSettings,
      },
      onError: logWireError,
    });
  } catch (error) {
    logWireError("wire.payment_completed", error);
    return null;
  }
}

export async function triggerRefundRecordedEffects(orderId: string) {
  try {
    const notifications = await defaultNotificationDeps();
    return await onRefundRecorded(orderId, {
      notifications,
      documents: {
        store: documentStore(),
        provider: createDocumentProvider(),
        loadOrder: loadDocumentOrder,
      },
      onError: logWireError,
    });
  } catch (error) {
    logWireError("wire.refund_recorded", error);
    return null;
  }
}

export async function triggerVoucherIssuedEffects(voucherId: string) {
  try {
    const notifications = await defaultNotificationDeps();
    return await onVoucherIssued(voucherId, {
      notifications,
      loadHostEmail: loadVoucherHostEmail,
      onError: logWireError,
    });
  } catch (error) {
    logWireError("wire.voucher_issued", error);
    return null;
  }
}

export async function triggerVoucherRedeemedEffects(redemptionId: string) {
  try {
    const notifications = await defaultNotificationDeps();
    return await onVoucherRedeemed(redemptionId, {
      notifications,
      loadHostEmail: loadRedemptionHostEmail,
      onError: logWireError,
    });
  } catch (error) {
    logWireError("wire.voucher_redeemed", error);
    return null;
  }
}
