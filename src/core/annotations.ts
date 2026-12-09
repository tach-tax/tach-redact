import type { RawTextItem } from './geometry.ts';
import type { BBox } from './types.ts';

export interface PdfViewportLike {
  readonly transform: readonly number[];
}

export interface ExtractedAnnotations {
  readonly items: readonly RawTextItem[];
  readonly hasOpaqueAnnotations: boolean;
}

const OPAQUE_ANNOTATION_SUBTYPES = new Set<string>([
  'Ink',
  'Stamp',
  'FileAttachment',
  'Polygon',
  'PolyLine',
  'Redact',
]);

export function isSsnFieldName(raw: string): boolean {
  if (raw.trim().length === 0) return false;
  const tokens = raw
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    if (cur === "ssn" || cur === "tin") return true;
    if (cur === "social" && next === "security") return true;
    if (cur === "taxpayer" && (next === "id" || next === "identification")) return true;
  }
  return false;
}

function readStringField(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(val)) {
    return val
      .filter((v): v is string => typeof v === 'string')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  if (typeof val === 'object' && val !== null && 'str' in val && typeof val.str === 'string') {
    const trimmed = val.str.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  return [];
}

/**
 * Extracts visible text and full widget bounding boxes from PDF AcroForm widget fields and annotations
 * (`page.getAnnotations({ intent: 'display' })`).
 *  - Never ingests invisible author metadata (`titleObj` / `/T`) into output text.
 *  - Flags opaque annotations (Ink, Stamp, Signature widgets, appearance-only FreeText) purely by
 *    subtype/appearance regardless of text properties so OCR / manual review cannot be bypassed.
 *  - Attaches full `widgetRect` so redaction bars cover the entire widget box regardless of glyph alignment.
 *  - Tags 9-digit comb or SSN-named widget fields with `widgetCategory: 'SSN'` (IRS fillable 1040/W-2).
 */
export function extractAnnotationItems(
  annotations: readonly unknown[],
  viewport: PdfViewportLike,
): ExtractedAnnotations {
  const items: RawTextItem[] = [];
  let hasOpaqueAnnotations = false;

  for (const raw of annotations) {
    if (typeof raw !== 'object' || raw === null) continue;
    // Narrow validated annotation dictionary record from pdfjs getAnnotations().
    const annot = raw as Record<string, unknown>;
    const subtype = typeof annot['subtype'] === 'string' ? annot['subtype'] : '';
    const fieldType = typeof annot['fieldType'] === 'string' ? annot['fieldType'] : '';
    const hasAppearance = annot['hasAppearance'] === true;

    if (OPAQUE_ANNOTATION_SUBTYPES.has(subtype) || (subtype === 'Widget' && fieldType === 'Sig')) {
      hasOpaqueAnnotations = true;
    }

    const rawRect = annot['rect'];
    if (!Array.isArray(rawRect) || rawRect.length !== 4 || !rawRect.every((n) => typeof n === 'number')) {
      continue;
    }

    const [a = 1, b = 0, c = 0, d = -1, e = 0, f = 0] = viewport.transform;
    const rx1 = rawRect[0] ?? 0;
    const ry1 = rawRect[1] ?? 0;
    const rx2 = rawRect[2] ?? 0;
    const ry2 = rawRect[3] ?? 0;
    const vx1 = a * rx1 + c * ry1 + e;
    const vy1 = b * rx1 + d * ry1 + f;
    const vx2 = a * rx2 + c * ry2 + e;
    const vy2 = b * rx2 + d * ry2 + f;
    const x1 = Math.min(vx1, vx2);
    const x2 = Math.max(vx1, vx2);
    const y1 = Math.min(vy1, vy2);
    const y2 = Math.max(vy1, vy2);
    const w = Math.max(2, x2 - x1);
    const h = Math.max(6, y2 - y1);
    const widgetRect: BBox = { x: x1, y: y1, w, h };

    // Extract ONLY displayed text values — never `titleObj` (/T author metadata).
    const texts: string[] = [
      ...readStringField(annot, 'fieldValue'),
      ...readStringField(annot, 'contentsObj'),
      ...readStringField(annot, 'contents'),
      ...readStringField(annot, 'richText'),
    ];
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const t of texts) {
      if (t === 'Off' || t === 'Yes') continue;
      if (seen.has(t)) continue;
      seen.add(t);
      deduped.push(t);
    }

    if (deduped.length === 0) {
      if (subtype === 'FreeText' && hasAppearance) {
        hasOpaqueAnnotations = true;
      }
      continue;
    }

    const fieldName = typeof annot['fieldName'] === 'string' ? annot['fieldName'] : '';
    const altText = typeof annot['alternativeText'] === 'string' ? annot['alternativeText'] : '';
    const isComb9 = annot['comb'] === true && annot['maxLen'] === 9;
    const isSsnNamed = isSsnFieldName(fieldName) || isSsnFieldName(altText);
    const joined = deduped.join(' ').trim();
    const isBare9Digits = /^\d{9}$/.test(joined.replace(/\s+/g, ''));
    const widgetCategory: 'SSN' | 'COMB9' | undefined =
      isBare9Digits && isSsnNamed ? 'SSN' : isBare9Digits && isComb9 ? 'COMB9' : undefined;

    const lines = deduped
      .join('\n')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const lineCount = Math.max(1, lines.length);
    const lineH = Math.max(6, h / lineCount);
    const fontSize = Math.max(6, Math.min(lineH * 0.8, 16));

    for (let li = 0; li < lines.length; li += 1) {
      const lineText = lines[li];
      if (lineText === undefined) continue;
      items.push({
        str: lineText,
        x: x1,
        y: y1 + li * lineH,
        w,
        h: lineH,
        fontSize,
        widgetRect,
        ...(widgetCategory !== undefined ? { widgetCategory } : {}),
      });
    }
  }

  return { items, hasOpaqueAnnotations };
}

export interface PdfOpsLike {
  readonly save: number;
  readonly restore: number;
  readonly transform: number;
  readonly paintImageXObject: number;
  readonly paintInlineImageXObject: number;
  readonly paintImageMaskXObject: number;
  readonly constructPath?: number;
  readonly fill?: number;
  readonly eoFill?: number;
  readonly fillStroke?: number;
  readonly eoFillStroke?: number;
  readonly closeFillStroke?: number;
  readonly closeEOFillStroke?: number;
}

function mulMatrix(m1: readonly number[], m2: readonly number[]): [number, number, number, number, number, number] {
  const a1 = m1[0] ?? 1;
  const b1 = m1[1] ?? 0;
  const c1 = m1[2] ?? 0;
  const d1 = m1[3] ?? 1;
  const e1 = m1[4] ?? 0;
  const f1 = m1[5] ?? 0;
  const a2 = m2[0] ?? 1;
  const b2 = m2[1] ?? 0;
  const c2 = m2[2] ?? 0;
  const d2 = m2[3] ?? 1;
  const e2 = m2[4] ?? 0;
  const f2 = m2[5] ?? 0;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

/**
 * Estimates fraction of page area covered by raster image XObjects (0..1) by tracking CTM transforms
 * across the pdf.js operator list so scanned pages with heavy fax/e-sign text overlays (>120 chars)
 * still trigger local OCR cleanly.
 */
export function computeRasterImageCoverage(
  fnArray: readonly number[],
  argsArray: readonly unknown[],
  ops: PdfOpsLike,
  pageWidth: number,
  pageHeight?: number,
): { readonly hasRasterImages: boolean; readonly coverage: number; readonly isSingleFullPageImage: boolean } {
  const hasDims = pageHeight !== undefined && pageWidth > 0 && pageHeight > 0;
  const safeArea = Math.max(1, hasDims ? pageWidth * pageHeight : pageWidth);
  let ctm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const stack: [number, number, number, number, number, number][] = [];
  let hasRasterImages = false;
  let imageCount = 0;
  let maxImageArea = 0;
  let singleCtm: [number, number, number, number, number, number] | null = null;

  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore) {
      const prev = stack.pop();
      if (prev !== undefined) ctm = prev;
    } else if (fn === ops.transform) {
      const args = argsArray[i];
      if (Array.isArray(args) && args.length >= 6 && args.every((n) => typeof n === 'number')) {
        ctm = mulMatrix(ctm, args);
      }
    } else if (
      fn === ops.paintImageXObject ||
      fn === ops.paintInlineImageXObject ||
      fn === ops.paintImageMaskXObject
    ) {
      hasRasterImages = true;
      imageCount += 1;
      singleCtm = [...ctm];
      const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      if (area > maxImageArea) maxImageArea = area;
    }
  }

  let isSingleFullPageImage = false;
  if (hasDims && imageCount === 1 && singleCtm !== null) {
    const [a, b, c, d, e, f] = singleCtm;
    // Transform unit square corners (0,0), (1,0), (0,1), (1,1) into PDF user space.
    const xs = [e, a + e, c + e, a + c + e];
    const ys = [f, b + f, d + f, b + d + f];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const tolX = Math.max(2, pageWidth * 0.02);
    const tolY = Math.max(2, pageHeight * 0.02);
    const uprightAligned = Math.abs(b) <= 1 && Math.abs(c) <= 1 && a > 0 && d > 0;
    isSingleFullPageImage =
      uprightAligned &&
      Math.abs(minX) <= tolX &&
      Math.abs(minY) <= tolY &&
      Math.abs(maxX - pageWidth) <= tolX &&
      Math.abs(maxY - pageHeight) <= tolY;
  }

  return { hasRasterImages, coverage: Math.min(1, maxImageArea / safeArea), isSingleFullPageImage };
}

const VECTOR_GLYPH_MIN_SUBPATHS_WITH_CURVES = 100;
const VECTOR_GLYPH_MIN_CURVED_SUBPATHS = 75;
const VECTOR_GLYPH_MIN_POLYGONAL_SUBPATHS = 220;

export interface VectorOutlinedGlyphStats {
  readonly glyphSubpaths: number;
  readonly curvedGlyphSubpaths: number;
  readonly hasVectorOutlinedText: boolean;
}

function isNumericBufferLike(val: unknown): val is ArrayLike<number> {
  return (
    val !== null &&
    typeof val === 'object' &&
    'length' in val &&
    typeof val.length === 'number' &&
    (Array.isArray(val) || ArrayBuffer.isView(val))
  );
}

/**
 * Detects vector-outlined text (glyphs converted to filled PDF Bezier/polygonal curves)
 * outside extracted selectable text boxes so forms like ADP W-2s with a digital banner/footer
 * still trigger local OCR cleanly without false positives on table grid lines or state logos.
 */
export function computeVectorOutlinedGlyphStats(
  fnArray: readonly number[],
  argsArray: readonly unknown[],
  ops: PdfOpsLike,
  viewportTransform: readonly number[],
  textBoxes: readonly BBox[],
): VectorOutlinedGlyphStats {
  if (ops.constructPath === undefined) {
    return { glyphSubpaths: 0, curvedGlyphSubpaths: 0, hasVectorOutlinedText: false };
  }

  const fillOps = new Set<number>();
  if (ops.fill !== undefined) fillOps.add(ops.fill);
  if (ops.eoFill !== undefined) fillOps.add(ops.eoFill);
  if (ops.fillStroke !== undefined) fillOps.add(ops.fillStroke);
  if (ops.eoFillStroke !== undefined) fillOps.add(ops.eoFillStroke);
  if (ops.closeFillStroke !== undefined) fillOps.add(ops.closeFillStroke);
  if (ops.closeEOFillStroke !== undefined) fillOps.add(ops.closeEOFillStroke);
  if (fillOps.size === 0) {
    return { glyphSubpaths: 0, curvedGlyphSubpaths: 0, hasVectorOutlinedText: false };
  }

  let ctm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const stack: [number, number, number, number, number, number][] = [];
  let glyphSubpaths = 0;
  let curvedGlyphSubpaths = 0;

  const finishSubpath = (
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    lineCount: number,
    curveCount: number,
    m: readonly number[],
  ): void => {
    if (!Number.isFinite(minX)) return;
    // Skip simple filled rectangles, table cell shading, underlines, and rules.
    if (curveCount === 0 && lineCount <= 4) return;
    const a = m[0] ?? 1;
    const b = m[1] ?? 0;
    const c = m[2] ?? 0;
    const d = m[3] ?? 1;
    const e = m[4] ?? 0;
    const f = m[5] ?? 0;
    const x0 = a * minX + c * minY + e;
    const x1 = a * maxX + c * minY + e;
    const x2 = a * minX + c * maxY + e;
    const x3 = a * maxX + c * maxY + e;
    const y0 = b * minX + d * minY + f;
    const y1 = b * maxX + d * minY + f;
    const y2 = b * minX + d * maxY + f;
    const y3 = b * maxX + d * maxY + f;
    const bx = Math.min(x0, x1, x2, x3);
    const by = Math.min(y0, y1, y2, y3);
    const bw = Math.max(x0, x1, x2, x3) - bx;
    const bh = Math.max(y0, y1, y2, y3) - by;
    if (bw < 0.5 || bw > 32 || bh < 2 || bh > 32) return;

    for (const tb of textBoxes) {
      if (bx < tb.x + tb.w + 2 && bx + bw > tb.x - 2 && by < tb.y + tb.h + 2 && by + bh > tb.y - 2) {
        return;
      }
    }
    glyphSubpaths += 1;
    if (curveCount > 0) curvedGlyphSubpaths += 1;
  };

  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore) {
      const prev = stack.pop();
      if (prev !== undefined) ctm = prev;
    } else if (fn === ops.transform) {
      const args = argsArray[i];
      if (Array.isArray(args) && args.length >= 6 && args.every((n) => typeof n === 'number')) {
        ctm = mulMatrix(ctm, args);
      }
    } else if (fn === ops.constructPath) {
      const args = argsArray[i];
      if (!Array.isArray(args) || args.length < 2) continue;
      const paintOp = args[0];
      if (typeof paintOp !== 'number' || !fillOps.has(paintOp)) continue;
      const rawData = args[1];
      const maybeBuf = Array.isArray(rawData) ? rawData[0] : rawData;
      if (!isNumericBufferLike(maybeBuf) || maybeBuf.length === 0) continue;

      const m = mulMatrix(viewportTransform, ctm);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let lineCount = 0;
      let curveCount = 0;

      const addPt = (px: number, py: number): void => {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      };

      // pdf.js DrawOPS: 0=moveTo(2), 1=lineTo(2), 2=curveTo(6), 3=quadraticCurveTo(4), 4=closePath(0)
      let j = 0;
      while (j < maybeBuf.length) {
        const cmd = maybeBuf[j];
        j += 1;
        if (cmd === 0) {
          finishSubpath(minX, minY, maxX, maxY, lineCount, curveCount, m);
          minX = Number.POSITIVE_INFINITY;
          minY = Number.POSITIVE_INFINITY;
          maxX = Number.NEGATIVE_INFINITY;
          maxY = Number.NEGATIVE_INFINITY;
          lineCount = 0;
          curveCount = 0;
          if (j + 1 >= maybeBuf.length) break;
          addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
          j += 2;
        } else if (cmd === 1) {
          if (j + 1 >= maybeBuf.length) break;
          lineCount += 1;
          addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
          j += 2;
        } else if (cmd === 2) {
          if (j + 5 >= maybeBuf.length) break;
          curveCount += 1;
          addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
          addPt(maybeBuf[j + 2] ?? 0, maybeBuf[j + 3] ?? 0);
          addPt(maybeBuf[j + 4] ?? 0, maybeBuf[j + 5] ?? 0);
          j += 6;
        } else if (cmd === 3) {
          if (j + 3 >= maybeBuf.length) break;
          curveCount += 1;
          addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
          addPt(maybeBuf[j + 2] ?? 0, maybeBuf[j + 3] ?? 0);
          j += 4;
        } else if (cmd === 4) {
          // closePath consumes 0 coordinates
        } else {
          break;
        }
      }
      finishSubpath(minX, minY, maxX, maxY, lineCount, curveCount, m);
    }
  }

  const hasVectorOutlinedText =
    (glyphSubpaths >= VECTOR_GLYPH_MIN_SUBPATHS_WITH_CURVES &&
      curvedGlyphSubpaths >= VECTOR_GLYPH_MIN_CURVED_SUBPATHS) ||
    glyphSubpaths >= VECTOR_GLYPH_MIN_POLYGONAL_SUBPATHS;

  return { glyphSubpaths, curvedGlyphSubpaths, hasVectorOutlinedText };
}
