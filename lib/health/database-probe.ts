import { normalizeSupabaseUrl } from "@/lib/supabase/preview-guard";

const PROBE_ERROR = "database probe failed";
const AUDIT_PROBE_ERROR = "audit probe failed";

/**
 * One bounded read of public.events.
 * Uses fetch directly so the Supabase client cannot call Auth or JWKS
 * during construction, and so the service-role key stays in headers.
 * The response body is discarded and never copied into errors.
 */
export function databaseProbeUrl(supabaseUrl: string) {
  const endpoint = new URL("/rest/v1/events", normalizeSupabaseUrl(supabaseUrl));
  endpoint.searchParams.set("select", "id");
  endpoint.searchParams.set("limit", "1");
  return endpoint;
}

/**
 * One bounded read-only probe of public.audit_events.
 * Response body is discarded and never exposed.
 */
export function auditProbeUrl(supabaseUrl: string) {
  const endpoint = new URL("/rest/v1/audit_events", normalizeSupabaseUrl(supabaseUrl));
  endpoint.searchParams.set("select", "id");
  endpoint.searchParams.set("limit", "1");
  return endpoint;
}

async function runRestProbe(input: {
  endpoint: URL;
  serviceRoleKey: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  errorMessage: string;
}): Promise<void> {
  if (input.endpoint.href.includes(input.serviceRoleKey)) {
    throw new Error(input.errorMessage);
  }

  const response = await (input.fetchImpl ?? fetch)(input.endpoint, {
    method: "GET",
    redirect: "manual",
    cache: "no-store",
    signal: input.signal,
    headers: {
      Accept: "application/json",
      apikey: input.serviceRoleKey,
      Authorization: `Bearer ${input.serviceRoleKey}`,
    },
  });

  await response.arrayBuffer().catch(() => undefined);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(input.errorMessage);
  }
}

export async function probeSupabaseRest(input: {
  supabaseUrl: string;
  serviceRoleKey: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  return runRestProbe({
    endpoint: databaseProbeUrl(input.supabaseUrl),
    serviceRoleKey: input.serviceRoleKey,
    signal: input.signal,
    fetchImpl: input.fetchImpl,
    errorMessage: PROBE_ERROR,
  });
}

export async function probeAuditEventsRest(input: {
  supabaseUrl: string;
  serviceRoleKey: string;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  return runRestProbe({
    endpoint: auditProbeUrl(input.supabaseUrl),
    serviceRoleKey: input.serviceRoleKey,
    signal: input.signal,
    fetchImpl: input.fetchImpl,
    errorMessage: AUDIT_PROBE_ERROR,
  });
}
