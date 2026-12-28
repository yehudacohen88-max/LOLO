import { escapeTemplateValue } from "@/lib/notifications/templates";

/**
 * Hebrew RTL transactional templates for the sandbox connectors.
 * They add the greeting-card link message on top of the existing built-in
 * notification templates. No commercial term (validity, fee, refund policy)
 * is written into the copy.
 */

export const CONNECTOR_TEMPLATE_IDS = [
  "guest_payment_confirmation",
  "host_voucher_issued",
  "store_redemption_notice",
  "greeting_card_link",
  "guest_gift_invite",
  "voucher_delivery",
] as const;
export type ConnectorTemplateId = (typeof CONNECTOR_TEMPLATE_IDS)[number];

const COPY: Record<ConnectorTemplateId, { subject: string; body: string[] }> = {
  guest_payment_confirmation: {
    subject: "אישור השתתפות במתנה – {{eventTitle}}",
    body: [
      "שלום {{guestName}},",
      "תודה שהשתתפת במתנה ל{{eventTitle}}.",
      "סכום ההשתתפות: {{amount}}",
      "מספר הזמנה: {{orderId}}",
    ],
  },
  host_voucher_issued: {
    subject: "השובר של {{eventTitle}} הונפק",
    body: [
      "שלום {{hostName}},",
      "הונפק שובר אחד לבית העסק {{storeName}} עבור {{giftTitle}}.",
      "סכום השובר: {{amount}}",
    ],
  },
  store_redemption_notice: {
    subject: "מימוש שובר – {{storeName}}",
    body: [
      "נרשם מימוש שובר בבית העסק {{storeName}}.",
      "סכום שמומש: {{amount}}",
      "אירוע: {{eventTitle}}",
    ],
  },
  greeting_card_link: {
    subject: "כרטיס הברכה ל{{eventTitle}}",
    body: [
      "שלום {{hostName}},",
      "כרטיס הברכה עם ברכות האורחים מוכן:",
      "{{greetingCardUrl}}",
    ],
  },
  guest_gift_invite: {
    subject: "הזמנה להשתתף במתנה – {{eventTitle}}",
    body: ["{{hostName}} מזמין/ה אותך להשתתף במתנה ל{{eventTitle}}:", "{{inviteUrl}}"],
  },
  voucher_delivery: {
    subject: "השובר שלך – {{storeName}}",
    body: ["השובר ל{{storeName}} מוכן.", "קוד השובר: {{voucherCode}}", "סכום: {{amount}}"],
  },
};

export type RenderedConnectorTemplate = {
  templateId: ConnectorTemplateId;
  subject: string;
  text: string;
  html: string;
};

function escapeHtml(value: string) {
  return escapeTemplateValue(value, "email");
}

function fill(source: string, variables: Record<string, string>, escape: boolean) {
  return source.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(variables, key)) {
      return match;
    }
    const value = (variables[key] ?? "").slice(0, 500);
    return escape ? escapeHtml(value) : value;
  });
}

export function renderConnectorTemplate(
  templateId: ConnectorTemplateId,
  variables: Record<string, string>,
): RenderedConnectorTemplate {
  const copy = COPY[templateId];
  const subject = fill(copy.subject, variables, false).trim();
  const textLines = copy.body.map((line) => fill(line, variables, false));
  const htmlLines = copy.body.map((line) => fill(line, variables, true));
  const html = [
    '<!doctype html><html lang="he" dir="rtl"><body dir="rtl" style="direction:rtl;text-align:right;font-family:Arial,sans-serif">',
    ...htmlLines.map((line) => `<p dir="rtl">${line}</p>`),
    "</body></html>",
  ].join("");
  return { templateId, subject, text: textLines.join("\n"), html };
}
