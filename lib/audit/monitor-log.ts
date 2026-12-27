import "server-only";

export type MonitorSeverity = "critical" | "warning";
export type AuditFailureReason =
  | "unconfigured"
  | "unavailable"
  | "rejected"
  | "exception";

export type AccessDeniedScope = "admin" | "store" | "host" | "beta";
export type AccessDeniedStatus = 401 | 403 | 429;

const KNOWN_ACTOR_ROLES = new Set(["admin", "guest", "anonymous", "host", "store", "system"]);
const ACTION = /^[a-z][a-z0-9._-]{0,79}$/;
const SUBJECT = /^[a-z0-9][a-z0-9:._/-]{0,159}$/;
const ERROR_CODE = /^[A-Z0-9]{0,10}$/;
const LIMIT_ID = /^[a-z0-9._-]{1,64}$/i;
const LIMIT_CODE = /^[a-z0-9._-]{1,32}$/i;
const ROUTE_TEMPLATE = /^\/[a-z0-9._/:\[\]-]{0,120}$/i;
const FORBIDDEN_SUBSTRINGS = /(pbkdf2|eyj|bearer|password|secret|token|cookie)/i;

const WEBHOOK_TIMEOUT_MS = 2000;

export type AuditWriteFailedEvent = {
  lolo: "monitor";
  event: "audit_write_failed";
  severity: MonitorSeverity;
  action: string;
  actorRole: string;
  subjectType: string;
  subjectId: string;
  errorCode: string;
  reason: AuditFailureReason;
  timestamp: string;
};

export type AccessDeniedEvent = {
  lolo: "monitor";
  event: "access_denied";
  severity: "warning";
  scope: AccessDeniedScope;
  route: string;
  status: AccessDeniedStatus;
  suppressedCount: number;
  timestamp: string;
};

export type SharedLimitDegradedEvent = {
  lolo: "monitor";
  event: "shared_limit_degraded";
  severity: "warning";
  id: string;
  code: string;
  suppressedCount: number;
  timestamp: string;
};

export type LatePaymentExceptionWriteFailedEvent = {
  lolo: "monitor";
  event: "late_payment_exception_write_failed";
  severity: "critical";
  orderId: string;
  giftId: string;
  voucherId: string;
  errorCode: string;
  reason: AuditFailureReason;
  timestamp: string;
};

export type MonitorEvent =
  | AuditWriteFailedEvent
  | AccessDeniedEvent
  | SharedLimitDegradedEvent
  | LatePaymentExceptionWriteFailedEvent;

function cleanActorRole(actor: string | undefined): string {
  const raw = (actor ?? "").trim();
  const prefix = raw.split(":")[0] ?? "";
  return KNOWN_ACTOR_ROLES.has(prefix) ? prefix : "unknown";
}

function cleanAction(action: string | undefined): string {
  const raw = (action ?? "").trim();
  if (!raw || !ACTION.test(raw) || FORBIDDEN_SUBSTRINGS.test(raw)) {
    return "invalid";
  }
  return raw;
}

function cleanSubjectParts(subject: string | undefined): {
  subjectType: string;
  subjectId: string;
} {
  const raw = (subject ?? "").trim();
  if (!raw || !SUBJECT.test(raw) || FORBIDDEN_SUBSTRINGS.test(raw)) {
    return { subjectType: "", subjectId: "" };
  }
  const colon = raw.indexOf(":");
  if (colon === -1) {
    return { subjectType: raw.slice(0, 32), subjectId: "" };
  }
  return {
    subjectType: raw.slice(0, Math.min(colon, 32)),
    subjectId: raw.slice(colon + 1, colon + 1 + 120),
  };
}

function cleanErrorCode(code: string | undefined): string {
  const raw = (code ?? "").trim().toUpperCase();
  return ERROR_CODE.test(raw) ? raw : "";
}

function cleanRouteTemplate(route: string | undefined): string {
  const raw = (route ?? "").trim();
  if (!raw || !ROUTE_TEMPLATE.test(raw) || raw.includes("?")) {
    return "/unknown";
  }
  return raw;
}

function parseAlertWebhookUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function emitMonitorEvent(
  payload: MonitorEvent,
  options?: { fetchImpl?: typeof fetch },
): void {
  const serialized = JSON.stringify(payload);
  console.error(serialized);

  const webhookUrl = parseAlertWebhookUrl(process.env.LOLO_ALERT_WEBHOOK_URL);
  if (!webhookUrl) {
    return;
  }

  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as { unref(): void }).unref();
  }

  try {
    void Promise.resolve(
      fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: serialized,
        signal: controller.signal,
      }),
    )
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
  } catch {
    clearTimeout(timer);
  }
}

export function emitAuditWriteFailed(
  input: {
    severity: MonitorSeverity;
    action: string;
    actor: string;
    subject?: string;
    errorCode?: string;
    reason: AuditFailureReason;
    timestamp?: string;
  },
  options?: { fetchImpl?: typeof fetch },
): AuditWriteFailedEvent {
  const { subjectType, subjectId } = cleanSubjectParts(input.subject);
  const event: AuditWriteFailedEvent = {
    lolo: "monitor",
    event: "audit_write_failed",
    severity: input.severity,
    action: cleanAction(input.action),
    actorRole: cleanActorRole(input.actor),
    subjectType,
    subjectId,
    errorCode: cleanErrorCode(input.errorCode),
    reason: input.reason,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  emitMonitorEvent(event, options);
  return event;
}

export function emitAccessDenied(
  input: {
    scope: AccessDeniedScope;
    route: string;
    status: AccessDeniedStatus;
    suppressedCount: number;
    timestamp?: string;
  },
  options?: { fetchImpl?: typeof fetch },
): AccessDeniedEvent {
  const event: AccessDeniedEvent = {
    lolo: "monitor",
    event: "access_denied",
    severity: "warning",
    scope: input.scope,
    route: cleanRouteTemplate(input.route),
    status: input.status,
    suppressedCount: Math.max(0, Math.floor(input.suppressedCount)),
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  emitMonitorEvent(event, options);
  return event;
}

export function emitSharedLimitDegraded(
  input: {
    id: string;
    code: string;
    suppressedCount: number;
    timestamp?: string;
  },
  options?: { fetchImpl?: typeof fetch },
): SharedLimitDegradedEvent {
  const cleanId = LIMIT_ID.test(input.id.trim()) ? input.id.trim() : "unknown";
  const cleanCode = LIMIT_CODE.test(input.code.trim()) ? input.code.trim() : "failed";
  const event: SharedLimitDegradedEvent = {
    lolo: "monitor",
    event: "shared_limit_degraded",
    severity: "warning",
    id: cleanId,
    code: cleanCode,
    suppressedCount: Math.max(0, Math.floor(input.suppressedCount)),
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  emitMonitorEvent(event, options);
  return event;
}

export function emitLatePaymentExceptionWriteFailed(
  input: {
    orderId: string;
    giftId?: string;
    voucherId?: string;
    errorCode?: string;
    reason: AuditFailureReason;
    timestamp?: string;
  },
  options?: { fetchImpl?: typeof fetch },
): LatePaymentExceptionWriteFailedEvent {
  const safeId = (val: string | undefined) => {
    const clean = (val ?? "").trim();
    if (!clean || !SUBJECT.test(clean) || FORBIDDEN_SUBSTRINGS.test(clean)) return "";
    return clean.slice(0, 64);
  };
  const event: LatePaymentExceptionWriteFailedEvent = {
    lolo: "monitor",
    event: "late_payment_exception_write_failed",
    severity: "critical",
    orderId: safeId(input.orderId),
    giftId: safeId(input.giftId),
    voucherId: safeId(input.voucherId),
    errorCode: cleanErrorCode(input.errorCode),
    reason: input.reason,
    timestamp: input.timestamp ?? new Date().toISOString(),
  };
  emitMonitorEvent(event, options);
  return event;
}
