import { createNotificationProvider, type NotificationProviderEnv } from "./providers";
import type {
  NotificationChannel,
  NotificationMessage,
  NotificationProvider,
  NotificationStore,
} from "./types";

export const MAX_NOTIFICATION_RETRIES = 3;

const REFUSED_ERROR = "הספק אינו מחובר. לא נשלחה הודעה.";
const RETRY_META_PREFIX = "retry_attempt:";

export type NotificationRetryErrorCode =
  | "not_found"
  | "in_progress"
  | "max_retries_exceeded";

export class NotificationRetryError extends Error {
  readonly code: NotificationRetryErrorCode;
  readonly status: number;

  constructor(code: NotificationRetryErrorCode, message: string, status: number) {
    super(message);
    this.name = "NotificationRetryError";
    this.code = code;
    this.status = status;
  }
}

export type NotificationRetryDeps = {
  store: NotificationStore;
  providers?: Partial<Record<NotificationChannel, NotificationProvider>>;
  env?: NotificationProviderEnv;
  maxRetries?: number;
};

export type NotificationRetryResult = {
  message: NotificationMessage;
  retried: boolean;
  idempotent: boolean;
  attempts: number;
};

export function parseRetryAttempts(providerResponse: string | null): number {
  if (!providerResponse) {
    return 0;
  }
  const match = providerResponse.match(/retry_attempt:(\d+)/);
  if (!match) {
    return 0;
  }
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function formatRetryFailureMeta(attempt: number, maxRetries = MAX_NOTIFICATION_RETRIES) {
  return `${RETRY_META_PREFIX}${attempt}/${maxRetries}`;
}

function errorText(error: unknown) {
  const message = error instanceof Error && error.message ? error.message : "שליחת ההודעה נכשלה.";
  return message.replace(/\s+/g, " ").trim().slice(0, 500);
}

function providerFor(channel: NotificationChannel, deps: NotificationRetryDeps) {
  return deps.providers?.[channel] ?? createNotificationProvider(channel, deps.env);
}

/**
 * Retries a failed simulated notification in place, preserving the original
 * idempotency row (no duplicate notification rows) and enforcing bounded retries.
 * Already-sent notifications return idempotently without re-sending.
 * Live providers fail closed without opening a network socket.
 */
export async function retryNotificationMessage(
  notificationId: string,
  deps: NotificationRetryDeps,
): Promise<NotificationRetryResult> {
  const maxRetries = deps.maxRetries ?? MAX_NOTIFICATION_RETRIES;
  const existing = await deps.store.findById(notificationId);
  if (!existing) {
    throw new NotificationRetryError("not_found", "ההודעה לא נמצאה.", 404);
  }

  const priorAttempts = parseRetryAttempts(existing.providerResponse);
  if (existing.status === "sent_simulated") {
    return {
      message: existing,
      retried: false,
      idempotent: true,
      attempts: priorAttempts,
    };
  }
  if (existing.status === "queued") {
    throw new NotificationRetryError(
      "in_progress",
      "ההודעה נמצאת כעת בתהליך שליחה.",
      409,
    );
  }
  if (priorAttempts >= maxRetries) {
    throw new NotificationRetryError(
      "max_retries_exceeded",
      `חרגת ממספר ניסיונות החזרה המרבי (${maxRetries}).`,
      409,
    );
  }

  const provider = providerFor(existing.channel, deps);
  const claimed = await deps.store.claimRetry(existing.id, provider.name);
  if (!claimed) {
    const latest = await deps.store.findById(existing.id);
    if (latest?.status === "sent_simulated") {
      return {
        message: latest,
        retried: false,
        idempotent: true,
        attempts: parseRetryAttempts(latest.providerResponse),
      };
    }
    throw new NotificationRetryError(
      "in_progress",
      "ההודעה נמצאת כעת בתהליך שליחה.",
      409,
    );
  }

  const nextAttempt = priorAttempts + 1;
  if (!provider.isSimulated || provider.name !== "simulated") {
    const failed = await deps.store.markFailed(
      claimed.id,
      REFUSED_ERROR,
      formatRetryFailureMeta(nextAttempt, maxRetries),
    );
    return {
      message: failed,
      retried: true,
      idempotent: false,
      attempts: nextAttempt,
    };
  }

  try {
    const result = await provider.send({
      channel: claimed.channel,
      to: claimed.recipient,
      subject: claimed.subject,
      body: claimed.body,
      templateId: claimed.templateId,
      eventType: claimed.eventType,
      entityId: claimed.entityId,
    });
    const sent = await deps.store.markSent(
      claimed.id,
      result.providerMessageId,
      `simulated; no network (retry ${nextAttempt}/${maxRetries})`,
    );
    return {
      message: sent,
      retried: true,
      idempotent: false,
      attempts: nextAttempt,
    };
  } catch (error) {
    const failed = await deps.store.markFailed(
      claimed.id,
      errorText(error),
      formatRetryFailureMeta(nextAttempt, maxRetries),
    );
    return {
      message: failed,
      retried: true,
      idempotent: false,
      attempts: nextAttempt,
    };
  }
}
