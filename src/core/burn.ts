import {
  PDFDocument,
  PDFName,
  StandardFonts,
  TextRenderingMode,
  popGraphicsState,
  pushGraphicsState,
  setTextRenderingMode,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import {
  bboxExpand,
  bboxFromToken,
  bboxIntersects,
  buildLinePreservingText,
  estimatePageSkewDegrees,
  groupTokensIntoLines,
  unrotateBBoxFromUpright,
} from './geometry.ts';
import type {
  BBox,
  CanvasAdapter,
  PageData,
  PageToken,
  PdfExtractorAdapter,
  ProtectedSpan,
  RedactionCategory,
  RedactionSpan,
  RotationDegrees,
} from './types.ts';

const MAX_CANVAS_DIMENSION_PX = 4096;
const JPEG_QUALITY = 85;
const SCANNED_PAGE_DPI = 200;
const BAR_PAD_PT = 1.5;
const OCR_BAR_PAD_PT = 2.0;
const MIN_VISIBLE_INK_RATIO = 0.002;

const CATEGORY_BAR_TAG: Readonly<Record<RedactionCategory, string>> = {
  SSN: '[SSN]',
  ITIN: '[ITIN]',
  NAME: '[NAME]',
  STREET_ADDRESS: '[ADDR]',
  DOB: '[DOB]',
  ACCOUNT_NUMBER: '[ACCT]',
  EIN: '[EIN]',
  EMAIL: '[EMAIL]',
  PHONE: '[PHONE]',
};

const CATEGORY_TEXT_PLACEHOLDER: Readonly<Record<RedactionCategory, string>> = {
  SSN: '[REDACTED:SSN]',
  ITIN: '[REDACTED:ITIN]',
  NAME: '[REDACTED:NAME]',
  STREET_ADDRESS: '[REDACTED:ADDR]',
  DOB: '[REDACTED:DOB]',
  ACCOUNT_NUMBER: '[REDACTED:ACCT]',
  EIN: '[REDACTED:EIN]',
  EMAIL: '[REDACTED:EMAIL]',
  PHONE: '[REDACTED:PHONE]',
};

/** Adaptive DPI policy: 300 DPI <= 10p, 200 DPI 11-40p, 150 DPI > 40p. */
export function selectAdaptiveDpi(pageCount: number): number {
  if (pageCount <= 10) return 300;
  if (pageCount <= 40) return 200;
  return 150;
}

/** Transliterates non-WinAnsi characters so pdf-lib standard fonts never throw. */
export function toWinAnsiSafe(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      out += input[i]!;
    } else if (code === 0x2013 || code === 0x2014 || code === 0x2212) {
      out += '-';
    } else if (code === 0x2018 || code === 0x2019) {
      out += "'";
    } else if (code === 0x201c || code === 0x201d) {
      out += '"';
    } else if (code === 0x00a0) {
      out += ' ';
    } else if (code >= 0xa1 && code <= 0xff) {
      out += input[i]!;
    }
  }
  return out;
}

function safePaddedBar(
  span: RedactionSpan,
  uprightW: number,
  uprightH: number,
  pageProtected: readonly ProtectedSpan[],
  padPt: number,
  pageTokenByIdx: ReadonlyMap<number, PageToken>,
): BBox {
  // N-02: If any redacted token came from a PDF AcroForm widget, cover the entire widget rect
  // so left/top-aligned or multi-line form values can never peek outside an estimated bar.
  let base = span.bbox;
  let extraHorizPad = 0;
  for (const idx of span.tokenIndices) {
    const tok = pageTokenByIdx.get(idx);
    if (tok === undefined) continue;
    if (tok.widgetRect !== undefined) {
      const r = tok.widgetRect;
      const x1 = Math.min(base.x, r.x);
      const y1 = Math.min(base.y, r.y);
      const x2 = Math.max(base.x + base.w, r.x + r.w);
      const y2 = Math.max(base.y + base.h, r.y + r.h);
      base = { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
    }
    if (tok.isSubSpanSplit === true) {
      extraHorizPad = Math.max(extraHorizPad, tok.fontSize * 0.55);
    }
  }
  const expanded = bboxExpand(base, padPt, uprightW, uprightH);
  const padded: BBox =
    extraHorizPad > 0
      ? {
          x: Math.max(0, expanded.x - extraHorizPad),
          y: expanded.y,
          w: Math.min(uprightW, expanded.x + expanded.w + extraHorizPad) - Math.max(0, expanded.x - extraHorizPad),
          h: expanded.h,
        }
      : expanded;
  let x1 = padded.x;
  let y1 = padded.y;
  let x2 = padded.x + padded.w;
  let y2 = padded.y + padded.h;
  const clearance = 0.5;

  for (const prot of pageProtected) {
    const p = prot.bbox;
    const px2 = p.x + p.w;
    const py2 = p.y + p.h;
    if (!(x1 < px2 && x2 > p.x && y1 < py2 && y2 > p.y)) continue;
    // Clamp only the side(s) that expanded into the protected box, preserving padding on all other edges.
    if (base.x >= px2) x1 = Math.max(x1, Math.min(base.x, px2 + clearance));
    if (base.x + base.w <= p.x) x2 = Math.min(x2, Math.max(base.x + base.w, p.x - clearance));
    if (base.y >= py2) y1 = Math.max(y1, Math.min(base.y, py2 + clearance));
    if (base.y + base.h <= p.y) y2 = Math.min(y2, Math.max(base.y + base.h, p.y - clearance));
  }
  return { x: x1, y: y1, w: Math.max(base.w, x2 - x1), h: Math.max(base.h, y2 - y1) };
}

function isTokenInsideCropBox(tok: PageToken, width: number, height: number): boolean {
  return tok.x + tok.w > 0 && tok.x < width && tok.y + tok.h > 0 && tok.y < height;
}

/**
 * Draws invisible text tokens grouped into clean horizontal segments so pdfjs / pdftotext
 * preserve crisp word spacing without adjacent tokens colliding when font metrics differ.
 */
function drawCleanInvisibleTextLayer(
  outPage: PDFPage,
  helvetica: PDFFont,
  pageWidth: number,
  pageHeight: number,
  survivingTokens: readonly PageToken[],
  paddedBars: readonly { readonly span: RedactionSpan; readonly bar: BBox }[],
): void {
  outPage.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));

  const lines = groupTokensIntoLines(survivingTokens);
  for (const line of lines) {
    const runs: PageToken[][] = [];
    let current: PageToken[] = [];
    for (const tok of line.tokens) {
      const prev = current[current.length - 1];
      if (prev !== undefined && tok.x - (prev.x + prev.w) > Math.max(prev.fontSize * 1.4, 10)) {
        runs.push(current);
        current = [tok];
      } else {
        current.push(tok);
      }
    }
    if (current.length > 0) runs.push(current);

    for (let rIdx = 0; rIdx < runs.length; rIdx += 1) {
      const run = runs[rIdx];
      if (run === undefined || run.length === 0) continue;
      const first = run[0]!;
      const text = toWinAnsiSafe(run.map((t) => t.str).join(' ')).trim();
      if (text.length === 0) continue;

      let size = Math.max(4, Math.min(first.fontSize, 72));
      const nextRunFirst = runs[rIdx + 1]?.[0];
      if (nextRunFirst !== undefined) {
        const availableWidth = Math.max(4, nextRunFirst.x - first.x - 3);
        const measured = helvetica.widthOfTextAtSize(text, size);
        if (measured > availableWidth) {
          size = Math.max(3, size * (availableWidth / measured));
        }
      }

      const xPos = Math.max(0, Math.min(pageWidth - 4, first.x));
      const pdfY = Math.max(1, Math.min(pageHeight - 4, pageHeight - (first.y + first.h * 0.85)));
      outPage.drawText(text, { x: xPos, y: pdfY, size, font: helvetica });
    }
  }

  for (const { span, bar } of paddedBars) {
    const marker = CATEGORY_TEXT_PLACEHOLDER[span.category];
    const size = Math.max(4, Math.min(bar.h * 0.72, 12));
    const xPos = Math.max(0, Math.min(pageWidth - 4, bar.x));
    const pdfY = Math.max(1, Math.min(pageHeight - 4, pageHeight - (bar.y + bar.h * 0.8)));
    outPage.drawText(marker, { x: xPos, y: pdfY, size, font: helvetica });
  }

  outPage.pushOperators(popGraphicsState());
}

function buildRedactedPageText(
  pageTokens: readonly PageToken[],
  redactedTokenSet: ReadonlySet<number>,
  survivingTokens: readonly PageToken[],
  paddedBars: readonly { readonly span: RedactionSpan; readonly bar: BBox }[],
): string {
  const survivingSet = new Set(survivingTokens.map((s) => s.tokenIndex));
  const visibleAllTokens = pageTokens.filter((t) => redactedTokenSet.has(t.tokenIndex) || survivingSet.has(t.tokenIndex));
  const lines = groupTokensIntoLines(visibleAllTokens);
  const placeholdersByLine = new Map<number, { readonly x: number; readonly label: string }[]>();
  for (const { span, bar } of paddedBars) {
    const barMidY = bar.y + bar.h * 0.5;
    let bestLine = -1;
    let bestDist = Infinity;
    for (let li = 0; li < lines.length; li += 1) {
      const line = lines[li];
      if (line === undefined) continue;
      const dist = Math.abs(line.y + line.h * 0.5 - barMidY);
      if (dist < bestDist) {
        bestDist = dist;
        bestLine = li;
      }
    }
    if (bestLine >= 0) {
      const arr = placeholdersByLine.get(bestLine) ?? [];
      arr.push({ x: bar.x, label: CATEGORY_TEXT_PLACEHOLDER[span.category] });
      placeholdersByLine.set(bestLine, arr);
    }
  }
  return buildLinePreservingText(visibleAllTokens, redactedTokenSet, placeholdersByLine);
}

export interface BurnOutput {
  readonly pdfBytes: Uint8Array;
  readonly pageTexts: readonly string[];
  readonly redactedText: string;
  readonly droppedHiddenTokenCount: number;
  readonly visibleInputProtectedTokens: readonly PageToken[];
  readonly visualBarsVerified: boolean;
}

/**
 * Hybrid Option A+ Raster-Burn + Clean Text-Layer PDF Writer:
 *  - Renders digital pages at adaptive DPI (JPEG Q=85) and scanned/OCR pages at 200 DPI lossless PNG
 *    so 6pt tilted scan tables suffer zero JPEG ringing or blurry 2x upscaling
 *  - Maps auto-rotated OCR redaction boxes back to original page orientation via exact inverse rotation
 *  - Drops invisible/white-on-white hidden tokens via canvas ink sampling
 *  - Writes a brand-new pdf-lib document (zero original streams, zero XMP/Info metadata, zero AcroForm/Annots)
 */
export async function burnAndRebuildPdf(
  sourcePdfBytes: Uint8Array,
  pages: readonly PageData[],
  redactions: readonly RedactionSpan[],
  protectedSpans: readonly ProtectedSpan[],
  pdfAdapter: PdfExtractorAdapter,
  canvasAdapter: CanvasAdapter,
  checkInk: boolean,
): Promise<BurnOutput> {
  const digitalDpi = selectAdaptiveDpi(pages.length);
  const outDoc = await PDFDocument.create();
  outDoc.setProducer('tach-redact');
  outDoc.setCreator('');
  outDoc.setAuthor('');
  outDoc.setTitle('');
  outDoc.setSubject('');
  outDoc.setKeywords([]);

  const helvetica = await outDoc.embedFont(StandardFonts.Helvetica);
  const pageTexts: string[] = [];
  let droppedHiddenTokenCount = 0;
  const visibleInputProtectedTokens: PageToken[] = [];
  let visualBarsVerified = true;

  for (const page of pages) {
    const pageRedactions = redactions.filter((r) => r.page === page.pageIndex);
    const pageProtected = protectedSpans.filter((p) => p.page === page.pageIndex);
    const protectedTokenIndexSet = new Set<number>();
    for (const p of pageProtected) {
      for (const idx of p.tokenIndices) protectedTokenIndexSet.add(idx);
    }

    const isScannedPage = page.isImageOnly || page.ocrUsed;
    const isPureRasterScan = page.useNativeRaster === true && page.isImageOnly && page.hasOpaqueAnnotations !== true;
    const renderDpi = isScannedPage ? Math.min(SCANNED_PAGE_DPI, digitalDpi) : digitalDpi;
    const rotDeg: RotationDegrees = page.ocrRotationDeg ?? 0;

    const rendered = await pdfAdapter.renderPageToSurface(
      sourcePdfBytes,
      page.pageIndex,
      renderDpi,
      MAX_CANVAS_DIMENSION_PX,
      canvasAdapter,
      isPureRasterScan,
    );
    const { surface, scale, pageWidth, pageHeight } = rendered;
    const scaleX = rendered.scaleX ?? scale;
    const scaleY = rendered.scaleY ?? scale;

    const pageTokenByIdx = new Map<number, PageToken>();
    for (const t of page.tokens) pageTokenByIdx.set(t.tokenIndex, t);
    const paddedBars = pageRedactions.map((span) => ({
      span,
      bar: safePaddedBar(span, page.width, page.height, pageProtected, isScannedPage ? OCR_BAR_PAD_PT : BAR_PAD_PT, pageTokenByIdx),
    }));

    const redactedTokenSet = new Set<number>();
    for (const { span, bar } of paddedBars) {
      for (const idx of span.tokenIndices) redactedTokenSet.add(idx);
      for (const tok of page.tokens) {
        if (protectedTokenIndexSet.has(tok.tokenIndex) && span.category !== 'DOB' && span.category !== 'ACCOUNT_NUMBER') {
          continue;
        }
        if (bboxIntersects(bboxFromToken(tok), bar, 0)) {
          redactedTokenSet.add(tok.tokenIndex);
        }
      }
    }

    const survivingTokens: PageToken[] = [];
    for (const tok of page.tokens) {
      if (!isTokenInsideCropBox(tok, page.width, page.height)) {
        droppedHiddenTokenCount += 1;
        continue;
      }
      if (checkInk && !page.ocrUsed) {
        const px = Math.floor(tok.x * scaleX);
        const py = Math.floor(tok.y * scaleY);
        const pw = Math.max(2, Math.ceil(tok.w * scaleX));
        const ph = Math.max(2, Math.ceil(tok.h * scaleY));
        const inkRatio = surface.sampleInkRatio(px, py, pw, ph);
        const threshold = protectedTokenIndexSet.has(tok.tokenIndex) ? 0.0001 : MIN_VISIBLE_INK_RATIO;
        if (inkRatio < threshold) {
          droppedHiddenTokenCount += 1;
          continue;
        }
      }
      if (protectedTokenIndexSet.has(tok.tokenIndex)) {
        visibleInputProtectedTokens.push(tok);
      }
      if (!redactedTokenSet.has(tok.tokenIndex)) {
        survivingTokens.push(tok);
      }
    }

    for (const { span, bar } of paddedBars) {
      const targetBar = rotDeg !== 0 ? unrotateBBoxFromUpright(bar, pageWidth, pageHeight, rotDeg) : bar;
      const px = targetBar.x * scaleX;
      const py = targetBar.y * scaleY;
      const pw = Math.max(2, targetBar.w * scaleX);
      const ph = Math.max(2, targetBar.h * scaleY);
      surface.drawRedactionBar(px, py, pw, ph, CATEGORY_BAR_TAG[span.category]);
      const barInk = surface.sampleInkRatio(Math.floor(px), Math.floor(py), Math.ceil(pw), Math.ceil(ph));
      if (barInk < 0.45) {
        visualBarsVerified = false;
      }
    }

    // Straighten mildly tilted scans (1.2..8 deg) AFTER burning redaction bars so 6pt tables stay crisp for OCR.
    if (isScannedPage && rotDeg === 0 && surface.rotateInPlace !== undefined) {
      const skewDeg = estimatePageSkewDegrees(page.tokens);
      if (Math.abs(skewDeg) >= 1.2) {
        surface.rotateInPlace(-skewDeg);
      }
    }

    const outPage = outDoc.addPage([pageWidth, pageHeight]);
    outPage.node.delete(PDFName.of('Annots'));
    if (isScannedPage) {
      const pngBytes = await surface.toPngBytes();
      const embeddedPng = await outDoc.embedPng(pngBytes);
      outPage.drawImage(embeddedPng, { x: 0, y: 0, width: pageWidth, height: pageHeight });
    } else {
      const jpgBytes = await surface.toJpegBytes(JPEG_QUALITY);
      const embeddedJpg = await outDoc.embedJpg(jpgBytes);
      outPage.drawImage(embeddedJpg, { x: 0, y: 0, width: pageWidth, height: pageHeight });
    }

    // Keep upright line-grouped surviving tokens so pdftotext preserves multi-word phrases even on 90/180/270 scans.
    drawCleanInvisibleTextLayer(outPage, helvetica, pageWidth, pageHeight, survivingTokens, paddedBars);

    pageTexts.push(buildRedactedPageText(page.tokens, redactedTokenSet, survivingTokens, paddedBars));
  }

  const pdfBytes = await outDoc.save({ useObjectStreams: false });
  return {
    pdfBytes,
    pageTexts,
    redactedText: pageTexts.join('\n\n--- PAGE BREAK ---\n\n'),
    droppedHiddenTokenCount,
    visibleInputProtectedTokens,
    visualBarsVerified,
  };
}
