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
  claimOrReplay,
  fingerprintOf,
  ledgerKey,
  resolveDocumentLedger,
  toDocumentError,
  type CommercialDocumentLedger,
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
  private readonly ledger: CommercialDocumentLedger | undefined;
  private ledgerPromise: Promise<CommercialDocumentLedger> | null = null;
  private readonly transport: AdapterTransport;
  networkCalls = 0;

  constructor(input: {
    name: string;
    mapper: DocumentVendorMapper;
    ledger?: CommercialDocumentLedger;
    transport: AdapterTransport;
  }) {
    this.name = input.name;
    this.mapper = input.mapper;
    this.ledger = input.ledger;
    this.transport = input.transport;
    this.sandbox = input.transport.mode === "sandbox";
  }

  /**
   * The ledger is resolved lazily so construction stays synchronous. Without an
   * explicit ledger the durable default is used (Supabase-backed when
   * configured); in a server / production runtime without durable storage the
   * operation fails closed instead of using process memory.
   */
  private ledgerRef(): Promise<CommercialDocumentLedger> {
    if (!this.ledgerPromise) {
      this.ledgerPromise = resolveDocumentLedger(this.ledger).catch((error) => {
        this.ledgerPromise = null;
        throw error;
      });
    }
    return this.ledgerPromise;
  }

  private async settle(
    ledger: CommercialDocumentLedger,
    key: string,
    fingerprint: string,
    outcome: "complete" | "fail",
    record?: unknown,
  ) {
    try {
      if (outcome === "complete") {
        await ledger.complete(key, fingerprint, record);
      } else {
        await ledger.fail(key, fingerprint);
      }
    } catch (error) {
      throw toDocumentError(error);
    }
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
    const ledger = await this.ledgerRef();
    const claim = await claimOrReplay<CommercialDocumentRecord>(ledger, rowKey, fingerprint);
    if (claim.kind === "replay") {
      return claim.record;
    }
    let delivered;
    try {
      delivered = await this.deliver("issue", {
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
    } catch (error) {
      await this.settle(ledger, rowKey, fingerprint, "fail");
      throw error;
    }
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
    await this.settle(ledger, rowKey, fingerprint, "complete", record);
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
    const ledger = await this.ledgerRef();
    const claim = await claimOrReplay<CommercialDocumentRecord>(ledger, rowKey, fingerprint);
    if (claim.kind === "replay") {
      return claim.record;
    }
    const link = input.original.link ?? null;
    let delivered;
    try {
      delivered = await this.deliver("credit", {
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
    } catch (error) {
      await this.settle(ledger, rowKey, fingerprint, "fail");
      throw error;
    }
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
    await this.settle(ledger, rowKey, fingerprint, "complete", record);
    return record;
  }

  /**
   * Sandbox: deterministic local cancellation, no network.
   * Live: sends a real cancel request to the provider and returns success ONLY
   * when the provider HTTP response explicitly confirms the cancellation with a
   * provider cancellation id. A provider rejection, a non-confirming response,
   * or a vendor without a confirmed live cancel endpoint fails closed.
   */
  async cancel(input: CancelCommercialDocumentInput): Promise<CancelCommercialDocumentResult> {
    const key = assertIdempotencyKey(input.idempotencyKey);
    const originalId = clean(input.original.externalId);
    if (!originalId) {
      throw new CommercialDocumentError("original_missing", "לא צוין מסמך לביטול.");
    }
    const fingerprint = fingerprintOf({ original: originalId });
    const rowKey = ledgerKey(this.name, "cancel", key);
    const ledger = await this.ledgerRef();
    const claim = await claimOrReplay<CancelCommercialDocumentResult>(ledger, rowKey, fingerprint);
    if (claim.kind === "replay") {
      return claim.record;
    }

    let result: CancelCommercialDocumentResult;
    try {
      if (this.transport.mode === "sandbox") {
        result = {
          provider: this.name,
          externalId: originalId,
          status: "cancelled",
          creditNote: null,
          sandbox: true,
        };
      } else {
        result = await this.cancelLive({
          externalId: originalId,
          documentNumber: input.original.documentNumber,
          kind: input.original.kind,
          reason: input.reason,
          idempotencyKey: key,
        });
      }
    } catch (error) {
      await this.settle(ledger, rowKey, fingerprint, "fail");
      throw error;
    }
    await this.settle(ledger, rowKey, fingerprint, "complete", result);
    return result;
  }

  private async cancelLive(request: {
    externalId: string;
    documentNumber: string;
    kind: CancelCommercialDocumentInput["original"]["kind"];
    reason: string;
    idempotencyKey: string;
  }): Promise<CancelCommercialDocumentResult> {
    const mapping = this.mapper.liveCancel;
    if (!mapping) {
      throw new CommercialDocumentError(
        "document_live_cancel_unsupported",
        `לספק המסמכים ${this.name} אין נקודת ביטול חיה מאושרת. המסמך לא סומן כמבוטל.`,
      );
    }
    const fetchImpl = this.transport.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    if (!this.transport.baseUrl || !this.transport.apiKey || !fetchImpl) {
      throw new CommercialDocumentError(
        "document_provider_not_configured",
        "ספק המסמכים אינו מוגדר. המסמך לא בוטל.",
      );
    }
    const url = mapping.path
      ? `${this.transport.baseUrl.replace(/\/+$/, "")}/${mapping.path.replace(/^\/+/, "")}`
      : this.transport.baseUrl;
    this.networkCalls += 1;
    let response: { ok: boolean; status: number; json(): Promise<unknown> };
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.transport.apiKey}`,
          "idempotency-key": request.idempotencyKey,
        },
        body: JSON.stringify(mapping.mapRequest(request)),
      });
    } catch {
      throw new CommercialDocumentError(
        "document_provider_failed",
        "לא התקבל אישור מספק המסמכים לביטול. המסמך לא סומן כמבוטל.",
      );
    }
    if (!response.ok) {
      throw new CommercialDocumentError(
        "document_cancel_rejected",
        `ספק המסמכים דחה את הביטול (${response.status}). המסמך לא סומן כמבוטל.`,
      );
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const confirmation = mapping.mapConfirmation(body, request);
    if (!confirmation.confirmed || !confirmation.cancellationId) {
      throw new CommercialDocumentError(
        "document_cancel_not_confirmed",
        "ספק המסמכים לא אישר את הביטול. המסמך לא סומן כמבוטל.",
      );
    }
    return {
      provider: this.name,
      externalId: request.externalId,
      status: "cancelled",
      creditNote: null,
      sandbox: false,
    };
  }
}
