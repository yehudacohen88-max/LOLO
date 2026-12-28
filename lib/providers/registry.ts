import { resolveProviderKind } from "@/lib/payments/selection";
import { listSandboxPaymentCandidates } from "@/lib/payments/providers/index";
import type { SandboxCandidateStatus } from "@/lib/payments/sandbox-contract";
import {
  providerEnvForChannel,
  resolveNotificationProviderName,
} from "@/lib/notifications/providers";
import { NOTIFICATION_CHANNELS, type NotificationChannel } from "@/lib/notifications/types";
import { resolveDocumentProviderName } from "@/lib/invoices/providers";
import { settlementsEnabled } from "@/lib/settlements/availability";
import { roundingIsConfigured } from "@/lib/settlements/rounding";

/**
 * Fail-closed provider adapter registry.
 *
 * One canonical seam for the four commercial provider pillars. It only
 * describes the active mode and whether a live call would be allowed. It does
 * not change the existing demo / simulated runtime, and it never returns an
 * env value: only booleans and fixed category labels.
 *
 * No live adapter is implemented in this package. A future real adapter
 * (Cardcom, an SMS / WhatsApp provider, Green Invoice / Morning) registers
 * itself in LIVE_ADAPTERS and must pass assertProviderReady before any live
 * call.
 */

export type ProviderPillar = "payments" | "messaging" | "invoicing" | "settlements";

export const PROVIDER_PILLARS: readonly ProviderPillar[] = [
  "payments",
  "messaging",
  "invoicing",
  "settlements",
];

export type ProviderMode =
  | "demo"
  | "simulated"
  | "pending_only"
  | "disabled"
  | "live_not_implemented";

export type EnvLike = Record<string, string | undefined>;

/** Platform settings the registry needs. Null means the founder has not chosen. */
export type ProviderSettingsInput = {
  notificationChannels: NotificationChannel[];
  vatRatePercent: number | null;
  vatIncluded: boolean | null;
  documentKind: "receipt" | "invoice" | null;
  documentCurrency: string | null;
  commissionPercent: number | null;
  paymentTermsDays: number | null;
  moneyRounding: string | null;
};

export type ProviderRegistryInput = {
  env: EnvLike;
  settings: ProviderSettingsInput;
  /**
   * Test-only override of the implemented live adapters, so a future
   * fully connected state can be evaluated. Runtime callers never pass it.
   */
  liveAdapters?: LiveAdapters;
};

/**
 * Live adapters that are actually implemented. Empty today on purpose:
 * every live name fails closed until a real adapter is added here.
 */
export type LiveAdapters = Readonly<Record<ProviderPillar, readonly string[]>>;

export const LIVE_ADAPTERS: LiveAdapters = {
  payments: [],
  messaging: [],
  invoicing: [],
  settlements: [],
};

/**
 * Sandbox connectors implemented for documents and notifications
 * (lib/documents/providers, lib/notifications/connectors). They are
 * deterministic and never call an external provider unless the explicit live
 * flag and credentials are present. They are deliberately NOT live adapters:
 * listing them here never makes a pillar live-ready.
 */
export const SANDBOX_CONNECTORS = {
  messaging: ["resend", "sms-sandbox", "whatsapp-sandbox"],
  invoicing: ["sandbox", "generic", "morning", "green-invoice", "icount"],
} as const;

export type ProviderRegistryEntry = {
  pillar: ProviderPillar;
  label: string;
  mode: ProviderMode;
  modeLabel: string;
  /** True only when a live call on this pillar would be allowed. */
  liveReady: boolean;
  /** Boolean presence flags only. Never a value. */
  checks: Array<{ label: string; ok: boolean }>;
  blockers: string[];
  /** Optional sandbox candidate readiness metadata (booleans & env var names only, never values). */
  sandboxCandidates?: SandboxCandidateStatus[];
};

export const PILLAR_LABELS: Record<ProviderPillar, string> = {
  payments: "תשלומים",
  messaging: "הודעות (SMS / WhatsApp / אימייל)",
  invoicing: "חשבוניות וקבלות",
  settlements: "התחשבנות עם בתי עסק",
};

const MODE_LABELS: Record<ProviderMode, string> = {
  demo: "דמו בלבד — לא מועבר כסף אמיתי",
  simulated: "סימולציה בלבד — לא נשלח דבר החוצה",
  pending_only: "ללא ספק — הזמנות נשארות ממתינות",
  disabled: "כבוי",
  live_not_implemented: "שם ספק חי הוגדר, אך אין מימוש — נחסם",
};

export class ProviderNotConfiguredError extends Error {
  readonly code = "provider_not_configured";
  readonly pillar: ProviderPillar;
  readonly reasons: string[];

  constructor(pillar: ProviderPillar, reasons: string[]) {
    super(`provider_not_configured:${pillar}`);
    this.name = "ProviderNotConfiguredError";
    this.pillar = pillar;
    this.reasons = reasons;
  }
}

function present(value: string | undefined) {
  return Boolean((value ?? "").trim());
}

function paymentsEntry(input: ProviderRegistryInput): ProviderRegistryEntry {
  const adapters = input.liveAdapters ?? LIVE_ADAPTERS;
  const kind = resolveProviderKind(input.env.PAYMENT_PROVIDER);
  const mode: ProviderMode =
    kind === "demo" ? "demo" : kind === "none" ? "pending_only" : "live_not_implemented";
  const named = kind === "unconfigured-live";
  const implemented =
    named &&
    adapters.payments.includes((input.env.PAYMENT_PROVIDER ?? "").trim().toLowerCase());
  const blockers: string[] = [];
  if (!named) blockers.push("לא הוגדר ספק סליקה חי.");
  if (!implemented) blockers.push("אין מימוש מחובר לספק סליקה חי — חיוב אמיתי נחסם.");
  return {
    pillar: "payments",
    label: PILLAR_LABELS.payments,
    mode,
    modeLabel: MODE_LABELS[mode],
    liveReady: implemented,
    checks: [
      { label: "הוגדר שם ספק סליקה חי", ok: named },
      { label: "קיים מימוש מחובר לספק סליקה חי", ok: implemented },
    ],
    blockers,
    sandboxCandidates: listSandboxPaymentCandidates(input.env),
  };
}

function messagingEntry(input: ProviderRegistryInput): ProviderRegistryEntry {
  const adapters = input.liveAdapters ?? LIVE_ADAPTERS;
  const channels = NOTIFICATION_CHANNELS.map((channel) => {
    const name = resolveNotificationProviderName(providerEnvForChannel(channel, input.env));
    return { channel, live: name !== "simulated" };
  });
  const anyLive = channels.some((item) => item.live);
  const enabled = input.settings.notificationChannels;
  const implemented =
    anyLive &&
    channels
      .filter((item) => item.live)
      .every((item) =>
        adapters.messaging.includes(
          resolveNotificationProviderName(providerEnvForChannel(item.channel, input.env)),
        ),
      );
  const blockers: string[] = [];
  if (enabled.length === 0) blockers.push("לא נבחרו ערוצי הודעות פעילים.");
  if (!anyLive) blockers.push("ספקי ההודעות במצב סימולציה — לא נשלחות הודעות חיצוניות.");
  if (!implemented) blockers.push("אין מימוש מחובר לספק הודעות חי — שליחה חיצונית נחסמת.");
  const mode: ProviderMode = anyLive ? "live_not_implemented" : "simulated";
  return {
    pillar: "messaging",
    label: PILLAR_LABELS.messaging,
    mode,
    modeLabel: MODE_LABELS[mode],
    liveReady: implemented && enabled.length > 0,
    checks: [
      { label: "נבחרו ערוצי הודעות", ok: enabled.length > 0 },
      { label: "הוגדר ספק הודעות חי", ok: anyLive },
      { label: "קיים מימוש מחובר לספק הודעות חי", ok: implemented },
      {
        label: "מחברי Sandbox לאימייל, SMS ו-WhatsApp מוכנים — שליחה חיה חסומה",
        ok: SANDBOX_CONNECTORS.messaging.length > 0,
      },
    ],
    blockers,
  };
}

function invoicingEntry(input: ProviderRegistryInput): ProviderRegistryEntry {
  const adapters = input.liveAdapters ?? LIVE_ADAPTERS;
  const name = resolveDocumentProviderName(input.env.DOCUMENT_PROVIDER);
  const named = name !== "simulated";
  const implemented = named && adapters.invoicing.includes(name);
  const s = input.settings;
  const settingsReady =
    s.vatRatePercent != null &&
    s.vatIncluded != null &&
    s.documentKind != null &&
    s.documentCurrency != null;
  const blockers: string[] = [];
  if (!settingsReady) blockers.push("הגדרות מע״מ וסוג מסמך לא הושלמו — הפקת מסמך נדחית.");
  if (!named) blockers.push("ספק המסמכים במצב סימולציה.");
  if (!implemented) blockers.push("אין מימוש מחובר לספק חשבוניות חי — הפקה חיצונית נחסמת.");
  const mode: ProviderMode = named ? "live_not_implemented" : "simulated";
  return {
    pillar: "invoicing",
    label: PILLAR_LABELS.invoicing,
    mode,
    modeLabel: MODE_LABELS[mode],
    liveReady: implemented && settingsReady,
    checks: [
      { label: "הגדרות מע״מ, סוג מסמך ומטבע הושלמו", ok: settingsReady },
      { label: "הוגדר ספק מסמכים חי", ok: named },
      { label: "קיים מימוש מחובר לספק חשבוניות חי", ok: implemented },
      {
        label: "מחבר Sandbox למסמכים (קבלה, חשבונית מס, זיכוי) מוכן — הפקה חיה חסומה",
        ok: SANDBOX_CONNECTORS.invoicing.length > 0,
      },
    ],
    blockers,
  };
}

function settlementsEntry(input: ProviderRegistryInput): ProviderRegistryEntry {
  const enabled = settlementsEnabled(input.env.SETTLEMENTS_ENABLED);
  const s = input.settings;
  const commission = s.commissionPercent != null;
  const terms = s.paymentTermsDays != null;
  const rounding = roundingIsConfigured(s.moneyRounding);
  const blockers: string[] = [];
  if (!enabled) blockers.push("התחשבנויות כבויות (SETTLEMENTS_ENABLED).");
  if (!commission) blockers.push("עמלת ברירת מחדל לא הוגדרה.");
  if (!terms) blockers.push("תנאי תשלום לבית העסק לא הוגדרו.");
  if (!rounding) blockers.push("כלל עיגול סכומים לא הוגדר.");
  const mode: ProviderMode = enabled ? "simulated" : "disabled";
  return {
    pillar: "settlements",
    label: PILLAR_LABELS.settlements,
    mode,
    modeLabel: enabled ? "פעיל לחישוב פנימי בלבד — ללא העברת כספים" : MODE_LABELS.disabled,
    liveReady: enabled && commission && terms && rounding,
    checks: [
      { label: "מתג ההתחשבנויות פעיל", ok: enabled },
      { label: "עמלת ברירת מחדל הוגדרה", ok: commission },
      { label: "תנאי תשלום הוגדרו", ok: terms },
      { label: "כלל עיגול הוגדר", ok: rounding },
    ],
    blockers,
  };
}

export function buildProviderRegistry(
  input: ProviderRegistryInput,
): Record<ProviderPillar, ProviderRegistryEntry> {
  return {
    payments: paymentsEntry(input),
    messaging: messagingEntry(input),
    invoicing: invoicingEntry(input),
    settlements: settlementsEntry(input),
  };
}

/**
 * Guard for future live calls. Throws ProviderNotConfiguredError unless the
 * pillar is live-ready. Never falls back to demo or simulated.
 */
export function assertProviderReady(
  pillar: ProviderPillar,
  input: ProviderRegistryInput,
): ProviderRegistryEntry {
  const entry = buildProviderRegistry(input)[pillar];
  if (!entry.liveReady) {
    throw new ProviderNotConfiguredError(pillar, entry.blockers);
  }
  return entry;
}

/** Presence of the external alert webhook, boolean only. */
export function alertWebhookConfigured(env: EnvLike) {
  return present(env.LOLO_ALERT_WEBHOOK_URL);
}
