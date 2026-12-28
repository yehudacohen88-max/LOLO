import { roundMoney } from "@/lib/money";
import { splitCommission } from "@/lib/settlements/money";
import {
  tryResolveCommissionPercent,
  type SettlementPolicy,
} from "@/lib/settlements/policy";
import { reconcileStoreVoucher } from "@/lib/vouchers/reconciliation";

/**
 * Provider-independent commercial reconciliation and redemption-based payout
 * report. Read-only. One row per redemption (partial or full), plus one row
 * per gift that has no redemption yet, so the chain
 *   guest payments -> single voucher -> redemptions -> net store payout
 * can be checked by an accountant or a business partner.
 *
 * Commission comes only from the redemption snapshot or the configured
 * platform default, using the configured rounding rule. A missing value
 * leaves the payout blank and marks the row "blocked"; nothing is defaulted.
 *
 * Output carries ids, amounts, statuses and business names only. Guest names,
 * emails, phones, voucher codes, tokens and secrets are never included.
 */

export type ReportPaidOrder = {
  orderId: string;
  giftId: string;
  amount: number;
  paymentStatus: string;
  paidAt?: string | null;
  createdAt?: string | null;
};

export type ReportVoucher = {
  id: string;
  giftId: string;
  eventId: string;
  eventTitle: string;
  giftTitle: string;
  storeId: string | null;
  storeName: string;
  amount: number;
  remainingAmount: number;
  status: string;
  issuedAt: string;
  demoOnly: boolean | null;
};

export type ReportRedemption = {
  id: string;
  voucherId: string;
  storeId: string;
  amount: number;
  redeemedAt: string;
  commissionPercentSnapshot: number | null;
  settlementStatus: string | null;
};

export type ReportDocument = {
  id: string;
  orderId: string | null;
  settlementId: string | null;
  kind: string;
  externalId: string;
  status: string;
  simulated: boolean;
};

export type ReportLateException = {
  id: string;
  giftId: string;
  voucherId: string;
  orderId: string;
  amount: number;
  status: string;
};

export type ReportSettlementLine = {
  redemptionId: string;
  settlementId: string;
  commissionAmount: number;
  payableAmount: number;
  commissionPercent: number;
};

export type ReportGift = {
  id: string;
  eventId: string;
  eventTitle: string;
  title: string;
  storeId: string | null;
  storeName: string;
};

export type CommercialReportInput = {
  gifts?: ReportGift[];
  paidOrders: ReportPaidOrder[];
  vouchers: ReportVoucher[];
  redemptions: ReportRedemption[];
  documents: ReportDocument[];
  lateExceptions: ReportLateException[];
  settlementLines: ReportSettlementLine[];
  policy: SettlementPolicy;
};

export type PayoutState = "payable" | "blocked" | "demo" | "no_redemption" | "cancelled";

export type CommercialReportRow = {
  rowType: "redemption" | "gift";
  eventId: string;
  eventTitle: string;
  giftId: string;
  giftTitle: string;
  storeId: string | null;
  storeName: string;
  paidOrdersCount: number;
  totalPaidAmount: number;
  voucherId: string | null;
  voucherStatus: string | null;
  voucherAmount: number;
  voucherRemainingAmount: number | null;
  reconciliationStatus: string;
  unvoucheredDelta: number;
  redemptionId: string | null;
  redeemedAt: string | null;
  redeemedAmount: number | null;
  redemptionKind: "partial" | "full" | null;
  cumulativeRedeemedAmount: number;
  commissionPercent: number | null;
  commissionSource: "snapshot" | "platform_default" | null;
  commissionAmount: number | null;
  netStorePayout: number | null;
  payoutState: PayoutState;
  blockedReason: string;
  settlementStatus: string | null;
  settlementId: string | null;
  documentIds: string[];
  documentExternalIds: string[];
  lateExceptionCount: number;
  lateExceptionAmount: number;
  lateExceptionStatuses: string[];
};

export type CommercialReportTotals = {
  gifts: number;
  paidOrders: number;
  totalPaidAmount: number;
  voucherAmount: number;
  redemptions: number;
  redeemedAmount: number;
  commissionAmount: number;
  netStorePayout: number;
  blockedRedemptions: number;
  demoRedemptions: number;
  lateExceptions: number;
  lateExceptionAmount: number;
};

export type CommercialReport = {
  generatedAt: string;
  rows: CommercialReportRow[];
  totals: CommercialReportTotals;
};

function money(value: number | string | null | undefined) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? roundMoney(parsed) : 0;
}

export function buildCommercialReconciliationReport(
  input: CommercialReportInput,
  now: Date = new Date(),
): CommercialReport {
  const rows: CommercialReportRow[] = [];
  const giftIds = new Set<string>();
  for (const voucher of input.vouchers) giftIds.add(voucher.giftId);
  for (const order of input.paidOrders) giftIds.add(order.giftId);
  const giftsById = new Map((input.gifts ?? []).map((gift) => [gift.id, gift]));
  for (const gift of input.gifts ?? []) giftIds.add(gift.id);

  const totals: CommercialReportTotals = {
    gifts: 0,
    paidOrders: 0,
    totalPaidAmount: 0,
    voucherAmount: 0,
    redemptions: 0,
    redeemedAmount: 0,
    commissionAmount: 0,
    netStorePayout: 0,
    blockedRedemptions: 0,
    demoRedemptions: 0,
    lateExceptions: 0,
    lateExceptionAmount: 0,
  };

  for (const giftId of giftIds) {
    const vouchers = input.vouchers.filter((voucher) => voucher.giftId === giftId);
    const committed = vouchers.filter((voucher) => voucher.status !== "CANCELLED");
    const voucher = committed[0] ?? vouchers[0] ?? null;
    const paid = input.paidOrders.filter(
      (order) => order.giftId === giftId && order.paymentStatus === "paid",
    );
    const reconciliation = reconcileStoreVoucher({
      paidOrders: paid.map((order) => ({
        orderId: order.orderId,
        amount: order.amount,
        paymentStatus: order.paymentStatus,
        paidAt: order.paidAt ?? null,
        createdAt: order.createdAt ?? null,
      })),
      vouchers: vouchers.map((item) => ({
        id: item.id,
        originalAmount: item.amount,
        remainingAmount: item.remainingAmount,
        status: item.status,
        issuedAt: item.issuedAt,
      })),
    });
    const voucherIds = new Set(vouchers.map((item) => item.id));
    const exceptions = input.lateExceptions.filter(
      (item) => item.giftId === giftId || voucherIds.has(item.voucherId),
    );
    const lateExceptionAmount = roundMoney(
      exceptions.reduce((sum, item) => sum + money(item.amount), 0),
    );
    const orderIds = new Set(paid.map((order) => order.orderId));
    const giftDocs = input.documents.filter((doc) => doc.orderId && orderIds.has(doc.orderId));

    totals.gifts += 1;
    totals.paidOrders += paid.length;
    totals.totalPaidAmount = roundMoney(totals.totalPaidAmount + reconciliation.totalPaidAmount);
    totals.voucherAmount = roundMoney(totals.voucherAmount + reconciliation.voucheredAmount);
    totals.lateExceptions += exceptions.length;
    totals.lateExceptionAmount = roundMoney(totals.lateExceptionAmount + lateExceptionAmount);

    const gift = giftsById.get(giftId);
    const base = {
      eventId: voucher?.eventId || gift?.eventId || "",
      eventTitle: voucher?.eventTitle || gift?.eventTitle || "",
      giftId,
      giftTitle: voucher?.giftTitle || gift?.title || "",
      storeId: voucher?.storeId ?? gift?.storeId ?? null,
      storeName: voucher?.storeName || gift?.storeName || "",
      paidOrdersCount: paid.length,
      totalPaidAmount: reconciliation.totalPaidAmount,
      voucherId: voucher?.id ?? null,
      voucherStatus: voucher?.status ?? null,
      voucherAmount: reconciliation.voucheredAmount,
      voucherRemainingAmount: voucher && committed.length > 0 ? money(voucher.remainingAmount) : null,
      reconciliationStatus: reconciliation.status,
      unvoucheredDelta: reconciliation.unvoucheredDelta,
      lateExceptionCount: exceptions.length,
      lateExceptionAmount,
      lateExceptionStatuses: [...new Set(exceptions.map((item) => item.status))].sort(),
    };

    const redemptions = input.redemptions
      .filter((item) => voucherIds.has(item.voucherId))
      .sort((a, b) => a.redeemedAt.localeCompare(b.redeemedAt) || a.id.localeCompare(b.id));

    if (redemptions.length === 0) {
      rows.push({
        ...base,
        rowType: "gift",
        redemptionId: null,
        redeemedAt: null,
        redeemedAmount: null,
        redemptionKind: null,
        cumulativeRedeemedAmount: 0,
        commissionPercent: null,
        commissionSource: null,
        commissionAmount: null,
        netStorePayout: null,
        payoutState: voucher?.status === "CANCELLED" ? "cancelled" : "no_redemption",
        blockedReason: "",
        settlementStatus: null,
        settlementId: null,
        documentIds: giftDocs.map((doc) => doc.id),
        documentExternalIds: giftDocs.map((doc) => doc.externalId),
      });
      continue;
    }

    let cumulative = 0;
    for (const redemption of redemptions) {
      const redeemedAmount = money(redemption.amount);
      cumulative = roundMoney(cumulative + redeemedAmount);
      const redeemedVoucher = vouchers.find((item) => item.id === redemption.voucherId) ?? voucher;
      const line = input.settlementLines.find((item) => item.redemptionId === redemption.id) ?? null;
      const docs = [
        ...giftDocs,
        ...input.documents.filter(
          (doc) => doc.settlementId && line && doc.settlementId === line.settlementId,
        ),
      ];
      const uniqueDocs = [...new Map(docs.map((doc) => [doc.id, doc])).values()];

      let payoutState: PayoutState = "payable";
      let blockedReason = "";
      let commissionPercent: number | null = null;
      let commissionSource: "snapshot" | "platform_default" | null = null;
      let commissionAmount: number | null = null;
      let netStorePayout: number | null = null;

      if (redeemedVoucher?.demoOnly === true) {
        payoutState = "demo";
      } else if (line) {
        commissionPercent = line.commissionPercent;
        commissionSource = "snapshot";
        commissionAmount = money(line.commissionAmount);
        netStorePayout = money(line.payableAmount);
      } else {
        const resolved = tryResolveCommissionPercent(
          redemption.commissionPercentSnapshot,
          input.policy,
        );
        if (!resolved) {
          payoutState = "blocked";
          blockedReason =
            input.policy.rounding == null ? "rounding_unspecified" : "commission_unspecified";
        } else if (!(redeemedAmount > 0)) {
          payoutState = "blocked";
          blockedReason = "amount_invalid";
        } else {
          const split = splitCommission(
            redeemedAmount,
            resolved.percent,
            input.policy.rounding,
            resolved.specified,
          );
          commissionPercent = split.commissionPercent;
          commissionSource = resolved.specified ? "snapshot" : "platform_default";
          commissionAmount = split.commissionAmount;
          netStorePayout = split.payableAmount;
        }
      }

      totals.redemptions += 1;
      totals.redeemedAmount = roundMoney(totals.redeemedAmount + redeemedAmount);
      if (payoutState === "payable") {
        totals.commissionAmount = roundMoney(totals.commissionAmount + (commissionAmount ?? 0));
        totals.netStorePayout = roundMoney(totals.netStorePayout + (netStorePayout ?? 0));
      } else if (payoutState === "blocked") {
        totals.blockedRedemptions += 1;
      } else if (payoutState === "demo") {
        totals.demoRedemptions += 1;
      }

      const voucherAmount = redeemedVoucher ? money(redeemedVoucher.amount) : 0;
      rows.push({
        ...base,
        rowType: "redemption",
        redemptionId: redemption.id,
        redeemedAt: redemption.redeemedAt,
        redeemedAmount,
        redemptionKind: cumulative + 0.001 < voucherAmount ? "partial" : "full",
        cumulativeRedeemedAmount: cumulative,
        commissionPercent,
        commissionSource,
        commissionAmount,
        netStorePayout,
        payoutState,
        blockedReason,
        settlementStatus: redemption.settlementStatus,
        settlementId: line?.settlementId ?? null,
        documentIds: uniqueDocs.map((doc) => doc.id),
        documentExternalIds: uniqueDocs.map((doc) => doc.externalId),
      });
    }
  }

  rows.sort(
    (a, b) =>
      a.eventTitle.localeCompare(b.eventTitle, "he") ||
      a.giftId.localeCompare(b.giftId) ||
      (a.redeemedAt ?? "").localeCompare(b.redeemedAt ?? ""),
  );

  return { generatedAt: now.toISOString(), rows, totals };
}

const HEADERS = [
  "סוג שורה",
  "אירוע",
  "מתנה",
  "בית עסק",
  "מזהה מתנה",
  "מספר תשלומי אורחים",
  "סך תשלומי אורחים",
  "מזהה שובר",
  "סטטוס שובר",
  "סכום שובר",
  "יתרת שובר",
  "סטטוס התאמה",
  "שולם ולא בשובר",
  "מזהה מימוש",
  "מועד מימוש",
  "סכום מימוש",
  "מימוש חלקי/מלא",
  "מימוש מצטבר",
  "אחוז עמלה",
  "מקור עמלה",
  "סכום עמלה",
  "נטו לבית העסק",
  "מצב תשלום",
  "סיבת חסימה",
  "סטטוס התחשבנות",
  "מזהה התחשבנות",
  "מסמכים מקושרים",
  "מספרי מסמך חיצוניים",
  "חריגי תשלום מאוחר",
  "סכום חריגים",
  "סטטוס חריגים",
];

function csvCell(value: string | number | null | undefined) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\n\r]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function commercialReconciliationCsv(report: CommercialReport) {
  const lines = [
    HEADERS.map(csvCell).join(","),
    ...report.rows.map((row) =>
      [
        row.rowType === "redemption" ? "מימוש" : "מתנה",
        row.eventTitle,
        row.giftTitle,
        row.storeName,
        row.giftId,
        row.paidOrdersCount,
        row.totalPaidAmount,
        row.voucherId,
        row.voucherStatus,
        row.voucherAmount,
        row.voucherRemainingAmount,
        row.reconciliationStatus,
        row.unvoucheredDelta,
        row.redemptionId,
        row.redeemedAt,
        row.redeemedAmount,
        row.redemptionKind === "partial" ? "חלקי" : row.redemptionKind === "full" ? "מלא" : "",
        row.cumulativeRedeemedAmount,
        row.commissionPercent,
        row.commissionSource === "snapshot"
          ? "נשמר במימוש"
          : row.commissionSource === "platform_default"
            ? "ברירת מחדל בהגדרות"
            : "",
        row.commissionAmount,
        row.netStorePayout,
        row.payoutState,
        row.blockedReason,
        row.settlementStatus,
        row.settlementId,
        row.documentIds.join(" "),
        row.documentExternalIds.join(" "),
        row.lateExceptionCount,
        row.lateExceptionAmount,
        row.lateExceptionStatuses.join(" "),
      ]
        .map(csvCell)
        .join(","),
    ),
  ];
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
