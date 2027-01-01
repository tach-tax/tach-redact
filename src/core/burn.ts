import { partitionToken, sensitiveEnvelope, type TextRange } from './textGeometry.ts';
import {
  degrees,
  drawImage,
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
import { projectSurvivingPage, type SurvivingPage } from './document.ts';
import type { OutputPageTransform } from './displayedAmount.ts';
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
  maskCoverage,
  readingGapBetweenTokens,
  rotateRasterBox,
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
  LumaImage,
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
const TOKEN_MASK_COVERAGE = 0.35;
const PROTECTED_OCCLUSION = 0.20;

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
    } else if ((code >= 0x2010 && code <= 0x2015) || code === 0x2212 || code === 0xfe58 || code === 0xfe63 || code === 0xff0d) {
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
 * Check every fully covered pixel, inverse-rotating the sampling frame
 * after deskew. Raw masks must be pure black. PDF resampling and JPEG ringing
 * can lighten encoded pixels, especially along the outermost pixel.
 */
export function isOpaqueRedactionBar(
  surface: CanvasSurface,
  px: number,
  py: number,
  pw: number,
  ph: number,
  angleDeg = 0,
  luma: LumaImage | undefined = surface.readLuma?.(),
  encoded = false,
): boolean {
  if (!(pw > 0 && ph > 0)) return false;
  const cx = px + pw / 2;
  const cy = py + ph / 2;
  const rad = angleDeg * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = (pw * Math.abs(cos) + ph * Math.abs(sin)) / 2;
  const ry = (ph * Math.abs(cos) + pw * Math.abs(sin)) / 2;
  // A fractional edge pixel can be entirely background after resampling.
  const inset = encoded ? (Math.abs(cos) + Math.abs(sin)) / 2 : 0;
  let sampled = false;
  for (let y = Math.max(0, Math.floor(cy - ry)); y < Math.min(surface.height, cy + ry); y++) {
    for (let x = Math.max(0, Math.floor(cx - rx)); x < Math.min(surface.width, cx + rx); x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      const edge = Math.min(pw / 2 - Math.abs(dx * cos + dy * sin), ph / 2 - Math.abs(dy * cos - dx * sin));
      if (edge + 1e-8 < inset) continue;
      sampled = true;
      const maxLuma = encoded ? (edge < 1 ? INK_LUMA_THRESHOLD : 64) : 0;
      if (luma === undefined) {
        if (surface.sampleInkRatio(x, y, 1, 1) !== 1) return false;
      } else if ((luma.data[y * luma.width + x] ?? 255) > maxLuma) return false;
    }
  }
  return sampled;
}

interface RasterMask {
  readonly bar: RasterBBox;
  readonly categories: readonly RedactionCategory[];
}

/** Merge substantial overlaps unless the hull would cover a protected figure.
 * Solid masks can safely overlap, so never trim a bar to make room for a label.
 */
function resolveOverlappingRasterBars(
  entries: readonly RasterMask[],
  rasterProtected: readonly RasterBBox[],
): RasterMask[] {
  const merged: RasterMask[] = [];
  for (const e of entries) {
    let curBar = e.bar;
    const categories = new Set(e.categories);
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
          for (const category of other.categories) categories.add(category);
          merged.splice(i, 1);
          didMerge = true;
          break;
        }
      }
    }
    merged.push({ bar: curBar, categories: [...categories] });
  }
  return merged;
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
    // A diagonal neighbor only needs separation along one axis. Use the
    // larger gap so a corner graze cannot strip both margins before deskew.
    const gapX = Math.max(base.x - px2, p.x - base.x - base.w);
    const gapY = Math.max(base.y - py2, p.y - base.y - base.h);
    // For overlapping OCR boxes retain the one-point tolerance on both axes.
    if (gapY < 0 || gapX >= gapY) {
      if (base.x >= px2 - 1) x1 = Math.max(x1, Math.min(base.x, px2 + clearance));
      if (base.x + base.w <= p.x + 1) x2 = Math.min(x2, Math.max(base.x + base.w, p.x - clearance));
    }
    if (gapX < 0 || gapY > gapX) {
      if (base.y >= py2 - 1) y1 = Math.max(y1, Math.min(base.y, py2 + clearance));
      if (base.y + base.h <= p.y + 1) y2 = Math.min(y2, Math.max(base.y + base.h, p.y - clearance));
    }
  }

  // Preserves the input coordinate-space brand T (both candidate and protectedBoxes share T).
  return { x: x1, y: y1, w: Math.max(0, x2 - x1), h: Math.max(0, y2 - y1) } as T;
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
    const range = span.textRange?.find(r => r.tokenIndex === idx);
    if (range && (range.start !== 0 || range.end !== tok.str.length)) continue;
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
  planningExclusions: ReadonlySet<number>,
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
    if (spanIdxSet.has(tok.tokenIndex) || planningExclusions.has(tok.tokenIndex)) continue;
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

/** Fractional point edges may round into a neighboring character cell by
 * less than one pixel. Clip that fringe. A deeper cut makes the fragment
 * unreliable, especially for a number that must survive in its entirety. */
function clipFragment(
  box: RasterBBox, masks: readonly RasterBBox[], scaleX: number, scaleY: number,
): RasterBBox | undefined {
  let { x, y } = box;
  let right = x + box.w;
  let bottom = y + box.h;
  for (const bar of masks) {
    const x2 = bar.x + bar.w;
    const y2 = bar.y + bar.h;
    if (x2 <= x || y2 <= y || bar.x >= right || bar.y >= bottom) continue;
    if ((x2 - x) * scaleX < 1) x = x2;
    else if ((right - bar.x) * scaleX < 1) right = bar.x;
    else if ((y2 - y) * scaleY < 1) y = y2;
    else if ((bottom - bar.y) * scaleY < 1) bottom = bar.y;
    else return undefined;
  }
  return right > x && bottom > y ? asRasterBBox({ x, y, w: right - x, h: bottom - y }) : undefined;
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
  markers: readonly PageToken[],
  origKeyBySurvivorIdx?: ReadonlyMap<number, string>,
  emittedTokenBoxes?: Map<string, BBox>,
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
      if (origKeyBySurvivorIdx !== undefined && emittedTokenBoxes !== undefined) {
        const spaceW = helvetica.widthOfTextAtSize(' ', size);
        let curX = xPos;
        const topY = Math.max(0, pageHeight - pdfY - size);
        for (let ti = 0; ti < run.length; ti += 1) {
          const rt = run[ti]!;
          const part = toWinAnsiSafe(rt.str).trim();
          const partW = Math.max(1, helvetica.widthOfTextAtSize(part, size));
          const origKey = origKeyBySurvivorIdx.get(rt.tokenIndex);
          if (origKey !== undefined) emittedTokenBoxes.set(origKey, { x: curX, y: topY, w: partW, h: size });
          curX += partW + spaceW;
        }
      }
    }
  }

  for (const bar of markers) {
    let size = Math.max(4, Math.min(bar.h * 0.72, 12));
    const maxW = Math.max(4, bar.w);
    const measured = helvetica.widthOfTextAtSize(bar.str, size);
    if (measured > maxW) {
      size = Math.max(2.5, size * (maxW / measured));
    }
    const xPos = Math.max(0, Math.min(pageWidth - 4, bar.x));
    const pdfY = Math.max(1, Math.min(pageHeight - 4, pageHeight - (bar.y + bar.h * 0.8)));
    outPage.drawText(bar.str, { x: xPos, y: pdfY, size, font: helvetica });
  }

  outPage.pushOperators(popGraphicsState());
}

export interface BurnedPageSurface {
  readonly pageIndex: number;
  readonly surface: CanvasSurface;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly dpi: number;
  /** Axis-aligned masks that passed opacity checks on this encoded page. */
  readonly verifiedBars?: readonly RasterBBox[];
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
  readonly survivingPages: readonly SurvivingPage[];
  readonly burnedBarsByPage: ReadonlyMap<number, readonly RasterBBox[]>;
  readonly burnedSkewByPage: ReadonlyMap<number, number>;
  readonly pageTransforms: ReadonlyMap<number, OutputPageTransform>;
  readonly emittedTokenBoxes: ReadonlyMap<string, BBox>;
  readonly visuallyOccludedProtectedCount: number;
  readonly visuallyOccludedProtectedTokens: ReadonlySet<PageToken>;
  readonly imageDecodeFailedPages: readonly number[];
}

/** Opaque monochrome scans need only one sample per pixel. Write the
 * burned samples losslessly, avoiding PNG encode, decode and RGB re-encode.
 * Preserve the existing PNG path for color, alpha and older runtimes. */
async function drawGrayScan(page: PDFPage, surface: CanvasSurface): Promise<boolean> {
  if (!surface.readRgba || typeof CompressionStream === 'undefined') return false;
  const { width, height } = surface;
  const rgba = surface.readRgba();
  if (rgba.length !== width * height * 4) return false;
  const gray = new Uint8Array(width * height);
  for (let i = 0; i < gray.length; i++) {
    const offset = i * 4;
    const value = rgba[offset]!;
    if (value !== rgba[offset + 1] || value !== rgba[offset + 2] || rgba[offset + 3] !== 255) return false;
    gray[i] = value;
  }
  const compressed = new Blob([gray]).stream().pipeThrough(new CompressionStream('deflate'));
  const data = new Uint8Array(await new Response(compressed).arrayBuffer());
  const { context } = page.doc;
  const stream = context.stream(data, {
    Type: 'XObject', Subtype: 'Image', Width: width, Height: height,
    BitsPerComponent: 8, ColorSpace: 'DeviceGray', Filter: 'FlateDecode',
  });
  const name = page.node.newXObject('Image', context.register(stream));
  page.pushOperators(...drawImage(name, {
    x: 0, y: 0, ...page.getSize(), rotate: degrees(0), xSkew: degrees(0), ySkew: degrees(0),
  }));
  return true;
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
  frozenValueTokenKeys?: ReadonlySet<string>,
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
  const survivingPages: SurvivingPage[] = [];
  const burnedBarsByPage = new Map<number, RasterBBox[]>();
  const burnedSkewByPage = new Map<number, number>();
  const pageTransforms = new Map<number, OutputPageTransform>();
  const emittedTokenBoxes = new Map<string, BBox>();
  const visuallyOccludedProtectedTokens = new Set<PageToken>();
  const imageDecodeFailedPages: number[] = [];

  for (const page of pages) {
    const pageTokenByIdx = new Map(page.tokens.map(t => [t.tokenIndex, t]));
    const pageProtected = protectedSpans.filter((p) => p.page === page.pageIndex);
    const pageRedactions = redactions.filter(r => r.page === page.pageIndex)
      .map(span => ({ ...span, bbox: sensitiveEnvelope(span, pageTokenByIdx, pageProtected) }));
    const targeted = new Set(pageRedactions.flatMap(span => span.tokenIndices));
    const boundaries = [...pageRedactions, ...pageProtected].flatMap(s => s.textRange ?? []);
    const fragments = page.tokens.flatMap(t => partitionToken(t, targeted.has(t.tokenIndex) ? boundaries : []));
    const protectedTokenIndexSet = new Set<number>();
    for (const p of pageProtected) {
      for (const idx of p.tokenIndices) protectedTokenIndexSet.add(idx);
    }

    const isScannedPage = page.isImageOnly || page.ocrUsed;
    // Preserve OCR resolution when a single word contains both an ID
    // and money. Downsampling can fuse a terminal digit to the dollar sign.
    const rotDeg: RotationDegrees = page.ocrRotationDeg ?? 0;
    const tightCut = pageRedactions.some(span => span.textRange?.some(r =>
      pageProtected.some(p => p.tokenIndices.includes(r.tokenIndex)) &&
      pageTokenByIdx.get(r.tokenIndex)?.characters?.length));
    const renderDpi = isScannedPage ? (tightCut ? 300 : Math.min(SCANNED_PAGE_DPI, digitalDpi)) : digitalDpi;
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

    try {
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

      const targets = (s: RedactionSpan | ProtectedSpan, r: TextRange) =>
        s.textRange?.some(part => part.tokenIndex === r.tokenIndex && part.start < r.end && r.start < part.end)
          ?? s.tokenIndices.includes(r.tokenIndex);
      const partial = new Set(fragments.filter(({ token, range }) =>
        range.start > 0 || range.end < pageTokenByIdx.get(token.tokenIndex)!.str.length).map(f => f.token));
      const survivingParts = fragments.filter(({ token, range }) =>
        partial.has(token) && !pageRedactions.some(s => targets(s, range)));
      const neighbors = survivingParts.map(f => bboxFromToken(f.token));
      const guards = [...pageProtected.map(p => p.bbox), ...neighbors];
      const initialBars = pageRedactions.map((span) => ({
        span,
        bar: clampBoxAwayFromProtected(safePaddedBar(
          span,
          page.width,
          page.height,
          pageProtected,
          isScannedPage || span.source === 'output_closure' ? OCR_BAR_PAD_PT : BAR_PAD_PT,
          pageTokenByIdx,
        ), span.bbox, neighbors),
      }));

      const toRaster = (b: BBox): RasterBBox => unrotateBBoxFromUpright(asUprightBBox(b), pageWidth, pageHeight, rotDeg);
      // Planning exclusions only. A snapped bar can still shrink, grow or merge.
      const tokenCoveredByBar = (tok: PageToken, span: RedactionSpan, bar: BBox): boolean => {
        const tb = bboxFromToken(tok);
        if (bboxIntersects(tb, span.bbox, 0)) return true;
        const area = Math.max(1, tb.w * tb.h);
        return bboxOverlapArea(tb, bar) / area >= TOKEN_MASK_COVERAGE;
      };

      const planningExclusions = new Set(targeted);
      const markPlanningExclusions = (span: RedactionSpan, bar: BBox): void => {
        for (const tok of page.tokens) {
          if (protectedTokenIndexSet.has(tok.tokenIndex) && span.category !== 'DOB' && span.category !== 'ACCOUNT_NUMBER') {
            continue;
          }
          if (tokenCoveredByBar(tok, span, bar)) {
            planningExclusions.add(tok.tokenIndex);
          }
        }
      };
      for (const { span, bar } of initialBars) markPlanningExclusions(span, bar);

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
          planningExclusions,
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
        return { span, bar: clampBoxAwayFromProtected(snapped, span.bbox, guards) };
      });

      for (const { span, bar } of paddedBars) markPlanningExclusions(span, bar);

      // Keep 'annot' (/V) tokens detection-only; drop invisible (Tr=3/alpha=0) and image/rect-occluded text tokens
      // unconditionally so hidden text never leaks into the rebuilt PDF text layer or --text-out.
      const visibleTokens: PageToken[] = [];
      const protectedFragments = new Set<PageToken>();
      const overridden = new Set<PageToken>();
      const masked = new Set<PageToken>();
      for (const { token: tok, range } of fragments) {
        const isFrozenValue = frozenValueTokenKeys?.has(`${page.pageIndex}:${tok.tokenIndex}`) === true;
        const protectedFragment = isFrozenValue || pageProtected.some(p => targets(p, range));
        const hits = pageRedactions.filter(s => targets(s, range));
        if (hits.length) masked.add(tok);
        if (protectedFragment) {
          protectedFragments.add(tok);
          // Frozen preservation obligations (`value` tokens from `ledger.ts`) are IMMUTABLE:
          // neither detection nor burning can remove them from `expectedPreservedProtectedTokens`.
          if (!isFrozenValue && hits.some(span => span.category === 'DOB' || span.category === 'NAME' ||
              span.category === 'ACCOUNT_NUMBER' || span.category === 'STREET_ADDRESS' ||
              span.anchorLabel === 'anchored_ssn')) overridden.add(tok);
        }
        if (tok.provenance === 'annot') {
          if (!planningExclusions.has(tok.tokenIndex)) droppedHiddenTokenCount += 1;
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
          const box = toRaster(bboxFromToken(tok));
          const px = Math.floor(box.x * scaleX);
          const py = Math.floor(box.y * scaleY);
          const pw = Math.max(2, Math.ceil(box.w * scaleX));
          const ph = Math.max(2, Math.ceil(box.h * scaleY));
          const threshold = protectedFragment ? 0.0001 : MIN_VISIBLE_INK_RATIO;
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
        if (protectedFragment) {
          visibleInputProtectedTokens.push(tok);
          if (!overridden.has(tok)) {
            expectedPreservedProtectedTokens.push(tok);
          }
        }
        visibleTokens.push(tok);
      }

      // Draw bars + straddle check in explicit RasterBBox space (compile-time proof against double-unrotation).
      const rasterProtected: readonly RasterBBox[] = guards.map(toRaster);
      const nonRedactedBoxes = visibleTokens
        .filter((t) => !planningExclusions.has(t.tokenIndex))
        .map((t) => toRaster(bboxFromToken(t)));
      const isNeighborComponent = (compBox: RasterBBox): boolean => {
        if (rasterProtected.some((p) => bboxIntersects(compBox, p, 0))) return true;
        const cx = compBox.x + compBox.w * 0.5;
        const cy = compBox.y + compBox.h * 0.5;
        return nonRedactedBoxes.some(
          (nb) => cx >= nb.x - 0.5 && cx <= nb.x + nb.w + 0.5 && cy >= nb.y - 0.5 && cy <= nb.y + nb.h + 0.5,
        );
      };

      const rawRasterBars: RasterMask[] = [];
      for (const entry of paddedBars) {
        let targetBar: RasterBBox = toRaster(entry.bar);
        const rawSpanBar: RasterBBox = toRaster(entry.span.bbox);

        if (preBurnGlyphMask !== undefined && preBurnLuma !== undefined && entry.span.category !== 'BARCODE') {
          // Ink crossing a shared-token boundary cannot be dismissed as a
          // neighbor. Try extending up to the guard and fail if still clipped.
          const siblings = survivingParts.filter(f => entry.span.tokenIndices.includes(f.range.tokenIndex))
            .map(f => toRaster(bboxFromToken(f.token)));
          const firstIndex = entry.span.tokenIndices[0];
          const angle = (firstIndex === undefined ? 0 : (pageTokenByIdx.get(firstIndex)?.angleDeg ?? 0)) - rotDeg;
          const findStraddling = (bar: RasterBBox) =>
            componentsStraddling(preBurnGlyphMask, preBurnLuma.width, preBurnLuma.height, bar, scaleX, scaleY, angle)
              .filter(c => !isNeighborComponent(c) ||
                (bboxIntersects(c, rawSpanBar, -1 / Math.min(scaleX, scaleY)) &&
                  siblings.some(b => bboxIntersects(c, b, -1 / Math.min(scaleX, scaleY)))));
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
            straddling = findStraddling(targetBar);
          }
          // Ignore residual straddle exclusively against already-clamped adjacent unredacted neighbor glyphs outside rawSpanBar
          const unresolvedOwn = straddling.filter((c) => bboxOverlapArea(c, rawSpanBar) > 0);
          if (unresolvedOwn.length > 0) barStraddleClean = false;
        }

        rawRasterBars.push({ bar: targetBar, categories: [entry.span.category] });
      }

      const masks = resolveOverlappingRasterBars(rawRasterBars, rasterProtected);
      // Round outwards exactly once. Store what was painted, including pixel rounding.
      const pixels = masks.map(({ bar }) => {
        const x = Math.floor(bar.x * scaleX);
        const y = Math.floor(bar.y * scaleY);
        const w = Math.ceil((bar.x + bar.w) * scaleX) - x;
        const h = Math.ceil((bar.y + bar.h) * scaleY) - y;
        surface.drawRedactionBar(x, y, w, h, '');
        return { x, y, w, h };
      });
      const paintedLuma = pixels.length ? surface.readLuma?.() : undefined;
      const painted = pixels.map(({ x, y, w, h }) => {
        if (!isOpaqueRedactionBar(surface, x, y, w, h, 0, paintedLuma)) visualBarsVerified = false;
        return asRasterBBox({ x: x / scaleX, y: y / scaleY, w: w / scaleX, h: h / scaleY });
      });

      const skew = isScannedPage && rotDeg === 0 && surface.rotateInPlace
        ? -estimatePageSkewDegrees(page.tokens) : 0;
      if (skew !== 0) {
        surface.rotateInPlace!(skew);
        burnedSkewByPage.set(page.pageIndex, skew);
      }
      // The backing canvas is rounded to integer dimensions. Rotate in pixels
      // about its actual center, then scale the whole embedded image to PDF points.
      const project = (box: RasterBBox, bounds = true): RasterBBox => {
        const px = asRasterBBox({ x: box.x * scaleX, y: box.y * scaleY, w: box.w * scaleX, h: box.h * scaleY });
        const rotated = rotateRasterBox(px, surface.width, surface.height, skew, bounds);
        const sx = pageWidth / surface.width;
        const sy = pageHeight / surface.height;
        return asRasterBBox({ x: rotated.x * sx, y: rotated.y * sy, w: rotated.w * sx, h: rotated.h * sy });
      };
      burnedBarsByPage.set(page.pageIndex, painted.map((b) => project(b, false)));
      pageTransforms.set(page.pageIndex, {
        pageWidth,
        pageHeight,
        rotationDeg: rotDeg,
        skewDeg: skew,
        surfaceWidth: surface.width,
        surfaceHeight: surface.height,
      });

      // Both masks and tokens undergo the same rigid deskew. Intersect them in
      // their shared local frame, never their enlarged axis-aligned output hulls.
      const survivingTokens: PageToken[] = [];
      const origKeyBySurvivorIdx = new Map<number, string>();
      for (const tok of visibleTokens) {
        const box = toRaster(bboxFromToken(tok));
        const protectedToken = protectedFragments.has(tok);
        const coverage = maskCoverage(box, painted);
        const visible = partial.has(tok) ? clipFragment(box, painted, scaleX, scaleY) : box;
        if (protectedToken && !overridden.has(tok) && (!visible || coverage >= PROTECTED_OCCLUSION)) {
          visuallyOccludedProtectedTokens.add(tok);
        }
        if (masked.has(tok) || !visible || coverage >= TOKEN_MASK_COVERAGE) continue;
        // Box-only findings still exclude intersecting text. Range-backed
        // matches are already excluded by identity, even on a shared token.
        if (pageRedactions.some(span =>
          (!protectedToken || span.category === 'DOB' || span.category === 'ACCOUNT_NUMBER') &&
          !span.textRange?.some(r => r.tokenIndex === tok.tokenIndex) &&
          bboxIntersects(tok, span.bbox))) continue;
        const rect = project(visible);
        if (!bboxIntersects(rect, { x: 0, y: 0, w: pageWidth, h: pageHeight })) continue;
        origKeyBySurvivorIdx.set(survivingTokens.length, `${page.pageIndex}:${tok.tokenIndex}`);
        survivingTokens.push({
          ...rect, page: page.pageIndex, tokenIndex: survivingTokens.length, str: tok.str,
          fontSize: tok.fontSize, angleDeg: (tok.angleDeg ?? 0) - rotDeg + skew,
          ...(tok.provenance !== undefined ? { provenance: tok.provenance } : {}),
          ...(tok.invisibleText ? { invisibleText: true } : {}),
          ...(tok.occludedByLaterPaint ? { occludedByLaterPaint: true } : {}),
        });
      }

      survivingPages.push(projectSurvivingPage(page.pageIndex, pageWidth, pageHeight, survivingTokens, page.ocrUsed, rotDeg, page.ruleSegments));
      const markers: PageToken[] = masks.flatMap(({ categories }, index) => {
        const rect = project(painted[index]!);
        return categories.map((category) => ({
          ...rect, str: CATEGORY_TEXT_PLACEHOLDER[category], page: page.pageIndex,
          fontSize: Math.min(12, rect.h), tokenIndex: -1 - index, angleDeg: skew - rotDeg,
        }));
      });

      const outPage = outDoc.addPage([pageWidth, pageHeight]);
      outPage.node.delete(PDFName.of('Annots'));
      if (!isScannedPage || !(await drawGrayScan(outPage, surface))) {
        const image = isScannedPage
          ? await outDoc.embedPng(await surface.toPngBytes())
          : await outDoc.embedJpg(await surface.toJpegBytes(JPEG_QUALITY));
        // pdf-lib otherwise retains decoded PNG buffers until the entire document is saved.
        await image.embed();
        outPage.drawImage(image, { x: 0, y: 0, width: pageWidth, height: pageHeight });
      }
      drawCleanInvisibleTextLayer(outPage, helvetica, pageWidth, pageHeight, survivingTokens, markers, origKeyBySurvivorIdx, emittedTokenBoxes);
      pageTexts.push(buildLinePreservingText([...survivingTokens, ...markers], new Set()));
    } finally {
      surface.dispose?.();
    }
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
    survivingPages: Object.freeze(survivingPages),
    burnedBarsByPage,
    burnedSkewByPage,
    pageTransforms,
    emittedTokenBoxes,
    visuallyOccludedProtectedCount: visuallyOccludedProtectedTokens.size,
    visuallyOccludedProtectedTokens,
    imageDecodeFailedPages,
  };
}
