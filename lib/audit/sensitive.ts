import "server-only";
import { emitAuditWriteFailed, type MonitorSeverity } from "@/lib/audit/monitor-log";
import {
  recordAuditEvent,
  type AuditWriteResult,
  type AuditWriter,
} from "@/lib/audit/record";

export const AUDIT_ACTIONS = {
  notificationRetry: "notification.retry",
  documentRetry: "document.retry",
  settingsGuestFeeUpdate: "settings.guest_fee.update",
  settingsSettlementUpdate: "settings.settlement.update",
  storeCreate: "store.create",
  storeUpdate: "store.update",
  storeActiveToggle: "store.active.toggle",
  storeRedemptionCodeRotate: "store.redemption_code.rotate",
  orderRefund: "order.refund",
  orderCancel: "order.cancel",
  voucherIssue: "voucher.issue",
  voucherRedeem: "voucher.redeem",
  voucherCancel: "voucher.cancel",
  giftContributionsClose: "gift.contributions.close",
  hostGiftTopUp: "host.gift.top_up",
  latePaymentExceptionCreated: "voucher.late_payment_exception.create",
  latePaymentExceptionReview: "voucher.late_payment_exception.review",
  settlementCreate: "settlement.create",
  settlementPay: "settlement.pay",
  settlementCancel: "settlement.cancel",
  authAdminLogin: "auth.admin.login",
  authAdminLoginFailed: "auth.admin.login_failed",
  authAdminLogout: "auth.admin.logout",
  authStoreLogin: "auth.store.login",
  authStoreLoginFailed: "auth.store.login_failed",
  authHostLogin: "auth.host.login",
  authHostLoginFailed: "auth.host.login_failed",
} as const;

export type SensitiveAuditAction =
  (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

export type AuditCriticality = "critical" | "standard";

export const AUDIT_CRITICALITY: Record<SensitiveAuditAction, AuditCriticality> = {
  [AUDIT_ACTIONS.settingsGuestFeeUpdate]: "critical",
  [AUDIT_ACTIONS.settingsSettlementUpdate]: "critical",
  [AUDIT_ACTIONS.storeCreate]: "critical",
  [AUDIT_ACTIONS.storeUpdate]: "critical",
  [AUDIT_ACTIONS.storeActiveToggle]: "critical",
  [AUDIT_ACTIONS.storeRedemptionCodeRotate]: "critical",
  [AUDIT_ACTIONS.settlementCreate]: "critical",
  [AUDIT_ACTIONS.settlementPay]: "critical",
  [AUDIT_ACTIONS.settlementCancel]: "critical",
  [AUDIT_ACTIONS.voucherCancel]: "critical",
  [AUDIT_ACTIONS.orderCancel]: "critical",
  [AUDIT_ACTIONS.orderRefund]: "critical",
  [AUDIT_ACTIONS.voucherRedeem]: "critical",
  [AUDIT_ACTIONS.voucherIssue]: "critical",
  [AUDIT_ACTIONS.giftContributionsClose]: "critical",
  [AUDIT_ACTIONS.hostGiftTopUp]: "critical",
  [AUDIT_ACTIONS.latePaymentExceptionReview]: "critical",
  [AUDIT_ACTIONS.latePaymentExceptionCreated]: "standard",
  [AUDIT_ACTIONS.authAdminLogin]: "standard",
  [AUDIT_ACTIONS.authAdminLoginFailed]: "standard",
  [AUDIT_ACTIONS.authAdminLogout]: "standard",
  [AUDIT_ACTIONS.authStoreLogin]: "standard",
  [AUDIT_ACTIONS.authStoreLoginFailed]: "standard",
  [AUDIT_ACTIONS.authHostLogin]: "standard",
  [AUDIT_ACTIONS.authHostLoginFailed]: "standard",
  [AUDIT_ACTIONS.notificationRetry]: "standard",
  [AUDIT_ACTIONS.documentRetry]: "standard",
};

export function auditSeverityForAction(action: SensitiveAuditAction): MonitorSeverity {
  return AUDIT_CRITICALITY[action] === "critical" ? "critical" : "warning";
}

function normalizeToken(value: string, maxLength: number) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength);
}

export function auditActor(
  role: "admin" | "guest" | "anonymous" | "host" | "store",
  id?: string,
): string {
  if (!id) {
    return role;
  }
  const cleanId = normalizeToken(id, 60).replace(/\//g, "-");
  return cleanId ? `${role}:${cleanId}` : role;
}

export function auditSubject(kind: string, id?: string): string {
  const cleanKind = normalizeToken(kind, 32).replace(/\//g, "-");
  if (!cleanKind) {
    return "";
  }
  if (!id) {
    return cleanKind;
  }
  const cleanId = normalizeToken(id, 120);
  return cleanId ? `${cleanKind}:${cleanId}` : cleanKind;
}

export async function recordSensitiveAudit(
  input: {
    actor: string;
    action: SensitiveAuditAction;
    subject?: string;
    metadata?: Record<string, unknown>;
  },
  options?: { writer?: AuditWriter },
): Promise<AuditWriteResult> {
  const severity = auditSeverityForAction(input.action);
  try {
    return await recordAuditEvent(input, { ...options, severity });
  } catch {
    emitAuditWriteFailed({
      severity,
      action: input.action,
      actor: input.actor,
      subject: input.subject,
      reason: "exception",
    });
    return { recorded: false, reason: "unavailable" };
  }
}
