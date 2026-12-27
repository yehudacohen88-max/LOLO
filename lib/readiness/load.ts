import "server-only";
import { getSupabaseServiceClient } from "@/lib/supabase/server";
import { parseNotificationChannels } from "@/lib/notifications/providers";
import { parseDocumentSettings } from "@/lib/invoices/settings";
import { LEGAL_DOCUMENTS } from "@/lib/legal/documents";
import { BUSINESS_DECISION, LEGAL_REVIEW } from "@/lib/legal/markers";
import {
  evaluateCommercialReadiness,
  type CommercialReadiness,
  type ReadinessSettings,
} from "@/lib/readiness/commercial";

/**
 * Read-only loader. Reads a single platform_settings row (configuration only,
 * never customer, order, guest or payment tables) and boolean env presence.
 */

export const READINESS_SETTINGS_COLUMNS = [
  "voucher_default_validity_days",
  "voucher_default_allow_partial",
  "voucher_default_allow_topup",
  "voucher_default_redemption_method",
  "default_commission_percent",
  "default_payment_terms_days",
  "money_rounding",
  "vat_rate_percent",
  "vat_included",
  "default_document_kind",
  "document_currency",
  "notification_channels",
].join(", ");

export type SettingsRow = Record<string, unknown> | null;

export type SettingsReader = () => Promise<{ row: SettingsRow; readable: boolean }>;

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function settingsFromRow(row: SettingsRow, readable: boolean): ReadinessSettings {
  const r = row ?? {};
  const docs = parseDocumentSettings(
    r as Parameters<typeof parseDocumentSettings>[0],
  );
  const method =
    typeof r.voucher_default_redemption_method === "string"
      ? r.voucher_default_redemption_method.trim() || null
      : null;
  return {
    settingsReadable: readable,
    voucherValidityDays: num(r.voucher_default_validity_days),
    allowPartialRedemption: bool(r.voucher_default_allow_partial),
    allowCustomerTopup: bool(r.voucher_default_allow_topup),
    redemptionMethod: method,
    commissionPercent: num(r.default_commission_percent),
    paymentTermsDays: num(r.default_payment_terms_days),
    moneyRounding: typeof r.money_rounding === "string" ? r.money_rounding : null,
    vatRatePercent: docs.vatRatePercent,
    vatIncluded: docs.vatIncluded,
    documentKind: docs.documentKind,
    documentCurrency: docs.currency,
    notificationChannels: parseNotificationChannels(r.notification_channels),
  };
}

export function legalDocumentsHavePlaceholders(): boolean {
  const text = JSON.stringify(LEGAL_DOCUMENTS);
  return text.includes("[להשלמה:") || text.includes(BUSINESS_DECISION) || text.includes(LEGAL_REVIEW);
}

async function readPlatformSettings(): Promise<{ row: SettingsRow; readable: boolean }> {
  try {
    const supabase = getSupabaseServiceClient();
    const { data, error } = await supabase
      .from("platform_settings")
      .select(READINESS_SETTINGS_COLUMNS)
      .eq("id", "default")
      .maybeSingle();
    if (error) {
      return { row: null, readable: false };
    }
    return { row: (data ?? null) as SettingsRow, readable: true };
  } catch {
    return { row: null, readable: false };
  }
}

export async function loadCommercialReadiness(
  reader: SettingsReader = readPlatformSettings,
  env: Record<string, string | undefined> = process.env,
): Promise<CommercialReadiness> {
  const { row, readable } = await reader();
  return evaluateCommercialReadiness({
    env,
    settings: settingsFromRow(row, readable),
    legalPlaceholdersRemain: legalDocumentsHavePlaceholders(),
  });
}
