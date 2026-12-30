import {
  asRasterBBox,
  bboxFromToken,
  bboxIntersects,
  bboxOverlapArea,
  bboxUnion,
  groupTokensIntoLines,
  rotateBBoxToUpright,
  type RasterBBox,
} from './geometry.ts';
import {
  buildSignZoneLumaContext,
  extractPageAmountReads,
  type SignZoneLumaContext,
} from './displayedAmount.ts';
import {
  INK_LUMA_THRESHOLD,
  INK_SCAN_DPI,
  INK_SCAN_MAX_DIM_PX,
  buildInkMask,
  findUnexplainedGlyphClusters,
  hasZeroLumaContrast,
  mergeOcrRegions,
  sampleInkRatioFromLuma,
} from './inkMap.ts';
import { orchestrateRegionOcr } from './ocrOrchestrate.ts';
import { asOcrEngine } from './tesseractEngine.ts';
import { validOrientation, type OcrEngine, type OcrResult } from './ocrEngine.ts';
import { ocrWordToToken } from './ocrText.ts';
import { detectPdf417ByStartStopPatterns } from './pdf417Detect.ts';
import { hasUntrustedChars } from './pdfjsExtract.ts';
import type {
  BBox,
  CanvasAdapter,
  CanvasSurface,
  LumaImage,
  OcrAdapter,
  OcrMode,
  OcrWordBox,
  PageCoverage,
  PageData,
  PageToken,
  PdfExtractorAdapter,
} from './types.ts';

const OCR_AUTO_MIN_CHARS = 10;
const OCR_IMAGE_COVERAGE_THRESHOLD = 0.5;
const OCR_MIN_CONFIDENCE_LOW_WORDS = 35;
const OCR_RENDER_DPI = 300;
const HIGH_RES_PDF417_DPI = 288;
const OCR_MAX_DIM_PX = 4096;

function mergeHighResPdf417(
  surface: CanvasSurface,
  scaleX: number,
  scaleY: number,
  existingBarcodes: readonly RasterBBox[],
  existingClusters: readonly RasterBBox[],
): {
  readonly barcodeBoxes: readonly RasterBBox[];
  readonly unexplainedClusters: readonly RasterBBox[];
  readonly addedCount: number;
} {
  const luma = surface.readLuma?.();
  if (luma === undefined) {
    return { barcodeBoxes: existingBarcodes, unexplainedClusters: existingClusters, addedCount: 0 };
  }
  const rawMask = buildInkMask(luma, INK_LUMA_THRESHOLD);
  const detected = detectPdf417ByStartStopPatterns(rawMask, luma.width, luma.height, scaleX, scaleY);
  if (detected.length === 0) {
    return { barcodeBoxes: existingBarcodes, unexplainedClusters: existingClusters, addedCount: 0 };
  }
  const merged = [...existingBarcodes];
  const touched: RasterBBox[] = [];
  let addedCount = 0;
  for (const box of detected) {
    const rb = asRasterBBox(box);
    const dupIdx = merged.findIndex((existing) => {
      const inter = bboxOverlapArea(rb, existing);
      if (inter <= 0) return false;
      const minArea = Math.max(1, Math.min(rb.w * rb.h, existing.w * existing.h));
      return inter / minArea >= 0.40;
    });
    if (dupIdx < 0) {
      merged.push(rb);
      touched.push(rb);
      addedCount += 1;
    } else {
      // Union-expand overlapping boxes so a partial lower-res box never clips a full high-res detection.
      const existing = merged[dupIdx]!;
      const x0 = Math.min(existing.x, rb.x);
      const y0 = Math.min(existing.y, rb.y);
      const x1 = Math.max(existing.x + existing.w, rb.x + rb.w);
      const y1 = Math.max(existing.y + existing.h, rb.y + rb.h);
      if (x0 < existing.x || y0 < existing.y || x1 > existing.x + existing.w || y1 > existing.y + existing.h) {
        const expanded = asRasterBBox({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        merged[dupIdx] = expanded;
        touched.push(expanded);
      }
    }
  }
  if (touched.length === 0) {
    return { barcodeBoxes: existingBarcodes, unexplainedClusters: existingClusters, addedCount: 0 };
  }
  const filteredClusters = existingClusters.filter((uc) => {
    const ucArea = Math.max(1, uc.w * uc.h);
    return !touched.some((ab) => bboxOverlapArea(uc, ab) / ucArea >= 0.40);
  });
  return { barcodeBoxes: merged, unexplainedClusters: filteredClusters, addedCount };
}

function isUntrustedToken(t: PageToken): boolean {
  return t.untrusted === true || hasUntrustedChars(t.str);
}

function isNonVisibleTextToken(t: PageToken): boolean {
  return t.invisibleText === true || t.occludedByLaterPaint === true;
}

function pageHasUntrustedTokens(page: PageData): boolean {
  return page.tokens.some(isUntrustedToken);
}

/**
 * Positive-only pre-signal check: never the sole reason OCR is skipped.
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

function clusterHasOcrWord(cluster: BBox, ocrTokens: readonly PageToken[]): boolean {
  return ocrTokens.some((t) => bboxIntersects(bboxFromToken(t), cluster, 4) && /[A-Za-z0-9]/.test(t.str));
}

function mergeVisibleAndOcrTokens(
  existingTokens: readonly PageToken[],
  ocrTokens: readonly PageToken[],
  textWidgetRects: readonly BBox[],
  ocrRegions?: readonly BBox[],
): { readonly tokens: PageToken[]; readonly charCount: number } {
  const keptText: { readonly tok: PageToken; readonly box: BBox; readonly norm: string }[] = [];
  const keptAnnot: { readonly tok: PageToken; readonly box: BBox; readonly norm: string }[] = [];
  for (const t of existingTokens) {
    if (isUntrustedToken(t) || isNonVisibleTextToken(t)) continue;
    const entry = { tok: t, box: bboxFromToken(t), norm: normAlphaNum(t.str) };
    if (t.provenance === 'annot') keptAnnot.push(entry);
    else keptText.push(entry);
  }
  const replacedAnnot = new Set<number>();
  const admittedOcr: PageToken[] = [];
  for (const ot of ocrTokens) {
    const oBox = bboxFromToken(ot);
    if (ocrRegions !== undefined && !boxInsideAnyRegion(oBox, ocrRegions, 6)) continue;
    const oNorm = normAlphaNum(ot.str);
    const dupText = keptText.some((e) => {
      if (ocrRegions === undefined) {
        if (!(oBox.y < e.box.y + e.box.h + 3 && oBox.y + oBox.h + 3 > e.box.y)) return false;
      }
      if (bboxIntersects(oBox, e.box, 3)) {
        if (oNorm.length === 0 || e.norm === oNorm) return true;
        return oNorm.length >= 3 && e.norm.length >= 3 && (e.norm.includes(oNorm) || oNorm.includes(e.norm));
      }
      if (ocrRegions === undefined && oNorm.length > 0 && e.norm === oNorm) {
        const xPad = Math.max(18, Math.min(36, oBox.w + 14));
        return oBox.x < e.box.x + e.box.w + xPad && oBox.x + oBox.w + xPad > e.box.x;
      }
      return false;
    });
    if (dupText) continue;
    const annotIdx = keptAnnot.findIndex((a) => bboxIntersects(oBox, a.box, 3) && a.norm === oNorm && oNorm.length > 0);
    const matchedAnnot = annotIdx >= 0 ? keptAnnot[annotIdx]!.tok : undefined;
    if (annotIdx >= 0) replacedAnnot.add(annotIdx);
    const parentWidget =
      matchedAnnot?.widgetRect ??
      textWidgetRects.find((ar) => bboxIntersects(oBox, ar, 2) && ar.h <= Math.max(oBox.h * 2.8, 26));
    admittedOcr.push({
      ...ot,
      ...(parentWidget !== undefined ? { widgetRect: parentWidget } : {}),
      ...(matchedAnnot?.widgetCategory !== undefined ? { widgetCategory: matchedAnnot.widgetCategory } : {}),
    });
  }
  const merged = [
    ...keptText.map((e) => e.tok),
    ...keptAnnot.filter((_, i) => !replacedAnnot.has(i)).map((e) => e.tok),
    ...admittedOcr,
  ];
  let charCount = 0;
  const tokens = merged.map((t, tokenIndex) => {
    charCount += t.str.length;
    return { ...t, tokenIndex };
  });
  return { tokens, charCount };
}

function normAlphaNum(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function ocrWordsToPageTokens(
  words: readonly OcrWordBox[],
  pageIndex: number,
  scaleX: number,
  scaleY: number,
): { readonly tokens: PageToken[]; readonly charCount: number; readonly meanConf: number } {
  const tokens: PageToken[] = [];
  let charCount = 0;
  let confSum = 0;

  for (const w of words) {
    const token = ocrWordToToken(w, pageIndex, tokens.length, scaleX, scaleY);
    if (!token) continue;
    tokens.push(token);
    charCount += token.str.length;
    confSum += token.recognitionConfidence ?? 0;
  }

  const meanConf = tokens.length > 0 ? confSum / tokens.length : 0;
  return { tokens, charCount, meanConf };
}

/**
 * Pixel-first OCR enrichment:
 *  - Renders each page at 144 DPI to locate unexplained glyph clusters, 2D barcodes, and handwriting
 *  - Only trusted `'text'` provenance tokens explain ink (`'annot'` and `untrusted` tokens do not)
 *  - Routes unexplained glyph clusters, untrusted tokens, and appearance-bearing widgets to OCR
 *  - Uses region OCR on mostly-digital pages to preserve native tokens and full-page rotated OCR on full-page scans / outlined forms
 *  - Produces an honest per-page `PageCoverage` record for `computeAssurance`
 */
export async function enrichPagesWithOcr(
  pdfBytes: Uint8Array,
  pages: readonly PageData[],
  ocrMode: OcrMode,
  pdfAdapter: PdfExtractorAdapter,
  canvasAdapter: CanvasAdapter,
  ocrAdapter: OcrAdapter | OcrEngine | undefined,
  ocrUnavailableError?: Error,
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
  const engine = ocrAdapter && asOcrEngine(ocrAdapter);

  for (const inputPage of pages) {
    let page = inputPage;
    if (page.hasImageDecodeError === true) {
      warnings.push(
        `Page ${page.pageIndex + 1} contains an image that pdf.js could not decode (ensure wasmUrl/decoders are configured and image streams are valid).`,
      );
    }
    const untrustedTokens = page.tokens.filter(isUntrustedToken);
    const majorityUntrusted =
      untrustedTokens.length > 0 && untrustedTokens.length / Math.max(1, page.tokens.length) >= 0.25;
    const trustedTextTokens = majorityUntrusted
      ? []
      : page.tokens.filter(
          (t) => (t.provenance ?? 'text') === 'text' && !isUntrustedToken(t) && !isNonVisibleTextToken(t),
        );
    const annotTokens = page.tokens.filter((t) => t.provenance === 'annot');

    // Step 1: Pixel-first unexplained-ink scan at 144 DPI (skip only if pdfBytes is empty stub)
    let inkGlyphClusters = trustedTextTokens.length > 0 ? Math.max(1, Math.ceil(trustedTextTokens.length / 4)) : 0;
    let explainedByText = inkGlyphClusters;
    let unexplainedClusterBoxes: readonly RasterBBox[] = [];
    let inkOcrRegions: readonly RasterBBox[] = [];
    let barcodeBoxes: readonly RasterBBox[] = [];
    let handwritingRegions: readonly RasterBBox[] = [];

    let lumaUnavailable = false;
    let scanSignZoneCtx: SignZoneLumaContext | undefined;
    let explainedWidgetTokens: readonly PageToken[] = [];
    if (pdfBytes.byteLength > 0) {
      const scanRendered = await pdfAdapter.renderPageToSurface(
        pdfBytes,
        page.pageIndex,
        INK_SCAN_DPI,
        INK_SCAN_MAX_DIM_PX,
        canvasAdapter,
        false,
      );
      let luma: LumaImage | undefined;
      try {
        luma = scanRendered.surface.readLuma?.();
      } finally {
        scanRendered.surface.dispose?.();
      }
      if (luma !== undefined) {
        const sX = scanRendered.scaleX ?? scanRendered.scale;
        const sY = scanRendered.scaleY ?? scanRendered.scale;
        scanSignZoneCtx = buildSignZoneLumaContext(luma, sX, sY, page.width, page.height, 0);
        // Establish true zero-contrast invisibility (e.g. white-on-white text) BEFORE preservation
        // obligations are frozen. Faint visible gray text (e.g. gray 0.94/0.97) has non-zero contrast.
        let changedZeroContrast = false;
        const checkedTokens = page.tokens.map((t) => {
          if (
            (t.provenance ?? 'text') !== 'text' ||
            t.invisibleText === true ||
            t.occludedByLaterPaint === true ||
            t.str.trim().length === 0 ||
            t.x + t.w <= 0 ||
            t.y + t.h <= 0 ||
            t.x >= page.width ||
            t.y >= page.height
          ) {
            return t;
          }
          if (hasZeroLumaContrast(luma, bboxFromToken(t), sX, sY)) {
            changedZeroContrast = true;
            return { ...t, invisibleText: true };
          }
          return t;
        });
        if (changedZeroContrast) {
          page = { ...page, tokens: checkedTokens };
        }
        // Explaining ink from filled AcroForm widget tokens under --ocr never returns mandatory
        // widget obligations in the SAME call so filled financial fields never silently report 0/0!
        const trustedBoxes = trustedTextTokens.map(bboxFromToken);
        const textOnlyInk = findUnexplainedGlyphClusters(luma, page.width, page.height, trustedBoxes, sX, sY);
        let ink = textOnlyInk;
        if (ocrMode === 'never' && annotTokens.length > 0) {
          const activeWidgets = annotTokens.filter((at) => {
            const ab = bboxFromToken(at);
            const area = Math.max(1, ab.w * ab.h);
            const coveredByNative = trustedBoxes.some((tb) => bboxOverlapArea(ab, tb) / area >= 0.5);
            if (coveredByNative) return false;
            const overlapsUnexplained = textOnlyInk.unexplainedClusters.some((uc) => bboxIntersects(ab, uc, 4));
            if (overlapsUnexplained) return true;
            return sampleInkRatioFromLuma(luma, ab.x * sX, ab.y * sY, Math.max(2, ab.w * sX), Math.max(2, ab.h * sY)) >= 0.002;
          });
          if (activeWidgets.length > 0) {
            explainedWidgetTokens = activeWidgets;
            ink = findUnexplainedGlyphClusters(
              luma,
              page.width,
              page.height,
              [...trustedBoxes, ...activeWidgets.map(bboxFromToken)],
              sX,
              sY,
            );
          }
        }
        inkGlyphClusters = ink.glyphClusters;
        explainedByText = ink.explainedByText;
        unexplainedClusterBoxes = ink.unexplainedClusters;
        inkOcrRegions = ink.ocrRegions;
        barcodeBoxes = ink.barcodeBoxes;
        handwritingRegions = ink.handwritingRegions;
      } else {
        // Never silently skip pixel-first ink inspection when a CanvasSurface omits readLuma().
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
    const ocrRegions = mergeOcrRegions(rawRegionBoxes, page.width, page.height, 4, 10).map(asRasterBBox);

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

    if (needsOcr && !engine && ocrUnavailableError) throw ocrUnavailableError;

    // On pages that will not take the 300 DPI OCR render path below, run complementary 288 DPI
    // and 300 DPI structural PDF417 passes whenever raster images, unexplained ink, or barcodes
    // are present so compact PDF417 symbols lost at 144 DPI or aliased at a single DPI are caught
    // with zero cost on plain text-only digital pages.
    if (
      (!needsOcr || engine === undefined) &&
      pdfBytes.byteLength > 0 &&
      (page.hasRasterImages === true || unexplainedClusterBoxes.length > 0 || barcodeBoxes.length > 0)
    ) {
      for (const hiResDpi of [HIGH_RES_PDF417_DPI, OCR_RENDER_DPI]) {
        const hiResRendered = await pdfAdapter.renderPageToSurface(
          pdfBytes,
          page.pageIndex,
          hiResDpi,
          OCR_MAX_DIM_PX,
          canvasAdapter,
          false,
        );
        try {
          const hiResMerged = mergeHighResPdf417(
            hiResRendered.surface,
            hiResRendered.scaleX ?? hiResRendered.scale,
            hiResRendered.scaleY ?? hiResRendered.scale,
            barcodeBoxes,
            unexplainedClusterBoxes,
          );
          barcodeBoxes = hiResMerged.barcodeBoxes;
          unexplainedClusterBoxes = hiResMerged.unexplainedClusters;
        } finally {
          hiResRendered.surface.dispose?.();
        }
      }
    }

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
      const uprightBarcodes0 = barcodeBoxes.map((bb) => rotateBBoxToUpright(bb, page.width, page.height, 0));
      const nextPage0: PageData = {
        ...page,
        ...(uprightBarcodes0.length > 0 ? { barcodeBoxes: uprightBarcodes0 } : {}),
        ...(explainedWidgetTokens.length > 0 ? { explainedWidgetTokens } : {}),
        coverage,
      };
      const amountReads0 = scanSignZoneCtx !== undefined ? extractPageAmountReads(nextPage0, scanSignZoneCtx) : undefined;
      enriched.push({ ...nextPage0, ...(amountReads0 !== undefined ? { amountReads: amountReads0 } : {}) });
      continue;
    }

    if (engine === undefined) {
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
      const uprightBarcodes0 = barcodeBoxes.map((bb) => rotateBBoxToUpright(bb, page.width, page.height, 0));
      const nextPageNoEng: PageData = {
        ...page,
        isImageOnly: trustedTextTokens.length < 2,
        ocrUsed: false,
        ...(uprightBarcodes0.length > 0 ? { barcodeBoxes: uprightBarcodes0 } : {}),
        ...(explainedWidgetTokens.length > 0 ? { explainedWidgetTokens } : {}),
        coverage,
      };
      const amountReadsNoEng = scanSignZoneCtx !== undefined ? extractPageAmountReads(nextPageNoEng, scanSignZoneCtx) : undefined;
      enriched.push({ ...nextPageNoEng, ...(amountReadsNoEng !== undefined ? { amountReads: amountReadsNoEng } : {}) });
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

    const { width, height } = rendered.surface;
    const ocrRenderScaleX = rendered.scaleX ?? rendered.scale;
    const ocrRenderScaleY = rendered.scaleY ?? rendered.scale;
    let ocrRenderLuma: LumaImage | undefined;
    let recognizePage: () => Promise<OcrResult>;
    try {
      ocrRenderLuma = rendered.surface.readLuma?.();
      // Reuse the 300 DPI OCR render surface AND run a complementary 288 DPI pass on raster/scanned
      // pages so compact PDF417 symbols (0.40-0.55 pt modules or lightly skewed scans) are caught
      // without 288<->300 DPI resampling phase aliasing.
      const hiResOcrMerged = mergeHighResPdf417(
        rendered.surface,
        rendered.scaleX ?? rendered.scale,
        rendered.scaleY ?? rendered.scale,
        barcodeBoxes,
        unexplainedClusterBoxes,
      );
      barcodeBoxes = hiResOcrMerged.barcodeBoxes;
      unexplainedClusterBoxes = hiResOcrMerged.unexplainedClusters;

      if (
        pdfBytes.byteLength > 0 &&
        (page.hasRasterImages === true ||
          page.isImageOnly ||
          unexplainedClusterBoxes.length > 0 ||
          barcodeBoxes.length > 0)
      ) {
        const hiRes288Rendered = await pdfAdapter.renderPageToSurface(
          pdfBytes,
          page.pageIndex,
          HIGH_RES_PDF417_DPI,
          OCR_MAX_DIM_PX,
          canvasAdapter,
          false,
        );
        try {
          const hiRes288Merged = mergeHighResPdf417(
            hiRes288Rendered.surface,
            hiRes288Rendered.scaleX ?? hiRes288Rendered.scale,
            hiRes288Rendered.scaleY ?? hiRes288Rendered.scale,
            barcodeBoxes,
            unexplainedClusterBoxes,
          );
          barcodeBoxes = hiRes288Merged.barcodeBoxes;
          unexplainedClusterBoxes = hiRes288Merged.unexplainedClusters;
        } finally {
          hiRes288Rendered.surface.dispose?.();
        }
      }

      // Path A: Targeted Region OCR on mixed pages
      if (!isFullPageOcr && rendered.surface.cropRegion !== undefined) {
        const sX = rendered.scaleX ?? rendered.scale;
        const sY = rendered.scaleY ?? rendered.scale;
        const activeOcrRegions = ocrRegions.filter((r) => {
          const area = Math.max(1, r.w * r.h);
          return !barcodeBoxes.some((bb) => bboxOverlapArea(r, bb) / area >= 0.80);
        });
        const regionResults =
          activeOcrRegions.length > 0
            ? await orchestrateRegionOcr(
                engine,
                rendered.surface,
                sX,
                sY,
                activeOcrRegions,
                undefined,
                OCR_RENDER_DPI,
              )
            : [];

        const ptScaleX = rendered.pageWidth / Math.max(1, rendered.surface.width);
        const ptScaleY = rendered.pageHeight / Math.max(1, rendered.surface.height);
        const allRegionWords: OcrWordBox[] = [];
        for (const rr of regionResults) {
          for (const w of rr.words) {
            if (barcodeBoxes.length > 0) {
              const cx = ((w.x0 + w.x1) * 0.5) * ptScaleX;
              const cy = ((w.y0 + w.y1) * 0.5) * ptScaleY;
              if (barcodeBoxes.some((bb) => cx >= bb.x && cx <= bb.x + bb.w && cy >= bb.y && cy <= bb.y + bb.h)) {
                continue;
              }
            }
            allRegionWords.push(w);
          }
        }

        const converted = ocrWordsToPageTokens(allRegionWords, page.pageIndex, ptScaleX, ptScaleY);
        const unreadClusters = unexplainedClusterBoxes.filter((uc) => !clusterHasOcrWord(uc, converted.tokens));
        const explainedByOcr = Math.max(0, unexplainedClusterBoxes.length - unreadClusters.length);
        const unreadRegionCount = unreadClusters.length + handwritingRegions.length;

        const { tokens, charCount } = mergeVisibleAndOcrTokens(
          page.tokens,
          converted.tokens,
          page.textWidgetRects ?? [],
          activeOcrRegions,
        );

        const ocrMeanConf = converted.tokens.length > 0 ? converted.meanConf : null;
        const coverage: PageCoverage = {
          pageIndex: page.pageIndex,
          basis: 'text+ocr',
          ...(regionResults.some(r => r.ambiguousFields) && { ambiguousFields: true }),
          glyphClusters: inkGlyphClusters,
          explainedByText,
          explainedByOcr,
          unexplained: unreadRegionCount,
          ocrMeanConf,
          ...(handwritingRegions.length > 0 ? { unreadHandwritingRegions: handwritingRegions.length } : {}),
        };

        ocrPages.push(page.pageIndex);
        const toUpright0 = (b: RasterBBox) => rotateBBoxToUpright(b, rendered.pageWidth, rendered.pageHeight, 0);
        const nextPageA: PageData = {
          ...page,
          width: rendered.pageWidth,
          height: rendered.pageHeight,
          tokens,
          rawCharCount: charCount,
          isImageOnly: false,
          ocrUsed: true,
          ocrRotationDeg: 0,
          ocrRegions: ocrRegions.map(toUpright0),
          ...(barcodeBoxes.length > 0 ? { barcodeBoxes: barcodeBoxes.map(toUpright0) } : {}),
          ...(ocrMeanConf !== null ? { ocrMeanConfidence: ocrMeanConf } : {}),
          coverage,
        };
        const regionSignCtx = ocrRenderLuma !== undefined
          ? buildSignZoneLumaContext(ocrRenderLuma, ocrRenderScaleX, ocrRenderScaleY, rendered.pageWidth, rendered.pageHeight, 0)
          : scanSignZoneCtx;
        const amountReadsA = regionSignCtx !== undefined ? extractPageAmountReads(nextPageA, regionSignCtx) : undefined;
        enriched.push({ ...nextPageA, ...(amountReadsA !== undefined ? { amountReads: amountReadsA } : {}) });
        continue;
      }

      // Path B: Full-Page OCR (pure scans, rotated scans, full-page vector-outlined PDFs, ocrMode='always')
      // Detach only the representation needed by this engine. Neither path
      // retains the 300 DPI backing store while recognition is in flight.
      if (engine.recognizePagePng) {
        const png = await rendered.surface.toPngBytes();
        recognizePage = engine.recognizePagePng.bind(engine, png, width, height, OCR_RENDER_DPI);
      } else {
        if (!rendered.surface.readRgba) throw new Error('Canvas does not support RGBA readback.');
        const image = { width, height, stride: width * 4, data: rendered.surface.readRgba() };
        recognizePage = () => engine.recognize(image, OCR_RENDER_DPI, 'fullPage');
      }
    } finally {
      rendered.surface.dispose?.();
    }
    const result = await recognizePage();
    const rotDeg = validOrientation(result.orientation);
    const swapped = rotDeg === 90 || rotDeg === 270;
    const uprightPageW = swapped ? rendered.pageHeight : rendered.pageWidth;
    const uprightPageH = swapped ? rendered.pageWidth : rendered.pageHeight;
    const scaleX = uprightPageW / (swapped ? height : width);
    const scaleY = uprightPageH / (swapped ? width : height);
    const words = result.runs.map(w => {
      const b = rotateBBoxToUpright(asRasterBBox({
        x: w.x0, y: w.y0, w: w.x1 - w.x0, h: w.y1 - w.y0,
      }), width, height, rotDeg);
      return { ...w, x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h,
        ...(w.characters && { characters: w.characters.map(g => ({
          ...g, bbox: rotateBBoxToUpright(asRasterBBox(g.bbox), width, height, rotDeg),
        })) }),
        angleDeg: ((w.angleDeg ?? -rotDeg) + rotDeg + 540) % 360 - 180 };
    });

    const convertedRaw = ocrWordsToPageTokens(words, page.pageIndex, scaleX, scaleY);

    // Map all raster-space ink regions once into upright coordinates before comparing against OCR tokens or storing on PageData.
    const toUpright = (b: RasterBBox) => rotateBBoxToUpright(b, rendered.pageWidth, rendered.pageHeight, rotDeg);
    const uprightBarcodes = barcodeBoxes.map(toUpright);
    const uprightHandwriting = handwritingRegions.map(toUpright);
    const uprightClusters = unexplainedClusterBoxes.map(toUpright);
    const uprightOcrRegions = ocrRegions.map(toUpright);

    // Only suppress a detected barcode box when full-page OCR overwhelmingly proves it is high-confidence
    // prose text (>= 4 high-confidence >= 82% words with >= 20 alnum chars), NEVER on 2-word Tesseract
    // barcode hallucinations (e.g. ["Pata", "tah"]). Any suppressed barcode forces manual review!
    const filteredBarcodes: typeof uprightBarcodes = [];
    let suppressedBarcodeCount = 0;
    for (const bb of uprightBarcodes) {
      const highConfProseWords = words.filter((w) => {
        const trimmed = w.text.trim();
        if (trimmed.length < 3 || w.confidence < 82) return false;
        const alnum = trimmed.replace(/[^A-Za-z0-9]/g, '');
        if (alnum.length < 3) return false;
        const cx = ((w.x0 + w.x1) * 0.5) * scaleX;
        const cy = ((w.y0 + w.y1) * 0.5) * scaleY;
        return cx >= bb.x && cx <= bb.x + bb.w && cy >= bb.y && cy <= bb.y + bb.h;
      });
      const proseAlnumChars = highConfProseWords.reduce(
        (acc, w) => acc + w.text.replace(/[^A-Za-z0-9]/g, '').length,
        0,
      );
      if (highConfProseWords.length >= 4 && proseAlnumChars >= 20) {
        suppressedBarcodeCount += 1;
      } else {
        filteredBarcodes.push(bb);
      }
    }
    if (suppressedBarcodeCount > 0) {
      warnings.push(
        `Page ${page.pageIndex + 1} suppressed ${suppressedBarcodeCount} barcode candidate(s) due to overlapping high-confidence OCR text; manual review required.`,
      );
    }

    // Strip hallucinated OCR tokens whose centers lie inside a kept barcode box so garbage OCR reads
    // from barcode pixels (e.g. "Pata", "tah", "VT") neither leak into text-out nor drag OCR confidence.
    const isInsideKeptBarcode = (x: number, y: number, w: number, h: number): boolean => {
      if (filteredBarcodes.length === 0) return false;
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      return filteredBarcodes.some((bb) => cx >= bb.x && cx <= bb.x + bb.w && cy >= bb.y && cy <= bb.y + bb.h);
    };
    const cleanedWords =
      filteredBarcodes.length > 0
        ? words.filter(
            (w) =>
              !isInsideKeptBarcode(
                w.x0 * scaleX,
                w.y0 * scaleY,
                Math.max(1, (w.x1 - w.x0) * scaleX),
                Math.max(1, (w.y1 - w.y0) * scaleY),
              ),
          )
        : words;
    const converted =
      cleanedWords.length === words.length
        ? convertedRaw
        : ocrWordsToPageTokens(cleanedWords, page.pageIndex, scaleX, scaleY);

    const ocrFailedOrBlank =
      converted.tokens.length === 0 ||
      (converted.charCount < 10 && converted.meanConf < OCR_MIN_CONFIDENCE_LOW_WORDS);

    const { tokens, charCount } =
      rotDeg === 0 && page.tokens.length > 0 && !majorityUntrusted
        ? mergeVisibleAndOcrTokens(page.tokens, converted.tokens, page.textWidgetRects ?? [])
        : {
            tokens: converted.tokens.map((ot, tokenIndex) => ({ ...ot, tokenIndex })),
            charCount: converted.charCount,
          };

    if (ocrFailedOrBlank) {
      imageOnlyUnscannedPages.push(page.pageIndex);
      if (page.hasImageDecodeError === true) {
        warnings.push(
          `Page ${page.pageIndex + 1} failed image decoding in pdf.js, so OCR could not read the page image.`,
        );
      } else {
        warnings.push(
          `Page ${page.pageIndex + 1} OCR produced ${words.length} word(s) (mean confidence ${converted.meanConf.toFixed(0)}%); manual review required.`,
        );
      }
    }

    const unreadHandwriting = uprightHandwriting.filter((hr) => {
      const wordsInside = converted.tokens.filter((t) => {
        const cx = t.x + t.w * 0.5;
        const cy = t.y + t.h * 0.5;
        return cx >= hr.x && cx <= hr.x + hr.w && cy >= hr.y && cy <= hr.y + hr.h && /[A-Za-z0-9]{2,}/.test(t.str);
      });
      return wordsInside.length === 0;
    });

    // When rotation discards native `trustedTextTokens`, audit EVERY discarded text line
    // individually with strict 1-to-1 vertical OCR-word assignment and per-token digit coverage
    // so rotated text lines missed by OCR are always flagged as unexplained.
    const discardedByRotation = rotDeg !== 0 && !majorityUntrusted && trustedTextTokens.length > 0;
    const discardedLineEntries = discardedByRotation
      ? groupTokensIntoLines(trustedTextTokens).map((line) => {
          const tokenBoxes: { readonly box: BBox; readonly minCov: number; readonly minDigits: number; readonly isEmbedded: boolean }[] = [];
          for (const tk of line.tokens) {
            if (!/[A-Za-z0-9]{2,}|\d/.test(tk.str)) continue;
            const fullBox = rotateBBoxToUpright(
              asRasterBBox(bboxFromToken(tk)),
              rendered.pageWidth,
              rendered.pageHeight,
              rotDeg,
            );
            const tokDigits = (tk.str.match(/\d/g) ?? []).length;
            tokenBoxes.push({ box: fullBox, minCov: tokDigits > 0 ? 0.8 : 0.6, minDigits: tokDigits, isEmbedded: false });
            for (const dm of tk.str.matchAll(/\d{2,}/g)) {
              const dStart = dm.index ?? 0;
              const dEnd = dStart + dm[0].length;
              if (dStart === 0 && dEnd === tk.str.length) continue;
              let rawDigitBox: BBox | undefined;
              if (tk.characters !== undefined && tk.characters.length > 0) {
                const charBoxes = tk.characters.filter((ch) => ch.end > dStart && ch.start < dEnd).map((ch) => ch.bbox);
                if (charBoxes.length > 0) rawDigitBox = bboxUnion(charBoxes);
              }
              if (rawDigitBox === undefined && tk.str.length > 0) {
                rawDigitBox = {
                  x: tk.x + tk.w * (dStart / tk.str.length),
                  y: tk.y,
                  w: Math.max(1, tk.w * ((dEnd - dStart) / tk.str.length)),
                  h: tk.h,
                };
              }
              if (rawDigitBox !== undefined) {
                tokenBoxes.push({
                  box: rotateBBoxToUpright(asRasterBBox(rawDigitBox), rendered.pageWidth, rendered.pageHeight, rotDeg),
                  minCov: 0.8,
                  minDigits: dm[0].length,
                  isEmbedded: true,
                });
              }
            }
          }
          return {
            lineBox: rotateBBoxToUpright(asRasterBBox(bboxUnion(line.tokens.map(bboxFromToken))), rendered.pageWidth, rendered.pageHeight, rotDeg),
            tokenBoxes,
          };
        })
      : [];

    const unreadUprightClusters = ocrFailedOrBlank
      ? uprightClusters
      : uprightClusters.filter((uc) => !clusterHasOcrWord(uc, converted.tokens));
    let unreadDiscardedLines: readonly BBox[] = [];
    if (discardedLineEntries.length > 0) {
      if (ocrFailedOrBlank) {
        unreadDiscardedLines = discardedLineEntries.map((e) => e.lineBox);
      } else {
        const assignedByLine = discardedLineEntries.map(() => [] as { readonly box: BBox; readonly digitCenters: readonly number[] }[]);
        for (const ot of converted.tokens) {
          if (!/[A-Za-z0-9]/.test(ot.str)) continue;
          const ob = bboxFromToken(ot);
          const obMidY = ob.y + ob.h * 0.5;
          let bestIdx = -1;
          let bestScore = 0;
          for (let li = 0; li < discardedLineEntries.length; li += 1) {
            const lb = discardedLineEntries[li]!.lineBox;
            if (Math.min(ob.x + ob.w, lb.x + lb.w) - Math.max(ob.x, lb.x) <= 0) continue;
            const vertOv = Math.min(ob.y + ob.h, lb.y + lb.h) - Math.max(ob.y, lb.y);
            if (vertOv <= 0) continue;
            const minH = Math.max(1, Math.min(ob.h, lb.h));
            const midInside = obMidY >= lb.y && obMidY <= lb.y + lb.h;
            if (!midInside && vertOv / minH < 0.4) continue;
            const score = vertOv / minH;
            if (score > bestScore) { bestScore = score; bestIdx = li; }
          }
          if (bestIdx >= 0) {
            const digitCenters: number[] = [];
            if (ot.characters !== undefined && ot.characters.length > 0) {
              for (const ch of ot.characters) {
                if (/\d/.test(ot.str.slice(ch.start, ch.end))) digitCenters.push(ch.bbox.x + ch.bbox.w * 0.5);
              }
            } else if (ot.str.length > 0) {
              const charW = ob.w / ot.str.length;
              for (let ci = 0; ci < ot.str.length; ci += 1) {
                if (/\d/.test(ot.str[ci]!)) digitCenters.push(ob.x + (ci + 0.5) * charW);
              }
            }
            assignedByLine[bestIdx]!.push({ box: ob, digitCenters });
          }
        }
        const missed: BBox[] = [];
        for (let li = 0; li < discardedLineEntries.length; li += 1) {
          const entry = discardedLineEntries[li]!;
          const ocrItems = assignedByLine[li]!;
          const reqTokens = entry.tokenBoxes.length > 0
            ? entry.tokenBoxes
            : [{ box: entry.lineBox, minCov: 0.6, minDigits: 0, isEmbedded: false }];
          const digitPool = ocrItems.flatMap((oi) => oi.digitCenters.map((cx) => ({ cx, used: false }))).sort((a, b) => a.cx - b.cx);
          const checkCov = (tb: BBox, minCov: number, requireDigits: boolean): boolean => {
            if (tb.w <= 0) return true;
            const spans = ocrItems
              .filter((oi) => (!requireDigits || oi.digitCenters.length > 0) && Math.min(tb.x + tb.w, oi.box.x + oi.box.w) - Math.max(tb.x, oi.box.x) > 0)
              .map((oi) => ({ x0: Math.max(tb.x, oi.box.x), x1: Math.min(tb.x + tb.w, oi.box.x + oi.box.w) }))
              .sort((a, b) => a.x0 - b.x0);
            let cov = 0;
            let curEnd = -Infinity;
            for (const s of spans) {
              const start = Math.max(s.x0, curEnd);
              if (s.x1 > start) { cov += s.x1 - start; curEnd = s.x1; }
            }
            return cov / tb.w >= minCov;
          };
          let lineOk = true;
          for (const { box: tb, minCov, minDigits } of reqTokens.filter((r) => !r.isEmbedded).sort((a, b) => a.box.x - b.box.x)) {
            if (!checkCov(tb, minCov, minDigits > 0)) { lineOk = false; break; }
            if (minDigits > 0) {
              let consumed = 0;
              for (const slot of digitPool) {
                if (!slot.used && slot.cx >= tb.x - 0.5 && slot.cx <= tb.x + tb.w + 0.5) {
                  slot.used = true;
                  consumed += 1;
                  if (consumed >= minDigits) break;
                }
              }
              if (consumed < minDigits) { lineOk = false; break; }
            }
          }
          if (lineOk) {
            for (const { box: tb, minCov, minDigits } of reqTokens.filter((r) => r.isEmbedded)) {
              if (!checkCov(tb, minCov, minDigits > 0)) { lineOk = false; break; }
              if (minDigits > 0 && digitPool.filter((s) => s.cx >= tb.x - 1 && s.cx <= tb.x + tb.w + 1).length < minDigits) {
                lineOk = false;
                break;
              }
            }
          }
          if (!lineOk) missed.push(entry.lineBox);
        }
        unreadDiscardedLines = missed;
      }
    }

    const ocrAuditClusters =
      discardedLineEntries.length > 0
        ? [...uprightClusters, ...discardedLineEntries.map((e) => e.lineBox)]
        : uprightClusters;
    const unreadClusters = [...unreadUprightClusters, ...unreadDiscardedLines];
    const effectiveExplainedByText = rotDeg === 0 && !majorityUntrusted ? explainedByText : 0;
    const explainedByOcr = ocrFailedOrBlank
      ? 0
      : ocrAuditClusters.length > 0
        ? ocrAuditClusters.length - unreadClusters.length
        : converted.tokens.length > 0
          ? 1
          : 0;
    const coverage: PageCoverage = {
      pageIndex: page.pageIndex,
      basis: trustedTextTokens.length > 0 && !majorityUntrusted && rotDeg === 0 ? 'text+ocr' : 'ocr',
      glyphClusters: discardedByRotation
        ? Math.max(ocrAuditClusters.length, explainedByOcr)
        : Math.max(inkGlyphClusters, effectiveExplainedByText + explainedByOcr),
      explainedByText: effectiveExplainedByText,
      explainedByOcr,
      unexplained:
        (ocrFailedOrBlank ? Math.max(1, ocrAuditClusters.length) : unreadClusters.length) +
        unreadHandwriting.length +
        suppressedBarcodeCount,
      ...(result.ambiguousFields && { ambiguousFields: true }),
      ocrMeanConf: converted.tokens.length > 0 ? Math.round(converted.meanConf * 10) / 10 : 0,
      ...(unreadHandwriting.length > 0 ? { unreadHandwritingRegions: unreadHandwriting.length } : {}),
    };

    ocrPages.push(page.pageIndex);
    const nextPageB: PageData = {
      ...page,
      width: uprightPageW,
      height: uprightPageH,
      tokens,
      rawCharCount: charCount,
      isImageOnly: isPureRasterScan,
      ocrUsed: true,
      ocrRotationDeg: rotDeg,
      ...(uprightOcrRegions.length > 0 ? { ocrRegions: uprightOcrRegions } : {}),
      ...(filteredBarcodes.length > 0 ? { barcodeBoxes: filteredBarcodes } : {}),
      ocrMeanConfidence: converted.meanConf,
      coverage,
    };
    const fullSignCtx = ocrRenderLuma !== undefined
      ? buildSignZoneLumaContext(ocrRenderLuma, ocrRenderScaleX, ocrRenderScaleY, rendered.pageWidth, rendered.pageHeight, rotDeg)
      : scanSignZoneCtx;
    const amountReadsB = fullSignCtx !== undefined ? extractPageAmountReads(nextPageB, fullSignCtx) : undefined;
    enriched.push({ ...nextPageB, ...(amountReadsB !== undefined ? { amountReads: amountReadsB } : {}) });
  }

  return { pages: enriched, ocrPages, imageOnlyUnscannedPages, warnings };
}
