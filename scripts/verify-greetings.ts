import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { PDFDocument } from "pdf-lib";
import { handleHostGreetingsPdf } from "../app/api/host/events/[eventId]/greetings/pdf/route";
import {
  GreetingCardError,
  buildGreetingCardData,
  loadHostGreetingCardData,
  type GreetingCardData,
  type GreetingsDbClient,
} from "../lib/greetings/card";
import {
  buildGreetingCardPdf,
  greetingPdfFilename,
  sanitizePdfText,
  toVisualRtlLine,
} from "../lib/greetings/pdf";
import { createHostSessionToken } from "../lib/host/session";
import { resetAccessDeniedLogForTest } from "../lib/monitoring/access-log";

const EVENT_A = "11111111-1111-4111-8111-111111111111";
const EVENT_B = "22222222-2222-4222-8222-222222222222";
const GIFT_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GIFT_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const GIFT_UNKNOWN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function sampleCardData(overrides?: Partial<GreetingCardData>): GreetingCardData {
  return {
    eventId: EVENT_A,
    eventTitle: "יום הולדת 40 ליעל",
    eventType: "יום הולדת",
    eventDate: "2026-12-30",
    hostName: "דניאל כהן",
    selectedGiftId: null,
    selectedGiftTitle: null,
    gifts: [
      { id: GIFT_1, title: "מכונת אספרסו", count: 2 },
      { id: GIFT_2, title: "שובר ספא זוגי", count: 1 },
    ],
    totalPaidOrders: 3,
    totalGreetings: 2,
    entries: [
      {
        id: "ord-1",
        guestName: "שרה ודן לוי",
        greetingText: "מזל טוב יעל! עד 120 שנה, אוהבים Sarah & Dan (2026) 🎉❤️",
        giftIds: [GIFT_1],
        giftTitles: ["מכונת אספרסו"],
        createdAt: "2026-12-27T09:15:00.000Z",
      },
      {
        id: "ord-2",
        guestName: "איתי",
        greetingText: "המון בריאות, אושר והצלחה בכל דרך שתבחרי.",
        giftIds: [GIFT_1, GIFT_2],
        giftTitles: ["מכונת אספרסו", "שובר ספא זוגי"],
        createdAt: "2026-12-26T18:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("greeting card data & privacy scrubbing", () => {
  it("includes only paid orders for the event with non-empty greetings and strips PII", () => {
    const rawOrders = [
      {
        id: "o-paid-1",
        event_id: EVENT_A,
        guest_name: "נועה",
        guest_email: "noa-secret@example.com",
        guest_phone: "050-9998888",
        payment_reference: "tok_live_secret_123",
        greeting_text: "מזל טוב מכל הלב!",
        payment_status: "paid",
        created_at: "2026-12-27T10:00:00Z",
      },
      {
        id: "o-paid-empty",
        event_id: EVENT_A,
        guest_name: "אורח בלי ברכה",
        greeting_text: "   ",
        payment_status: "paid",
        created_at: "2026-12-27T09:00:00Z",
      },
      {
        id: "o-pending",
        event_id: EVENT_A,
        guest_name: "ממתין",
        greeting_text: "לא אמור להופיע",
        payment_status: "pending",
        created_at: "2026-12-27T08:00:00Z",
      },
      {
        id: "o-other-event",
        event_id: EVENT_B,
        guest_name: "מאירוע אחר",
        greeting_text: "זליגה אסורה",
        payment_status: "paid",
        created_at: "2026-12-27T07:00:00Z",
      },
    ];

    const data = buildGreetingCardData({
      event: {
        id: EVENT_A,
        title: "חתונה של רון ומאיה",
        event_type: "חתונה",
        event_date: "2027-01-15",
        host_name: "רון ומאיה",
      },
      gifts: [
        { id: GIFT_1, title: "טיסה לירח דבש", priority: 1 },
        { id: GIFT_2, title: "מערכת קפה", priority: 2 },
      ],
      orders: rawOrders,
      items: [{ order_id: "o-paid-1", gift_id: GIFT_1 }],
    });

    assert.equal(data.totalPaidOrders, 2);
    assert.equal(data.totalGreetings, 1);
    assert.equal(data.entries.length, 1);
    assert.equal(data.entries[0].guestName, "נועה");
    assert.deepEqual(data.entries[0].giftTitles, ["טיסה לירח דבש"]);

    const serialized = JSON.stringify(data);
    assert.ok(!serialized.includes("noa-secret@example.com"));
    assert.ok(!serialized.includes("050-9998888"));
    assert.ok(!serialized.includes("tok_live_secret_123"));
    assert.ok(!serialized.includes("זליגה אסורה"));
    assert.ok(!serialized.includes("לא אמור להופיע"));
  });

  it("filters by giftId and rejects unknown giftId with 404", () => {
    const base = {
      event: { id: EVENT_A, title: "בר מצווה" },
      gifts: [
        { id: GIFT_1, title: "אופניים", priority: 1 },
        { id: GIFT_2, title: "קונסולה", priority: 2 },
      ],
      orders: [
        {
          id: "o1",
          event_id: EVENT_A,
          guest_name: "יואב",
          greeting_text: "ברכה 1",
          payment_status: "paid",
          created_at: "2026-12-27T10:00:00Z",
        },
        {
          id: "o2",
          event_id: EVENT_A,
          guest_name: "תמר",
          greeting_text: "ברכה 2",
          payment_status: "paid",
          created_at: "2026-12-27T09:00:00Z",
        },
      ],
      items: [
        { order_id: "o1", gift_id: GIFT_1 },
        { order_id: "o2", gift_id: GIFT_2 },
      ],
    };

    const filtered = buildGreetingCardData({ ...base, giftId: GIFT_2 });
    assert.equal(filtered.selectedGiftId, GIFT_2);
    assert.equal(filtered.selectedGiftTitle, "קונסולה");
    assert.equal(filtered.totalGreetings, 2);
    assert.equal(filtered.entries.length, 1);
    assert.equal(filtered.entries[0].guestName, "תמר");

    assert.throws(
      () => buildGreetingCardData({ ...base, giftId: GIFT_UNKNOWN }),
      (error: unknown) =>
        error instanceof GreetingCardError && error.status === 404,
    );
  });

  it("never selects guest_email, guest_phone, or payment_reference from Supabase", async () => {
    const selectedColumns: Array<{ table: string; columns: string }> = [];
    const client: GreetingsDbClient = {
      from(table: string) {
        const query = {
          select(columns: string) {
            selectedColumns.push({ table, columns });
            return query;
          },
          eq() {
            return query;
          },
          in() {
            return query;
          },
          order() {
            return query;
          },
          maybeSingle() {
            return Promise.resolve({
              data: { id: EVENT_A, title: "בדיקה", event_type: "יום הולדת", event_date: "2026-12-30", host_name: "יעל" },
              error: null,
            });
          },
          then(resolve: (value: { data: unknown[]; error: null }) => unknown) {
            return Promise.resolve({ data: [], error: null }).then(resolve);
          },
        };
        return query as never;
      },
    };

    const loaded = await loadHostGreetingCardData(EVENT_A, { client: () => client });
    assert.ok(loaded);
    const allCols = selectedColumns.map((entry) => entry.columns).join(" ");
    assert.ok(!allCols.includes("guest_email"));
    assert.ok(!allCols.includes("guest_phone"));
    assert.ok(!allCols.includes("payment_reference"));
    assert.ok(!allCols.includes("host_access_code"));
  });
});

describe("host greetings PDF route authorization & access_denied logging", () => {
  beforeEach(() => {
    process.env.HOST_SESSION_SECRET = "verify-greetings-test-secret";
    resetAccessDeniedLogForTest();
  });

  afterEach(() => {
    resetAccessDeniedLogForTest();
  });

  it("returns 401 when unauthenticated and emits access_denied log", async () => {
    const logged: string[] = [];
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;
    const capture = (...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    };
    console.log = capture;
    console.warn = capture;
    console.error = capture;
    try {
      const res = await handleHostGreetingsPdf(
        new Request(`https://lolo.test/api/host/events/${EVENT_A}/greetings/pdf`),
        EVENT_A,
        { readCookieToken: async () => undefined },
      );
      assert.equal(res.status, 401);
      assert.ok(
        logged.some(
          (line) =>
            line.includes('"event":"access_denied"') &&
            line.includes('"status":401') &&
            line.includes("/api/host/events/[eventId]/greetings/pdf"),
        ),
      );
    } finally {
      console.log = originalLog;
      console.warn = originalWarn;
      console.error = originalError;
    }
  });

  it("returns 403 when authenticated for another event", async () => {
    const tokenForB = createHostSessionToken(EVENT_B);
    const res = await handleHostGreetingsPdf(
      new Request(`https://lolo.test/api/host/events/${EVENT_A}/greetings/pdf`),
      EVENT_A,
      {
        readCookieToken: async () => tokenForB,
        readSessionVersion: async () => 1,
      },
    );
    assert.equal(res.status, 403);
  });

  it("returns 401 when host session version is stale", async () => {
    const token = createHostSessionToken(EVENT_A, 1);
    const res = await handleHostGreetingsPdf(
      new Request(`https://lolo.test/api/host/events/${EVENT_A}/greetings/pdf`),
      EVENT_A,
      {
        readCookieToken: async () => token,
        readSessionVersion: async () => 2,
      },
    );
    assert.equal(res.status, 401);
  });

  it("returns 404 when giftId does not belong to the event", async () => {
    const token = createHostSessionToken(EVENT_A, 1);
    const res = await handleHostGreetingsPdf(
      new Request(
        `https://lolo.test/api/host/events/${EVENT_A}/greetings/pdf?giftId=${GIFT_UNKNOWN}`,
      ),
      EVENT_A,
      {
        readCookieToken: async () => token,
        readSessionVersion: async () => 1,
        loadData: async () => {
          throw new GreetingCardError("המתנה המבוקשת לא נמצאה באירוע זה.", 404);
        },
      },
    );
    assert.equal(res.status, 404);
  });

  it("returns a real downloadable PDF with proper headers for an authorized host", async () => {
    const token = createHostSessionToken(EVENT_A, 1);
    const data = sampleCardData();
    const res = await handleHostGreetingsPdf(
      new Request(`https://lolo.test/api/host/events/${EVENT_A}/greetings/pdf`),
      EVENT_A,
      {
        readCookieToken: async () => token,
        readSessionVersion: async () => 1,
        loadData: async () => data,
      },
    );

    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/pdf");
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(
      res.headers.get("content-disposition"),
      `attachment; filename="${greetingPdfFilename(data)}"`,
    );

    const bytes = new Uint8Array(await res.arrayBuffer());
    const header = new TextDecoder().decode(bytes.slice(0, 5));
    assert.equal(header, "%PDF-");
    const parsed = await PDFDocument.load(bytes);
    assert.equal(parsed.getPageCount(), 1);
  });
});

describe("Hebrew RTL BiDi & multi-page PDF generation", () => {
  it("reorders Hebrew visually while keeping English, numbers, and parentheses intact", () => {
    const visual = toVisualRtlLine("מזל טוב 120 Sarah (2026)");
    assert.ok(visual.includes("120"), "numbers stay left-to-right");
    assert.ok(visual.includes("Sarah"), "English words stay left-to-right");
    assert.ok(visual.includes("(2026)"), "mirrored parentheses stay balanced around LTR year");
    // In visual left-to-right order, the first Hebrew word "מזל" appears at the right end as "לזמ"
    assert.ok(visual.endsWith("לזמ"), `expected visual RTL ending, got: ${visual}`);
  });

  it("sanitizes unsupported emojis and control characters cleanly", () => {
    const asciiAndHebrew = new Set<number>([
      0x20,
      ...Array.from({ length: 27 }, (_, i) => 0x05d0 + i),
      0x21,
    ]);
    const cleaned = sanitizePdfText("שלום 🎉\tעולם!\r\nברכה ❤️", asciiAndHebrew);
    assert.equal(cleaned, "שלום עולם!\nברכה");
  });

  it("handles empty state, 500-char wrapping, and multi-page pagination cleanly", async () => {
    const emptyPdfBytes = await buildGreetingCardPdf(
      sampleCardData({ entries: [], totalGreetings: 0 }),
    );
    assert.equal(new TextDecoder().decode(emptyPdfBytes.slice(0, 5)), "%PDF-");
    const emptyDoc = await PDFDocument.load(emptyPdfBytes);
    assert.equal(emptyDoc.getPageCount(), 1);

    const longGreeting =
      "מזל טוב ענקי ליום ההולדת! מאחלים לך שנה מלאה בבריאות, שמחה, הצלחה והגשמת כל החלומות הגדולים והקטנים כאחד. " +
      "תודה על כל הרגעים היפים שאנחנו חולקים יחד, על החיוך שתמיד מלווה אותך ועל הלב הרחב שלך. " +
      "Wishing you an unforgettable year 2026-2027 full of joy, adventure, and love from all of us (Family & Friends)! " +
      "שיהיו לך עוד המון שנים של צחוק, חוויות מרגשות וטיולים נהדרים ברחבי העולם, עד 120 שנה באושר גדול ובאהבה אין סופית! 🎉🎂✨";
    assert.ok(longGreeting.length >= 420);

    const manyEntries = Array.from({ length: 12 }, (_, idx) => ({
      id: `ord-page-${idx + 1}`,
      guestName: `אורח מספר ${idx + 1}`,
      greetingText: idx === 0 ? longGreeting : `ברכה חמה מספר ${idx + 1} ליום המיוחד שלך! Happy Birthday 2026.`,
      giftIds: [GIFT_1],
      giftTitles: ["מכונת אספרסו"],
      createdAt: "2026-12-27T10:00:00Z",
    }));

    const multiBytes = await buildGreetingCardPdf(
      sampleCardData({
        entries: manyEntries,
        totalGreetings: manyEntries.length,
        totalPaidOrders: manyEntries.length,
      }),
    );
    assert.equal(new TextDecoder().decode(multiBytes.slice(0, 5)), "%PDF-");
    const multiDoc = await PDFDocument.load(multiBytes);
    assert.ok(
      multiDoc.getPageCount() >= 2,
      `expected multi-page PDF, got ${multiDoc.getPageCount()} page(s)`,
    );
  });
});
