import { createDocumentProvider } from "./providers";
import { creditDocument, issueOrderDocument } from "./service";
import { assertDocumentSettings } from "./settings";
import type {
  DocumentOrder,
  DocumentProvider,
  DocumentSettings,
  DocumentStore,
  StoredDocument,
} from "./types";

export type DocumentRetryAction = "issue" | "credit";

export type DocumentRetryErrorCode =
  | "not_found"
  | "invalid_state"
  | "no_refund"
  | "no_original_document";

export class DocumentRetryError extends Error {
  readonly code: DocumentRetryErrorCode;
  readonly status: number;

  constructor(code: DocumentRetryErrorCode, message: string, status: number) {
    super(message);
    this.name = "DocumentRetryError";
    this.code = code;
    this.status = status;
  }
}

export type DocumentRetryDeps = {
  store: DocumentStore;
  provider?: DocumentProvider;
  env?: Record<string, string | undefined>;
  loadOrder: (orderId: string) => Promise<DocumentOrder | null>;
  loadSettings: () => Promise<DocumentSettings>;
  hasRecordedRefund: (orderId: string) => Promise<boolean>;
};

export type DocumentRetryResult = {
  document: StoredDocument;
  idempotent: boolean;
};

/**
 * Retries simulated document issuance or credit for an order.
 * Idempotent: returns the existing open document or existing credit without creating duplicates.
 * Never invents VAT/currency/document kind when platform settings are unconfigured.
 * Never calls a live document provider.
 */
export async function retryOrderDocument(
  input: { orderId: string; action: DocumentRetryAction },
  deps: DocumentRetryDeps,
): Promise<DocumentRetryResult> {
  const provider = deps.provider ?? createDocumentProvider(deps.env);
  const order = await deps.loadOrder(input.orderId);
  if (!order) {
    throw new DocumentRetryError("not_found", "ההזמנה לא נמצאה.", 404);
  }

  if (input.action === "issue") {
    if (order.paymentStatus !== "paid") {
      throw new DocumentRetryError(
        "invalid_state",
        "לא ניתן להפיק מסמך להזמנה שלא שולמה.",
        409,
      );
    }
    const settings = await deps.loadSettings();
    const ready = assertDocumentSettings(settings);
    const existing = await deps.store.findOpen(order.id, ready.documentKind);
    if (existing) {
      return { document: existing, idempotent: true };
    }
    const document = await issueOrderDocument(order, settings, {
      store: deps.store,
      provider,
    });
    return { document, idempotent: false };
  }

  const refunded = await deps.hasRecordedRefund(order.id);
  if (!refunded) {
    throw new DocumentRetryError("no_refund", "אין החזר רשום להזמנה זו.", 409);
  }

  const existingDocs = await deps.store.list({ limit: 20, orderId: order.id });
  const existingCredit = existingDocs.find((doc) => doc.kind === "credit");
  if (existingCredit) {
    return { document: existingCredit, idempotent: true };
  }

  const original =
    (await deps.store.findOpenByOrder(order.id)) ??
    existingDocs.find((doc) => doc.kind === "receipt" || doc.kind === "invoice");
  if (!original) {
    throw new DocumentRetryError(
      "no_original_document",
      "לא נמצא מסמך מקור לזיכוי עבור הזמנה זו.",
      404,
    );
  }

  const credit = await creditDocument(original.id, {
    store: deps.store,
    provider,
    order,
  });
  return { document: credit, idempotent: false };
}
