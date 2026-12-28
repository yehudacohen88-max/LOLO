/**
 * Live messaging guard. A real email / SMS / WhatsApp send is possible only
 * when LOLO_LIVE_MESSAGING_ENABLED is exactly "true" AND the channel
 * credentials exist. Anything else stays sandbox: the message is recorded
 * locally and nothing leaves the process.
 */

export type EnvLike = Record<string, string | undefined>;

export const LIVE_MESSAGING_FLAG = "LOLO_LIVE_MESSAGING_ENABLED";

export function liveMessagingEnabled(env: EnvLike) {
  return env[LIVE_MESSAGING_FLAG] === "true";
}

export function present(value: string | undefined) {
  return Boolean((value ?? "").trim());
}

export class MessagingConnectorError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MessagingConnectorError";
    this.code = code;
  }
}
