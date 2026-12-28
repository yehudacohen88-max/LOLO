import { createHash } from "node:crypto";
import {
  MessagingConnectorError,
  liveMessagingEnabled,
  present,
  type EnvLike,
} from "./guard";
import { renderConnectorTemplate, type ConnectorTemplateId } from "./templates";

/**
 * Resend-ready email adapter.
 *
 * Default is sandbox: the rendered Hebrew RTL message is recorded in memory
 * and a deterministic sandbox id is returned. A real Resend call happens only
 * when LOLO_LIVE_MESSAGING_ENABLED === "true", RESEND_API_KEY and
 * NOTIFICATION_EMAIL_FROM are set, and the provider name is "resend".
 * Even then, sending to real customers needs founder approval; nothing in the
 * app runtime calls this adapter yet.
 */

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type EmailSendInput = {
  to: string;
  templateId: ConnectorTemplateId;
  variables: Record<string, string>;
  idempotencyKey: string;
};

export type EmailSendResult = {
  provider: string;
  providerMessageId: string;
  status: "sent_sandbox" | "sent";
  idempotent: boolean;
};

export type RecordedEmail = {
  to: string;
  subject: string;
  html: string;
  text: string;
  templateId: ConnectorTemplateId;
  idempotencyKey: string;
};

const RESEND_ENDPOINT = "https://api.resend.com/emails";

function validEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 254;
}

export class ResendEmailAdapter {
  readonly name = "resend";
  readonly recorded: RecordedEmail[] = [];
  networkCalls = 0;
  private readonly results = new Map<string, EmailSendResult>();
  private readonly env: EnvLike;
  private readonly fetchImpl: FetchLike | undefined;

  constructor(env: EnvLike = process.env, fetchImpl?: FetchLike) {
    this.env = env;
    this.fetchImpl = fetchImpl;
  }

  get sandbox() {
    return !this.liveReady();
  }

  private liveReady() {
    return (
      liveMessagingEnabled(this.env) &&
      (this.env.NOTIFICATION_EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend" &&
      present(this.env.RESEND_API_KEY) &&
      present(this.env.NOTIFICATION_EMAIL_FROM)
    );
  }

  async send(input: EmailSendInput): Promise<EmailSendResult> {
    const to = input.to.trim();
    if (!validEmail(to)) {
      throw new MessagingConnectorError("email_invalid", "כתובת האימייל אינה תקינה.");
    }
    const key = input.idempotencyKey.trim();
    if (key.length < 8) {
      throw new MessagingConnectorError("idempotency_key_invalid", "מפתח מניעת כפילות חסר.");
    }
    const previous = this.results.get(key);
    if (previous) {
      return { ...previous, idempotent: true };
    }
    const rendered = renderConnectorTemplate(input.templateId, input.variables);

    if (!this.liveReady()) {
      if (liveMessagingEnabled(this.env)) {
        throw new MessagingConnectorError(
          "email_provider_not_configured",
          "שליחת אימייל חיה הופעלה אך חסרים פרטי החיבור לספק. לא נשלח אימייל.",
        );
      }
      this.recorded.push({
        to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        templateId: input.templateId,
        idempotencyKey: key,
      });
      const digest = createHash("sha256").update(`resend|${key}`).digest("hex").slice(0, 20);
      const result: EmailSendResult = {
        provider: this.name,
        providerMessageId: `sbx-email-${digest}`,
        status: "sent_sandbox",
        idempotent: false,
      };
      this.results.set(key, result);
      return result;
    }

    const fetchImpl = this.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
    this.networkCalls += 1;
    const response = await fetchImpl(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${(this.env.RESEND_API_KEY ?? "").trim()}`,
        "idempotency-key": key,
      },
      body: JSON.stringify({
        from: (this.env.NOTIFICATION_EMAIL_FROM ?? "").trim(),
        to: [to],
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      }),
    });
    if (!response.ok) {
      throw new MessagingConnectorError("email_provider_failed", `ספק האימייל החזיר שגיאה (${response.status}).`);
    }
    const body = (await response.json()) as { id?: unknown };
    const id = typeof body?.id === "string" ? body.id : "";
    if (!id) {
      throw new MessagingConnectorError("email_provider_response_invalid", "ספק האימייל לא החזיר מזהה.");
    }
    const result: EmailSendResult = {
      provider: this.name,
      providerMessageId: id,
      status: "sent",
      idempotent: false,
    };
    this.results.set(key, result);
    return result;
  }
}

/** Boolean-only status for readiness. Never returns an env value. */
export function emailConnectorStatus(env: EnvLike = process.env) {
  return {
    sandboxAdapterAvailable: true,
    providerNamed: (env.NOTIFICATION_EMAIL_PROVIDER ?? "").trim().toLowerCase() === "resend",
    apiKeyPresent: present(env.RESEND_API_KEY),
    fromPresent: present(env.NOTIFICATION_EMAIL_FROM),
    liveFlagEnabled: liveMessagingEnabled(env),
  };
}
