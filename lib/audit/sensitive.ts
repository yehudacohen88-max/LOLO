import "server-only";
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
  try {
    return await recordAuditEvent(input, options);
  } catch {
    return { recorded: false, reason: "unavailable" };
  }
}
