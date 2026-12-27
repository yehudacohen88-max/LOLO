import "server-only";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { isServiceUnavailable } from "@/lib/security/required-secret";
import { redactAuditMetadata } from "@/lib/audit/redact";
import {
  emitAuditWriteFailed,
  type AuditFailureReason,
  type MonitorSeverity,
} from "@/lib/audit/monitor-log";

const ACTOR = /^[a-z][a-z0-9._:-]{0,79}$/;
const ACTION = /^[a-z][a-z0-9._-]{0,79}$/;
const SUBJECT = /^[a-z0-9][a-z0-9:._/-]{0,159}$/;

export type AuditEventInput = {
  actor: string;
  action: string;
  subject?: string;
  metadata?: unknown;
};

export type AuditWriteResult =
  | { recorded: true }
  | { recorded: false; reason: "unconfigured" | "unavailable" | "rejected" };

export type AuditInsertError = { code?: string; message?: string };

export type AuditWriter = {
  from(table: string): {
    insert(row: Record<string, unknown>): PromiseLike<{ error: AuditInsertError | null }>;
  };
};

export type RecordAuditOptions = {
  writer?: AuditWriter;
  severity?: MonitorSeverity;
};

function logFailure(
  input: AuditEventInput,
  severity: MonitorSeverity,
  reason: AuditFailureReason,
  errorCode?: string,
) {
  emitAuditWriteFailed({
    severity,
    action: input.action,
    actor: input.actor,
    subject: input.subject,
    errorCode,
    reason,
  });
}

function isMissingAuditTable(error: AuditInsertError) {
  const code = error.code ?? "";
  if (code === "42P01" || code === "PGRST205" || code === "PGRST204" || code === "42703") {
    return true;
  }
  const message = (error.message ?? "").toLowerCase();
  return (
    message.includes("audit_events") &&
    (message.includes("does not exist") ||
      message.includes("schema cache") ||
      message.includes("could not find"))
  );
}

function cleanSubject(subject: string | undefined) {
  const value = (subject ?? "").trim();
  if (!value) {
    return "";
  }
  return SUBJECT.test(value) ? value : "";
}

export async function recordAuditEvent(
  input: AuditEventInput,
  options?: RecordAuditOptions,
): Promise<AuditWriteResult> {
  const severity = options?.severity ?? "warning";
  const actor = input.actor.trim();
  const action = input.action.trim();
  if (!ACTOR.test(actor) || !ACTION.test(action)) {
    logFailure(input, severity, "rejected");
    return { recorded: false, reason: "rejected" };
  }

  const row = {
    actor,
    action,
    subject: cleanSubject(input.subject),
    metadata: redactAuditMetadata(input.metadata),
  };

  let writer = options?.writer;
  if (!writer) {
    try {
      writer = getSupabaseServiceClient();
    } catch (error) {
      if (isServiceUnavailable(error)) {
        logFailure(input, severity, "unconfigured");
        return { recorded: false, reason: "unconfigured" };
      }
      logFailure(input, severity, "unavailable");
      return { recorded: false, reason: "unavailable" };
    }
  }

  try {
    const { error } = await writer.from("audit_events").insert(row);
    if (!error) {
      return { recorded: true };
    }
    if (isMissingAuditTable(error)) {
      logFailure(input, severity, "unavailable", error.code);
      return { recorded: false, reason: "unavailable" };
    }
    logFailure(input, severity, "rejected", error.code);
    return { recorded: false, reason: "rejected" };
  } catch {
    logFailure(input, severity, "unavailable");
    return { recorded: false, reason: "unavailable" };
  }
}
