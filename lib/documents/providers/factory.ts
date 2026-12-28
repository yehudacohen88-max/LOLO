import { MappedCommercialDocumentAdapter, type FetchLike } from "./adapter";

export type EnvLike = Record<string, string | undefined>;
import { CommercialDocumentError } from "./contract";
import type { CommercialDocumentLedger } from "./ledger";
import { DOCUMENT_VENDOR_MAPPERS, genericMapper } from "./mappers";

/**
 * Selects the commercial document adapter from env.
 *
 * - DOCUMENT_PROVIDER empty / "simulated" / "sandbox": deterministic sandbox.
 * - DOCUMENT_PROVIDER generic | morning | green-invoice | icount: the vendor
 *   mapper, still in sandbox mode unless LOLO_LIVE_DOCUMENTS_ENABLED is
 *   exactly "true". A named vendor without DOCUMENT_API_BASE_URL and
 *   DOCUMENT_API_KEY fails closed.
 * - Any other name fails closed.
 *
 * Live issuance is never enabled by this package on its own: it requires the
 * explicit live flag, credentials, and (separately) founder approval.
 */

export const SANDBOX_DOCUMENT_ADAPTERS = [
  "sandbox",
  "generic",
  "morning",
  "green-invoice",
  "greeninvoice",
  "icount",
] as const;

export function resolveCommercialDocumentProviderName(raw: string | undefined) {
  const name = (raw ?? "").trim().toLowerCase();
  if (name === "" || name === "simulated" || name === "sandbox") {
    return "sandbox";
  }
  return name;
}

export function liveDocumentsEnabled(env: EnvLike) {
  return env.LOLO_LIVE_DOCUMENTS_ENABLED === "true";
}

export function createCommercialDocumentAdapter(
  env: EnvLike = process.env,
  options: { ledger?: CommercialDocumentLedger; fetchImpl?: FetchLike } = {},
): MappedCommercialDocumentAdapter {
  const name = resolveCommercialDocumentProviderName(env.DOCUMENT_PROVIDER);
  const mapper = name === "sandbox" ? genericMapper : DOCUMENT_VENDOR_MAPPERS[name];
  if (!mapper) {
    throw new CommercialDocumentError(
      "document_provider_unknown",
      `ספק המסמכים ${name} אינו מוכר. לא הופק מסמך.`,
    );
  }
  const baseUrl = (env.DOCUMENT_API_BASE_URL ?? "").trim();
  const apiKey = (env.DOCUMENT_API_KEY ?? "").trim();
  if (name !== "sandbox" && (!baseUrl || !apiKey)) {
    throw new CommercialDocumentError(
      "document_provider_not_configured",
      `חסרים פרטי חיבור לספק המסמכים ${name}. לא הופק מסמך.`,
    );
  }
  const live = name !== "sandbox" && liveDocumentsEnabled(env);
  if (live && !/^https:\/\//i.test(baseUrl)) {
    throw new CommercialDocumentError(
      "document_provider_not_configured",
      "כתובת ספק המסמכים חייבת להיות HTTPS. לא הופק מסמך.",
    );
  }
  return new MappedCommercialDocumentAdapter({
    name,
    mapper,
    ledger: options.ledger,
    transport: live
      ? { mode: "live", baseUrl, apiKey, fetchImpl: options.fetchImpl }
      : { mode: "sandbox" },
  });
}

/** Boolean-only status for readiness. Never returns an env value. */
export function commercialDocumentConnectorStatus(env: EnvLike = process.env) {
  const name = resolveCommercialDocumentProviderName(env.DOCUMENT_PROVIDER);
  const known = name === "sandbox" || Boolean(DOCUMENT_VENDOR_MAPPERS[name]);
  const credentials =
    Boolean((env.DOCUMENT_API_BASE_URL ?? "").trim()) && Boolean((env.DOCUMENT_API_KEY ?? "").trim());
  return {
    sandboxAdapterAvailable: true,
    namedVendor: name !== "sandbox",
    namedVendorSupported: known,
    credentialsPresent: credentials,
    liveFlagEnabled: liveDocumentsEnabled(env),
    liveCallsPossible: false as boolean,
  };
}
