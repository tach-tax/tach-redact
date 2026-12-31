import { PDFArray, PDFDict, PDFDocument, PDFName, PDFStream } from 'pdf-lib';
import {
  analyzeOperatorListVisibility,
  computeRasterImageCoverage,
  computeVectorOutlinedGlyphStats,
  extractAnnotationItems,
  type PdfOpsLike,
  type TextOpVisibilityRecord,
} from './annotations.ts';
import {
  bboxOverlapArea,
  splitRawTextItemsToWordTokens,
  type OrientedRunBasis,
  type RawTextItem,
} from './geometry.ts';
import type { PageData, PageToken } from './types.ts';

export interface PdfJsObjsLike {
  has(name: string): boolean;
  get(name: string): unknown;
}

export interface PdfJsPageLike {
  cleanup?(): boolean;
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

/** Only trust advances for an exact, uninterrupted operator-to-item match.
 * A spaced TJ array or a partial match needs the estimated fallback. */
function readGlyphs(
  args: unknown, text: string, scale: number, op: TextOpVisibilityRecord | undefined,
): RawTextItem['glyphs'] {
  if (!op || !Array.isArray(args) || !Array.isArray(args[0])) return undefined;
  const glyphs: { text: string; advance: number }[] = [];
  for (const glyph of args[0] as readonly unknown[]) {
    if (!glyph || typeof glyph !== 'object' ||
        !('unicode' in glyph) || typeof glyph.unicode !== 'string' || !glyph.unicode ||
        !('width' in glyph) || typeof glyph.width !== 'number' || !Number.isFinite(glyph.width) ||
        glyph.width <= 0) return undefined;
    // The text matrix already includes font size and horizontal scaling.
    // pdf.js excludes trailing Tc from the reported item width.
    const last = glyphs.length === args[0].length - 1;
    const spacing = (last ? 0 : op.charSpacing) + (glyph.unicode === ' ' ? op.wordSpacing : 0);
    if (spacing !== 0 && !(op.fontSize > 0)) return undefined;
    const advance = scale * (glyph.width / 1000 + (spacing === 0 ? 0 : spacing / op.fontSize));
    if (!(advance > 0) || !Number.isFinite(advance)) return undefined;
    glyphs.push({ text: glyph.unicode, advance });
  }
  return glyphs.map(g => g.text).join('') === text ? glyphs : undefined;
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
  // Trust pdf.js font-metric advance width whenever positive; only estimate from strLen if font width is missing (<= 0.5).
  const advance = itemWidth > 0.5 ? itemWidth : Math.max(fontSize * 0.42 * Math.max(strLen, 1), 2);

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

interface WasmCodecRequirement {
  readonly jpx: boolean;
  readonly jbig2: boolean;
}

interface PdfDocumentCompletenessInfo {
  readonly codecReqs: readonly WasmCodecRequirement[];
  readonly hasXfa: boolean;
  readonly pageCount: number | null;
  readonly inspectFailed: boolean;
}

/**
 * Inspects PDF structure via pdf-lib independent of pdf.js rendering state:
 *  - Per-page JPXDecode / JBIG2Decode XObject usage (including inherited /Resources & Form XObjects)
 *  - Direct `/AcroForm /XFA` presence
 *  - Cross-parser page count agreement
 *  - Explicit `inspectFailed` flag instead of swallowing parse failures
 */
async function inspectPdfDocumentCompleteness(pdfBytes: Uint8Array): Promise<PdfDocumentCompletenessInfo> {
  try {
    const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true, updateMetadata: false });
    const pages = doc.getPages();
    const out: WasmCodecRequirement[] = [];
    const ctx = doc.context;

    const acroForm = ctx.lookupMaybe(doc.catalog.get(PDFName.of('AcroForm')), PDFDict);
    const hasXfa = acroForm !== undefined && acroForm.get(PDFName.of('XFA')) !== undefined;

    const inspectDict = (
      resDict: PDFDict | undefined,
      seen: Set<unknown>,
      acc: { jpx: boolean; jbig2: boolean },
    ): void => {
      if (resDict === undefined || seen.has(resDict)) return;
      seen.add(resDict);
      const xobjs = ctx.lookupMaybe(resDict.get(PDFName.of('XObject')), PDFDict);
      if (xobjs === undefined) return;
      for (const [, ref] of xobjs.entries()) {
        const obj = ctx.lookup(ref);
        if (!(obj instanceof PDFStream) || seen.has(obj)) continue;
        seen.add(obj);
        const dict = obj.dict;
        const subtype = dict.get(PDFName.of('Subtype'));
        if (subtype instanceof PDFName && subtype.decodeText() === 'Form') {
          const formRes = ctx.lookupMaybe(dict.get(PDFName.of('Resources')), PDFDict);
          inspectDict(formRes, seen, acc);
          continue;
        }
        const filterObj = ctx.lookup(dict.get(PDFName.of('Filter')));
        const filters: string[] = [];
        if (filterObj instanceof PDFName) {
          filters.push(filterObj.decodeText());
        } else if (filterObj instanceof PDFArray) {
          for (let fi = 0; fi < filterObj.size(); fi += 1) {
            const f = ctx.lookup(filterObj.get(fi));
            if (f instanceof PDFName) filters.push(f.decodeText());
          }
        }
        for (const f of filters) {
          if (f === 'JPXDecode') acc.jpx = true;
          if (f === 'JBIG2Decode') acc.jbig2 = true;
        }
      }
    };

    for (const p of pages) {
      const acc = { jpx: false, jbig2: false };
      const seen = new Set<unknown>();
      let node: PDFDict | undefined = p.node;
      let depth = 0;
      while (node !== undefined && depth < 16) {
        const res = ctx.lookupMaybe(node.get(PDFName.of('Resources')), PDFDict);
        inspectDict(res, seen, acc);
        node = ctx.lookupMaybe(node.get(PDFName.of('Parent')), PDFDict);
        depth += 1;
      }
      out.push(acc);
    }
    return { codecReqs: out, hasXfa, pageCount: pages.length, inspectFailed: false };
  } catch {
    return { codecReqs: [], hasXfa: false, pageCount: null, inspectFailed: true };
  }
}

export async function detectWasmCodecPages(pdfBytes: Uint8Array): Promise<readonly WasmCodecRequirement[]> {
  return (await inspectPdfDocumentCompleteness(pdfBytes)).codecReqs;
}

export interface PdfJsExtractExtraOptions {
  /** Filenames of available WASM decoders (e.g. openjpeg.wasm, jbig2.wasm). Undefined means filesystem/URL wasmUrl handles all decoders. */
  readonly availableWasmDecoders?: ReadonlySet<string> | null;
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
  extra: PdfJsExtractExtraOptions = {},
): Promise<readonly PageData[]> {
  const docInspect = await inspectPdfDocumentCompleteness(pdfBytes);
  const codecReqs = docInspect.codecReqs;
  const hasWasmUrl = typeof docOptions['wasmUrl'] === 'string' && docOptions['wasmUrl'].length > 0;
  const dataCopy = new Uint8Array(pdfBytes);
  const loadingTask = pdfjs.getDocument({
    data: dataCopy,
    verbosity: 0,
    ...docOptions,
  });

  try {
    const pdf = await loadingTask.promise;
    const hasXfa = pdf.isPureXfa === true || docInspect.hasXfa;
    const pageCountMismatch = docInspect.pageCount !== null && docInspect.pageCount !== pdf.numPages;
    const hasDocumentInspectError = docInspect.inspectFailed || pageCountMismatch;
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

      // Check whether any painted image XObject failed to decode in pdf.js (worker sends null on decode failure)
      // or requires a WASM codec (JPXDecode / JBIG2Decode) that is not provisioned in this runtime.
      let hasImageDecodeError = false;
      const req = codecReqs[pageNum - 1];
      if (req !== undefined) {
        if (extra.availableWasmDecoders !== undefined) {
          const avail = extra.availableWasmDecoders;
          if (req.jpx && (avail === null || !avail.has('openjpeg.wasm'))) hasImageDecodeError = true;
          if (req.jbig2 && (avail === null || !avail.has('jbig2.wasm'))) hasImageDecodeError = true;
        } else if (!hasWasmUrl && (req.jpx || req.jbig2)) {
          hasImageDecodeError = true;
        }
      }
      if (!hasImageDecodeError) {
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

        // Match this textContent item to its corresponding operator-list paint record (in paint order).
        // Handles single-item Tj, gapped TJ arrays (multiple items from 1 showText op), and Tc-spaced runs.
        let invisibleText = false;
        let matchedOpIndex = -1;
        let matchedOp: TextOpVisibilityRecord | undefined;
        const normItem = trimmed.replace(/\s+/g, '');
        const searchStart = Math.max(0, textOpCursor - 2);
        const searchEnd = Math.min(visAnalysis.textOps.length, textOpCursor + 32);

        for (let ci = searchStart; ci < searchEnd; ci += 1) {
          const opRec = visAnalysis.textOps[ci]!;
          const normOp = opRec.text.replace(/\s+/g, '');
          const sameBaseline = Math.abs(opRec.originY - geom.runBasis.originY) <= Math.max(12, geom.h + 6);
          const posClose =
            sameBaseline &&
            (Math.abs(opRec.originX - geom.runBasis.originX) <= Math.max(24, geom.w + 16) ||
              opRec.originX <= geom.runBasis.originX + 16);
          const textMatches =
            normOp === normItem ||
            (normOp.length >= 2 && normItem.includes(normOp)) ||
            (normItem.length >= 1 && normOp.includes(normItem));
          if (textMatches && posClose) {
            invisibleText = opRec.invisible;
            matchedOpIndex = opRec.opIndex;
            matchedOp = opRec;
            // Only advance cursor past this op when the item consumed the whole op; keep cursor on op
            // when a single TJ/Tc op emits multiple textContent items.
            textOpCursor = normOp === normItem ? ci + 1 : ci;
            break;
          }
        }

        // Baseline fallback: if pdf.js split a spaced/TJ op across items whose glyph subset didn't
        // substring-match cleanly, associate with the nearest preceding textOp on the exact same baseline.
        if (matchedOpIndex < 0) {
          let bestDist = Number.POSITIVE_INFINITY;
          for (let ci = 0; ci < visAnalysis.textOps.length; ci += 1) {
            const opRec = visAnalysis.textOps[ci]!;
            if (Math.abs(opRec.originY - geom.runBasis.originY) > Math.max(8, geom.h + 2)) continue;
            const dx = geom.runBasis.originX - opRec.originX;
            if (dx >= -16 && dx < bestDist) {
              bestDist = dx;
              matchedOpIndex = opRec.opIndex;
              invisibleText = opRec.invisible;
            }
          }
        }

        const glyphs = item.width * vpScale > 0.5
          ? readGlyphs(opList.argsArray[matchedOpIndex], item.str, Math.hypot(tx[0]!, tx[1]!), matchedOp)
          : undefined;
        rawItems.push({
          ...(glyphs ? { glyphs } : {}),
          str: item.str,
          x: geom.x,
          y: geom.y,
          w: geom.w,
          h: geom.h,
          fontSize: geom.fontSize,
          provenance: 'text',
          ...(untrusted ? { untrusted: true } : {}),
          ...(invisibleText ? { invisibleText: true } : {}),
          ...(matchedOpIndex >= 0 ? { paintOpIndex: matchedOpIndex } : {}),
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

      // Evaluate occlusion PER INDIVIDUAL WORD TOKEN (not whole line item!) against every later
      // opaque raster image or filled path rectangle in exact PDF paint order.
      const rawTokens = splitRawTextItemsToWordTokens(rawItems, pageNum - 1);
      const tokens: PageToken[] =
        visAnalysis.opaqueCovers.length === 0
          ? rawTokens
          : rawTokens.map((tok) => {
              if (tok.provenance !== 'text' || tok.occludedByLaterPaint === true) return tok;
              if (tok.paintOpIndex === undefined || tok.paintOpIndex < 0) return tok;
              const tokArea = Math.max(1, tok.w * tok.h);
              const cx = tok.x + tok.w * 0.5;
              const cy = tok.y + tok.h * 0.5;
              for (const cover of visAnalysis.opaqueCovers) {
                if (cover.opIndex <= tok.paintOpIndex) continue;
                const cov = bboxOverlapArea(tok, cover.bbox) / tokArea;
                if (cover.kind === 'rect') {
                  // Filled vector rectangles (e.g. white-out boxes) genuinely occlude text when they cover >= 65%
                  // of the token box, avoiding false occlusion when a shaded table band grazes the bottom edge of a line.
                  if (cov >= 0.65) {
                    return { ...tok, occludedByLaterPaint: true };
                  }
                } else {
                  const centerInside =
                    cx >= cover.bbox.x &&
                    cx <= cover.bbox.x + cover.bbox.w &&
                    cy >= cover.bbox.y &&
                    cy <= cover.bbox.y + cover.bbox.h;
                  if (cov >= 0.25 || centerInside) {
                    return { ...tok, occludedByLaterPaint: true };
                  }
                }
              }
              return tok;
            });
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
        ...(vectorInfo.ruleSegments.length > 0 ? { ruleSegments: vectorInfo.ruleSegments } : {}),
        ...(hasImageDecodeError ? { hasImageDecodeError: true } : {}),
        ...(hasXfa ? { hasXfa: true } : {}),
        ...(hasDocumentInspectError ? { hasDocumentInspectError: true } : {}),
        ...(annotExtracted.appearanceRects.length > 0 ? { appearanceRects: annotExtracted.appearanceRects } : {}),
        ...(annotExtracted.emptyAppearanceRects.length > 0 ? { emptyAppearanceRects: annotExtracted.emptyAppearanceRects } : {}),
        ...(annotExtracted.textWidgetRects.length > 0 ? { textWidgetRects: annotExtracted.textWidgetRects } : {}),
      });
      // The document caches page proxies, including decoded image XObjects.
      // Only token geometry is needed by later passes.
      page.cleanup?.();
    }

    return pages;
  } finally {
    await loadingTask.destroy();
  }
}
