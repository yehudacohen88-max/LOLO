import type {
  CommercialDocumentKind,
  CommercialDocumentLink,
  ReadyCommercialDocumentSettings,
} from "./contract";
import type { VatSplit } from "@/lib/invoices/types";

/**
 * Vendor request / response mappers. They translate the provider-agnostic
 * contract into a vendor payload and read the vendor response back. They do
 * not perform network calls and do not choose a vendor.
 *
 * Morning (Green Invoice) document type codes and iCount doctypes are the
 * vendors' published codes for these document kinds. Amounts and VAT always
 * come from the validated request.
 */

export type MappedDocumentRequest = {
  kind: CommercialDocumentKind;
  amounts: VatSplit;
  settings: ReadyCommercialDocumentSettings;
  description: string;
  customerName: string;
  customerEmail: string | null;
  customerTaxId: string | null;
  idempotencyKey: string;
  link: CommercialDocumentLink | null;
  relatedExternalId: string | null;
};

export type MappedDocumentResponse = {
  externalId: string;
  documentNumber: string;
  pdfUrl: string | null;
};

export interface DocumentVendorMapper {
  readonly vendor: string;
  mapIssueRequest(request: MappedDocumentRequest): Record<string, unknown>;
  mapResponse(response: unknown): MappedDocumentResponse;
}

function text(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return typeof value === "string" ? value.trim() : "";
}

function httpsUrl(value: unknown) {
  const candidate = text(value);
  return /^https:\/\//i.test(candidate) ? candidate : null;
}

const MORNING_TYPE: Record<CommercialDocumentKind, number> = {
  tax_invoice: 305,
  tax_invoice_receipt: 320,
  credit_note: 330,
  receipt: 400,
};

export const morningMapper: DocumentVendorMapper = {
  vendor: "morning",
  mapIssueRequest(request) {
    const isReceipt = request.kind === "receipt" || request.kind === "tax_invoice_receipt";
    return {
      type: MORNING_TYPE[request.kind],
      lang: "he",
      currency: request.settings.currency,
      vatType: 0,
      description: request.description,
      client: {
        name: request.customerName,
        emails: request.customerEmail ? [request.customerEmail] : [],
        taxId: request.customerTaxId ?? undefined,
      },
      income: [
        {
          description: request.description,
          quantity: 1,
          price: request.settings.vatIncluded ? request.amounts.gross : request.amounts.net,
          currency: request.settings.currency,
          vatRate: request.settings.vatRatePercent,
        },
      ],
      payment: isReceipt
        ? [{ type: 3, price: request.amounts.gross, currency: request.settings.currency }]
        : undefined,
      linkedDocumentIds: request.relatedExternalId ? [request.relatedExternalId] : undefined,
      remarks: request.link ? `${request.link.referenceType}:${request.link.referenceId}` : undefined,
      externalIdempotencyKey: request.idempotencyKey,
    };
  },
  mapResponse(response) {
    const row = (response ?? {}) as Record<string, unknown>;
    const url = (row.url ?? {}) as Record<string, unknown>;
    return {
      externalId: text(row.id),
      documentNumber: text(row.number),
      pdfUrl: httpsUrl(url.origin) ?? httpsUrl(url.he) ?? httpsUrl(row.url),
    };
  },
};

const ICOUNT_DOCTYPE: Record<CommercialDocumentKind, string> = {
  receipt: "receipt",
  tax_invoice: "invoice",
  tax_invoice_receipt: "invrec",
  credit_note: "refund",
};

export const icountMapper: DocumentVendorMapper = {
  vendor: "icount",
  mapIssueRequest(request) {
    return {
      doctype: ICOUNT_DOCTYPE[request.kind],
      lang: "he",
      currency_code: request.settings.currency,
      client_name: request.customerName,
      email: request.customerEmail ?? undefined,
      vat_id: request.customerTaxId ?? undefined,
      tax_exempt: request.settings.vatRatePercent === 0,
      items: [
        {
          description: request.description,
          quantity: 1,
          unitprice: request.settings.vatIncluded ? request.amounts.gross : request.amounts.net,
          tax_rate: request.settings.vatRatePercent,
        },
      ],
      based_on: request.relatedExternalId ?? undefined,
      comment: request.link ? `${request.link.referenceType}:${request.link.referenceId}` : undefined,
      idempotency_key: request.idempotencyKey,
    };
  },
  mapResponse(response) {
    const row = (response ?? {}) as Record<string, unknown>;
    return {
      externalId: text(row.doc_id) || text(row.docnum),
      documentNumber: text(row.docnum),
      pdfUrl: httpsUrl(row.doc_url) ?? httpsUrl(row.pdf_link),
    };
  },
};

/** Generic REST / webhook shape for any other Israeli invoicing provider. */
export const genericMapper: DocumentVendorMapper = {
  vendor: "generic",
  mapIssueRequest(request) {
    return {
      documentKind: request.kind,
      idempotencyKey: request.idempotencyKey,
      currency: request.settings.currency,
      vatRatePercent: request.settings.vatRatePercent,
      vatIncluded: request.settings.vatIncluded,
      amountNet: request.amounts.net,
      amountVat: request.amounts.vat,
      amountGross: request.amounts.gross,
      description: request.description,
      customer: {
        name: request.customerName,
        email: request.customerEmail,
        taxId: request.customerTaxId,
      },
      issuer: {
        legalName: request.settings.businessLegalName,
        businessNumber: request.settings.businessNumber,
      },
      link: request.link,
      relatedExternalId: request.relatedExternalId,
    };
  },
  mapResponse(response) {
    const row = (response ?? {}) as Record<string, unknown>;
    return {
      externalId: text(row.externalId) || text(row.id),
      documentNumber: text(row.documentNumber) || text(row.number),
      pdfUrl: httpsUrl(row.pdfUrl) ?? httpsUrl(row.pdf_url),
    };
  },
};

export const DOCUMENT_VENDOR_MAPPERS: Record<string, DocumentVendorMapper> = {
  generic: genericMapper,
  morning: morningMapper,
  "green-invoice": morningMapper,
  greeninvoice: morningMapper,
  icount: icountMapper,
};
