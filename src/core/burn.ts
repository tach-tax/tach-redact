import {
  PDFDict,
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
  asRasterBBox,
  asUprightBBox,
  bboxExpand,
  bboxFromToken,
  bboxIntersects,
  bboxOverlapArea,
  bboxUnion,
  buildLinePreservingText,
  estimatePageSkewDegrees,
  groupTokensIntoLines,
  readingGapBetweenTokens,
  unrotateBBoxFromUpright,
  type RasterBBox,
} from './geometry.ts';
import {
  INK_LUMA_THRESHOLD,
  VISIBLE_TOKEN_LUMA_THRESHOLD,
  buildInkMask,
  componentsStraddling,
  hasVisibleGlyphInk,
  removeGridRules,
  snapBarToInkGaps,
} from './inkMap.ts';
import type {
  BBox,
  CanvasAdapter,
  CanvasSurface,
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
  BARCODE: '[BARCODE]',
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
  BARCODE: '[REDACTED:BARCODE]',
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

/**
 * Verifies a redaction bar is genuinely opaque dark ink while accounting for its centered white tag label:
 * checks overall ink (>= 0.50), top/bottom solid border strips (>= 0.80), AND rejects any wide
 * horizontal white band across the bar interior (e.g. a 25px unredacted white stripe through a bar).
 */
export function isOpaqueRedactionBar(
  surface: CanvasSurface,
  px: number,
  py: number,
  pw: number,
  ph: number,
  angleDeg = 0,
): boolean {
  if (Math.abs(angleDeg) >= 0.5) {
    const luma = surface.readLuma?.();
    if (luma !== undefined) {
      const inset = pw >= 8 && ph >= 8 ? 1 : 0;
      const w = Math.max(2, Math.floor(pw - inset * 2));
      const h = Math.max(2, Math.floor(ph - inset * 2));
      const cx = px + pw * 0.5;
      const cy = py + ph * 0.5;
      const rad = (angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const bandH = Math.max(2, Math.floor(h * 0.16));
      const maxAllowedLightRows = Math.max(4, Math.floor(h * 0.12));
      let totalDark = 0;
      let totalSampled = 0;
      let topDark = 0;
      let topSampled = 0;
      let botDark = 0;
      let botSampled = 0;
      let consecutiveLightRows = 0;
      for (let iy = 0; iy < h; iy += 1) {
        const v = iy - h * 0.5 + 0.5;
        let rowDark = 0;
        let rowSampled = 0;
        for (let ix = 0; ix < w; ix += 1) {
          const u = ix - w * 0.5 + 0.5;
          const sx = Math.round(cx + u * cos - v * sin);
          const sy = Math.round(cy + u * sin + v * cos);
          if (sx < 0 || sx >= luma.width || sy < 0 || sy >= luma.height) continue;
          rowSampled += 1;
          totalSampled += 1;
          const isDark = (luma.data[sy * luma.width + sx] ?? 255) <= INK_LUMA_THRESHOLD;
          if (isDark) {
            rowDark += 1;
            totalDark += 1;
          }
          if (iy < bandH) {
            topSampled += 1;
            if (isDark) topDark += 1;
          } else if (iy >= h - bandH) {
            botSampled += 1;
            if (isDark) botDark += 1;
          }
        }
        if (rowSampled > 0) {
          if (rowDark / rowSampled < 0.12) {
            consecutiveLightRows += 1;
            if (h >= 10 && w >= 26 && consecutiveLightRows >= maxAllowedLightRows) return false;
          } else {
            consecutiveLightRows = 0;
          }
        }
      }
      if (totalSampled === 0) return false;
      const totalInk = totalDark / totalSampled;
      if (h < 10 || w < 26) return totalInk >= 0.78;
      if (totalInk < 0.50) return false;
      if (topSampled > 0 && topDark / topSampled < 0.80) return false;
      if (botSampled > 0 && botDark / botSampled < 0.80) return false;
      return true;
    }
  }

  const rawX = Math.max(0, Math.floor(px));
  const rawY = Math.max(0, Math.floor(py));
  const rawW = Math.max(2, Math.min(surface.width - rawX, Math.ceil(px + pw) - rawX));
  const rawH = Math.max(2, Math.min(surface.height - rawY, Math.ceil(py + ph) - rawY));
  if (rawW <= 0 || rawH <= 0) return false;

  // Inset by 1px when the bar is large enough so sub-pixel float fillRect antialiasing on the outer
  // 1px rim never drags a 3-4px border strip below 0.80 on a genuinely solid opaque bar.
  const inset = rawW >= 8 && rawH >= 8 ? 1 : 0;
  const x = rawX + inset;
  const y = rawY + inset;
  const w = Math.max(2, rawW - inset * 2);
  const h = Math.max(2, rawH - inset * 2);

  const totalInk = surface.sampleInkRatio(x, y, w, h);
  if (h < 10 || w < 26) {
    // Narrow/short bars omit the centered white tag text, so the bar itself must be solid dark ink.
    return totalInk >= 0.78;
  }
  if (totalInk < 0.50) return false;
  const bandH = Math.max(2, Math.floor(h * 0.16));
  const topInk = surface.sampleInkRatio(x, y, w, bandH);
  const botInk = surface.sampleInkRatio(x, y + h - bandH, w, bandH);
  if (topInk < 0.80 || botInk < 0.80) return false;

  // Reject bars with a hollow/white horizontal band slicing through the interior (real centered white
  // tag text has dark background gaps between glyphs, whereas a hollow white band has < 12% dark pixels
  // across >= 4 consecutive rows / >= 12% of bar height).
  const luma = surface.readLuma?.();
  if (luma !== undefined) {
    const maxAllowedLightRows = Math.max(4, Math.floor(h * 0.12));
    let consecutiveLightRows = 0;
    for (let ry = y; ry < y + h; ry += 1) {
      const rowOffset = ry * luma.width;
      let darkPx = 0;
      for (let rx = x; rx < x + w; rx += 1) {
        if ((luma.data[rowOffset + rx] ?? 255) <= INK_LUMA_THRESHOLD) darkPx += 1;
      }
      const rowInk = darkPx / w;
      if (rowInk < 0.12) {
        consecutiveLightRows += 1;
        if (consecutiveLightRows >= maxAllowedLightRows) return false;
      } else {
        consecutiveLightRows = 0;
      }
    }
  } else {
    const midH = Math.max(2, Math.floor(h * 0.24));
    const midY = y + Math.floor((h - midH) * 0.5);
    if (surface.sampleInkRatio(x, midY, w, midH) < 0.30) return false;
  }

  return true;
}

/**
 * Merges overlapping bars on a page into clean union rectangles (preventing two overlapping bars from
 * painting a white tag label across each other's top/bottom border strips) and splits tiny touching
 * vertical edge overlaps cleanly between adjacent lines.
 */
function resolveOverlappingRasterBars(
  entries: readonly { readonly bar: RasterBBox; readonly label: string }[],
  rasterProtected: readonly RasterBBox[] = [],
): { bar: RasterBBox; label: string }[] {
  const merged: { bar: RasterBBox; label: string }[] = [];
  for (const e of entries) {
    let curBar = e.bar;
    let curLabel = e.label;
    let didMerge = true;
    while (didMerge) {
      didMerge = false;
      for (let i = 0; i < merged.length; i += 1) {
        const other = merged[i]!;
        const inter = bboxOverlapArea(curBar, other.bar);
        if (inter <= 0) continue;
        const minArea = Math.max(1, Math.min(curBar.w * curBar.h, other.bar.w * other.bar.h));
        const vOverlap = Math.min(curBar.y + curBar.h, other.bar.y + other.bar.h) - Math.max(curBar.y, other.bar.y);
        const minH = Math.max(1, Math.min(curBar.h, other.bar.h));
        if (inter / minArea >= 0.25 || vOverlap / minH >= 0.45) {
          const union = asRasterBBox(bboxUnion([curBar, other.bar]));
          // Never merge two overlapping bars into a larger bounding rectangle if the merged hull would
          // visually cover a protected tax amount that neither individual bar covered!
          const unionOccludesProtected = rasterProtected.some((p) => {
            const pArea = Math.max(1, p.w * p.h);
            const unionCov = bboxOverlapArea(union, p) / pArea;
            if (unionCov < 0.05) return false;
            const prevCov = Math.max(bboxOverlapArea(curBar, p), bboxOverlapArea(other.bar, p)) / pArea;
            return unionCov > prevCov + 0.02;
          });
          if (unionOccludesProtected) continue;
          curBar = union;
          if (curLabel !== other.label && curLabel === '[NAME]') curLabel = other.label;
          merged.splice(i, 1);
          didMerge = true;
          break;
        }
      }
    }
    merged.push({ bar: curBar, label: curLabel });
  }

  // Partition any minor (< 25%) vertical border touch between vertically adjacent bars so neither bar's
  // border strip is clipped by the adjacent bar.
  for (let i = 0; i < merged.length; i += 1) {
    for (let j = i + 1; j < merged.length; j += 1) {
      const a = merged[i]!;
      const b = merged[j]!;
      if (!bboxIntersects(a.bar, b.bar, 0)) continue;
      const top = a.bar.y <= b.bar.y ? a : b;
      const bot = top === a ? b : a;
      const overlapY = top.bar.y + top.bar.h - bot.bar.y;
      if (overlapY > 0 && overlapY < Math.min(top.bar.h, bot.bar.h) * 0.4) {
        const splitY = top.bar.y + top.bar.h - overlapY * 0.5;
        top.bar = asRasterBBox({ x: top.bar.x, y: top.bar.y, w: top.bar.w, h: Math.max(2, splitY - top.bar.y) });
        const botEnd = bot.bar.y + bot.bar.h;
        bot.bar = asRasterBBox({ x: bot.bar.x, y: splitY, w: bot.bar.w, h: Math.max(2, botEnd - splitY) });
      }
    }
  }

  // For any bars that intentionally remain unmerged (e.g. L-shaped overlap around a protected amount),
  // omit their white tag text so both paint 100% solid opaque black without label interference.
  for (let i = 0; i < merged.length; i += 1) {
    for (let j = i + 1; j < merged.length; j += 1) {
      if (bboxOverlapArea(merged[i]!.bar, merged[j]!.bar) > 0) {
        merged[i]!.label = '';
        merged[j]!.label = '';
      }
    }
  }

  return merged;
}

function drawRasterBar(surface: CanvasSurface, bar: RasterBBox, scaleX: number, scaleY: number, label: string): boolean {
  const [px, py, pw, ph] = [bar.x * scaleX, bar.y * scaleY, Math.max(2, bar.w * scaleX), Math.max(2, bar.h * scaleY)];
  surface.drawRedactionBar(px, py, pw, ph, label);
  return isOpaqueRedactionBar(surface, px, py, pw, ph);
}

function clampBoxAwayFromProtected<T extends BBox>(
  candidate: T,
  base: T,
  protectedBoxes: readonly T[],
  clearance = 0.5,
): T {
  let x1 = candidate.x;
  let y1 = candidate.y;
  let x2 = candidate.x + candidate.w;
  let y2 = candidate.y + candidate.h;

  for (const p of protectedBoxes) {
    const px2 = p.x + p.w;
    const py2 = p.y + p.h;
    if (!(x1 < px2 && x2 > p.x && y1 < py2 && y2 > p.y)) continue;
    // Clamp only the side(s) that expanded into the protected box, preserving padding on all other edges.
    if (base.x >= px2 - 1) x1 = Math.max(x1, Math.min(base.x, px2 + clearance));
    if (base.x + base.w <= p.x + 1) x2 = Math.min(x2, Math.max(base.x + base.w, p.x - clearance));
    if (base.y >= py2 - 1) y1 = Math.max(y1, Math.min(base.y, py2 + clearance));
    if (base.y + base.h <= p.y + 1) y2 = Math.min(y2, Math.max(base.y + base.h, p.y - clearance));
  }

  // Preserves the input coordinate-space brand T (both candidate and protectedBoxes share T).
  return { x: x1, y: y1, w: Math.max(2, x2 - x1), h: Math.max(2, y2 - y1) } as T;
}

export function safePaddedBar(
  span: RedactionSpan,
  uprightW: number,
  uprightH: number,
  pageProtected: readonly ProtectedSpan[],
  padPt: number,
  pageTokenByIdx: ReadonlyMap<number, PageToken>,
): BBox {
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
    if (tok.isSubSpanSplit === true && Math.abs((tok.angleDeg ?? 0) % 180) <= 15) {
      extraHorizPad = Math.max(extraHorizPad, tok.fontSize * 0.45);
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

  return clampBoxAwayFromProtected(padded, base, pageProtected.map((p) => p.bbox), 0.5);
}

function computeNeighborBoundsForBar(
  span: RedactionSpan,
  bar: BBox,
  pageTokens: readonly PageToken[],
  redactedTokenSet: ReadonlySet<number>,
  pageProtected: readonly ProtectedSpan[],
  pageWidth: number,
  pageHeight: number,
): { readonly minX: number; readonly maxX: number; readonly minY: number; readonly maxY: number } {
  let minX = 0;
  let maxX = pageWidth;
  const minY = Math.max(0, bar.y - 2);
  const maxY = Math.min(pageHeight, bar.y + bar.h + 2);
  const spanIdxSet = new Set(span.tokenIndices);

  for (const tok of pageTokens) {
    if (spanIdxSet.has(tok.tokenIndex) || redactedTokenSet.has(tok.tokenIndex)) continue;
    const sameBand = tok.y < bar.y + bar.h && tok.y + tok.h > bar.y;
    if (!sameBand) continue;
    if (tok.x + tok.w <= bar.x + 2) {
      minX = Math.max(minX, tok.x + tok.w + 0.5);
    } else if (tok.x >= bar.x + bar.w - 2) {
      maxX = Math.min(maxX, tok.x - 0.5);
    }
  }
  for (const prot of pageProtected) {
    const p = prot.bbox;
    const sameBand = p.y < bar.y + bar.h && p.y + p.h > bar.y;
    if (!sameBand) continue;
    if (p.x + p.w <= bar.x + 2) {
      minX = Math.max(minX, p.x + p.w + 0.5);
    } else if (p.x >= bar.x + bar.w - 2) {
      maxX = Math.min(maxX, p.x - 0.5);
    }
  }
  return {
    minX: Math.min(minX, bar.x),
    maxX: Math.max(maxX, bar.x + bar.w),
    minY,
    maxY,
  };
}

function isTokenInsideCropBox(tok: PageToken, width: number, height: number): boolean {
  return tok.x + tok.w > 0 && tok.x < width && tok.y + tok.h > 0 && tok.y < height;
}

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
      if (prev !== undefined && readingGapBetweenTokens(prev, tok) > Math.max(prev.fontSize * 1.4, 10)) {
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
      const runMinX = Math.min(...run.map((t) => t.x));
      const runMaxX = Math.max(...run.map((t) => t.x + t.w));
      const text = toWinAnsiSafe(run.map((t) => t.str).join(' ')).trim();
      if (text.length === 0) continue;

      let size = Math.max(4, Math.min(first.fontSize, 72));
      const nextRun = runs[rIdx + 1];
      const nextRunMinX = nextRun !== undefined && nextRun.length > 0 ? Math.min(...nextRun.map((t) => t.x)) : undefined;
      const maxWidth =
        nextRunMinX !== undefined && nextRunMinX > runMinX + 4
          ? Math.max(4, nextRunMinX - runMinX - 3)
          : Math.max(4, Math.min(pageWidth - runMinX - 2, Math.max(runMaxX - runMinX + 12, pageWidth - runMinX - 2)));
      const measured = helvetica.widthOfTextAtSize(text, size);
      if (measured > maxWidth) {
        size = Math.max(3, size * (maxWidth / measured));
      }

      const xPos = Math.max(0, Math.min(pageWidth - 4, runMinX));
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

export interface BurnedPageSurface {
  readonly pageIndex: number;
  readonly surface: CanvasSurface;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly dpi: number;
}

export interface BurnOutput {
  readonly pdfBytes: Uint8Array;
  readonly pageTexts: readonly string[];
  readonly redactedText: string;
  readonly droppedHiddenTokenCount: number;
  readonly visibleInputProtectedTokens: readonly PageToken[];
  readonly expectedPreservedProtectedTokens: readonly PageToken[];
  readonly visualBarsVerified: boolean;
  readonly barStraddleClean: boolean;
  readonly burnedSurfaces: readonly BurnedPageSurface[];
  readonly burnedBarsByPage: ReadonlyMap<number, readonly RasterBBox[]>;
  readonly burnedSkewByPage: ReadonlyMap<number, number>;
  readonly visuallyOccludedProtectedCount: number;
  readonly imageDecodeFailedPages: readonly number[];
}

/**
 * Hybrid Option A+ Raster-Burn + Clean Text-Layer PDF Writer:
 *  - Always renders through pdf.js (zero native-JPEG bypass drift)
 *  - Drops invisible/white-on-white non-OCR tokens on EVERY page measured AFTER grid-rule removal
 *  - Snaps horizontal redaction bars to ink gaps (`snapBarToInkGaps`) and verifies zero glyph components
 *    straddle bar edges (`componentsStraddling`, with 1 automatic extension & re-check)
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
  const outDoc = await PDFDocument.create({ updateMetadata: false });
  outDoc.setProducer('tach-redact');
  outDoc.setCreator('');
  outDoc.setAuthor('');
  outDoc.setTitle('');
  outDoc.setSubject('');
  outDoc.setKeywords([]);
  const infoRef = outDoc.context.trailerInfo.Info;
  if (infoRef !== undefined) {
    const infoDict = outDoc.context.lookup(infoRef);
    if (infoDict instanceof PDFDict) {
      infoDict.delete(PDFName.of('CreationDate'));
      infoDict.delete(PDFName.of('ModDate'));
    }
  }

  const helvetica = await outDoc.embedFont(StandardFonts.Helvetica);
  const pageTexts: string[] = [];
  let droppedHiddenTokenCount = 0;
  const visibleInputProtectedTokens: PageToken[] = [];
  const expectedPreservedProtectedTokens: PageToken[] = [];
  let visualBarsVerified = true;
  let barStraddleClean = true;
  const burnedSurfaces: BurnedPageSurface[] = [];
  const burnedBarsByPage = new Map<number, RasterBBox[]>();
  const burnedSkewByPage = new Map<number, number>();
  let visuallyOccludedProtectedCount = 0;
  const imageDecodeFailedPages: number[] = [];

  for (const page of pages) {
    const pageRedactions = redactions.filter((r) => r.page === page.pageIndex);
    const pageProtected = protectedSpans.filter((p) => p.page === page.pageIndex);
    const protectedTokenIndexSet = new Set<number>();
    for (const p of pageProtected) {
      for (const idx of p.tokenIndices) protectedTokenIndexSet.add(idx);
    }

    const isScannedPage = page.isImageOnly || page.ocrUsed;
    const renderDpi = isScannedPage ? Math.min(SCANNED_PAGE_DPI, digitalDpi) : digitalDpi;
    const rotDeg: RotationDegrees = page.ocrRotationDeg ?? 0;

    // Always render through pdf.js (`preferNativeRaster = false`) so OCR, preview, and burn match pixel-for-pixel.
    const rendered = await pdfAdapter.renderPageToSurface(
      sourcePdfBytes,
      page.pageIndex,
      renderDpi,
      MAX_CANVAS_DIMENSION_PX,
      canvasAdapter,
      false,
    );
    if (rendered.imageDecodeFailed === true) {
      imageDecodeFailedPages.push(page.pageIndex);
    }
    const { surface, scale, pageWidth, pageHeight } = rendered;
    const scaleX = rendered.scaleX ?? scale;
    const scaleY = rendered.scaleY ?? scale;

    // Pre-burn rule-free ink masks:
    //  - `preBurnRuleFreeMask` (luma <= 235) for visible-token ink check (catches faint light-grey visible text)
    //  - `preBurnGlyphMask` (luma <= 200) for bar snapping & straddle verification (avoids JPEG ringing / light shading)
    const preBurnLuma = surface.readLuma?.();
    const preBurnRuleFreeMask =
      preBurnLuma !== undefined
        ? removeGridRules(
            buildInkMask(preBurnLuma, VISIBLE_TOKEN_LUMA_THRESHOLD),
            preBurnLuma.width,
            preBurnLuma.height,
            scaleX,
            scaleY,
          )
        : undefined;
    const preBurnGlyphMask =
      preBurnLuma !== undefined
        ? removeGridRules(
            buildInkMask(preBurnLuma, INK_LUMA_THRESHOLD),
            preBurnLuma.width,
            preBurnLuma.height,
            scaleX,
            scaleY,
          )
        : undefined;

    const pageTokenByIdx = new Map<number, PageToken>();
    for (const t of page.tokens) pageTokenByIdx.set(t.tokenIndex, t);

    const initialBars = pageRedactions.map((span) => ({
      span,
      bar: safePaddedBar(
        span,
        page.width,
        page.height,
        pageProtected,
        isScannedPage || span.source === 'output_closure' ? OCR_BAR_PAD_PT : BAR_PAD_PT,
        pageTokenByIdx,
      ),
    }));

    const tokenCoveredByBar = (tok: PageToken, span: RedactionSpan, bar: BBox): boolean => {
      const tb = bboxFromToken(tok);
      if (bboxIntersects(tb, span.bbox, 0)) return true;
      const area = Math.max(1, tb.w * tb.h);
      return bboxOverlapArea(tb, bar) / area >= 0.35;
    };

    const redactedTokenSet = new Set<number>();
    for (const { span, bar } of initialBars) {
      for (const idx of span.tokenIndices) redactedTokenSet.add(idx);
      for (const tok of page.tokens) {
        if (protectedTokenIndexSet.has(tok.tokenIndex) && span.category !== 'DOB' && span.category !== 'ACCOUNT_NUMBER') {
          continue;
        }
        if (tokenCoveredByBar(tok, span, bar)) {
          redactedTokenSet.add(tok.tokenIndex);
        }
      }
    }

    // Snap horizontal sub-span bars to pixel ink gaps so proportional font drift never clips glyphs!
    const paddedBars = initialBars.map(({ span, bar }) => {
      if (preBurnGlyphMask === undefined || preBurnLuma === undefined || rotDeg !== 0 || span.category === 'BARCODE') {
        return { span, bar };
      }
      const isRotatedSpan = span.tokenIndices.some((idx) => {
        const deg = pageTokenByIdx.get(idx)?.angleDeg ?? 0;
        return Math.abs(deg % 180) > 15;
      });
      if (isRotatedSpan) return { span, bar };

      const fontSize = Math.max(
        6,
        ...span.tokenIndices.map((idx) => pageTokenByIdx.get(idx)?.fontSize ?? 9),
      );
      const bounds = computeNeighborBoundsForBar(
        span,
        bar,
        page.tokens,
        redactedTokenSet,
        pageProtected,
        page.width,
        page.height,
      );
      const snapped = snapBarToInkGaps(
        preBurnGlyphMask,
        preBurnLuma.width,
        preBurnLuma.height,
        bar,
        fontSize,
        scaleX,
        scaleY,
        bounds,
      );
      return { span, bar: clampBoxAwayFromProtected(snapped, span.bbox, pageProtected.map((p) => p.bbox), 0.5) };
    });

    // Re-sync redactedTokenSet after ink-gap snapping
    for (const { span, bar } of paddedBars) {
      for (const tok of page.tokens) {
        if (protectedTokenIndexSet.has(tok.tokenIndex) && span.category !== 'DOB' && span.category !== 'ACCOUNT_NUMBER') {
          continue;
        }
        if (tokenCoveredByBar(tok, span, bar)) {
          redactedTokenSet.add(tok.tokenIndex);
        }
      }
    }

    // Keep 'annot' (/V) tokens detection-only; drop invisible (Tr=3/alpha=0) and image/rect-occluded text tokens
    // unconditionally so hidden text never leaks into the rebuilt PDF text layer or --text-out.
    const survivingTokens: PageToken[] = [];
    const intentionallyOverriddenProtectedTokens = new Set<number>();
    for (const { span } of paddedBars) {
      if (
        span.category === 'DOB' ||
        span.category === 'NAME' ||
        span.category === 'ACCOUNT_NUMBER' ||
        span.category === 'STREET_ADDRESS' ||
        span.anchorLabel === 'anchored_ssn'
      ) {
        for (const idx of span.tokenIndices) {
          if (protectedTokenIndexSet.has(idx)) intentionallyOverriddenProtectedTokens.add(idx);
        }
      }
    }
    for (const tok of page.tokens) {
      if (tok.provenance === 'annot') {
        if (!redactedTokenSet.has(tok.tokenIndex)) droppedHiddenTokenCount += 1;
        continue;
      }
      if (tok.invisibleText === true || tok.occludedByLaterPaint === true) {
        droppedHiddenTokenCount += 1;
        continue;
      }
      if (!isTokenInsideCropBox(tok, page.width, page.height)) {
        droppedHiddenTokenCount += 1;
        continue;
      }
      const isOcrToken = tok.provenance === 'ocr';
      if (checkInk && !isOcrToken) {
        const px = Math.floor(tok.x * scaleX);
        const py = Math.floor(tok.y * scaleY);
        const pw = Math.max(2, Math.ceil(tok.w * scaleX));
        const ph = Math.max(2, Math.ceil(tok.h * scaleY));
        const threshold = protectedTokenIndexSet.has(tok.tokenIndex) ? 0.0001 : MIN_VISIBLE_INK_RATIO;
        const isVisible =
          preBurnRuleFreeMask !== undefined && preBurnLuma !== undefined
            ? hasVisibleGlyphInk(
                preBurnRuleFreeMask,
                preBurnLuma.width,
                preBurnLuma.height,
                px,
                py,
                pw,
                ph,
                tok.str,
                threshold,
                preBurnLuma,
              )
            : surface.sampleInkRatio(px, py, pw, ph) >= threshold;
        if (!isVisible) {
          droppedHiddenTokenCount += 1;
          continue;
        }
      }
      if (protectedTokenIndexSet.has(tok.tokenIndex)) {
        visibleInputProtectedTokens.push(tok);
        if (!intentionallyOverriddenProtectedTokens.has(tok.tokenIndex)) {
          expectedPreservedProtectedTokens.push(tok);
        }
      }
      if (!redactedTokenSet.has(tok.tokenIndex)) {
        survivingTokens.push(tok);
      }
    }

    // Draw bars + straddle check in explicit RasterBBox space (compile-time proof against double-unrotation).
    const toRaster = (b: BBox): RasterBBox => unrotateBBoxFromUpright(asUprightBBox(b), pageWidth, pageHeight, rotDeg);
    const rasterProtected: readonly RasterBBox[] = pageProtected.map((p) => toRaster(p.bbox));
    const nonRedactedBoxes: readonly RasterBBox[] = survivingTokens.map((t) => toRaster(bboxFromToken(t)));
    const isNeighborComponent = (compBox: RasterBBox): boolean => {
      if (rasterProtected.some((p) => bboxIntersects(compBox, p, 0))) return true;
      const cx = compBox.x + compBox.w * 0.5;
      const cy = compBox.y + compBox.h * 0.5;
      return nonRedactedBoxes.some(
        (nb) => cx >= nb.x - 0.5 && cx <= nb.x + nb.w + 0.5 && cy >= nb.y - 0.5 && cy <= nb.y + nb.h + 0.5,
      );
    };

    const rawRasterBars: { readonly bar: RasterBBox; readonly label: string }[] = [];
    for (let bi = 0; bi < paddedBars.length; bi += 1) {
      const entry = paddedBars[bi]!;
      let targetBar: RasterBBox = toRaster(entry.bar);
      const rawSpanBar: RasterBBox = toRaster(entry.span.bbox);

      if (preBurnGlyphMask !== undefined && preBurnLuma !== undefined && entry.span.category !== 'BARCODE') {
        const findStraddling = (bar: RasterBBox) =>
          componentsStraddling(preBurnGlyphMask, preBurnLuma.width, preBurnLuma.height, bar, scaleX, scaleY)
            .filter((compBox) => !isNeighborComponent(compBox));
        let straddling = findStraddling(targetBar);
        for (let attempt = 0; attempt < 2 && straddling.length > 0; attempt += 1) {
          // Separate genuine clipped glyphs (overlapping the unpadded redacted span bbox) from adjacent
          // unredacted neighbor glyphs merely grazed by BAR_PAD_PT (e.g. "80301" next to "-4455" ZIP+4).
          const grazedNeighbors = straddling.filter((c) => bboxOverlapArea(c, rawSpanBar) <= 0);
          const clippedOwn = straddling.filter((c) => bboxOverlapArea(c, rawSpanBar) > 0);
          let nextBar = targetBar;
          if (grazedNeighbors.length > 0) {
            nextBar = clampBoxAwayFromProtected(nextBar, rawSpanBar, grazedNeighbors, 0.25);
          }
          if (clippedOwn.length > 0) {
            const extendedRaw = asRasterBBox(bboxExpand(bboxUnion([nextBar, ...clippedOwn]), 0.5, pageWidth, pageHeight));
            nextBar = clampBoxAwayFromProtected(extendedRaw, nextBar, [...rasterProtected, ...grazedNeighbors], 0.5);
          }
          targetBar = nextBar;
          paddedBars[bi] = { span: entry.span, bar: rotDeg === 0 ? targetBar : entry.bar };
          straddling = findStraddling(targetBar);
        }
        // Ignore residual straddle exclusively against already-clamped adjacent unredacted neighbor glyphs outside rawSpanBar
        const unresolvedOwn = straddling.filter((c) => bboxOverlapArea(c, rawSpanBar) > 0);
        if (unresolvedOwn.length > 0) barStraddleClean = false;
      }

      rawRasterBars.push({ bar: targetBar, label: CATEGORY_BAR_TAG[entry.span.category] });
    }

    const finalRasterBars = resolveOverlappingRasterBars(rawRasterBars, rasterProtected);
    const pageBurnedBars: RasterBBox[] = [];
    for (const item of finalRasterBars) {
      pageBurnedBars.push(item.bar);
      if (!drawRasterBar(surface, item.bar, scaleX, scaleY, item.label)) {
        visualBarsVerified = false;
      }
    }
    burnedBarsByPage.set(page.pageIndex, pageBurnedBars);

    // Verify no final painted bar visually occludes an expected preserved protected token (>= 20% area coverage).
    for (const tok of expectedPreservedProtectedTokens) {
      if (tok.page !== page.pageIndex) continue;
      const tokRaster = toRaster(bboxFromToken(tok));
      const tokArea = Math.max(1, tokRaster.w * tokRaster.h);
      if (pageBurnedBars.some((b) => bboxOverlapArea(b, tokRaster) / tokArea >= 0.20)) {
        visuallyOccludedProtectedCount += 1;
      }
    }

    // Straighten mildly tilted scans (1.2..8 deg) AFTER burning redaction bars, and record both the rotated
    // bar center and rotation angle so post-encode opacity verification samples the exact rotated bar frame.
    if (isScannedPage && rotDeg === 0 && surface.rotateInPlace !== undefined) {
      const skewDeg = estimatePageSkewDegrees(page.tokens);
      if (Math.abs(skewDeg) >= 1.2) {
        surface.rotateInPlace(-skewDeg);
        burnedSkewByPage.set(page.pageIndex, -skewDeg);
        const rad = (-skewDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const cx = pageWidth * 0.5;
        const cy = pageHeight * 0.5;
        const rotatedBars = pageBurnedBars.map((b) => {
          const bx = b.x + b.w * 0.5 - cx;
          const by = b.y + b.h * 0.5 - cy;
          const ncx = bx * cos - by * sin + cx;
          const ncy = bx * sin + by * cos + cy;
          return asRasterBBox({ x: ncx - b.w * 0.5, y: ncy - b.h * 0.5, w: b.w, h: b.h });
        });
        burnedBarsByPage.set(page.pageIndex, rotatedBars);
      }
    }

    burnedSurfaces.push({
      pageIndex: page.pageIndex,
      surface,
      pageWidth,
      pageHeight,
      scaleX,
      scaleY,
      dpi: renderDpi,
    });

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
    expectedPreservedProtectedTokens,
    visualBarsVerified,
    barStraddleClean,
    burnedSurfaces,
    burnedBarsByPage,
    burnedSkewByPage,
    visuallyOccludedProtectedCount,
    imageDecodeFailedPages,
  };
}
