import type {
  CanvasAdapter,
  OcrAdapter,
  OcrMode,
  OcrRecognitionResult,
  OcrWordBox,
  PageData,
  PageToken,
  PdfExtractorAdapter,
  RotationDegrees,
} from './types.ts';
import { bboxFromToken, bboxIntersects } from './geometry.ts';

const OCR_AUTO_MIN_CHARS = 10;
const OCR_MIXED_IMAGE_MAX_CHARS = 120;
const OCR_IMAGE_COVERAGE_THRESHOLD = 0.5;
const OCR_MIN_CONFIDENCE_LOW_WORDS = 35;
const OCR_RENDER_DPI = 300;
const OCR_MAX_DIM_PX = 4096;

function hasGarbledText(page: PageData): boolean {
  if (page.tokens.length === 0) return false;
  let totalChars = 0;
  let garbledChars = 0;
  for (const t of page.tokens) {
    for (let i = 0; i < t.str.length; i += 1) {
      const code = t.str.charCodeAt(i);
      totalChars += 1;
      if (code === 0xfffd || (code >= 0xe000 && code <= 0xf8ff) || (code < 0x20 && code !== 0x09 && code !== 0x0a)) {
        garbledChars += 1;
      }
    }
  }
  return totalChars > 0 && garbledChars / totalChars >= 0.25;
}

function pageRequiresAutoOcr(page: PageData): boolean {
  return (
    page.rawCharCount < OCR_AUTO_MIN_CHARS ||
    page.isImageOnly ||
    (page.rasterImageCoverage ?? 0) >= OCR_IMAGE_COVERAGE_THRESHOLD ||
    (page.hasRasterImages === true && page.rawCharCount < OCR_MIXED_IMAGE_MAX_CHARS) ||
    page.hasOpaqueAnnotations === true ||
    page.hasVectorOutlinedText === true ||
    hasGarbledText(page)
  );
}

export function shouldRunOcrOnPage(page: PageData, mode: OcrMode): boolean {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  return pageRequiresAutoOcr(page);
}

function normalizeOcrOutput(
  raw: readonly OcrWordBox[] | OcrRecognitionResult,
  fallbackW: number,
  fallbackH: number,
): OcrRecognitionResult {
  if (Array.isArray(raw)) {
    return {
      words: raw,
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
    return raw;
  }
  throw new Error('OCR adapter returned an invalid recognition payload.');
}

/**
 * Runs pluggable OCR on pages that lack selectable text (or all pages when ocrMode === 'always').
 * Supports auto-rotated OCR (0/90/180/270 deg): tokens are returned in upright PDF point coordinates
 * while `ocrRotationDeg` preserves the exact transform back to original page geometry during burn.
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

  for (const page of pages) {
    const appearsVisualOnly = pageRequiresAutoOcr(page);
    const needsOcr = shouldRunOcrOnPage(page, ocrMode);
    if (!needsOcr) {
      if (ocrMode === 'never' && appearsVisualOnly) {
        imageOnlyUnscannedPages.push(page.pageIndex);
        const reason =
          page.hasVectorOutlinedText === true
            ? 'contains vector-outlined text'
            : `appears image-only (${page.rawCharCount} selectable characters)`;
        warnings.push(
          `Page ${page.pageIndex + 1} ${reason} and OCR is disabled (--ocr never); manual review required.`,
        );
      }
      enriched.push(page);
      continue;
    }

    if (ocrAdapter === undefined) {
      imageOnlyUnscannedPages.push(page.pageIndex);
      warnings.push(
        `Page ${page.pageIndex + 1} requires OCR (${page.rawCharCount} selectable characters) and no OCR adapter is enabled; manual review required.`,
      );
      enriched.push({ ...page, isImageOnly: true, ocrUsed: false });
      continue;
    }

    const isPureRasterScan =
      page.tokens.length === 0 && page.hasOpaqueAnnotations !== true && page.hasVectorOutlinedText !== true;
    const useNativeRaster = page.useNativeRaster === true && isPureRasterScan;
    const rendered = await pdfAdapter.renderPageToSurface(
      pdfBytes,
      page.pageIndex,
      OCR_RENDER_DPI,
      OCR_MAX_DIM_PX,
      canvasAdapter,
      useNativeRaster,
    );
    const pngBytes = await rendered.surface.toPngBytes();
    const rawOcr = await ocrAdapter.recognizePage(pngBytes, rendered.surface.width, rendered.surface.height);
    const recognized = normalizeOcrOutput(rawOcr, rendered.surface.width, rendered.surface.height);
    const rotDeg: RotationDegrees = recognized.rotationDeg;

    const uprightPageW = rotDeg === 90 || rotDeg === 270 ? rendered.pageHeight : rendered.pageWidth;
    const uprightPageH = rotDeg === 90 || rotDeg === 270 ? rendered.pageWidth : rendered.pageHeight;
    const scaleX = recognized.uprightWidth > 0 ? uprightPageW / recognized.uprightWidth : 1 / Math.max(rendered.scale, 1);
    const scaleY = recognized.uprightHeight > 0 ? uprightPageH / recognized.uprightHeight : 1 / Math.max(rendered.scale, 1);

    const ocrTokens: PageToken[] = [];
    let ocrCharCount = 0;

    for (const w of recognized.words) {
      const trimmed = w.text.trim();
      if (trimmed.length === 0) continue;
      const x = Math.max(0, w.x0 * scaleX);
      const y = Math.max(0, w.y0 * scaleY);
      const width = Math.max(2, (w.x1 - w.x0) * scaleX);
      const height = Math.max(6, (w.y1 - w.y0) * scaleY);
      ocrTokens.push({
        str: trimmed,
        x,
        y,
        w: width,
        h: height,
        fontSize: Math.max(6, height * 0.85),
        page: page.pageIndex,
        tokenIndex: ocrTokens.length,
      });
      ocrCharCount += trimmed.length;
    }

    const confSum = recognized.words.reduce((acc, w) => acc + (Number.isFinite(w.confidence) ? w.confidence : 0), 0);
    const meanConf = recognized.words.length > 0 ? confSum / recognized.words.length : 0;
    const ocrFailedOrBlank = ocrTokens.length === 0 || (ocrCharCount < 10 && meanConf < OCR_MIN_CONFIDENCE_LOW_WORDS);

    // V3-01: On searchable scans / mixed pages (upright), keep existing text-layer tokens as primary
    // and ONLY append non-overlapping OCR tokens so words are never doubled or interleaved.
    const tokens: PageToken[] = [];
    let tokenIndex = 0;
    let charCount = 0;
    const pageIsGarbled = hasGarbledText(page);
    if (rotDeg === 0 && page.tokens.length > 0 && !pageIsGarbled) {
      const normText = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");
      const existingEntries = page.tokens.map((t) => ({ box: bboxFromToken(t), norm: normText(t.str) }));
      for (const existing of page.tokens) {
        tokens.push({ ...existing, tokenIndex });
        tokenIndex += 1;
        charCount += existing.str.length;
      }
      for (const ot of ocrTokens) {
        const oBox = bboxFromToken(ot);
        const oNorm = normText(ot.str);
        // Drop an OCR token when an overlapping text-layer token has the same normalized text,
        // allowing moderate horizontal drift on proportional-font sub-span splits on the same visual line.
        const overlapsSameText = existingEntries.some((e) => {
          const sameLineY = oBox.y < e.box.y + e.box.h + 3 && oBox.y + oBox.h + 3 > e.box.y;
          if (!sameLineY) return false;
          if (bboxIntersects(oBox, e.box, 3)) {
            if (oNorm.length === 0) return true;
            if (e.norm === oNorm) return true;
            return oNorm.length >= 3 && e.norm.length >= 3 && (e.norm.includes(oNorm) || oNorm.includes(e.norm));
          }
          if (oNorm.length > 0 && e.norm === oNorm) {
            const xPad = Math.max(18, Math.min(36, oBox.w + 14));
            return oBox.x < e.box.x + e.box.w + xPad && oBox.x + oBox.w + xPad > e.box.x;
          }
          return false;
        });
        if (overlapsSameText) continue;
        tokens.push({ ...ot, tokenIndex });
        tokenIndex += 1;
        charCount += ot.str.length;
      }
    } else {
      for (const ot of ocrTokens) {
        tokens.push({ ...ot, tokenIndex });
        tokenIndex += 1;
        charCount += ot.str.length;
      }
    }

    if (ocrFailedOrBlank) {
      imageOnlyUnscannedPages.push(page.pageIndex);
      warnings.push(
        `Page ${page.pageIndex + 1} OCR produced ${recognized.words.length} word(s) (mean confidence ${meanConf.toFixed(0)}%); manual review required.`,
      );
    }

    ocrPages.push(page.pageIndex);
    enriched.push({
      pageIndex: page.pageIndex,
      width: uprightPageW,
      height: uprightPageH,
      tokens,
      rawCharCount: charCount,
      isImageOnly: isPureRasterScan,
      ocrUsed: true,
      ocrRotationDeg: rotDeg,
      ...(page.hasRasterImages !== undefined ? { hasRasterImages: page.hasRasterImages } : {}),
      ...(page.rasterImageCoverage !== undefined ? { rasterImageCoverage: page.rasterImageCoverage } : {}),
      ...(page.hasOpaqueAnnotations !== undefined ? { hasOpaqueAnnotations: page.hasOpaqueAnnotations } : {}),
      ...(page.hasVectorOutlinedText !== undefined ? { hasVectorOutlinedText: page.hasVectorOutlinedText } : {}),
      ...(page.useNativeRaster !== undefined ? { useNativeRaster: page.useNativeRaster } : {}),
    });
  }

  return { pages: enriched, ocrPages, imageOnlyUnscannedPages, warnings };
}
