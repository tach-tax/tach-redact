import {
  analyzeOperatorListVisibility,
  computeRasterImageCoverage,
  computeVectorOutlinedGlyphStats,
  extractAnnotationItems,
  type PdfOpsLike,
} from './annotations.ts';
import {
  bboxOverlapArea,
  splitRawTextItemsToWordTokens,
  type OrientedRunBasis,
  type RawTextItem,
} from './geometry.ts';
import type { PageData } from './types.ts';

export interface PdfJsObjsLike {
  has(name: string): boolean;
  get(name: string): unknown;
}

export interface PdfJsPageLike {
  readonly rotate?: number;
  readonly objs?: PdfJsObjsLike;
  readonly commonObjs?: PdfJsObjsLike;
  getViewport(params: { readonly scale: number }): {
    readonly width: number;
    readonly height: number;
    readonly transform: readonly number[];
  };
  getTextContent(): Promise<{ readonly items: readonly unknown[] }>;
  getAnnotations(params: { readonly intent: string }): Promise<readonly unknown[]>;
  getOperatorList(): Promise<{ readonly fnArray: readonly number[]; readonly argsArray: readonly unknown[] }>;
}

export interface PdfJsDocumentLike {
  readonly numPages: number;
  readonly isPureXfa?: boolean;
  getPage(pageNum: number): Promise<PdfJsPageLike>;
}

export interface PdfJsLoadingTaskLike {
  readonly promise: Promise<PdfJsDocumentLike>;
  destroy(): Promise<void>;
}

export interface PdfJsModuleLike {
  getDocument(params: Record<string, unknown>): PdfJsLoadingTaskLike;
  readonly Util: {
    transform(m1: readonly number[], m2: readonly number[]): readonly number[];
  };
  readonly OPS: PdfOpsLike;
}

function isTextItem(item: unknown): item is {
  readonly str: string;
  readonly width: number;
  readonly height: number;
  readonly transform: readonly number[];
} {
  if (typeof item !== 'object' || item === null) return false;
  return 'str' in item && typeof item.str === 'string' && 'transform' in item && Array.isArray(item.transform);
}

/**
 * Per-token untrusted-character check: flags U+FFFD replacement chars, Private Use Area
 * code points (0xE000..0xF8FF), or C0 control characters so even partial (<25%) font garbling
 * forces OCR on the affected boxes instead of trusting the text layer.
 */
export function hasUntrustedChars(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (
      code === 0xfffd ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Computes exact 4-corner axis-aligned bounding box + oriented run basis for any text run
 * (0, 90, 180, 270, or arbitrary tilt) from viewport-transformed pdf.js item matrix.
 */
export function computeTextRunGeometry(
  tx: readonly number[],
  itemWidth: number,
  itemHeight: number,
  strLen: number,
): {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fontSize: number;
  readonly angleDeg: number;
  readonly runBasis: OrientedRunBasis;
} {
  const a = tx[0] ?? 1;
  const b = tx[1] ?? 0;
  const c = tx[2] ?? 0;
  const d = tx[3] ?? -1;
  const e = tx[4] ?? 0;
  const f = tx[5] ?? 0;

  const advScale = Math.hypot(a, b);
  const ascScale = Math.hypot(c, d);
  const fontSize = ascScale || advScale || Math.max(itemHeight, 8);
  const h = Math.max(fontSize, itemHeight, 6);
  const advance = Math.max(itemWidth, fontSize * 0.42 * Math.max(strLen, 1), 2);

  const ux = advScale > 1e-6 ? a / advScale : 1;
  const uy = advScale > 1e-6 ? b / advScale : 0;
  // Ascent unit vector points from baseline toward top of glyph in viewport coords (for upright text, (0, -1)).
  const vx = ascScale > 1e-6 ? c / ascScale : -uy;
  const vy = ascScale > 1e-6 ? d / ascScale : ux;

  let angleDeg = Math.round((Math.atan2(uy, ux) * 180) / Math.PI);
  if (angleDeg < 0) angleDeg += 360;
  if (angleDeg === 360) angleDeg = 0;

  const ascent = h * 0.85;
  const descent = h * 0.18;

  const x0 = e - descent * vx;
  const y0 = f - descent * vy;
  const x1 = e + advance * ux - descent * vx;
  const y1 = f + advance * uy - descent * vy;
  const x2 = e + advance * ux + ascent * vx;
  const y2 = f + advance * uy + ascent * vy;
  const x3 = e + ascent * vx;
  const y3 = f + ascent * vy;

  const minX = Math.max(0, Math.min(x0, x1, x2, x3));
  const minY = Math.max(0, Math.min(y0, y1, y2, y3));
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);

  return {
    x: minX,
    y: minY,
    w: Math.max(2, maxX - minX),
    h: Math.max(2, maxY - minY),
    fontSize,
    angleDeg,
    runBasis: { originX: e, originY: f, ux, uy, vx, vy, advance, ascent, descent },
  };
}

/**
 * Single shared pdf.js extraction implementation for BOTH Node CLI and Browser Web Worker.
 * Eliminates browser/CLI extraction drift while attaching provenance, per-token untrusted flags,
 * 4-corner rotated run geometry, hidden-annotation filtering, and appearance rects.
 */
export async function extractPagesWithPdfjs(
  pdfjs: PdfJsModuleLike,
  pdfBytes: Uint8Array,
  docOptions: Record<string, unknown> = {},
): Promise<readonly PageData[]> {
  const dataCopy = new Uint8Array(pdfBytes);
  const loadingTask = pdfjs.getDocument({
    data: dataCopy,
    verbosity: 0,
    ...docOptions,
  });

  try {
    const pdf = await loadingTask.promise;
    const hasXfa = pdf.isPureXfa === true;
    const pages: PageData[] = [];

    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum += 1) {
      const page = await pdf.getPage(pageNum);
      const viewport = page.getViewport({ scale: 1.0 });
      // Linear viewport scale captures /UserUnit (1, 2, 0.5, ...) consistently across 0/90/180/270 rotations.
      const vpScale = Math.hypot(viewport.transform[0] ?? 1, viewport.transform[1] ?? 0) || 1;
      const textContent = await page.getTextContent();
      const opList = await page.getOperatorList();
      const visAnalysis = analyzeOperatorListVisibility(
        opList.fnArray,
        opList.argsArray,
        pdfjs.OPS,
        viewport.transform,
      );

      // Check whether any painted image XObject failed to decode in pdf.js (worker sends null on decode failure).
      let hasImageDecodeError = false;
      for (const objId of visAnalysis.imageObjIds) {
        if (page.objs !== undefined && page.objs.has(objId) && page.objs.get(objId) === null) {
          hasImageDecodeError = true;
          break;
        }
        if (page.commonObjs !== undefined && page.commonObjs.has(objId) && page.commonObjs.get(objId) === null) {
          hasImageDecodeError = true;
          break;
        }
      }

      const rawItems: RawTextItem[] = [];
      let rawCharCount = 0;
      let textOpCursor = 0;

      for (const item of textContent.items) {
        if (!isTextItem(item)) continue;
        const trimmed = item.str.trim();
        if (trimmed.length === 0) continue;
        rawCharCount += trimmed.replace(/\s+/g, '').length;

        const tx = pdfjs.Util.transform(viewport.transform, [...item.transform]);
        const geom = computeTextRunGeometry(tx, item.width * vpScale, item.height * vpScale, item.str.length);
        const untrusted = hasUntrustedChars(item.str);

        // Match this textContent item to its corresponding operator-list paint record (in paint order)
        let invisibleText = false;
        let occludedByLaterPaint = false;
        let matchedOpIndex = -1;
        const normItem = trimmed.replace(/\s+/g, '');
        for (let ci = textOpCursor; ci < Math.min(visAnalysis.textOps.length, textOpCursor + 24); ci += 1) {
          const opRec = visAnalysis.textOps[ci]!;
          const normOp = opRec.text.replace(/\s+/g, '');
          const posClose =
            Math.abs(opRec.originX - geom.runBasis.originX) <= Math.max(24, geom.w + 12) &&
            Math.abs(opRec.originY - geom.runBasis.originY) <= Math.max(18, geom.h + 12);
          const textMatches =
            normOp === normItem ||
            (normOp.length >= 2 && normItem.includes(normOp)) ||
            (normItem.length >= 2 && normOp.includes(normItem));
          if (textMatches && posClose) {
            invisibleText = opRec.invisible;
            matchedOpIndex = opRec.opIndex;
            textOpCursor = ci + 1;
            break;
          }
        }

        // If a later opaque raster image covers >= 40% of this text item's box, it is occluded in pixels.
        if (matchedOpIndex >= 0 && visAnalysis.opaqueImagePaints.length > 0) {
          const itemBox = { x: geom.x, y: geom.y, w: geom.w, h: geom.h };
          const itemArea = Math.max(1, itemBox.w * itemBox.h);
          for (const imgPaint of visAnalysis.opaqueImagePaints) {
            if (imgPaint.opIndex > matchedOpIndex) {
              const cov = bboxOverlapArea(itemBox, imgPaint.bbox) / itemArea;
              if (cov >= 0.4) {
                occludedByLaterPaint = true;
                break;
              }
            }
          }
        }

        rawItems.push({
          str: item.str,
          x: geom.x,
          y: geom.y,
          w: geom.w,
          h: geom.h,
          fontSize: geom.fontSize,
          provenance: 'text',
          ...(untrusted ? { untrusted: true } : {}),
          ...(invisibleText ? { invisibleText: true } : {}),
          ...(occludedByLaterPaint ? { occludedByLaterPaint: true } : {}),
          ...(geom.angleDeg !== 0 ? { angleDeg: geom.angleDeg } : {}),
          runBasis: geom.runBasis,
        });
      }

      const annotations = await page.getAnnotations({ intent: 'display' });
      const annotExtracted = extractAnnotationItems(annotations, viewport);
      for (const ai of annotExtracted.items) {
        rawItems.push(ai);
        rawCharCount += ai.str.replace(/\s+/g, '').length;
      }

      const rasterInfo = computeRasterImageCoverage(
        opList.fnArray,
        opList.argsArray,
        pdfjs.OPS,
        viewport.width,
        viewport.height,
      );

      const tokens = splitRawTextItemsToWordTokens(rawItems, pageNum - 1);
      const trustedTextBoxes = tokens.filter(
        (t) =>
          t.provenance === 'text' &&
          t.untrusted !== true &&
          t.invisibleText !== true &&
          t.occludedByLaterPaint !== true,
      );
      const vectorInfo = computeVectorOutlinedGlyphStats(
        opList.fnArray,
        opList.argsArray,
        pdfjs.OPS,
        viewport.transform,
        trustedTextBoxes,
      );

      pages.push({
        pageIndex: pageNum - 1,
        width: viewport.width,
        height: viewport.height,
        tokens,
        rawCharCount,
        isImageOnly: rawCharCount < 10,
        ocrUsed: false,
        hasRasterImages: rasterInfo.hasRasterImages,
        rasterImageCoverage: rasterInfo.coverage,
        hasOpaqueAnnotations: annotExtracted.hasOpaqueAnnotations,
        hasVectorOutlinedText: vectorInfo.hasVectorOutlinedText,
        hasUnparseableOps: vectorInfo.hasUnparseableOps,
        ...(hasImageDecodeError ? { hasImageDecodeError: true } : {}),
        ...(hasXfa ? { hasXfa: true } : {}),
        ...(annotExtracted.appearanceRects.length > 0 ? { appearanceRects: annotExtracted.appearanceRects } : {}),
        ...(annotExtracted.emptyAppearanceRects.length > 0 ? { emptyAppearanceRects: annotExtracted.emptyAppearanceRects } : {}),
        ...(annotExtracted.textWidgetRects.length > 0 ? { textWidgetRects: annotExtracted.textWidgetRects } : {}),
      });
    }

    return pages;
  } finally {
    await loadingTask.destroy();
  }
}
