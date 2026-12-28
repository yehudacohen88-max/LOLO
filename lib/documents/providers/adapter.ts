import {
  CommercialDocumentError,
  assertCommercialDocumentSettings,
  assertIdempotencyKey,
  assertPositiveAmount,
  deterministicSandboxId,
  deterministicSandboxNumber,
  splitCommercialVat,
  type CancelCommercialDocumentInput,
  type CancelCommercialDocumentResult,
  type CommercialDocumentAdapter,
  type CommercialDocumentRecord,
  type CreditCommercialDocumentInput,
  type IssueCommercialDocumentInput,
} from "./contract";
import {
  fingerprintOf,
  ledgerKey,
  replayOrNull,
  type CommercialDocumentLedger,
  MemoryCommercialDocumentLedger,
} from "./ledger";
import type { DocumentVendorMapper, MappedDocumentRequest } from "./mappers";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type AdapterTransport = {
  /** sandbox: deterministic, no network. live: external call, only when explicitly enabled. */
  mode: "sandbox" | "live";
  baseUrl?: string;
  apiKey?: string;
  fetchImpl?: FetchLike;
};

function clean(value: string | null | undefined) {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

type CancelMarker = { fingerprint: string };

/**
 * One adapter implementation shared by the sandbox and the HTTP transport.
 * Sandbox mode is deterministic and never opens a socket. Live mode is only
 * constructed when LOLO_LIVE_DOCUMENTS_ENABLED is exactly "true" and the
 * provider credentials exist; otherwise the factory fails closed.
 */
export class MappedCommercialDocumentAdapter implements CommercialDocumentAdapter {
  readonly name: string;
  readonly sandbox: boolean;
  private readonly mapper: DocumentVendorMapper;
  private readonly ledger: CommercialDocumentLedger;
  private readonly transport: AdapterTransport;
  private readonly cancellations = new Map<string, CancelMarker>();
  networkCalls = 0;

  constructor(input: {
    name: string;
    mapper: DocumentVendorMapper;
    ledger?: CommercialDocumentLedger;
    transport: AdapterTransport;
  }) {
    this.name = input.name;
    this.mapper = input.mapper;
    this.ledger = input.ledger ?? new MemoryCommercialDocumentLedger();
    this.transport = input.transport;
    this.sandbox = input.transport.mode === "sandbox";
  }

  private async deliver(
    operation: "issue" | "credit",
    request: MappedDocumentRequest,
  ): Promise<{ externalId: string; documentNumber: string; pdfUrl: string | null }> {
    if (this.transport.mode === "sandbox") {
      const externalId = deterministicSandboxId(this.name, operation, request.idempotencyKey);
      return {
        externalId,
        documentNumber: `SBX-${deterministicSandboxNumber(this.name, operation, request.idempotencyKey)}`,
        pdfUrl: `sandbox://lolo/documents/${externalId}.pdf`,
      };
    }
    const fetchImpl = this.transport.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    if (!this.transport.baseUrl || !this.transport.apiKey || !fetchImpl) {
      throw new CommercialDocumentError(
        "document_provider_not_configured",
        "ספק המסמכים אינו מוגדר. לא הופק מסמך.",
      );
    }
    this.networkCalls += 1;
    const response = await fetchImpl(this.transport.baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.transport.apiKey}`,
        "idempotency-key": request.idempotencyKey,
      },
      body: JSON.stringify(this.mapper.mapIssueRequest(request)),
    });
    if (!response.ok) {
      throw new CommercialDocumentError(
        "document_provider_failed",
        `ספק המסמכים החזיר שגיאה (${response.status}).`,
      );
    }
    const mapped = this.mapper.mapResponse(await response.json());
    if (!mapped.externalId) {
      throw new CommercialDocumentError(
        "document_provider_response_invalid",
        "תשובת ספק המסמכים לא כללה מזהה מסמך.",
      );
    }
    return mapped;
  }

  async issue(input: IssueCommercialDocumentInput): Promise<CommercialDocumentRecord> {
    const settings = assertCommercialDocumentSettings(input.settings);
    const key = assertIdempotencyKey(input.idempotencyKey);
    const amounts = splitCommercialVat(input.amount, settings);
    if (!["receipt", "tax_invoice", "tax_invoice_receipt"].includes(input.kind)) {
      throw new CommercialDocumentError("kind_invalid", "מסמך זיכוי מופק רק דרך פעולת זיכוי.");
    }
    const fingerprint = fingerprintOf({
      kind: input.kind,
      amount: amounts.gross,
      currency: settings.currency,
      link: input.link,
    });
    const rowKey = ledgerKey(this.name, "issue", key);
    const replay = await replayOrNull(this.ledger, rowKey, fingerprint);
    if (replay) {
      return replay;
    }
    const delivered = await this.deliver("issue", {
      kind: input.kind,
      amounts,
      settings,
      description: input.description,
      customerName: input.customer.name,
      customerEmail: clean(input.customer.email),
      customerTaxId: clean(input.customer.taxId),
      idempotencyKey: key,
      link: input.link,
      relatedExternalId: null,
    });
    const record: CommercialDocumentRecord = {
      provider: this.name,
      kind: input.kind,
      idempotencyKey: key,
      externalId: delivered.externalId,
      documentNumber: delivered.documentNumber,
      pdfUrl: delivered.pdfUrl,
      status: "issued",
      currency: settings.currency,
      vatRatePercent: settings.vatRatePercent,
      vatIncluded: settings.vatIncluded,
      amounts,
      link: input.link,
      relatedExternalId: null,
      sandbox: this.sandbox,
    };
    await this.ledger.put(rowKey, fingerprint, record);
    return record;
  }

  async credit(input: CreditCommercialDocumentInput): Promise<CommercialDocumentRecord> {
    const settings = assertCommercialDocumentSettings(input.settings);
    const key = assertIdempotencyKey(input.idempotencyKey);
    const amount = assertPositiveAmount(input.amount);
    if (input.original.kind === "credit_note") {
      throw new CommercialDocumentError("kind_invalid", "אי אפשר לזכות מסמך זיכוי.");
    }
    if (settings.currency !== input.original.currency) {
      throw new CommercialDocumentError("currency_mismatch", "מטבע הזיכוי שונה ממטבע המסמך המקורי.");
    }
    if (Math.round(amount * 100) > Math.round(input.original.amounts.gross * 100)) {
      throw new CommercialDocumentError("credit_exceeds_original", "סכום הזיכוי גבוה מסכום המסמך המקורי.");
    }
    // The credit note carries the VAT split of the credited amount, using the
    // configured rate and treatment. Partial credits are allowed.
    const amounts = splitCommercialVat(amount, settings);
    const fingerprint = fingerprintOf({
      original: input.original.externalId,
      amount: amounts.gross,
      currency: settings.currency,
    });
    const rowKey = ledgerKey(this.name, "credit", key);
    const replay = await replayOrNull(this.ledger, rowKey, fingerprint);
    if (replay) {
      return replay;
    }
    const link = input.original.link ?? null;
    const delivered = await this.deliver("credit", {
      kind: "credit_note",
      amounts,
      settings,
      description: input.reason,
      customerName: "",
      customerEmail: null,
      customerTaxId: null,
      idempotencyKey: key,
      link,
      relatedExternalId: input.original.externalId,
    });
    const record: CommercialDocumentRecord = {
      provider: this.name,
      kind: "credit_note",
      idempotencyKey: key,
      externalId: delivered.externalId,
      documentNumber: delivered.documentNumber,
      pdfUrl: delivered.pdfUrl,
      status: "issued",
      currency: settings.currency,
      vatRatePercent: settings.vatRatePercent,
      vatIncluded: settings.vatIncluded,
      amounts,
      link,
      relatedExternalId: input.original.externalId,
      sandbox: this.sandbox,
    };
    await this.ledger.put(rowKey, fingerprint, record);
    return record;
  }

  async cancel(input: CancelCommercialDocumentInput): Promise<CancelCommercialDocumentResult> {
    const key = assertIdempotencyKey(input.idempotencyKey);
    const originalId = clean(input.original.externalId);
    if (!originalId) {
      throw new CommercialDocumentError("original_missing", "לא צוין מסמך לביטול.");
    }
    const fingerprint = fingerprintOf({ original: originalId });
    const rowKey = ledgerKey(this.name, "cancel", key);
    const existing = this.cancellations.get(rowKey);
    if (existing && existing.fingerprint !== fingerprint) {
      throw new CommercialDocumentError(
        "idempotency_conflict",
        "מפתח מניעת הכפילות כבר שימש לביטול מסמך אחר.",
      );
    }
    if (!existing) {
      this.cancellations.set(rowKey, { fingerprint });
    }
    return {
      provider: this.name,
      externalId: originalId,
      status: "cancelled",
      creditNote: null,
      sandbox: this.sandbox,
    };
  }
}
