import { MessagingConnectorError } from "./guard";

/**
 * Normalizes an Israeli phone number to E.164 (+972XXXXXXXXX).
 * Accepts local formats (050-123-4567, 03 1234567), 972..., 00972... and
 * +972.... Non-Israeli international numbers are refused: LOLO messaging in
 * this package targets Israeli recipients only.
 */
export function normalizeIsraeliPhone(raw: string | null | undefined): string {
  const input = (raw ?? "").trim();
  if (!input) {
    throw new MessagingConnectorError("phone_missing", "חסר מספר טלפון.");
  }
  let value = input.replace(/[\s\-().]/g, "");
  if (value.startsWith("00")) {
    value = `+${value.slice(2)}`;
  }
  if (value.startsWith("+")) {
    if (!value.startsWith("+972")) {
      throw new MessagingConnectorError("phone_not_israeli", "מספר הטלפון אינו ישראלי.");
    }
    value = value.slice(4);
  } else if (value.startsWith("972")) {
    value = value.slice(3);
  } else if (value.startsWith("0")) {
    value = value.slice(1);
  } else {
    throw new MessagingConnectorError("phone_invalid", "מספר הטלפון אינו תקין.");
  }
  if (value.startsWith("0")) {
    value = value.slice(1);
  }
  if (!/^\d+$/.test(value)) {
    throw new MessagingConnectorError("phone_invalid", "מספר הטלפון אינו תקין.");
  }
  // Mobile: 5X + 7 digits (9). Landline: area digit + 7 digits (8).
  const mobile = /^5\d{8}$/.test(value);
  const landline = /^[2-489]\d{7}$/.test(value);
  const voip = /^7\d{8}$/.test(value);
  if (!mobile && !landline && !voip) {
    throw new MessagingConnectorError("phone_invalid", "מספר הטלפון אינו תקין.");
  }
  return `+972${value}`;
}

export function tryNormalizeIsraeliPhone(raw: string | null | undefined) {
  try {
    return normalizeIsraeliPhone(raw);
  } catch {
    return null;
  }
}

/** Log-safe form: country code and last two digits only. */
export function maskPhone(e164: string) {
  return `${e164.slice(0, 4)}*****${e164.slice(-2)}`;
}
