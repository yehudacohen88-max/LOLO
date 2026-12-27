import "server-only";
import { readFileSync } from "node:fs";
import path from "node:path";
import fontkit from "@pdf-lib/fontkit";
import bidiFactory from "bidi-js";
import { PDFDocument, rgb, type PDFFont, type PDFPage } from "pdf-lib";
import type { GreetingCardData, GreetingCardEntry } from "./card";

const bidi = bidiFactory();

const PAGE_WIDTH = 595.28; // A4 portrait width (pt)
const PAGE_HEIGHT = 841.89; // A4 portrait height (pt)
const MARGIN_X = 42;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const FOOTER_HEIGHT = 38;

const COLOR_BRAND = rgb(0x17 / 255, 0x2f / 255, 0x2b / 255); // #172f2b
const COLOR_BRAND_SOFT = rgb(0xff / 255, 0xf3 / 255, 0xe4 / 255); // #fff3e4
const COLOR_CREAM = rgb(0xff / 255, 0xfd / 255, 0xf8 / 255); // #fffdf8
const COLOR_WHITE = rgb(1, 1, 1);
const COLOR_GOLD = rgb(0xff / 255, 0xb8 / 255, 0x4d / 255); // #ffb84d
const COLOR_MUTED = rgb(0x3e / 255, 0x52 / 255, 0x4c / 255); // #3e524c
const COLOR_BORDER = rgb(0xd8 / 255, 0xd4 / 255, 0xc8 / 255);
const COLOR_TAG_BG = rgb(0xf8 / 255, 0xef / 255, 0xdf / 255);

let cachedFonts: { regular: Uint8Array; bold: Uint8Array } | null = null;

function loadBundledHebrewFonts(): { regular: Uint8Array; bold: Uint8Array } {
  if (cachedFonts) {
    return cachedFonts;
  }
  const fontsDir = path.join(process.cwd(), "assets", "fonts");
  const regular = new Uint8Array(
    readFileSync(path.join(fontsDir, "IBMPlexSansHebrew-Regular.ttf")),
  );
  const bold = new Uint8Array(
    readFileSync(path.join(fontsDir, "IBMPlexSansHebrew-Bold.ttf")),
  );
  cachedFonts = { regular, bold };
  return cachedFonts;
}

export function sanitizePdfText(
  text: string,
  supportedCodePoints?: Set<number>,
): string {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, " ");
  const out: string[] = [];

  for (const ch of normalized) {
    if (ch === "\n") {
      out.push("\n");
      continue;
    }
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      continue;
    }
    // Strip zero-width joiners / variation selectors / direction controls
    if (
      cp === 0x200b ||
      cp === 0x200c ||
      cp === 0x200d ||
      cp === 0xfe0e ||
      cp === 0xfe0f ||
      cp === 0xfeff
    ) {
      continue;
    }
    if (supportedCodePoints && !supportedCodePoints.has(cp)) {
      // Replace unsupported glyphs (e.g. color emojis) with a space so words never collide
      out.push(" ");
      continue;
    }
    out.push(ch);
  }

  return out
    .join("")
    .split("\n")
    .map((line) => line.replace(/ {2,}/g, " ").trim())
    .join("\n")
    .trim();
}

/**
 * Reorders a single logical line into visual left-to-right glyph order for an
 * RTL base direction using the Unicode Bidirectional Algorithm (UBA).
 * Keeps English words, numbers, and mirrored punctuation readable inside Hebrew text.
 */
export function toVisualRtlLine(line: string): string {
  if (!line) {
    return "";
  }
  const embedding = bidi.getEmbeddingLevels(line, "rtl");
  const indices = bidi.getReorderedIndices(line, embedding);
  let visual = "";
  for (let i = 0; i < indices.length; i += 1) {
    const srcIndex = indices[i];
    const ch = line[srcIndex];
    const level = embedding.levels[srcIndex];
    if (level % 2 === 1) {
      visual += bidi.getMirroredCharacter(ch) ?? ch;
    } else {
      visual += ch;
    }
  }
  return visual;
}

type VisualSegment = { text: string; rtl: boolean };

function toVisualRtlSegments(line: string): VisualSegment[] {
  if (!line) {
    return [];
  }
  const embedding = bidi.getEmbeddingLevels(line, "rtl");
  const indices = bidi.getReorderedIndices(line, embedding);
  const segments: VisualSegment[] = [];

  for (let i = 0; i < indices.length; i += 1) {
    const srcIndex = indices[i];
    const isRtl = embedding.levels[srcIndex] % 2 === 1;
    const raw = line[srcIndex];
    const ch = isRtl ? (bidi.getMirroredCharacter(raw) ?? raw) : raw;

    if (isRtl) {
      // Emit each RTL character as a 1-char segment so @pdf-lib/fontkit's
      // automatic Hebrew RTL script reversal can never double-reverse a run.
      segments.push({ text: ch, rtl: true });
    } else {
      const prev = segments[segments.length - 1];
      if (prev && !prev.rtl) {
        prev.text += ch;
      } else {
        segments.push({ text: ch, rtl: false });
      }
    }
  }
  return segments;
}

function measureVisualWidth(font: PDFFont, logicalLine: string, fontSize: number): number {
  if (!logicalLine) {
    return 0;
  }
  let total = 0;
  for (const seg of toVisualRtlSegments(logicalLine)) {
    total += font.widthOfTextAtSize(seg.text, fontSize);
  }
  return total;
}

export function wrapLogicalText(
  text: string,
  font: PDFFont,
  fontSize: number,
  maxWidth: number,
): string[] {
  if (!text) {
    return [];
  }

  const lines: string[] = [];
  const paragraphs = text.split("\n");

  for (const paragraph of paragraphs) {
    const trimmed = paragraph.trim();
    if (!trimmed) {
      if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines.push("");
      }
      continue;
    }

    const words = trimmed.split(" ");
    let current = "";

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (measureVisualWidth(font, candidate, fontSize) <= maxWidth) {
        current = candidate;
        continue;
      }

      if (current) {
        lines.push(current);
        current = "";
      }

      if (measureVisualWidth(font, word, fontSize) <= maxWidth) {
        current = word;
        continue;
      }

      // Break an overly long unbroken token by characters
      let chunk = "";
      for (const ch of word) {
        const nextChunk = chunk + ch;
        if (chunk && measureVisualWidth(font, nextChunk, fontSize) > maxWidth) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk = nextChunk;
        }
      }
      current = chunk;
    }

    if (current) {
      lines.push(current);
    }
  }

  return lines;
}

function drawRtlText(
  page: PDFPage,
  logicalText: string,
  options: {
    rightX: number;
    y: number;
    font: PDFFont;
    size: number;
    color: ReturnType<typeof rgb>;
  },
) {
  if (!logicalText) {
    return;
  }
  const segments = toVisualRtlSegments(logicalText);
  let totalWidth = 0;
  const widths: number[] = [];
  for (const seg of segments) {
    const w = options.font.widthOfTextAtSize(seg.text, options.size);
    widths.push(w);
    totalWidth += w;
  }

  let cursorX = options.rightX - totalWidth;
  for (let i = 0; i < segments.length; i += 1) {
    page.drawText(segments[i].text, {
      x: cursorX,
      y: options.y,
      font: options.font,
      size: options.size,
      color: options.color,
    });
    cursorX += widths[i];
  }
}

function formatDateForPdf(dateValue: string): string {
  if (!dateValue) {
    return "";
  }
  const parsed = new Date(
    dateValue.includes("T") ? dateValue : `${dateValue}T00:00:00Z`,
  );
  if (Number.isNaN(parsed.getTime())) {
    return dateValue;
  }
  const day = String(parsed.getUTCDate()).padStart(2, "0");
  const month = String(parsed.getUTCMonth() + 1).padStart(2, "0");
  const year = parsed.getUTCFullYear();
  return `${day}.${month}.${year}`;
}

function buildMetaLine(data: GreetingCardData): string {
  const parts: string[] = [];
  if (data.hostName) {
    parts.push(`מארח/ת: ${data.hostName}`);
  }
  if (data.eventDate) {
    parts.push(`תאריך: ${formatDateForPdf(data.eventDate)}`);
  }
  const countLabel =
    data.entries.length === 1
      ? "ברכה אחת"
      : `${data.entries.length} ברכות`;
  parts.push(countLabel);
  if (data.selectedGiftTitle) {
    parts.push(`מתנה: ${data.selectedGiftTitle}`);
  }
  return parts.join("  |  ");
}

function drawFirstPageHeader(
  page: PDFPage,
  data: GreetingCardData,
  fonts: { regular: PDFFont; bold: PDFFont },
  supported: Set<number>,
): number {
  const titleText = sanitizePdfText(data.eventTitle || "כרטיס ברכות", supported) || "כרטיס ברכות";
  const titleLines = wrapLogicalText(titleText, fonts.bold, 21, CONTENT_WIDTH - 24).slice(0, 3);
  const metaText = sanitizePdfText(buildMetaLine(data), supported);
  const metaLines = wrapLogicalText(metaText, fonts.regular, 10.5, CONTENT_WIDTH - 24).slice(0, 2);

  const headerHeight = 68 + titleLines.length * 26 + metaLines.length * 16;
  const headerBottom = PAGE_HEIGHT - headerHeight;

  // Deep forest green header band
  page.drawRectangle({
    x: 0,
    y: headerBottom,
    width: PAGE_WIDTH,
    height: headerHeight,
    color: COLOR_BRAND,
  });

  // Warm gold accent bar along bottom of header
  page.drawRectangle({
    x: 0,
    y: headerBottom,
    width: PAGE_WIDTH,
    height: 4,
    color: COLOR_GOLD,
  });

  // LOLO brand mark (top left, LTR)
  page.drawText("LOLO", {
    x: MARGIN_X,
    y: PAGE_HEIGHT - 34,
    font: fonts.bold,
    size: 16,
    color: COLOR_GOLD,
  });

  // Kicker (top right, RTL)
  drawRtlText(page, "כרטיס ברכות", {
    rightX: PAGE_WIDTH - MARGIN_X,
    y: PAGE_HEIGHT - 33,
    font: fonts.bold,
    size: 11,
    color: COLOR_GOLD,
  });

  // Event title
  let cursorY = PAGE_HEIGHT - 64;
  for (const line of titleLines) {
    drawRtlText(page, line, {
      rightX: PAGE_WIDTH - MARGIN_X,
      y: cursorY,
      font: fonts.bold,
      size: 21,
      color: COLOR_BRAND_SOFT,
    });
    cursorY -= 26;
  }

  // Metadata line(s)
  cursorY -= 2;
  for (const line of metaLines) {
    drawRtlText(page, line, {
      rightX: PAGE_WIDTH - MARGIN_X,
      y: cursorY,
      font: fonts.regular,
      size: 10.5,
      color: COLOR_BRAND_SOFT,
    });
    cursorY -= 16;
  }

  return headerBottom - 22;
}

function drawContinuationHeader(
  page: PDFPage,
  data: GreetingCardData,
  fonts: { regular: PDFFont; bold: PDFFont },
  supported: Set<number>,
): number {
  const headerHeight = 46;
  const headerBottom = PAGE_HEIGHT - headerHeight;

  page.drawRectangle({
    x: 0,
    y: headerBottom,
    width: PAGE_WIDTH,
    height: headerHeight,
    color: COLOR_BRAND,
  });
  page.drawRectangle({
    x: 0,
    y: headerBottom,
    width: PAGE_WIDTH,
    height: 3,
    color: COLOR_GOLD,
  });

  page.drawText("LOLO", {
    x: MARGIN_X,
    y: PAGE_HEIGHT - 29,
    font: fonts.bold,
    size: 12,
    color: COLOR_GOLD,
  });

  const shortTitle = sanitizePdfText(
    `כרטיס ברכות - ${data.eventTitle || "האירוע"}`,
    supported,
  );
  const clipped =
    wrapLogicalText(shortTitle, fonts.bold, 11, CONTENT_WIDTH - 80)[0] ?? "כרטיס ברכות";
  drawRtlText(page, clipped, {
    rightX: PAGE_WIDTH - MARGIN_X,
    y: PAGE_HEIGHT - 29,
    font: fonts.bold,
    size: 11,
    color: COLOR_BRAND_SOFT,
  });

  return headerBottom - 20;
}

function drawEmptyState(
  page: PDFPage,
  topY: number,
  data: GreetingCardData,
  fonts: { regular: PDFFont; bold: PDFFont },
  supported: Set<number>,
) {
  const boxHeight = 92;
  const boxY = topY - boxHeight;

  page.drawRectangle({
    x: MARGIN_X,
    y: boxY,
    width: CONTENT_WIDTH,
    height: boxHeight,
    color: COLOR_WHITE,
    borderColor: COLOR_BORDER,
    borderWidth: 1,
  });
  page.drawRectangle({
    x: MARGIN_X + CONTENT_WIDTH - 5,
    y: boxY,
    width: 5,
    height: boxHeight,
    color: COLOR_GOLD,
  });

  const heading = data.selectedGiftTitle
    ? sanitizePdfText(`אין עדיין ברכות עבור "${data.selectedGiftTitle}"`, supported)
    : "עדיין לא התקבלו ברכות לאירוע זה";
  drawRtlText(page, heading, {
    rightX: MARGIN_X + CONTENT_WIDTH - 22,
    y: topY - 36,
    font: fonts.bold,
    size: 14,
    color: COLOR_BRAND,
  });

  drawRtlText(
    page,
    "כשאורחים ישלימו השתתפות במתנה ויוסיפו ברכה, הן יופיעו כאן בצורה מסודרת.",
    {
      rightX: MARGIN_X + CONTENT_WIDTH - 22,
      y: topY - 62,
      font: fonts.regular,
      size: 11,
      color: COLOR_MUTED,
    },
  );
}

type PreparedCard = {
  bodyLines: string[];
  guestName: string;
  metaLine: string;
  cardHeight: number;
};

function prepareGreetingCard(
  entry: GreetingCardEntry,
  fonts: { regular: PDFFont; bold: PDFFont },
  supported: Set<number>,
): PreparedCard {
  const innerWidth = CONTENT_WIDTH - 42;
  const bodyText = sanitizePdfText(entry.greetingText, supported) || "—";
  const bodyLines = wrapLogicalText(bodyText, fonts.regular, 11.5, innerWidth);
  const guestName = sanitizePdfText(entry.guestName || "אורח/ת", supported) || "אורח/ת";

  const metaParts: string[] = [];
  if (entry.giftTitles.length > 0) {
    metaParts.push(entry.giftTitles.join(", "));
  }
  const dateLabel = formatDateForPdf(entry.createdAt);
  if (dateLabel) {
    metaParts.push(dateLabel);
  }
  const metaLine = sanitizePdfText(metaParts.join("  |  "), supported);

  const bodyLineHeight = 17;
  const bodyHeight = Math.max(1, bodyLines.length) * bodyLineHeight;
  const paddingTop = 18;
  const dividerGap = 12;
  const footerBlockHeight = metaLine ? 32 : 18;
  const paddingBottom = 14;
  const cardHeight = paddingTop + bodyHeight + dividerGap + footerBlockHeight + paddingBottom;

  return { bodyLines, guestName, metaLine, cardHeight };
}

function drawGreetingCard(
  page: PDFPage,
  topY: number,
  card: PreparedCard,
  fonts: { regular: PDFFont; bold: PDFFont },
): number {
  const cardBottom = topY - card.cardHeight;

  // Card background & border
  page.drawRectangle({
    x: MARGIN_X,
    y: cardBottom,
    width: CONTENT_WIDTH,
    height: card.cardHeight,
    color: COLOR_WHITE,
    borderColor: COLOR_BORDER,
    borderWidth: 1,
  });

  // Right-side gold accent strip (RTL visual anchor)
  page.drawRectangle({
    x: MARGIN_X + CONTENT_WIDTH - 4,
    y: cardBottom,
    width: 4,
    height: card.cardHeight,
    color: COLOR_GOLD,
  });

  const rightTextX = MARGIN_X + CONTENT_WIDTH - 20;
  let cursorY = topY - 24;

  for (const line of card.bodyLines) {
    if (line) {
      drawRtlText(page, line, {
        rightX: rightTextX,
        y: cursorY,
        font: fonts.regular,
        size: 11.5,
        color: COLOR_BRAND,
      });
    }
    cursorY -= 17;
  }

  // Subtle divider above guest attribution
  const dividerY = cursorY + 4;
  page.drawRectangle({
    x: MARGIN_X + 18,
    y: dividerY,
    width: CONTENT_WIDTH - 38,
    height: 0.75,
    color: COLOR_TAG_BG,
  });

  // Guest name (bold)
  const nameY = dividerY - 15;
  drawRtlText(page, `מאת: ${card.guestName}`, {
    rightX: rightTextX,
    y: nameY,
    font: fonts.bold,
    size: 10.5,
    color: COLOR_BRAND,
  });

  // Gift title(s) + date
  if (card.metaLine) {
    drawRtlText(page, card.metaLine, {
      rightX: rightTextX,
      y: nameY - 14,
      font: fonts.regular,
      size: 9.5,
      color: COLOR_MUTED,
    });
  }

  return cardBottom - 12;
}

function drawPageFooters(
  pages: PDFPage[],
  fonts: { regular: PDFFont; bold: PDFFont },
) {
  const total = pages.length;
  for (let i = 0; i < total; i += 1) {
    const page = pages[i];
    page.drawRectangle({
      x: MARGIN_X,
      y: FOOTER_HEIGHT,
      width: CONTENT_WIDTH,
      height: 0.75,
      color: COLOR_BORDER,
    });
    page.drawText("LOLO", {
      x: MARGIN_X,
      y: 18,
      font: fonts.bold,
      size: 9,
      color: COLOR_MUTED,
    });
    drawRtlText(page, `עמוד ${i + 1} מתוך ${total}`, {
      rightX: PAGE_WIDTH - MARGIN_X,
      y: 18,
      font: fonts.regular,
      size: 9,
      color: COLOR_MUTED,
    });
  }
}

function initPage(pdfDoc: PDFDocument): PDFPage {
  const page = pdfDoc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);
  page.drawRectangle({
    x: 0,
    y: 0,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
    color: COLOR_CREAM,
  });
  return page;
}

export function greetingPdfFilename(data: GreetingCardData): string {
  const safeId = data.eventId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12) || "event";
  const safeGift = data.selectedGiftId
    ? `-${data.selectedGiftId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8)}`
    : "";
  return `lolo-greetings-${safeId}${safeGift}.pdf`;
}

export async function buildGreetingCardPdf(
  data: GreetingCardData,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);

  const fontBytes = loadBundledHebrewFonts();
  const regular = await pdfDoc.embedFont(fontBytes.regular, { subset: true });
  const bold = await pdfDoc.embedFont(fontBytes.bold, { subset: true });
  const fonts = { regular, bold };

  const supported = new Set<number>(regular.getCharacterSet());

  pdfDoc.setTitle(`LOLO - ${sanitizePdfText(data.eventTitle || "Greeting Card", supported)}`);
  pdfDoc.setCreator("LOLO");
  pdfDoc.setProducer("LOLO Greeting Card");

  let page = initPage(pdfDoc);
  let cursorY = drawFirstPageHeader(page, data, fonts, supported);

  if (data.entries.length === 0) {
    drawEmptyState(page, cursorY, data, fonts, supported);
  } else {
    const minCardBottom = FOOTER_HEIGHT + 16;
    for (const entry of data.entries) {
      const prepared = prepareGreetingCard(entry, fonts, supported);
      if (cursorY - prepared.cardHeight < minCardBottom) {
        page = initPage(pdfDoc);
        cursorY = drawContinuationHeader(page, data, fonts, supported);
      }
      cursorY = drawGreetingCard(page, cursorY, prepared, fonts);
    }
  }

  drawPageFooters(pdfDoc.getPages(), fonts);
  return pdfDoc.save();
}
