import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { ADMIN_SESSION_COOKIE, createAdminSessionToken } from "../lib/admin/session";
import { HOST_SESSION_COOKIE, createHostSessionToken } from "../lib/host/session";
import { MemoryDocumentStore } from "../lib/invoices/memory-store";
import {
  RefusedDocumentProvider,
  SimulatedDocumentProvider,
} from "../lib/invoices/providers";
import { TEST_DOCUMENT_WATERMARK } from "../lib/invoices/render";
import { DocumentRetryError, retryOrderDocument } from "../lib/invoices/retry";
import { handleDocumentRetry, handleDocumentsList } from "../lib/invoices/route-handlers";
import { DocumentConfigError, emptyDocumentSettings } from "../lib/invoices/settings";
import type {
  DocumentOrder,
  DocumentProvider,
  DocumentSettings,
} from "../lib/invoices/types";
import {
  onPaymentCompleted,
  onRefundRecorded,
  onVoucherIssued,
  onVoucherRedeemed,
} from "../lib/notifications/events";
import { MemoryNotificationStore } from "../lib/notifications/memory-store";
import {
  RefusedChannelProvider,
  SimulatedChannelProvider,
  createSimulatedProviders,
} from "../lib/notifications/providers";
import {
  MAX_NOTIFICATION_RETRIES,
  NotificationRetryError,
  retryNotificationMessage,
} from "../lib/notifications/retry";
import {
  handleNotificationRetry,
  handleNotificationsList,
} from "../lib/notifications/route-handlers";
import type {
  NotificationChannel,
  NotificationProvider,
  PurchaseNotice,
  RedemptionNotice,
  VoucherNotice,
} from "../lib/notifications/types";
import { STORE_SESSION_COOKIE, createStoreSessionToken } from "../lib/store/session";
import { __clearTestCookies, __setTestCookies } from "./next-headers-stub.mjs";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const VOUCHER_ID = "22222222-2222-4222-8222-222222222222";
const REDEMPTION_ID = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";
const STORE_ID = "55555555-5555-4555-8555-555555555555";

function samplePurchase(overrides: Partial<PurchaseNotice> = {}): PurchaseNotice {
  return {
    orderId: ORDER_ID,
    wantsConfirmation: true,
    guestName: "דנה לוי",
    guestEmail: "dana@example.com",
    guestPhone: "050-1234567",
    hostName: "מאיה כהן",
    eventTitle: "יום הולדת 30 למאיה",
    contributionAmount: 200,
    chargedAmount: 205,
    currency: null,
    paymentProvider: "demo",
    paymentReference: "demo-wire-001",
    paymentStatus: "paid",
    ...overrides,
  };
}

function sampleOrder(overrides: Partial<DocumentOrder> = {}): DocumentOrder {
  return {
    id: ORDER_ID,
    eventTitle: "יום הולדת 30 למאיה",
    guestName: "דנה לוי",
    contributionAmount: 200,
    feeAmount: 5,
    chargedAmount: 205,
    paymentProvider: "demo",
    paymentReference: "demo-wire-001",
    paymentStatus: "paid",
    ...overrides,
  };
}

function readyDocSettings(overrides: Partial<DocumentSettings> = {}): DocumentSettings {
  return {
    vatRatePercent: 18,
    vatIncluded: false,
    documentKind: "receipt",
    currency: "ILS",
    ...overrides,
  };
}

function sampleVoucher(overrides: Partial<VoucherNotice> = {}): VoucherNotice {
  return {
    voucherId: VOUCHER_ID,
    code: "LOLO-WIRE-01",
    amount: 200,
    eventTitle: "יום הולדת 30 למאיה",
    giftTitle: "מכונת אספרסו",
    storeName: "קפה הצפון",
    relatedOrderId: null,
    currency: null,
    ...overrides,
  };
}

function sampleRedemption(overrides: Partial<RedemptionNotice> = {}): RedemptionNotice {
  return {
    redemptionId: REDEMPTION_ID,
    voucherId: VOUCHER_ID,
    code: "LOLO-WIRE-01",
    amount: 120,
    eventTitle: "יום הולדת 30 למאיה",
    storeName: "קפה הצפון",
    relatedOrderId: null,
    currency: null,
    ...overrides,
  };
}

class FailingSimulatedNotificationProvider implements NotificationProvider {
  readonly name = "simulated";
  readonly isSimulated = true;
  readonly channel: NotificationChannel;
  private readonly message: string;
  sendCalls = 0;

  constructor(channel: NotificationChannel, message = "simulated timeout") {
    this.channel = channel;
    this.message = message;
  }

  async send(): Promise<never> {
    this.sendCalls += 1;
    throw new Error(this.message);
  }
}

class FailingSimulatedDocumentProvider implements DocumentProvider {
  readonly name = "simulated";
  readonly isSimulated = true;
  issueCalls = 0;
  cancelCalls = 0;

  async issue(): Promise<never> {
    this.issueCalls += 1;
    throw new Error("simulated document failure");
  }

  async cancel(): Promise<never> {
    this.cancelCalls += 1;
    throw new Error("simulated credit failure");
  }
}

describe("notifications & documents event wiring (simulated-only)", () => {
  it("wires payment completed to guest confirmation, host update, and simulated document when configured", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    const effects = await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      loadHostEmail: async () => "maya@example.com",
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
    });

    assert.equal(effects.purchaseNotification.ok, true);
    assert.equal(effects.hostNotification.ok, true);
    assert.equal(effects.document.status, "issued");
    if (effects.document.status === "issued") {
      assert.equal(effects.document.idempotent, false);
      assert.equal(effects.document.document.simulated, true);
      assert.equal(effects.document.document.watermark, TEST_DOCUMENT_WATERMARK);
    }

    assert.equal(notifStore.rows.size, 2);
    const allMessages = await notifStore.list({ limit: 10 });
    assert.ok(allMessages.every((m) => m.simulated === true && m.status === "sent_simulated"));
    assert.ok(allMessages.some((m) => m.eventType === "purchase_confirmed" && m.recipient === "dana@example.com"));
    assert.ok(allMessages.some((m) => m.eventType === "contribution_updated" && m.recipient === "maya@example.com"));
    assert.equal(docStore.rows.length, 1);
  });

  it("skips document issuance cleanly when VAT/kind/currency are NULL (Production default)", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    const effects = await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      loadHostEmail: async () => "",
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => emptyDocumentSettings(),
      },
    });

    assert.equal(effects.purchaseNotification.ok, true);
    assert.equal(effects.hostNotification.ok, true);
    if (effects.hostNotification.ok) {
      assert.equal(effects.hostNotification.result.skipped, true);
      assert.equal(effects.hostNotification.result.reason, "missing_recipient");
    }
    assert.equal(effects.document.status, "skipped");
    if (effects.document.status === "skipped") {
      assert.equal(effects.document.reason, "settings_unconfigured");
    }
    assert.equal(docStore.rows.length, 0);
    assert.equal(docProvider.sendCalls, 0);
  });

  it("wires refund recorded to guest refund notice and simulated credit document", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
    });
    assert.equal(docStore.rows.length, 1);
    const originalId = docStore.rows[0].id;

    const refundEffects = await onRefundRecorded(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
      },
    });

    assert.equal(refundEffects.refundNotification.ok, true);
    assert.equal(refundEffects.creditDocument.status, "credited");
    if (refundEffects.creditDocument.status === "credited") {
      assert.equal(refundEffects.creditDocument.idempotent, false);
      assert.equal(refundEffects.creditDocument.document.kind, "credit");
      assert.equal(refundEffects.creditDocument.document.relatedDocumentId, originalId);
      assert.equal(refundEffects.creditDocument.document.simulated, true);
      assert.equal(refundEffects.creditDocument.document.watermark, TEST_DOCUMENT_WATERMARK);
    }

    const originalAfter = await docStore.findById(originalId);
    assert.equal(originalAfter?.status, "cancelled");
    const messages = await notifStore.list({ limit: 10 });
    assert.ok(messages.some((m) => m.eventType === "refund" && m.status === "sent_simulated"));
  });

  it("skips credit document cleanly on refund when no open document exists", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    const refundEffects = await onRefundRecorded(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
      },
    });

    assert.equal(refundEffects.refundNotification.ok, true);
    assert.equal(refundEffects.creditDocument.status, "skipped");
    if (refundEffects.creditDocument.status === "skipped") {
      assert.equal(refundEffects.creditDocument.reason, "no_open_document");
    }
    assert.equal(docStore.rows.length, 0);
  });

  it("wires voucher issued and voucher redeemed notifications to linked host email and skips when unlinked", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();

    const issuedLinked = await onVoucherIssued(VOUCHER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadVoucher: async () => sampleVoucher(),
      },
      loadHostEmail: async () => "maya@example.com",
    });
    assert.equal(issuedLinked.voucherNotification.ok, true);
    if (issuedLinked.voucherNotification.ok) {
      assert.equal(issuedLinked.voucherNotification.result.skipped, false);
      assert.equal(issuedLinked.voucherNotification.result.messages[0]?.message.eventType, "voucher_issued");
    }

    const redeemedLinked = await onVoucherRedeemed(REDEMPTION_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadRedemption: async () => sampleRedemption(),
      },
      loadHostEmail: async () => "maya@example.com",
    });
    assert.equal(redeemedLinked.redemptionNotification.ok, true);
    if (redeemedLinked.redemptionNotification.ok) {
      assert.equal(redeemedLinked.redemptionNotification.result.skipped, false);
      assert.equal(redeemedLinked.redemptionNotification.result.messages[0]?.message.eventType, "voucher_redeemed");
    }

    const unlinked = await onVoucherIssued(VOUCHER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadVoucher: async () => sampleVoucher(),
      },
      loadHostEmail: async () => "",
    });
    assert.equal(unlinked.voucherNotification.ok, true);
    if (unlinked.voucherNotification.ok) {
      assert.equal(unlinked.voucherNotification.result.skipped, true);
      assert.equal(unlinked.voucherNotification.result.reason, "missing_recipient");
    }
    assert.equal(notifStore.rows.size, 2);
  });
});

describe("deduplication and concurrent race idempotency", () => {
  it("prevents duplicate notifications and documents on replay and concurrent payment events", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    const run = () =>
      onPaymentCompleted(ORDER_ID, {
        notifications: {
          store: notifStore,
          channels: ["email"],
          providers,
          loadPurchase: async () => samplePurchase(),
        },
        loadHostEmail: async () => "maya@example.com",
        documents: {
          store: docStore,
          provider: docProvider,
          loadOrder: async () => sampleOrder(),
          loadSettings: async () => readyDocSettings(),
        },
      });

    await Promise.all([run(), run(), run()]);
    const replay = await run();

    assert.equal(notifStore.rows.size, 2);
    assert.equal(docStore.rows.length, 1);
    assert.equal(providers.email.sendCalls, 2);
    assert.equal(replay.document.status, "issued");
    if (replay.document.status === "issued") {
      assert.equal(replay.document.idempotent, true);
    }
  });

  it("prevents duplicate refund notices and credit documents on concurrent refund replays", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();

    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
    });

    const runRefund = () =>
      onRefundRecorded(ORDER_ID, {
        notifications: {
          store: notifStore,
          channels: ["email"],
          providers,
          loadPurchase: async () => samplePurchase(),
        },
        documents: {
          store: docStore,
          provider: docProvider,
          loadOrder: async () => sampleOrder(),
        },
      });

    await Promise.all([runRefund(), runRefund(), runRefund()]);
    const credits = docStore.rows.filter((d) => d.kind === "credit");
    assert.equal(credits.length, 1);
    const refundNotices = [...notifStore.rows.values()].filter((m) => m.eventType === "refund");
    assert.equal(refundNotices.length, 1);
  });

  it("prevents duplicate voucher issued and redeemed notifications on replay", async () => {
    const notifStore = new MemoryNotificationStore();
    const providers = createSimulatedProviders();

    const firstIssued = await onVoucherIssued(VOUCHER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadVoucher: async () => sampleVoucher(),
      },
      loadHostEmail: async () => "maya@example.com",
    });
    const secondIssued = await onVoucherIssued(VOUCHER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadVoucher: async () => sampleVoucher(),
      },
      loadHostEmail: async () => "maya@example.com",
    });

    assert.equal(firstIssued.voucherNotification.ok, true);
    assert.equal(secondIssued.voucherNotification.ok, true);
    if (secondIssued.voucherNotification.ok) {
      assert.equal(secondIssued.voucherNotification.result.messages[0]?.idempotent, true);
    }

    await onVoucherRedeemed(REDEMPTION_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadRedemption: async () => sampleRedemption(),
      },
      loadHostEmail: async () => "maya@example.com",
    });
    const secondRedeemed = await onVoucherRedeemed(REDEMPTION_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers,
        loadRedemption: async () => sampleRedemption(),
      },
      loadHostEmail: async () => "maya@example.com",
    });

    assert.equal(secondRedeemed.redemptionNotification.ok, true);
    if (secondRedeemed.redemptionNotification.ok) {
      assert.equal(secondRedeemed.redemptionNotification.result.messages[0]?.idempotent, true);
    }
    assert.equal(notifStore.rows.size, 2);
    assert.equal(providers.email.sendCalls, 2);
  });
});

describe("fail-safe failure handling", () => {
  it("records notification failure and document failure without throwing out of payment flow", async () => {
    const notifStore = new MemoryNotificationStore();
    const failingNotif = new FailingSimulatedNotificationProvider("email", "simulated outage");
    const docStore = new MemoryDocumentStore();
    const failingDoc = new FailingSimulatedDocumentProvider();
    const errors: string[] = [];

    const effects = await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers: { email: failingNotif },
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: failingDoc,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
      onError: (stage) => errors.push(stage),
    });

    assert.equal(effects.purchaseNotification.ok, true);
    if (effects.purchaseNotification.ok) {
      const msg = effects.purchaseNotification.result.messages[0]?.message;
      assert.equal(msg?.status, "failed");
      assert.equal(msg?.error, "simulated outage");
    }
    assert.equal(effects.document.status, "failed");
    assert.ok(errors.includes("payment.document_issue"));
    assert.equal(docStore.rows.length, 0);
  });

  it("isolates DB errors in notification loading so document generation still runs safely", async () => {
    const notifStore = new MemoryNotificationStore();
    const docStore = new MemoryDocumentStore();
    const docProvider = new SimulatedDocumentProvider();
    const errors: string[] = [];

    const effects = await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers: createSimulatedProviders(),
        loadPurchase: async () => {
          throw new Error("temporary db disconnect");
        },
      },
      documents: {
        store: docStore,
        provider: docProvider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
      onError: (stage) => errors.push(stage),
    });

    assert.equal(effects.purchaseNotification.ok, false);
    assert.equal(effects.document.status, "issued");
    assert.equal(docStore.rows.length, 1);
    assert.ok(errors.includes("payment.purchase_notification"));
  });

  it("refuses live providers without opening any network socket during event wiring", async () => {
    const notifStore = new MemoryNotificationStore();
    const liveNotif = new RefusedChannelProvider("email", "resend");
    const docStore = new MemoryDocumentStore();
    const liveDoc = new RefusedDocumentProvider("greeninvoice");

    const effects = await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers: { email: liveNotif },
        loadPurchase: async () => samplePurchase(),
      },
      documents: {
        store: docStore,
        provider: liveDoc,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
      },
    });

    assert.equal(liveNotif.sendCalls, 0);
    assert.equal(liveDoc.sendCalls, 0);
    assert.equal(effects.purchaseNotification.ok, true);
    if (effects.purchaseNotification.ok) {
      assert.equal(effects.purchaseNotification.result.messages[0]?.message.status, "failed");
    }
    assert.equal(effects.document.status, "skipped");
    assert.equal(docStore.rows.length, 0);
  });
});

describe("bounded, idempotent retry flows", () => {
  it("retries a failed notification in place without creating duplicates and is idempotent once sent", async () => {
    const store = new MemoryNotificationStore();
    const failing = new FailingSimulatedNotificationProvider("email", "transient error");

    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store,
        channels: ["email"],
        providers: { email: failing },
        loadPurchase: async () => samplePurchase(),
      },
    });

    assert.equal(store.rows.size, 1);
    const [row] = [...store.rows.values()];
    assert.equal(row.status, "failed");

    const working = new SimulatedChannelProvider("email");
    const retried = await retryNotificationMessage(row.id, {
      store,
      providers: { email: working },
    });
    assert.equal(retried.retried, true);
    assert.equal(retried.idempotent, false);
    assert.equal(retried.attempts, 1);
    assert.equal(retried.message.id, row.id);
    assert.equal(retried.message.status, "sent_simulated");
    assert.equal(retried.message.error, null);
    assert.equal(store.rows.size, 1);
    assert.equal(working.sendCalls, 1);

    // Retrying an already-sent notification is an idempotent no-op
    const secondRetry = await retryNotificationMessage(row.id, {
      store,
      providers: { email: working },
    });
    assert.equal(secondRetry.retried, false);
    assert.equal(secondRetry.idempotent, true);
    assert.equal(working.sendCalls, 1);
  });

  it("enforces bounded retries (max 3) and refuses live providers on retry", async () => {
    const store = new MemoryNotificationStore();
    const failing = new FailingSimulatedNotificationProvider("email", "persistent error");

    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store,
        channels: ["email"],
        providers: { email: failing },
        loadPurchase: async () => samplePurchase(),
      },
    });
    const [row] = [...store.rows.values()];

    for (let attempt = 1; attempt <= MAX_NOTIFICATION_RETRIES; attempt += 1) {
      const result = await retryNotificationMessage(row.id, {
        store,
        providers: { email: failing },
      });
      assert.equal(result.attempts, attempt);
      assert.equal(result.message.status, "failed");
    }

    await assert.rejects(
      () => retryNotificationMessage(row.id, { store, providers: { email: failing } }),
      (error: unknown) =>
        error instanceof NotificationRetryError &&
        error.code === "max_retries_exceeded" &&
        error.status === 409,
    );

    // Live provider on a fresh failed row fails closed without calling send()
    const store2 = new MemoryNotificationStore();
    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: store2,
        channels: ["email"],
        providers: { email: new FailingSimulatedNotificationProvider("email") },
        loadPurchase: async () => samplePurchase(),
      },
    });
    const [row2] = [...store2.rows.values()];
    const live = new RefusedChannelProvider("email", "resend");
    const liveRetry = await retryNotificationMessage(row2.id, {
      store: store2,
      providers: { email: live },
    });
    assert.equal(live.sendCalls, 0);
    assert.equal(liveRetry.message.status, "failed");
  });

  it("retries document issue and credit idempotently and refuses unconfigured settings or unrefunded orders", async () => {
    const docStore = new MemoryDocumentStore();
    const provider = new SimulatedDocumentProvider();

    // Unconfigured settings refuse cleanly
    await assert.rejects(
      () =>
        retryOrderDocument(
          { orderId: ORDER_ID, action: "issue" },
          {
            store: docStore,
            provider,
            loadOrder: async () => sampleOrder(),
            loadSettings: async () => emptyDocumentSettings(),
            hasRecordedRefund: async () => false,
          },
        ),
      DocumentConfigError,
    );

    // Issue retry succeeds once, then is idempotent
    const firstIssue = await retryOrderDocument(
      { orderId: ORDER_ID, action: "issue" },
      {
        store: docStore,
        provider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => false,
      },
    );
    assert.equal(firstIssue.idempotent, false);
    assert.equal(firstIssue.document.simulated, true);

    const secondIssue = await retryOrderDocument(
      { orderId: ORDER_ID, action: "issue" },
      {
        store: docStore,
        provider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => false,
      },
    );
    assert.equal(secondIssue.idempotent, true);
    assert.equal(secondIssue.document.id, firstIssue.document.id);
    assert.equal(docStore.rows.length, 1);

    // Credit without recorded refund is refused with 409
    await assert.rejects(
      () =>
        retryOrderDocument(
          { orderId: ORDER_ID, action: "credit" },
          {
            store: docStore,
            provider,
            loadOrder: async () => sampleOrder(),
            loadSettings: async () => readyDocSettings(),
            hasRecordedRefund: async () => false,
          },
        ),
      (error: unknown) =>
        error instanceof DocumentRetryError &&
        error.code === "no_refund" &&
        error.status === 409,
    );

    // Credit after refund succeeds once, then is idempotent
    const firstCredit = await retryOrderDocument(
      { orderId: ORDER_ID, action: "credit" },
      {
        store: docStore,
        provider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => true,
      },
    );
    assert.equal(firstCredit.idempotent, false);
    assert.equal(firstCredit.document.kind, "credit");

    const secondCredit = await retryOrderDocument(
      { orderId: ORDER_ID, action: "credit" },
      {
        store: docStore,
        provider,
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => true,
      },
    );
    assert.equal(secondCredit.idempotent, true);
    assert.equal(secondCredit.document.id, firstCredit.document.id);
  });
});

describe("permissions & auth on notifications and documents endpoints", () => {
  const savedEnv = {
    ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET,
    HOST_SESSION_SECRET: process.env.HOST_SESSION_SECRET,
    STORE_SESSION_SECRET: process.env.STORE_SESSION_SECRET,
  };

  beforeEach(() => {
    process.env.ADMIN_SESSION_SECRET = "test-admin-secret-notif-wiring";
    process.env.HOST_SESSION_SECRET = "test-host-secret-notif-wiring";
    process.env.STORE_SESSION_SECRET = "test-store-secret-notif-wiring";
    __clearTestCookies();
  });

  afterEach(() => {
    __clearTestCookies();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("blocks unauthenticated, guest, host, and store sessions from all read and retry endpoints", async () => {
    const notifStore = new MemoryNotificationStore();
    const docStore = new MemoryDocumentStore();
    const providers = createSimulatedProviders();

    const roles: Array<{ name: string; cookies: Record<string, string> }> = [
      { name: "unauthenticated", cookies: {} },
      { name: "guest", cookies: { lolo_guest: "guest-token" } },
      { name: "host", cookies: { [HOST_SESSION_COOKIE]: createHostSessionToken(EVENT_ID, 1) } },
      { name: "store", cookies: { [STORE_SESSION_COOKIE]: createStoreSessionToken(STORE_ID) } },
    ];

    for (const role of roles) {
      __clearTestCookies();
      __setTestCookies(role.cookies);

      const listNotif = await handleNotificationsList(
        new Request("https://lolo.test/api/notifications"),
        { listMessages: (q) => notifStore.list(q) },
      );
      assert.equal(listNotif.status, 401, `${role.name} must get 401 on GET /api/notifications`);

      const retryNotif = await handleNotificationRetry(ORDER_ID, {
        store: notifStore,
        providers,
      });
      assert.equal(retryNotif.status, 401, `${role.name} must get 401 on POST /api/notifications/[id]/retry`);

      const listDocs = await handleDocumentsList(
        new Request("https://lolo.test/api/documents"),
        { listDocs: (q) => docStore.list(q) },
      );
      assert.equal(listDocs.status, 401, `${role.name} must get 401 on GET /api/documents`);

      const retryDoc = await handleDocumentRetry(
        new Request("https://lolo.test/api/documents/retry", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ orderId: ORDER_ID, action: "issue" }),
        }),
        {
          store: docStore,
          provider: new SimulatedDocumentProvider(),
          loadOrder: async () => sampleOrder(),
          loadSettings: async () => readyDocSettings(),
          hasRecordedRefund: async () => false,
        },
      );
      assert.equal(retryDoc.status, 401, `${role.name} must get 401 on POST /api/documents/retry`);
    }
  });

  it("allows admin sessions to list and retry notifications and documents with input validation", async () => {
    const notifStore = new MemoryNotificationStore();
    const docStore = new MemoryDocumentStore();
    const failing = new FailingSimulatedNotificationProvider("email", "temp");
    await onPaymentCompleted(ORDER_ID, {
      notifications: {
        store: notifStore,
        channels: ["email"],
        providers: { email: failing },
        loadPurchase: async () => samplePurchase(),
      },
    });
    const [failedRow] = [...notifStore.rows.values()];

    __setTestCookies({ [ADMIN_SESSION_COOKIE]: createAdminSessionToken() });

    const listNotif = await handleNotificationsList(
      new Request("https://lolo.test/api/notifications"),
      { listMessages: (q) => notifStore.list(q) },
    );
    assert.equal(listNotif.status, 200);

    const badNotifId = await handleNotificationRetry("not-a-uuid", {
      store: notifStore,
      providers: createSimulatedProviders(),
    });
    assert.equal(badNotifId.status, 400);

    const retryOk = await handleNotificationRetry(failedRow.id, {
      store: notifStore,
      providers: createSimulatedProviders(),
    });
    assert.equal(retryOk.status, 200);
    const retryBody = (await retryOk.json()) as { message: { status: string }; retried: boolean };
    assert.equal(retryBody.retried, true);
    assert.equal(retryBody.message.status, "sent_simulated");

    const badDocAction = await handleDocumentRetry(
      new Request("https://lolo.test/api/documents/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: ORDER_ID, action: "delete" }),
      }),
      {
        store: docStore,
        provider: new SimulatedDocumentProvider(),
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => false,
      },
    );
    assert.equal(badDocAction.status, 400);

    const docIssueOk = await handleDocumentRetry(
      new Request("https://lolo.test/api/documents/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: ORDER_ID, action: "issue" }),
      }),
      {
        store: docStore,
        provider: new SimulatedDocumentProvider(),
        loadOrder: async () => sampleOrder(),
        loadSettings: async () => readyDocSettings(),
        hasRecordedRefund: async () => false,
      },
    );
    assert.equal(docIssueOk.status, 200);

    const listDocs = await handleDocumentsList(
      new Request("https://lolo.test/api/documents"),
      { listDocs: (q) => docStore.list(q) },
    );
    assert.equal(listDocs.status, 200);
    const docsBody = (await listDocs.json()) as { documents: Array<{ id: string }> };
    assert.equal(docsBody.documents.length, 1);
  });
});

describe("live application flow wiring guard", () => {
  it("keeps payment, refund, voucher issuance, and voucher redemption wired to simulated effects", () => {
    const root = path.resolve(process.cwd());
    const paymentService = readFileSync(path.join(root, "lib/payments/service.ts"), "utf8");
    const voucherRepo = readFileSync(path.join(root, "lib/vouchers/repository.ts"), "utf8");

    assert.match(paymentService, /triggerPaymentCompletedEffects/);
    assert.match(paymentService, /triggerRefundRecordedEffects/);
    assert.match(voucherRepo, /triggerVoucherIssuedEffects/);
    assert.match(voucherRepo, /triggerVoucherRedeemedEffects/);
  });
});
