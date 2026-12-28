import { createHash } from "node:crypto";
import { splitVat } from "@/lib/invoices/render";
import { DocumentConfigError, assertDocumentSettings } from "@/lib/invoices/settings";
import type { DocumentSettings, VatSplit } from "@/lib/invoices/types";

/**
 * Provider-agnostic Israeli invoicing adapter contract.
 *
 * Covers the three commercial documents LOLO needs:
 * - receipt: a guest's payment toward a group gift,
 * - tax_invoice / tax_invoice_receipt: LOLO's commission charged to a store,
 * - credit_note: a refund credit linked to an earlier document.
 *
 * Nothing here picks a vendor. Vendor-specific request/response shapes live in
 * mappers.ts. VAT rate, VAT treatment and currency always come from
 * platform_settings; a missing value refuses the document. No rate, currency
 * or business term is ever defaulted here.
 */

export const COMMERCIAL_DOCUMENT_KINDS = [
  "receipt",
  "tax_invoice",
  "tax_invoice_receipt",
  "credit_note",
] as const;
export type CommercialDocumentKind = (typeof COMMERCIAL_DOCUMENT_KINDS)[number];

export type CommercialDocumentPurpose =
  | "guest_payment_receipt"
  | "store_commission_invoice"
  | "refund_credit_note";

export type CommercialDocumentSettings = DocumentSettings & {
  /** Issuer legal name. Optional column today; when supplied it must be non-empty. */
  businessLegalName?: string | null;
  /** Issuer business / VAT number (ח.פ / ע.מ). Optional column today. */
  businessNumber?: string | null;
};

export type ReadyCommercialDocumentSettings = {
  vatRatePercent: number;
  vatIncluded: boolean;
  currency: string;
  businessLegalName: string | null;
  businessNumber: string | null;
};

export type CommercialDocumentParty = {
  name: string;
  email?: string | null;
  taxId?: string | null;
};

export type CommercialDocumentLink = {
  /** Internal reference: order id, redemption id, settlement id or refund id. */
  referenceType: "order" | "redemption" | "settlement" | "refund" | "voucher";
  referenceId: string;
};

export type IssueCommercialDocumentInput = {
  kind: Exclude<CommercialDocumentKind, "credit_note">;
  purpose: CommercialDocumentPurpose;
  /** Caller-stable key. The same key always maps to the same external document. */
  idempotencyKey: string;
  /** Amount as charged / invoiced, before VAT split. */
  amount: number;
  description: string;
  customer: CommercialDocumentParty;
  link: CommercialDocumentLink;
  settings: CommercialDocumentSettings;
};

export type CreditCommercialDocumentInput = {
  idempotencyKey: string;
  original: Pick<
    CommercialDocumentRecord,
    "externalId" | "documentNumber" | "kind" | "amounts" | "currency" | "link"
  >;
  /** Partial refunds are allowed; must not exceed the original gross. */
  amount: number;
  reason: string;
  settings: CommercialDocumentSettings;
};

export type CancelCommercialDocumentInput = {
  idempotencyKey: string;
  original: Pick<CommercialDocumentRecord, "externalId" | "documentNumber" | "kind">;
  reason: string;
};

export type CommercialDocumentRecord = {
  provider: string;
  kind: CommercialDocumentKind;
  idempotencyKey: string;
  externalId: string;
  /** Provider document number shown to the customer / accountant. */
  documentNumber: string;
  pdfUrl: string | null;
  status: "issued" | "cancelled";
  currency: string;
  vatRatePercent: number;
  vatIncluded: boolean;
  amounts: VatSplit;
  link: CommercialDocumentLink | null;
  relatedExternalId: string | null;
  /** True when no external accounting provider was called. */
  sandbox: boolean;
};

export type CancelCommercialDocumentResult = {
  provider: string;
  externalId: string;
  status: "cancelled";
  creditNote: CommercialDocumentRecord | null;
  sandbox: boolean;
};

export interface CommercialDocumentAdapter {
  readonly name: string;
  /** True when the adapter never opens a network call. */
  readonly sandbox: boolean;
  issue(input: IssueCommercialDocumentInput): Promise<CommercialDocumentRecord>;
  credit(input: CreditCommercialDocumentInput): Promise<CommercialDocumentRecord>;
  cancel(input: CancelCommercialDocumentInput): Promise<CancelCommercialDocumentResult>;
}

export class CommercialDocumentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CommercialDocumentError";
    this.code = code;
  }
}

export function isCommercialDocumentKind(value: unknown): value is CommercialDocumentKind {
  return (
    typeof value === "string" && (COMMERCIAL_DOCUMENT_KINDS as readonly string[]).includes(value)
  );
}

/**
 * Fail closed on missing VAT / currency / business settings. Reuses the
 * existing document settings rule (no invented VAT rate, treatment or
 * currency). The default document kind is not required here because the
 * caller names the commercial kind explicitly.
 */
export function assertCommercialDocumentSettings(
  settings: CommercialDocumentSettings,
): ReadyCommercialDocumentSettings {
  let ready;
  try {
    ready = assertDocumentSettings({ ...settings, documentKind: settings.documentKind ?? "receipt" });
  } catch (error) {
    if (error instanceof DocumentConfigError) {
      throw new CommercialDocumentError("document_settings_missing", error.message);
    }
    throw error;
  }
  const legalName =
    settings.businessLegalName == null ? null : String(settings.businessLegalName).trim();
  const businessNumber =
    settings.businessNumber == null ? null : String(settings.businessNumber).trim();
  if (settings.businessLegalName !== undefined && !legalName) {
    throw new CommercialDocumentError(
      "business_settings_missing",
      "חסרה הגדרה: שם העסק המנפיק. לא הופק מסמך.",
    );
  }
  if (settings.businessNumber !== undefined && !businessNumber) {
    throw new CommercialDocumentError(
      "business_settings_missing",
      "חסרה הגדרה: מספר העסק המנפיק. לא הופק מסמך.",
    );
  }
  return {
    vatRatePercent: ready.vatRatePercent,
    vatIncluded: ready.vatIncluded,
    currency: ready.currency,
    businessLegalName: legalName || null,
    businessNumber: businessNumber || null,
  };
}

export function assertIdempotencyKey(key: string) {
  const value = (key ?? "").trim();
  if (!/^[A-Za-z0-9:_.\-]{8,200}$/.test(value)) {
    throw new CommercialDocumentError(
      "idempotency_key_invalid",
      "מפתח מניעת כפילות חסר או לא תקין. לא הופק מסמך.",
    );
  }
  return value;
}

export function assertPositiveAmount(amount: number) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new CommercialDocumentError("amount_invalid", "סכום המסמך אינו תקין. לא הופק מסמך.");
  }
  return amount;
}

export function splitCommercialVat(
  amount: number,
  settings: ReadyCommercialDocumentSettings,
): VatSplit {
  return splitVat(assertPositiveAmount(amount), settings.vatRatePercent, settings.vatIncluded);
}

/** Deterministic sandbox identifier derived from provider + operation + key. */
export function deterministicSandboxId(provider: string, operation: string, key: string) {
  const digest = createHash("sha256").update(`${provider}|${operation}|${key}`).digest("hex");
  return `sbx-${operation}-${digest.slice(0, 20)}`;
}

export function deterministicSandboxNumber(provider: string, operation: string, key: string) {
  const digest = createHash("sha256").update(`num|${provider}|${operation}|${key}`).digest("hex");
  return String(parseInt(digest.slice(0, 8), 16) % 900000 + 100000);
}
