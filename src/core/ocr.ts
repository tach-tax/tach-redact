import { bboxFromToken, bboxIntersects } from './geometry.ts';
import {
  INK_SCAN_DPI,
  INK_SCAN_MAX_DIM_PX,
  findUnexplainedGlyphClusters,
  mergeOcrRegions,
} from './inkMap.ts';
import { orchestrateRegionOcr } from './ocrOrchestrate.ts';
import { sanitizeOcrWords } from './ocrText.ts';
import { hasUntrustedChars } from './pdfjsExtract.ts';
import type {
  BBox,
  CanvasAdapter,
  OcrAdapter,
  OcrMode,
  OcrRecognitionResult,
  OcrWordBox,
  PageCoverage,
  PageData,
  PageToken,
  PdfExtractorAdapter,
  RotationDegrees,
} from './types.ts';

const OCR_AUTO_MIN_CHARS = 10;
const OCR_IMAGE_COVERAGE_THRESHOLD = 0.5;
const OCR_MIN_CONFIDENCE_LOW_WORDS = 35;
const OCR_RENDER_DPI = 300;
const OCR_MAX_DIM_PX = 4096;

function isUntrustedToken(t: PageToken): boolean {
  return t.untrusted === true || hasUntrustedChars(t.str);
}

function pageHasUntrustedTokens(page: PageData): boolean {
  return page.tokens.some(isUntrustedToken);
}

/**
 * Positive-only pre-signal check (P0-1 / P0-2): never the sole reason OCR is skipped.
 * The pixel-first ink detector (`findUnexplainedGlyphClusters`) runs on every page with a canvas
 * surface unless `mode === 'never'` and catches partial outlined blocks, stroked/clip text,
 * Type 3 fonts, 1/3-page scans, and Form XObjects.
 */
export function shouldRunOcrOnPage(page: PageData, mode: OcrMode): boolean {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return (
    page.rawCharCount < OCR_AUTO_MIN_CHARS ||
    page.isImageOnly ||
    (page.rasterImageCoverage ?? 0) >= OCR_IMAGE_COVERAGE_THRESHOLD ||
    page.hasOpaqueAnnotations === true ||
    page.hasVectorOutlinedText === true ||
    page.hasUnparseableOps === true ||
    pageHasUntrustedTokens(page) ||
    (page.emptyAppearanceRects?.length ?? 0) > 0 ||
    (page.ocrRegions?.length ?? 0) > 0
  );
}

function normalizeOcrOutput(
  raw: readonly OcrWordBox[] | OcrRecognitionResult,
  fallbackW: number,
  fallbackH: number,
): OcrRecognitionResult {
  if (Array.isArray(raw)) {
    return {
      words: sanitizeOcrWords(raw),
      rotationDeg: 0,
      uprightWidth: fallbackW,
      uprightHeight: fallbackH,
    };
  }
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'words' in raw &&
    Array.isArray(raw.words) &&
    typeof raw.uprightWidth === 'number' &&
    typeof raw.uprightHeight === 'number'
  ) {
    return {
      ...raw,
      words: sanitizeOcrWords(raw.words),
    };
  }
  throw new Error('OCR adapter returned an invalid recognition payload.');
}

function boxInsideAnyRegion(box: BBox, regions: readonly BBox[], margin = 4): boolean {
  const cx = box.x + box.w * 0.5;
  const cy = box.y + box.h * 0.5;
  return regions.some(
    (r) =>
      cx >= r.x - margin &&
      cx <= r.x + r.w + margin &&
      cy >= r.y - margin &&
      cy <= r.y + r.h + margin,
  );
}

function normAlphaNum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

const OCR_ZIP_PLUS4_RE = /^(\d{5})([-\u2010-\u2014\u2212]\d{4})([,;.]?)$/;

function ocrWordsToPageTokens(
  words: readonly OcrWordBox[],
  pageIndex: number,
  scaleX: number,
  scaleY: number,
): { readonly tokens: PageToken[]; readonly charCount: number; readonly meanConf: number } {
  const tokens: PageToken[] = [];
  let charCount = 0;
  let confSum = 0;
  let confCount = 0;

  for (const w of words) {
    const trimmed = w.text.trim();
    if (trimmed.length === 0) continue;
    const x = Math.max(0, w.x0 * scaleX);
    const y = Math.max(0, w.y0 * scaleY);
    const width = Math.max(2, (w.x1 - w.x0) * scaleX);
    const height = Math.max(6, (w.y1 - w.y0) * scaleY);
    const fontSize = Math.max(6, height * 0.85);
    const conf = Number.isFinite(w.confidence) ? w.confidence : 0;

    // Split OCR ZIP+4 tokens ("75097-4243") into 5-digit ZIP + "-4243" suffix just like digital
    // extraction so `detectZipPlus4Suffixes` redacts only the "-NNNN" extension while keeping 5-digit ZIP.
    const zip4 = OCR_ZIP_PLUS4_RE.exec(trimmed);
    if (zip4 !== null && zip4[1] !== undefined && zip4[2] !== undefined) {
      const zip5 = zip4[1];
      const plus4 = `${zip4[2]}${zip4[3] ?? ''}`;
      const splitFrac = zip5.length / trimmed.length;
      const w1 = Math.max(2, width * splitFrac);
      const w2 = Math.max(2, width - w1);
      tokens.push({
        str: zip5,
        x,
        y,
        w: w1,
        h: height,
        fontSize,
        page: pageIndex,
        tokenIndex: tokens.length,
        provenance: 'ocr',
      });
      tokens.push({
        str: plus4,
        x: x + w1,
        y,
        w: w2,
        h: height,
        fontSize,
        page: pageIndex,
        tokenIndex: tokens.length,
        provenance: 'ocr',
      });
      charCount += trimmed.length;
      confSum += conf;
      confCount += 1;
      continue;
    }

    tokens.push({
      str: trimmed,
      x,
      y,
      w: width,
      h: height,
      fontSize,
      page: pageIndex,
      tokenIndex: tokens.length,
      provenance: 'ocr',
    });
    charCount += trimmed.length;
    confSum += conf;
    confCount += 1;
  }

  const meanConf = confCount > 0 ? confSum / confCount : 0;
  return { tokens, charCount, meanConf };
}

/**
 * Pixel-first OCR enrichment (P0-1, P0-2, P1-4, P1-7):
 *  - Renders each page at 144 DPI to locate unexplained glyph clusters, 2D barcodes, and handwriting
 *  - Only trusted `'text'` provenance tokens explain ink (`'annot'` and `untrusted` tokens do not)
 *  - Routes unexplained glyph clusters, untrusted tokens, and appearance-bearing widgets to OCR
 *  - Uses region OCR with pixel-hash caching on mostly-digital pages so digital tokens stay intact
 *    and repeated logos are read once; uses full-page rotated OCR on full-page scans / outlined forms
 *  - Produces an honest per-page `PageCoverage` record for `computeAssurance`
 */
export async function enrichPagesWithOcr(
  pdfBytes: Uint8Array,
  pages: readonly PageData[],
  ocrMode: OcrMode,
  pdfAdapter: PdfExtractorAdapter,
  canvasAdapter: CanvasAdapter,
  ocrAdapter: OcrAdapter | undefined,
): Promise<{
  readonly pages: PageData[];
  readonly ocrPages: number[];
  readonly imageOnlyUnscannedPages: number[];
  readonly warnings: string[];
}> {
  const enriched: PageData[] = [];
  const ocrPages: number[] = [];
  const imageOnlyUnscannedPages: number[] = [];
  const warnings: string[] = [];
  const regionHashCache = new Map<string, readonly OcrWordBox[]>();

  for (const page of pages) {
    const trustedTextTokens = page.tokens.filter(
      (t) => (t.provenance ?? 'text') === 'text' && !isUntrustedToken(t),
    );
    const untrustedTokens = page.tokens.filter(isUntrustedToken);
    const annotTokens = page.tokens.filter((t) => t.provenance === 'annot');

    // Step 1: Pixel-first unexplained-ink scan at 144 DPI (skip only if pdfBytes is empty stub)
    let inkGlyphClusters = trustedTextTokens.length > 0 ? Math.max(1, Math.ceil(trustedTextTokens.length / 4)) : 0;
    let explainedByText = inkGlyphClusters;
    let unexplainedClusterBoxes: readonly BBox[] = [];
    let inkOcrRegions: readonly BBox[] = [];
    let barcodeBoxes: readonly BBox[] = [];
    let handwritingRegions: readonly BBox[] = [];

    let lumaUnavailable = false;
    if (pdfBytes.byteLength > 0) {
      const scanRendered = await pdfAdapter.renderPageToSurface(
        pdfBytes,
        page.pageIndex,
        INK_SCAN_DPI,
        INK_SCAN_MAX_DIM_PX,
        canvasAdapter,
        false,
      );
      const luma = scanRendered.surface.readLuma?.();
      if (luma !== undefined) {
        const sX = scanRendered.scaleX ?? scanRendered.scale;
        const sY = scanRendered.scaleY ?? scanRendered.scale;
        // When ocrMode === 'never', allow non-empty filled AcroForm widget tokens to explain their own box
        // (matching existing explicit --ocr never fillable form workflows), while empty-value widgets
        // and all other unexplained ink stay unexplained!
        const explainedBoxes: BBox[] =
          ocrMode === 'never'
            ? [...trustedTextTokens.map(bboxFromToken), ...annotTokens.map(bboxFromToken)]
            : trustedTextTokens.map(bboxFromToken);

        const ink = findUnexplainedGlyphClusters(luma, page.width, page.height, explainedBoxes, sX, sY);
        inkGlyphClusters = ink.glyphClusters;
        explainedByText = ink.explainedByText;
        unexplainedClusterBoxes = ink.unexplainedClusters;
        inkOcrRegions = ink.ocrRegions;
        barcodeBoxes = ink.barcodeBoxes;
        handwritingRegions = ink.handwritingRegions;
      } else {
        // Q-11: Never silently skip pixel-first ink inspection when a CanvasSurface omits readLuma().
        lumaUnavailable = true;
      }
    }

    // Collect all OCR regions: unexplained ink clusters + untrusted tokens + appearance widgets
    const rawRegionBoxes: BBox[] = [
      ...inkOcrRegions,
      ...untrustedTokens.map(bboxFromToken),
      ...(page.emptyAppearanceRects ?? []),
      ...(ocrMode !== 'never' ? (page.appearanceRects ?? []) : []),
    ];
    const ocrRegions = mergeOcrRegions(rawRegionBoxes, page.width, page.height, 4, 10);

    const hasPagePreSignal =
      page.rawCharCount < OCR_AUTO_MIN_CHARS ||
      page.isImageOnly ||
      (page.rasterImageCoverage ?? 0) >= OCR_IMAGE_COVERAGE_THRESHOLD ||
      page.hasOpaqueAnnotations === true ||
      page.hasVectorOutlinedText === true ||
      page.hasUnparseableOps === true ||
      untrustedTokens.length > 0 ||
      (page.emptyAppearanceRects?.length ?? 0) > 0;

    const needsOcrAuto = hasPagePreSignal || unexplainedClusterBoxes.length > 0 || ocrRegions.length > 0;
    const needsOcr = ocrMode === 'always' ? true : ocrMode === 'never' ? false : needsOcrAuto;

    if (!needsOcr) {
      const blockingUnscanned =
        ocrMode === 'never' && (hasPagePreSignal || unexplainedClusterBoxes.length > 0);
      if (blockingUnscanned) {
        imageOnlyUnscannedPages.push(page.pageIndex);
        const reason =
          page.hasVectorOutlinedText === true
            ? 'contains vector-outlined text'
            : unexplainedClusterBoxes.length > 0
              ? `contains ${unexplainedClusterBoxes.length} unexplained ink region(s)`
              : `appears image-only (${page.rawCharCount} selectable characters)`;
        warnings.push(
          `Page ${page.pageIndex + 1} ${reason} and OCR is disabled (--ocr never); manual review required.`,
        );
      }

      const coverage: PageCoverage = {
        pageIndex: page.pageIndex,
        basis: 'text',
        glyphClusters: inkGlyphClusters,
        explainedByText,
        explainedByOcr: 0,
        unexplained: unexplainedClusterBoxes.length + handwritingRegions.length + (lumaUnavailable ? 1 : 0),
        ocrMeanConf: null,
        ...(handwritingRegions.length > 0 ? { unreadHandwritingRegions: handwritingRegions.length } : {}),
      };
      enriched.push({
        ...page,
        ...(barcodeBoxes.length > 0 ? { barcodeBoxes } : {}),
        coverage,
      });
      continue;
    }

    if (ocrAdapter === undefined) {
      imageOnlyUnscannedPages.push(page.pageIndex);
      warnings.push(
        `Page ${page.pageIndex + 1} requires OCR (${unexplainedClusterBoxes.length} unexplained region(s), ${page.rawCharCount} selectable characters) and no OCR adapter is enabled; manual review required.`,
      );
      const coverage: PageCoverage = {
        pageIndex: page.pageIndex,
        basis: trustedTextTokens.length > 0 ? 'text' : 'ocr',
        glyphClusters: inkGlyphClusters,
        explainedByText,
        explainedByOcr: 0,
        unexplained: Math.max(1, unexplainedClusterBoxes.length + handwritingRegions.length),
        ocrMeanConf: null,
        ...(handwritingRegions.length > 0 ? { unreadHandwritingRegions: handwritingRegions.length } : {}),
      };
      enriched.push({
        ...page,
        isImageOnly: trustedTextTokens.length < 2,
        ocrUsed: false,
        ...(barcodeBoxes.length > 0 ? { barcodeBoxes } : {}),
        coverage,
      });
      continue;
    }

    const pageArea = Math.max(1, page.width * page.height);
    const regionsArea = ocrRegions.reduce((acc, r) => acc + r.w * r.h, 0);
    const isFullPageOcr =
      ocrMode === 'always' ||
      page.isImageOnly ||
      trustedTextTokens.length === 0 ||
      page.hasVectorOutlinedText === true ||
      page.hasUnparseableOps === true ||
      (page.rasterImageCoverage ?? 0) >= OCR_IMAGE_COVERAGE_THRESHOLD ||
      (untrustedTokens.length > 0 && untrustedTokens.length / Math.max(1, page.tokens.length) >= 0.25) ||
      regionsArea / pageArea >= 0.45 ||
      ocrRegions.length === 0;

    const rendered = await pdfAdapter.renderPageToSurface(
      pdfBytes,
      page.pageIndex,
      OCR_RENDER_DPI,
      OCR_MAX_DIM_PX,
      canvasAdapter,
      false,
    );

    const isPureRasterScan =
      page.tokens.length === 0 && page.hasOpaqueAnnotations !== true && page.hasVectorOutlinedText !== true;

    // Path A: Targeted Region OCR (fast, zero interference with clean digital text tokens, hash-cached logos!)
    if (!isFullPageOcr && rendered.surface.cropRegion !== undefined) {
      const sX = rendered.scaleX ?? rendered.scale;
      const sY = rendered.scaleY ?? rendered.scale;
      const regionResults = await orchestrateRegionOcr(
        ocrAdapter,
        rendered.surface,
        sX,
        sY,
        ocrRegions,
        regionHashCache,
        OCR_RENDER_DPI,
      );

      const allRegionWords: OcrWordBox[] = [];
      let explainedByOcr = 0;
      let unreadRegionCount = handwritingRegions.length;

      for (const rr of regionResults) {
        if (rr.words.length > 0) {
          explainedByOcr += 1;
          for (const w of rr.words) allRegionWords.push(w);
        } else {
          // If this region came from an unexplained glyph cluster (not an empty widget box), mark unread
          const regBox = ocrRegions[rr.regionIndex];
          if (regBox !== undefined && unexplainedClusterBoxes.some((u) => bboxIntersects(u, regBox, 4))) {
            unreadRegionCount += 1;
          }
        }
      }

      const ptScaleX = rendered.pageWidth / Math.max(1, rendered.surface.width);
      const ptScaleY = rendered.pageHeight / Math.max(1, rendered.surface.height);
      const converted = ocrWordsToPageTokens(allRegionWords, page.pageIndex, ptScaleX, ptScaleY);

      // Keep all trusted text tokens and non-untrusted annot tokens; replace untrusted tokens with OCR;
      // admit OCR tokens ONLY inside `ocrRegions`, deduplicating against matching /V annot tokens while
      // keeping BOTH when /AP OCR disagrees with /V (P0-2).
      const tokens: PageToken[] = [];
      let tokenIndex = 0;
      let charCount = 0;
      const keptExisting: { readonly box: BBox; readonly norm: string; readonly provenance: string }[] = [];

      for (const existing of page.tokens) {
        if (isUntrustedToken(existing)) continue;
        tokens.push({ ...existing, tokenIndex });
        keptExisting.push({
          box: bboxFromToken(existing),
          norm: normAlphaNum(existing.str),
          provenance: existing.provenance ?? 'text',
        });
        tokenIndex += 1;
        charCount += existing.str.length;
      }

      for (const ot of converted.tokens) {
        const oBox = bboxFromToken(ot);
        if (!boxInsideAnyRegion(oBox, ocrRegions, 6)) continue;
        const oNorm = normAlphaNum(ot.str);
        const dup = keptExisting.some((e) => {
          if (!bboxIntersects(oBox, e.box, 3)) return false;
          if (oNorm.length === 0) return true;
          if (e.norm === oNorm) return true;
          // For trusted text-layer tokens, avoid duplicating overlapping substring fragments.
          // For annot tokens, ONLY deduplicate when text matches (keeps both on /AP vs /V mismatch!).
          if (e.provenance === 'text') {
            return oNorm.length >= 3 && e.norm.length >= 3 && (e.norm.includes(oNorm) || oNorm.includes(e.norm));
          }
          return false;
        });
        if (dup) continue;
        // If this OCR token sits inside a single-field Tx text widget rect, inherit that widgetRect so bars cover the full field
        const parentWidget = (page.textWidgetRects ?? []).find(
          (ar) => bboxIntersects(oBox, ar, 2) && ar.h <= Math.max(oBox.h * 2.8, 26),
        );
        tokens.push({
          ...ot,
          tokenIndex,
          ...(parentWidget !== undefined ? { widgetRect: parentWidget } : {}),
        });
        tokenIndex += 1;
        charCount += ot.str.length;
      }

      const ocrMeanConf = converted.tokens.length > 0 ? converted.meanConf : null;
      const coverage: PageCoverage = {
        pageIndex: page.pageIndex,
        basis: 'text+ocr',
        glyphClusters: inkGlyphClusters,
        explainedByText,
        explainedByOcr,
        unexplained: unreadRegionCount,
        ocrMeanConf,
        ...(handwritingRegions.length > 0 ? { unreadHandwritingRegions: handwritingRegions.length } : {}),
      };

      ocrPages.push(page.pageIndex);
      enriched.push({
        ...page,
        width: rendered.pageWidth,
        height: rendered.pageHeight,
        tokens,
        rawCharCount: charCount,
        isImageOnly: false,
        ocrUsed: true,
        ocrRotationDeg: 0,
        ocrRegions,
        ...(barcodeBoxes.length > 0 ? { barcodeBoxes } : {}),
        ...(ocrMeanConf !== null ? { ocrMeanConfidence: ocrMeanConf } : {}),
        coverage,
      });
      continue;
    }

    // Path B: Full-Page OCR (pure scans, rotated scans, full-page vector-outlined PDFs, ocrMode='always')
    const pngBytes = await rendered.surface.toPngBytes();
    const rawOcr = await ocrAdapter.recognizePage(pngBytes, rendered.surface.width, rendered.surface.height);
    const recognized = normalizeOcrOutput(rawOcr, rendered.surface.width, rendered.surface.height);
    const rotDeg: RotationDegrees = recognized.rotationDeg;

    const uprightPageW = rotDeg === 90 || rotDeg === 270 ? rendered.pageHeight : rendered.pageWidth;
    const uprightPageH = rotDeg === 90 || rotDeg === 270 ? rendered.pageWidth : rendered.pageHeight;
    const scaleX = recognized.uprightWidth > 0 ? uprightPageW / recognized.uprightWidth : 1 / Math.max(rendered.scale, 1);
    const scaleY = recognized.uprightHeight > 0 ? uprightPageH / recognized.uprightHeight : 1 / Math.max(rendered.scale, 1);

    const converted = ocrWordsToPageTokens(recognized.words, page.pageIndex, scaleX, scaleY);
    const ocrFailedOrBlank =
      converted.tokens.length === 0 ||
      (converted.charCount < 10 && converted.meanConf < OCR_MIN_CONFIDENCE_LOW_WORDS);

    const tokens: PageToken[] = [];
    let tokenIndex = 0;
    let charCount = 0;
    const majorityUntrusted =
      untrustedTokens.length > 0 && untrustedTokens.length / Math.max(1, page.tokens.length) >= 0.25;

    if (rotDeg === 0 && page.tokens.length > 0 && !majorityUntrusted) {
      const existingEntries: { readonly box: BBox; readonly norm: string; readonly provenance: string }[] = [];
      for (const existing of page.tokens) {
        if (isUntrustedToken(existing)) continue;
        tokens.push({ ...existing, tokenIndex });
        existingEntries.push({
          box: bboxFromToken(existing),
          norm: normAlphaNum(existing.str),
          provenance: existing.provenance ?? 'text',
        });
        tokenIndex += 1;
        charCount += existing.str.length;
      }

      for (const ot of converted.tokens) {
        const oBox = bboxFromToken(ot);
        const oNorm = normAlphaNum(ot.str);
        const overlapsSameText = existingEntries.some((e) => {
          const sameLineY = oBox.y < e.box.y + e.box.h + 3 && oBox.y + oBox.h + 3 > e.box.y;
          if (!sameLineY) return false;
          if (bboxIntersects(oBox, e.box, 3)) {
            if (oNorm.length === 0) return true;
            if (e.norm === oNorm) return true;
            if (e.provenance === 'text') {
              return oNorm.length >= 3 && e.norm.length >= 3 && (e.norm.includes(oNorm) || oNorm.includes(e.norm));
            }
            return false;
          }
          if (oNorm.length > 0 && e.norm === oNorm && e.provenance === 'text') {
            const xPad = Math.max(18, Math.min(36, oBox.w + 14));
            return oBox.x < e.box.x + e.box.w + xPad && oBox.x + oBox.w + xPad > e.box.x;
          }
          return false;
        });
        if (overlapsSameText) continue;
        const parentWidget = (page.textWidgetRects ?? []).find(
          (ar) => bboxIntersects(oBox, ar, 2) && ar.h <= Math.max(oBox.h * 2.8, 26),
        );
        tokens.push({
          ...ot,
          tokenIndex,
          ...(parentWidget !== undefined ? { widgetRect: parentWidget } : {}),
        });
        tokenIndex += 1;
        charCount += ot.str.length;
      }
    } else {
      for (const ot of converted.tokens) {
        tokens.push({ ...ot, tokenIndex });
        tokenIndex += 1;
        charCount += ot.str.length;
      }
    }

    if (ocrFailedOrBlank) {
      imageOnlyUnscannedPages.push(page.pageIndex);
      warnings.push(
        `Page ${page.pageIndex + 1} OCR produced ${recognized.words.length} word(s) (mean confidence ${converted.meanConf.toFixed(0)}%); manual review required.`,
      );
    }

    // Exclude any candidate barcode or handwriting box that full-page OCR actually read as text!
    const filteredBarcodes = barcodeBoxes.filter((bb) => {
      const wordsInside = converted.tokens.filter((t) => {
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        return cx >= bb.x && cx <= bb.x + bb.w && cy >= bb.y && cy <= bb.y + bb.h && /[A-Za-z0-9]{2,}/.test(t.str);
      });
      return wordsInside.length < 2;
    });
    const unreadHandwriting = handwritingRegions.filter((hr) => {
      const wordsInside = converted.tokens.filter((t) => {
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        return cx >= hr.x && cx <= hr.x + hr.w && cy >= hr.y && cy <= hr.y + hr.h && /[A-Za-z0-9]{2,}/.test(t.str);
      });
      return wordsInside.length === 0;
    });

    const explainedByOcr = ocrFailedOrBlank ? 0 : Math.max(unexplainedClusterBoxes.length, converted.tokens.length > 0 ? 1 : 0);
    const coverage: PageCoverage = {
      pageIndex: page.pageIndex,
      basis: trustedTextTokens.length > 0 && !majorityUntrusted ? 'text+ocr' : 'ocr',
      glyphClusters: Math.max(inkGlyphClusters, explainedByText + explainedByOcr),
      explainedByText: majorityUntrusted ? 0 : explainedByText,
      explainedByOcr,
      unexplained: (ocrFailedOrBlank ? Math.max(1, unexplainedClusterBoxes.length) : 0) + unreadHandwriting.length,
      ocrMeanConf: converted.tokens.length > 0 ? Math.round(converted.meanConf * 10) / 10 : 0,
      ...(unreadHandwriting.length > 0 ? { unreadHandwritingRegions: unreadHandwriting.length } : {}),
    };

    ocrPages.push(page.pageIndex);
    enriched.push({
      ...page,
      width: uprightPageW,
      height: uprightPageH,
      tokens,
      rawCharCount: charCount,
      isImageOnly: isPureRasterScan,
      ocrUsed: true,
      ocrRotationDeg: rotDeg,
      ...(ocrRegions.length > 0 ? { ocrRegions } : {}),
      ...(filteredBarcodes.length > 0 ? { barcodeBoxes: filteredBarcodes } : {}),
      ocrMeanConfidence: converted.meanConf,
      coverage,
    });
  }

  return { pages: enriched, ocrPages, imageOnlyUnscannedPages, warnings };
}
