import type {
  SandboxCandidateStatus,
  SandboxClearingAdapter,
  SandboxEnv,
  SandboxHttpTransport,
  SandboxPaymentCandidateId,
} from "../sandbox-contract";
import {
  createPayMeSandboxAdapter,
  evaluatePayMeSandboxStatus,
  PAYME_SANDBOX_ID,
} from "./payme";
import {
  createTranzilaFinanceSandboxAdapter,
  evaluateTranzilaFinanceSandboxStatus,
  TRANZILA_SANDBOX_ID,
} from "./tranzila-finance";

export {
  createTranzilaFinanceSandboxAdapter,
  evaluateTranzilaFinanceSandboxStatus,
  buildTranzilaV1AuthHeaders,
  signTranzilaWebhookBody,
  TRANZILA_SANDBOX_ID,
  TRANZILA_SANDBOX_REQUIRED_ENV_VARS,
  TRANZILA_FINANCE_CAPABILITIES,
  TRANZILA_FINANCE_VENDOR_BLOCKERS,
} from "./tranzila-finance";

export {
  createPayMeSandboxAdapter,
  evaluatePayMeSandboxStatus,
  signPayMePartnerCallback,
  signPayMeHmacBody,
  PAYME_SANDBOX_ID,
  PAYME_SANDBOX_REQUIRED_ENV_VARS,
  PAYME_CAPABILITIES,
  PAYME_VENDOR_BLOCKERS,
} from "./payme";

/**
 * Factory for candidate Sandbox clearing adapters.
 * Neither candidate is chosen as final; both remain strictly sandbox-only
 * and fail closed whenever required sandbox env vars are absent.
 */
export function getSandboxClearingAdapter(
  id: SandboxPaymentCandidateId,
  options?: { env?: SandboxEnv; transport?: SandboxHttpTransport },
): SandboxClearingAdapter {
  switch (id) {
    case TRANZILA_SANDBOX_ID:
      return createTranzilaFinanceSandboxAdapter(options);
    case PAYME_SANDBOX_ID:
      return createPayMeSandboxAdapter(options);
  }
}

export function listSandboxPaymentCandidates(
  env: SandboxEnv = process.env,
): SandboxCandidateStatus[] {
  return [
    evaluateTranzilaFinanceSandboxStatus(env),
    evaluatePayMeSandboxStatus(env),
  ];
}
