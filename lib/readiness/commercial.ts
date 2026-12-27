import { betaGateMode } from "@/lib/beta/gate";
import { legalDraftsEnabledFromEnv } from "@/lib/legal/flag";
import { validVoucherValidityDays } from "@/lib/vouchers/terms";
import {
  alertWebhookConfigured,
  buildProviderRegistry,
  type EnvLike,
  type LiveAdapters,
  type ProviderRegistryEntry,
  type ProviderSettingsInput,
} from "@/lib/providers/registry";

/**
 * Pure commercial readiness evaluator. No I/O. Returns only booleans,
 * fixed Hebrew labels, and counts. Never an env value.
 */

export type ReadinessSettings = ProviderSettingsInput & {
  voucherValidityDays: number | null;
  allowPartialRedemption: boolean | null;
  allowCustomerTopup: boolean | null;
  redemptionMethod: string | null;
  /** False when platform_settings could not be read. */
  settingsReadable: boolean;
};

export type CommercialReadinessInput = {
  env: EnvLike;
  settings: ReadinessSettings;
  /** True while the legal documents still contain unfilled placeholders or review markers. */
  legalPlaceholdersRemain: boolean;
  /** Test-only: see ProviderRegistryInput.liveAdapters. */
  liveAdapters?: LiveAdapters;
};

export type BlockerOwner = "founder" | "external" | "legal" | "code";

export type ReadinessItem = {
  id: string;
  label: string;
  ready: boolean;
  owner: BlockerOwner;
  detail: string;
};

export type ReadinessGroupId = "commercial" | "providers" | "legal_launch";

export type ReadinessGroup = {
  id: ReadinessGroupId;
  title: string;
  items: ReadinessItem[];
};

export type CommercialReadiness = {
  launchReady: boolean;
  readyCount: number;
  blockerCount: number;
  /** True when no blocker is a missing code capability. */
  codeReady: boolean;
  externalOrFounderBlocked: boolean;
  groups: ReadinessGroup[];
  providers: ProviderRegistryEntry[];
};

export const GROUP_TITLES: Record<ReadinessGroupId, string> = {
  commercial: "תנאים מסחריים ותנאי שובר",
  providers: "ספקים חיצוניים",
  legal_launch: "משפטי והשקה",
};

function item(
  id: string,
  label: string,
  ready: boolean,
  owner: BlockerOwner,
  readyDetail: string,
  blockedDetail: string,
): ReadinessItem {
  return { id, label, ready, owner, detail: ready ? readyDetail : blockedDetail };
}

const SET = "הוגדר";
const MISSING = "טרם הוגדר — נדרשת החלטת מייסד";

export function evaluateCommercialReadiness(input: CommercialReadinessInput): CommercialReadiness {
  const s = input.settings;
  const registry = buildProviderRegistry({ env: input.env, settings: s, liveAdapters: input.liveAdapters });

  const commercial: ReadinessItem[] = [
    item("voucher_validity", "תוקף שובר (ימים)", validVoucherValidityDays(s.voucherValidityDays), "founder", SET, MISSING),
    item("voucher_partial", "מימוש חלקי של שובר", s.allowPartialRedemption != null, "founder", SET, MISSING),
    item("voucher_topup", "השלמת תשלום על ידי הלקוח", s.allowCustomerTopup != null, "founder", SET, MISSING),
    item("voucher_method", "שיטת מימוש שובר", Boolean(s.redemptionMethod?.trim()), "founder", SET, MISSING),
    item("commission", "עמלת ברירת מחדל", s.commissionPercent != null, "founder", SET, MISSING),
    item("payment_terms", "תנאי תשלום לבית העסק (ימים)", s.paymentTermsDays != null, "founder", SET, MISSING),
    item("money_rounding", "כלל עיגול סכומים", registry.settlements.checks[3]?.ok === true, "founder", SET, MISSING),
    item("vat", "שיעור מע״מ והאם המחיר כולל מע״מ", s.vatRatePercent != null && s.vatIncluded != null, "founder", SET, MISSING),
    item("document_kind", "סוג מסמך ומטבע", s.documentKind != null && s.documentCurrency != null, "founder", SET, MISSING),
  ];
  if (!s.settingsReadable) {
    commercial.unshift(
      item("settings_readable", "קריאת הגדרות הפלטפורמה", false, "code", "", "לא ניתן לקרוא את הגדרות הפלטפורמה"),
    );
  }

  const providers: ReadinessItem[] = [
    item("payments_live", "ספק סליקה חי", registry.payments.liveReady, "external", "מחובר", registry.payments.blockers.join(" ")),
    item("messaging_live", "ספק הודעות חי (SMS / WhatsApp / אימייל)", registry.messaging.liveReady, "external", "מחובר", registry.messaging.blockers.join(" ")),
    item("invoicing_live", "ספק חשבוניות חי", registry.invoicing.liveReady, "external", "מחובר", registry.invoicing.blockers.join(" ")),
    item("settlements_switch", "התחשבנות עם בתי עסק", registry.settlements.liveReady, "founder", "פעיל ומוגדר", registry.settlements.blockers.join(" ")),
    item("external_alerts", "התראות חיצוניות", alertWebhookConfigured(input.env), "external", "מוגדרות", "התראות חיצוניות אינן פעילות"),
  ];

  const legalPublished = legalDraftsEnabledFromEnv(input.env) && !input.legalPlaceholdersRemain;
  const betaMode = betaGateMode({
    enabled: input.env.BETA_ACCESS_ENABLED,
    password: input.env.BETA_ACCESS_PASSWORD,
    secret: input.env.BETA_ACCESS_SECRET,
  });
  const legalLaunch: ReadinessItem[] = [
    item(
      "legal_pages",
      "פרסום דפים משפטיים",
      legalPublished,
      "legal",
      "פורסמו",
      input.legalPlaceholdersRemain
        ? "הדפים המשפטיים עדיין טיוטה עם פרטים חסרים או סימוני בדיקה"
        : "הדפים המשפטיים מוסתרים",
    ),
    item(
      "beta_gate",
      "פתיחת שער הבטא לציבור",
      betaMode === "open",
      "founder",
      "פתוח",
      "שער הבטא סגור — נדרש אישור מייסד לפתיחה",
    ),
  ];

  const groups: ReadinessGroup[] = [
    { id: "commercial", title: GROUP_TITLES.commercial, items: commercial },
    { id: "providers", title: GROUP_TITLES.providers, items: providers },
    { id: "legal_launch", title: GROUP_TITLES.legal_launch, items: legalLaunch },
  ];

  const all = groups.flatMap((group) => group.items);
  const blocked = all.filter((entry) => !entry.ready);
  return {
    launchReady: blocked.length === 0,
    readyCount: all.length - blocked.length,
    blockerCount: blocked.length,
    codeReady: !blocked.some((entry) => entry.owner === "code"),
    externalOrFounderBlocked: blocked.some((entry) => entry.owner !== "code"),
    groups,
    providers: [registry.payments, registry.messaging, registry.invoicing, registry.settlements],
  };
}
