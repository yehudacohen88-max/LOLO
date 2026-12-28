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
import {
  claimNotification,
  completeNotification,
  failNotification,
  notificationLedgerKey,
} from "./idempotency";
import {
  IdempotencyStoreError,
  assertStoreAllowed,
  resolveDefaultIdempotencyStore,
  type IdempotencyStore,
} from "@/lib/idempotency/store";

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
  private readonly env: EnvLike;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly idempotency: IdempotencyStore | undefined;
  private storePromise: Promise<IdempotencyStore> | null = null;

  constructor(
    env: EnvLike = process.env,
    fetchImpl?: FetchLike,
    options: { idempotencyStore?: IdempotencyStore } = {},
  ) {
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.idempotency = options.idempotencyStore;
  }

  /** Durable idempotency store, resolved lazily; fails closed in a server runtime without durable storage. */
  private store(): Promise<IdempotencyStore> {
    if (!this.storePromise) {
      this.storePromise = (async () => {
        try {
          if (this.idempotency) {
            return assertStoreAllowed(this.idempotency);
          }
          return await resolveDefaultIdempotencyStore();
        } catch (error) {
          if (error instanceof IdempotencyStoreError) {
            throw new MessagingConnectorError(error.code, error.message);
          }
          throw error;
        }
      })().catch((error) => {
        this.storePromise = null;
        throw error;
      });
    }
    return this.storePromise;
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
    const live = this.liveReady(input.channel);
    if (!live && liveMessagingEnabled(this.env)) {
      throw new MessagingConnectorError(
        "phone_provider_not_configured",
        "שליחה חיה הופעלה אך חסרים פרטי החיבור לספק. לא נשלחה הודעה.",
      );
    }
    const resultKey = `${input.channel}|${key}`;
    const store = await this.store();
    const rowKey = notificationLedgerKey(input.channel, key);
    const fingerprint = JSON.stringify({ to, templateId: input.templateId });
    const claim = await claimNotification<PhoneSendResult>(store, rowKey, fingerprint);
    if (!claim.claimed) {
      return claim.result;
    }
    const body = renderConnectorTemplate(input.templateId, input.variables).text;
    const provider = providerName(input.channel, this.env) || "sandbox";

    if (!live) {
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
      await completeNotification(store, rowKey, fingerprint, result);
      return result;
    }

    let result: PhoneSendResult;
    try {
      result = await this.sendLive(input, key, to, body, provider);
    } catch (error) {
      await failNotification(store, rowKey, fingerprint);
      throw error;
    }
    await completeNotification(store, rowKey, fingerprint, result);
    return result;
  }

  private async sendLive(
    input: PhoneSendInput,
    key: string,
    to: string,
    body: string,
    provider: string,
  ): Promise<PhoneSendResult> {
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
    return {
      provider,
      channel: input.channel,
      to,
      providerMessageId: id,
      status: "sent",
      idempotent: false,
    };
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
