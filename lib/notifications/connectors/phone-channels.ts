import { createHash } from "node:crypto";
import {
  MessagingConnectorError,
  liveMessagingEnabled,
  present,
  type EnvLike,
} from "./guard";
import { normalizeIsraeliPhone } from "./phone";
import { renderConnectorTemplate, type ConnectorTemplateId } from "./templates";
import type { FetchLike } from "./email";

/**
 * Provider-agnostic Israeli SMS and WhatsApp Business Cloud sandbox adapter.
 * Phone numbers are normalized to +972 E.164 before anything else.
 * Real sends require LOLO_LIVE_MESSAGING_ENABLED === "true" plus the channel
 * credentials; otherwise the message is recorded locally only.
 */

export type PhoneChannel = "sms" | "whatsapp";

export type PhoneSendInput = {
  channel: PhoneChannel;
  to: string;
  templateId: ConnectorTemplateId;
  variables: Record<string, string>;
  idempotencyKey: string;
};

export type PhoneSendResult = {
  provider: string;
  channel: PhoneChannel;
  to: string;
  providerMessageId: string;
  status: "sent_sandbox" | "sent";
  idempotent: boolean;
};

export type RecordedPhoneMessage = {
  channel: PhoneChannel;
  to: string;
  body: string;
  templateId: ConnectorTemplateId;
  idempotencyKey: string;
};

function providerName(channel: PhoneChannel, env: EnvLike) {
  const raw =
    channel === "sms"
      ? (env.NOTIFICATION_SMS_PROVIDER ?? env.NOTIFICATION_PROVIDER)
      : (env.NOTIFICATION_WHATSAPP_PROVIDER ?? env.NOTIFICATION_PROVIDER);
  return (raw ?? "").trim().toLowerCase();
}

export class PhoneChannelSandboxAdapter {
  readonly recorded: RecordedPhoneMessage[] = [];
  networkCalls = 0;
  private readonly results = new Map<string, PhoneSendResult>();
  private readonly env: EnvLike;
  private readonly fetchImpl: FetchLike | undefined;

  constructor(env: EnvLike = process.env, fetchImpl?: FetchLike) {
    this.env = env;
    this.fetchImpl = fetchImpl;
  }

  private credentialsPresent(channel: PhoneChannel) {
    if (channel === "sms") {
      return (
        present(this.env.SMS_PROVIDER_API_URL) &&
        present(this.env.SMS_PROVIDER_API_KEY) &&
        present(this.env.SMS_PROVIDER_SENDER)
      );
    }
    return (
      present(this.env.WHATSAPP_ACCESS_TOKEN) && present(this.env.WHATSAPP_PHONE_NUMBER_ID)
    );
  }

  liveReady(channel: PhoneChannel) {
    const name = providerName(channel, this.env);
    const named = name !== "" && name !== "simulated" && name !== "sandbox";
    return liveMessagingEnabled(this.env) && named && this.credentialsPresent(channel);
  }

  async send(input: PhoneSendInput): Promise<PhoneSendResult> {
    const to = normalizeIsraeliPhone(input.to);
    const key = input.idempotencyKey.trim();
    if (key.length < 8) {
      throw new MessagingConnectorError("idempotency_key_invalid", "מפתח מניעת כפילות חסר.");
    }
    const resultKey = `${input.channel}|${key}`;
    const previous = this.results.get(resultKey);
    if (previous) {
      return { ...previous, idempotent: true };
    }
    const body = renderConnectorTemplate(input.templateId, input.variables).text;
    const provider = providerName(input.channel, this.env) || "sandbox";

    if (!this.liveReady(input.channel)) {
      if (liveMessagingEnabled(this.env)) {
        throw new MessagingConnectorError(
          "phone_provider_not_configured",
          "שליחה חיה הופעלה אך חסרים פרטי החיבור לספק. לא נשלחה הודעה.",
        );
      }
      this.recorded.push({ channel: input.channel, to, body, templateId: input.templateId, idempotencyKey: key });
      const digest = createHash("sha256").update(resultKey).digest("hex").slice(0, 20);
      const result: PhoneSendResult = {
        provider: "sandbox",
        channel: input.channel,
        to,
        providerMessageId: `sbx-${input.channel}-${digest}`,
        status: "sent_sandbox",
        idempotent: false,
      };
      this.results.set(resultKey, result);
      return result;
    }

    const fetchImpl = this.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.networkCalls += 1;
    let url: string;
    let headers: Record<string, string>;
    let payload: Record<string, unknown>;
    if (input.channel === "sms") {
      url = (this.env.SMS_PROVIDER_API_URL ?? "").trim();
      if (!/^https:\/\//i.test(url)) {
        throw new MessagingConnectorError("sms_provider_not_configured", "כתובת ספק ה-SMS חייבת להיות HTTPS.");
      }
      headers = {
        "content-type": "application/json",
        authorization: `Bearer ${(this.env.SMS_PROVIDER_API_KEY ?? "").trim()}`,
        "idempotency-key": key,
      };
      payload = { to, from: (this.env.SMS_PROVIDER_SENDER ?? "").trim(), body };
    } else {
      const phoneId = (this.env.WHATSAPP_PHONE_NUMBER_ID ?? "").trim();
      url = `https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}/messages`;
      headers = {
        "content-type": "application/json",
        authorization: `Bearer ${(this.env.WHATSAPP_ACCESS_TOKEN ?? "").trim()}`,
      };
      payload = {
        messaging_product: "whatsapp",
        to: to.replace(/^\+/, ""),
        type: "text",
        text: { body },
      };
    }
    const response = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload) });
    if (!response.ok) {
      throw new MessagingConnectorError("phone_provider_failed", `ספק ההודעות החזיר שגיאה (${response.status}).`);
    }
    const json = (await response.json()) as { id?: unknown; message_id?: unknown; messages?: Array<{ id?: unknown }> };
    const id =
      (typeof json?.id === "string" && json.id) ||
      (typeof json?.message_id === "string" && json.message_id) ||
      (typeof json?.messages?.[0]?.id === "string" && json.messages[0].id) ||
      "";
    if (!id) {
      throw new MessagingConnectorError("phone_provider_response_invalid", "ספק ההודעות לא החזיר מזהה.");
    }
    const result: PhoneSendResult = {
      provider,
      channel: input.channel,
      to,
      providerMessageId: id,
      status: "sent",
      idempotent: false,
    };
    this.results.set(resultKey, result);
    return result;
  }
}

export function phoneConnectorStatus(env: EnvLike = process.env) {
  const sms = providerName("sms", env);
  const whatsapp = providerName("whatsapp", env);
  return {
    sandboxAdapterAvailable: true,
    smsProviderNamed: sms !== "" && sms !== "simulated" && sms !== "sandbox",
    whatsappProviderNamed: whatsapp !== "" && whatsapp !== "simulated" && whatsapp !== "sandbox",
    liveFlagEnabled: liveMessagingEnabled(env),
  };
}
