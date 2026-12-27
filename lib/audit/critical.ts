import "server-only";
import { NextResponse } from "next/server";
import { emitAuditWriteFailed } from "@/lib/audit/monitor-log";
import { recordAuditEvent, type AuditWriter } from "@/lib/audit/record";
import type { SensitiveAuditAction } from "@/lib/audit/sensitive";

export const CRITICAL_AUDIT_FAILURE_MESSAGE =
  "הפעולה לא בוצעה: רישום ביומן הפעולות נכשל. נסו שוב.";

export type CriticalAuditWriteAheadInput = {
  actor: string;
  action: SensitiveAuditAction;
  subject?: string;
  metadata?: Record<string, unknown>;
};

export type CriticalAuditWriteAheadResult =
  | { ok: true }
  | { ok: false; response: NextResponse };

export async function requireCriticalAuditWriteAhead(
  input: CriticalAuditWriteAheadInput,
  options?: { writer?: AuditWriter },
): Promise<CriticalAuditWriteAheadResult> {
  const requestedAction = `${input.action}.requested`;
  try {
    const result = await recordAuditEvent(
      {
        actor: input.actor,
        action: requestedAction,
        subject: input.subject,
        metadata: input.metadata,
      },
      { writer: options?.writer, severity: "critical" },
    );
    if (result.recorded) {
      return { ok: true };
    }
  } catch {
    emitAuditWriteFailed({
      severity: "critical",
      action: requestedAction,
      actor: input.actor,
      subject: input.subject,
      reason: "exception",
    });
  }

  return {
    ok: false,
    response: NextResponse.json(
      { error: CRITICAL_AUDIT_FAILURE_MESSAGE },
      { status: 503 },
    ),
  };
}
