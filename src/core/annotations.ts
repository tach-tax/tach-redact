import type { RawTextItem } from './geometry.ts';
import type { BBox, RuleSegment } from './types.ts';

export interface PdfViewportLike {
  readonly transform: readonly number[];
}

export interface ExtractedAnnotations {
  readonly items: readonly RawTextItem[];
  readonly hasOpaqueAnnotations: boolean;
  /** Visible Widget / FreeText rects with hasAppearance === true. */
  readonly appearanceRects: readonly BBox[];
  /** Visible appearance-bearing widgets whose /V is empty (unexplained ink even without /V). */
  readonly emptyAppearanceRects: readonly BBox[];
  /** Text-input (`Tx`) widget rects whose full field box should be covered when an OCR token inside is redacted. */
  readonly textWidgetRects: readonly BBox[];
}

const OPAQUE_ANNOTATION_SUBTYPES = new Set<string>([
  'Ink',
  'Stamp',
  'FileAttachment',
  'Polygon',
  'PolyLine',
  'Redact',
]);

/** Non-rendered comment/popup annotation subtypes whose /Contents must never leak into output text. */
const NON_RENDERED_COMMENT_SUBTYPES = new Set<string>([
  'Text',
  'Popup',
  'Note',
  'Link',
  'Highlight',
  'Underline',
  'Squiggly',
  'StrikeOut',
  'Caret',
]);

const PDF_ANNOT_FLAG_HIDDEN = 1 << 1; // 2
const PDF_ANNOT_FLAG_NOVIEW = 1 << 5; // 32

export function isSsnFieldName(raw: string): boolean {
  if (raw.trim().length === 0) return false;
  const tokens = raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z]+/)
    .map((t) => t.toLowerCase())
    .filter((t) => t.length > 0);
  for (let i = 0; i < tokens.length; i += 1) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    if (cur === 'ssn' || cur === 'tin') return true;
    if (cur === 'social' && next === 'security') return true;
    if (cur === 'taxpayer' && (next === 'id' || next === 'identification')) return true;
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

function isHiddenOrNoViewAnnotation(annot: Record<string, unknown>): boolean {
  if (annot['hidden'] === true || annot['noView'] === true) return true;
  const flags = typeof annot['annotationFlags'] === 'number' ? annot['annotationFlags'] : 0;
  return (flags & (PDF_ANNOT_FLAG_HIDDEN | PDF_ANNOT_FLAG_NOVIEW)) !== 0;
}

/**
 * Extracts visible text and full widget bounding boxes from PDF AcroForm widget fields and annotations
 * (`page.getAnnotations({ intent: 'display' })`).
 *  - Drops hidden / NoView annotations and non-rendered sticky-note/popup contents.
 *  - Never ingests invisible author metadata (`titleObj` / `/T`) into output text.
 *  - Tags every extracted token with `provenance: 'annot'` so it never explains pixels on its own.
 *  - Records every visible `hasAppearance === true` Widget/FreeText rect in `appearanceRects` so OCR
 *    verifies rendered appearance streams even when `/V` is empty or disagrees with `/AP`.
 */
export function extractAnnotationItems(
  annotations: readonly unknown[],
  viewport: PdfViewportLike,
): ExtractedAnnotations {
  const items: RawTextItem[] = [];
  const appearanceRects: BBox[] = [];
  const emptyAppearanceRects: BBox[] = [];
  const textWidgetRects: BBox[] = [];
  let hasOpaqueAnnotations = false;

  for (const raw of annotations) {
    if (typeof raw !== 'object' || raw === null) continue;
    const annot = raw as Record<string, unknown>;
    // Never ingest hidden or NoView annotations into tokens or output text.
    if (isHiddenOrNoViewAnnotation(annot)) continue;

    const subtype = typeof annot['subtype'] === 'string' ? annot['subtype'] : '';
    const fieldType = typeof annot['fieldType'] === 'string' ? annot['fieldType'] : '';
    const hasAppearance = annot['hasAppearance'] === true;

    // Sticky-note comments, popups, and markup notes are not rendered as visible page text.
    if (NON_RENDERED_COMMENT_SUBTYPES.has(subtype)) continue;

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

    // Every visible Widget or FreeText with an appearance stream is tracked for pixel/OCR verification.
    if (hasAppearance && (subtype === 'Widget' || subtype === 'FreeText')) {
      appearanceRects.push(widgetRect);
      if (subtype === 'Widget' && fieldType === 'Tx') {
        textWidgetRects.push(widgetRect);
      }
    }

    // Extract ONLY displayed text values — never `titleObj` (/T author metadata) and never sticky notes.
    const texts: string[] =
      subtype === 'Widget'
        ? readStringField(annot, 'fieldValue')
        : subtype === 'FreeText'
          ? [
              ...readStringField(annot, 'contentsObj'),
              ...readStringField(annot, 'contents'),
              ...readStringField(annot, 'richText'),
            ]
          : [];

    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const t of texts) {
      if (t === 'Off' || t === 'Yes') continue;
      if (seen.has(t)) continue;
      seen.add(t);
      deduped.push(t);
    }

    if (deduped.length === 0) {
      if (hasAppearance && (subtype === 'FreeText' || (subtype === 'Widget' && (fieldType === 'Tx' || fieldType === 'Btn' || fieldType === 'Ch')))) {
        emptyAppearanceRects.push(widgetRect);
        if (subtype === 'FreeText') {
          hasOpaqueAnnotations = true;
        }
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
        provenance: 'annot',
        widgetRect,
        ...(widgetCategory !== undefined ? { widgetCategory } : {}),
      });
    }
  }

  return { items, hasOpaqueAnnotations, appearanceRects, emptyAppearanceRects, textWidgetRects };
}

export interface PdfOpsLike {
  readonly save: number;
  readonly restore: number;
  readonly transform: number;
  readonly setGState?: number;
  readonly beginText?: number;
  readonly endText?: number;
  readonly moveText?: number;
  readonly setLeadingMoveText?: number;
  readonly setTextMatrix?: number;
  readonly nextLine?: number;
  readonly setLeading?: number;
  readonly setTextRenderingMode?: number;
  readonly setCharSpacing?: number;
  readonly setWordSpacing?: number;
  readonly setFont?: number;
  readonly showText?: number;
  readonly showSpacedText?: number;
  readonly nextLineShowText?: number;
  readonly nextLineSetSpacingShowText?: number;
  readonly paintImageXObject: number;
  readonly paintInlineImageXObject: number;
  readonly paintImageMaskXObject: number;
  readonly paintImageMaskXObjectGroup?: number;
  readonly paintInlineImageXObjectGroup?: number;
  readonly paintImageXObjectRepeat?: number;
  readonly paintImageMaskXObjectRepeat?: number;
  readonly paintSolidColorImageMask?: number;
  readonly paintFormXObjectBegin?: number;
  readonly paintFormXObjectEnd?: number;
  readonly beginAnnotation?: number;
  readonly endAnnotation?: number;
  readonly constructPath?: number;
  readonly stroke?: number;
  readonly closeStroke?: number;
  readonly fill?: number;
  readonly eoFill?: number;
  readonly fillStroke?: number;
  readonly eoFillStroke?: number;
  readonly closeFillStroke?: number;
  readonly closeEOFillStroke?: number;
  readonly endPath?: number;
  readonly clip?: number;
  readonly eoClip?: number;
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

function isNumericBufferLike(val: unknown): val is ArrayLike<number> {
  return (
    val !== null &&
    typeof val === 'object' &&
    'length' in val &&
    typeof val.length === 'number' &&
    (Array.isArray(val) || ArrayBuffer.isView(val))
  );
}

function toMatrix6(val: unknown): [number, number, number, number, number, number] | null {
  if (!isNumericBufferLike(val) || val.length < 6) return null;
  const m: [number, number, number, number, number, number] = [
    Number(val[0]),
    Number(val[1]),
    Number(val[2]),
    Number(val[3]),
    Number(val[4]),
    Number(val[5]),
  ];
  return m.every((n) => Number.isFinite(n)) ? m : null;
}

/**
 * Positive-only pre-signal estimating fraction of page area covered by raster images (0..1).
 * Tracks all 8 pdf.js image ops (including grouped & repeated image ops), sums tiled/strip image
 * areas (capped at 1.0), and tracks Form XObject / annotation matrices. Never used to skip pixel-level ink detection.
 */
export function computeRasterImageCoverage(
  fnArray: readonly number[],
  argsArray: readonly unknown[],
  ops: PdfOpsLike,
  pageWidth: number,
  pageHeight?: number,
): { readonly hasRasterImages: boolean; readonly coverage: number } {
  const hasDims = pageHeight !== undefined && pageWidth > 0 && pageHeight > 0;
  const safeArea = Math.max(1, hasDims ? pageWidth * pageHeight : pageWidth);
  let ctm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const stack: [number, number, number, number, number, number][] = [];
  let hasRasterImages = false;
  let totalImageArea = 0;

  const imageOps = new Set<number>([
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
  ]);
  if (ops.paintImageMaskXObjectGroup !== undefined) imageOps.add(ops.paintImageMaskXObjectGroup);
  if (ops.paintInlineImageXObjectGroup !== undefined) imageOps.add(ops.paintInlineImageXObjectGroup);
  if (ops.paintImageXObjectRepeat !== undefined) imageOps.add(ops.paintImageXObjectRepeat);
  if (ops.paintImageMaskXObjectRepeat !== undefined) imageOps.add(ops.paintImageMaskXObjectRepeat);
  if (ops.paintSolidColorImageMask !== undefined) imageOps.add(ops.paintSolidColorImageMask);

  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    if (fn === ops.save) {
      stack.push([...ctm]);
    } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd || fn === ops.endAnnotation) {
      const prev = stack.pop();
      if (prev !== undefined) ctm = prev;
    } else if (fn === ops.transform) {
      const m = toMatrix6(argsArray[i]);
      if (m !== null) ctm = mulMatrix(ctm, m);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push([...ctm]);
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[0]);
        if (m !== null) ctm = mulMatrix(ctm, m);
      }
    } else if (fn === ops.beginAnnotation) {
      stack.push([...ctm]);
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[2]);
        if (m !== null) ctm = mulMatrix(ctm, m);
      }
    } else if (fn !== undefined && imageOps.has(fn)) {
      hasRasterImages = true;
      const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      totalImageArea += area;
    }
  }

  return { hasRasterImages, coverage: Math.min(1, totalImageArea / safeArea) };
}

const VECTOR_GLYPH_MIN_SUBPATHS_WITH_CURVES = 30;
const VECTOR_GLYPH_MIN_CURVED_SUBPATHS = 16;
const VECTOR_GLYPH_MIN_POLYGONAL_SUBPATHS = 120;

export interface VectorOutlinedGlyphStats {
  readonly glyphSubpaths: number;
  readonly curvedGlyphSubpaths: number;
  readonly hasVectorOutlinedText: boolean;
  readonly hasUnparseableOps: boolean;
  readonly ruleSegments: readonly RuleSegment[];
}

/**
 * Positive-only pre-signal for vector-outlined text (filled, stroked, or clip-painted paths),
 * including Form XObject / annotation CTM tracking. Fails closed (`hasUnparseableOps: true`)
 * if pdf.js changes the `constructPath` argument layout.
 */
export function computeVectorOutlinedGlyphStats(
  fnArray: readonly number[],
  argsArray: readonly unknown[],
  ops: PdfOpsLike,
  viewportTransform: readonly number[],
  textBoxes: readonly BBox[],
): VectorOutlinedGlyphStats {
  if (ops.constructPath === undefined) {
    return { glyphSubpaths: 0, curvedGlyphSubpaths: 0, hasVectorOutlinedText: false, hasUnparseableOps: true, ruleSegments: [] };
  }

  const paintOps = new Set<number>();
  for (const op of [
    ops.fill,
    ops.eoFill,
    ops.fillStroke,
    ops.eoFillStroke,
    ops.closeFillStroke,
    ops.closeEOFillStroke,
    ops.stroke,
    ops.closeStroke,
    ops.endPath,
    ops.clip,
    ops.eoClip,
  ]) {
    if (op !== undefined) paintOps.add(op);
  }
  if (paintOps.size === 0) {
    return { glyphSubpaths: 0, curvedGlyphSubpaths: 0, hasVectorOutlinedText: false, hasUnparseableOps: true, ruleSegments: [] };
  }

  let ctm: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const stack: [number, number, number, number, number, number][] = [];
  const strokeOps = new Set<number>();
  for (const op of [ops.stroke, ops.closeStroke, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke]) {
    if (op !== undefined) strokeOps.add(op);
  }
  const visiblePaintOps = new Set<number>();
  for (const op of [ops.fill, ops.eoFill, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke, ops.stroke, ops.closeStroke]) {
    if (op !== undefined) visiblePaintOps.add(op);
  }
  let glyphSubpaths = 0;
  let curvedGlyphSubpaths = 0;
  let hasUnparseableOps = false;
  const ruleSegments: RuleSegment[] = [];

  const finishSubpath = (
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    lineCount: number,
    curveCount: number,
    m: readonly number[],
    paintOp: number,
  ): void => {
    if (!Number.isFinite(minX)) return;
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
    if (curveCount === 0 && lineCount <= 4) {
      if (visiblePaintOps.has(paintOp)) {
        if (bh <= 3.5 && bw >= 24) {
          ruleSegments.push({ orientation: 'h', pos: by + bh * 0.5, start: bx, end: bx + bw });
        } else if (bw <= 3.5 && bh >= 14) {
          ruleSegments.push({ orientation: 'v', pos: bx + bw * 0.5, start: by, end: by + bh });
        } else if (strokeOps.has(paintOp) && lineCount >= 3 && bw >= 24 && bh >= 12) {
          ruleSegments.push(
            { orientation: 'h', pos: by, start: bx, end: bx + bw },
            { orientation: 'h', pos: by + bh, start: bx, end: bx + bw },
            { orientation: 'v', pos: bx, start: by, end: by + bh },
            { orientation: 'v', pos: bx + bw, start: by, end: by + bh },
          );
        }
      }
      return;
    }
    if (bw < 0.5 || bw > 45 || bh < 2 || bh > 45) return;

    for (const tb of textBoxes) {
      if (bx < tb.x + tb.w + 1 && bx + bw > tb.x - 1 && by < tb.y + tb.h + 1 && by + bh > tb.y - 1) {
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
    } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd || fn === ops.endAnnotation) {
      const prev = stack.pop();
      if (prev !== undefined) ctm = prev;
    } else if (fn === ops.transform) {
      const m = toMatrix6(argsArray[i]);
      if (m !== null) ctm = mulMatrix(ctm, m);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push([...ctm]);
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[0]);
        if (m !== null) ctm = mulMatrix(ctm, m);
      }
    } else if (fn === ops.beginAnnotation) {
      stack.push([...ctm]);
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[2]);
        if (m !== null) ctm = mulMatrix(ctm, m);
      }
    } else if (fn === ops.constructPath) {
      const args = argsArray[i];
      if (!Array.isArray(args) || args.length < 2) {
        hasUnparseableOps = true;
        continue;
      }
      const paintOp = args[0];
      if (typeof paintOp !== 'number') {
        hasUnparseableOps = true;
        continue;
      }
      if (!paintOps.has(paintOp)) continue;
      const rawData = args[1];
      const maybeBuf = Array.isArray(rawData) ? rawData[0] : rawData;
      if (maybeBuf === null || maybeBuf === undefined) continue;
      if (!isNumericBufferLike(maybeBuf)) {
        hasUnparseableOps = true;
        continue;
      }
      if (maybeBuf.length === 0) continue;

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

      let j = 0;
      while (j < maybeBuf.length) {
        const cmd = maybeBuf[j];
        j += 1;
        if (cmd === 0) {
          finishSubpath(minX, minY, maxX, maxY, lineCount, curveCount, m, paintOp);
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
          // closePath
        } else {
          hasUnparseableOps = true;
          break;
        }
      }
      finishSubpath(minX, minY, maxX, maxY, lineCount, curveCount, m, paintOp);
    }
  }

  const hasVectorOutlinedText =
    hasUnparseableOps ||
    (glyphSubpaths >= VECTOR_GLYPH_MIN_SUBPATHS_WITH_CURVES &&
      curvedGlyphSubpaths >= VECTOR_GLYPH_MIN_CURVED_SUBPATHS) ||
    glyphSubpaths >= VECTOR_GLYPH_MIN_POLYGONAL_SUBPATHS;

  return { glyphSubpaths, curvedGlyphSubpaths, hasVectorOutlinedText, hasUnparseableOps, ruleSegments };
}

export interface TextOpVisibilityRecord {
  readonly charSpacing: number;
  readonly wordSpacing: number;
  readonly fontSize: number;
  readonly opIndex: number;
  readonly text: string;
  readonly originX: number;
  readonly originY: number;
  readonly invisible: boolean;
}

export interface OpaqueCoverPaintRecord {
  readonly opIndex: number;
  readonly bbox: BBox;
  readonly kind: 'image' | 'rect';
}

export interface OperatorVisibilityAnalysis {
  readonly textOps: readonly TextOpVisibilityRecord[];
  readonly opaqueImagePaints: readonly OpaqueCoverPaintRecord[];
  readonly opaqueCovers: readonly OpaqueCoverPaintRecord[];
  readonly imageObjIds: readonly string[];
}

function extractGlyphRunText(arg: unknown): string {
  if (!Array.isArray(arg)) return '';
  let out = '';
  for (const elem of arg) {
    if (typeof elem === 'object' && elem !== null) {
      const rec = elem as Record<string, unknown>;
      if (typeof rec['unicode'] === 'string') {
        out += rec['unicode'];
      } else if (typeof rec['fontChar'] === 'string') {
        out += rec['fontChar'];
      }
    }
  }
  return out;
}

/**
 * Walks the pdf.js operator list in exact paint order to capture:
 *  - Text rendering mode (Tr=3 / Tr=7 invisible) and fill/stroke alpha (ca=0 / CA=0) per showText op
 *  - Viewport bounding boxes of opaque painted raster images and their paint order index
 *  - Painted image XObject IDs so callers can check `page.objs` for silent decode failures (null entries)
 */
export function analyzeOperatorListVisibility(
  fnArray: readonly number[],
  argsArray: readonly unknown[],
  ops: PdfOpsLike,
  viewportTransform: readonly number[],
): OperatorVisibilityAnalysis {
  interface GState {
    ctm: [number, number, number, number, number, number];
    trMode: number;
    charSpacing: number;
    wordSpacing: number;
    fontSize: number;
    fillAlpha: number;
    strokeAlpha: number;
  }

  let state: GState = {
    ctm: [1, 0, 0, 1, 0, 0],
    trMode: 0,
    charSpacing: 0,
    wordSpacing: 0,
    fontSize: 0,
    fillAlpha: 1,
    strokeAlpha: 1,
  };
  const stack: GState[] = [];
  let textMatrix: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  let lineMatrix: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  let leading = 0;

  const textOps: TextOpVisibilityRecord[] = [];
  const opaqueImagePaints: OpaqueCoverPaintRecord[] = [];
  const opaqueCovers: OpaqueCoverPaintRecord[] = [];
  const imageObjIds: string[] = [];

  const fillOps = new Set<number>();
  for (const op of [
    ops.fill,
    ops.eoFill,
    ops.fillStroke,
    ops.eoFillStroke,
    ops.closeFillStroke,
    ops.closeEOFillStroke,
  ]) {
    if (op !== undefined) fillOps.add(op);
  }

  const pushFilledSubpath = (
    opIndex: number,
    minX: number,
    minY: number,
    maxX: number,
    maxY: number,
    m: readonly number[],
  ): void => {
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return;
    const a = m[0] ?? 1;
    const b = m[1] ?? 0;
    const c = m[2] ?? 0;
    const d = m[3] ?? 1;
    const e = m[4] ?? 0;
    const f = m[5] ?? 0;
    const xs = [
      a * minX + c * minY + e,
      a * maxX + c * minY + e,
      a * minX + c * maxY + e,
      a * maxX + c * maxY + e,
    ];
    const ys = [
      b * minX + d * minY + f,
      b * maxX + d * minY + f,
      b * minX + d * maxY + f,
      b * maxX + d * maxY + f,
    ];
    const bx = Math.min(...xs);
    const by = Math.min(...ys);
    const bw = Math.max(...xs) - bx;
    const bh = Math.max(...ys) - by;
    // Ignore hairlines / thin rules (< 5pt tall or < 6pt wide); record solid cover rects (e.g. white-out / redaction boxes).
    if (bw >= 6 && bh >= 5) {
      opaqueCovers.push({ opIndex, bbox: { x: bx, y: by, w: bw, h: bh }, kind: 'rect' });
    }
  };

  for (let i = 0; i < fnArray.length; i += 1) {
    const fn = fnArray[i];
    if (fn === ops.save) {
      stack.push({ ...state, ctm: [...state.ctm] });
    } else if (fn === ops.restore || fn === ops.paintFormXObjectEnd || fn === ops.endAnnotation) {
      const prev = stack.pop();
      if (prev !== undefined) state = prev;
    } else if (fn === ops.transform) {
      const m = toMatrix6(argsArray[i]);
      if (m !== null) state.ctm = mulMatrix(state.ctm, m);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push({ ...state, ctm: [...state.ctm] });
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[0]);
        if (m !== null) state.ctm = mulMatrix(state.ctm, m);
      }
    } else if (fn === ops.beginAnnotation) {
      stack.push({ ...state, ctm: [...state.ctm] });
      const args = argsArray[i];
      if (Array.isArray(args)) {
        const m = toMatrix6(args[2]);
        if (m !== null) state.ctm = mulMatrix(state.ctm, m);
      }
    } else if (fn === ops.setCharSpacing || fn === ops.setWordSpacing || fn === ops.setFont) {
      const args = argsArray[i];
      const value = Array.isArray(args) ? args[fn === ops.setFont ? 1 : 0] : undefined;
      const metric = typeof value === 'number' ? value : NaN;
      if (fn === ops.setFont) state.fontSize = metric;
      else if (fn === ops.setCharSpacing) state.charSpacing = metric;
      else state.wordSpacing = metric;
    } else if (ops.setTextRenderingMode !== undefined && fn === ops.setTextRenderingMode) {
      const args = argsArray[i];
      if (Array.isArray(args) && typeof args[0] === 'number') {
        state.trMode = args[0];
      }
    } else if (ops.setGState !== undefined && fn === ops.setGState) {
      const args = argsArray[i];
      const entries = Array.isArray(args) ? args[0] : undefined;
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (!Array.isArray(entry) || entry.length < 2) continue;
          const key = entry[0];
          const val = entry[1];
          if (key === 'ca' && typeof val === 'number') state.fillAlpha = val;
          if (key === 'CA' && typeof val === 'number') state.strokeAlpha = val;
        }
      }
    } else if (ops.beginText !== undefined && fn === ops.beginText) {
      textMatrix = [1, 0, 0, 1, 0, 0];
      lineMatrix = [1, 0, 0, 1, 0, 0];
    } else if (ops.setTextMatrix !== undefined && fn === ops.setTextMatrix) {
      const args = argsArray[i];
      const m = Array.isArray(args) ? toMatrix6(args.length >= 6 ? args : args[0]) : toMatrix6(args);
      if (m !== null) {
        textMatrix = [...m];
        lineMatrix = [...m];
      }
    } else if (ops.setLeading !== undefined && fn === ops.setLeading) {
      const args = argsArray[i];
      if (Array.isArray(args) && typeof args[0] === 'number') leading = args[0];
    } else if (ops.moveText !== undefined && fn === ops.moveText) {
      const args = argsArray[i];
      if (Array.isArray(args) && typeof args[0] === 'number' && typeof args[1] === 'number') {
        lineMatrix = mulMatrix(lineMatrix, [1, 0, 0, 1, args[0], args[1]]);
        textMatrix = [...lineMatrix];
      }
    } else if (ops.setLeadingMoveText !== undefined && fn === ops.setLeadingMoveText) {
      const args = argsArray[i];
      if (Array.isArray(args) && typeof args[0] === 'number' && typeof args[1] === 'number') {
        leading = -args[1];
        lineMatrix = mulMatrix(lineMatrix, [1, 0, 0, 1, args[0], args[1]]);
        textMatrix = [...lineMatrix];
      }
    } else if (ops.nextLine !== undefined && fn === ops.nextLine) {
      lineMatrix = mulMatrix(lineMatrix, [1, 0, 0, 1, 0, -leading]);
      textMatrix = [...lineMatrix];
    } else if (
      (ops.showText !== undefined && fn === ops.showText) ||
      (ops.showSpacedText !== undefined && fn === ops.showSpacedText) ||
      (ops.nextLineShowText !== undefined && fn === ops.nextLineShowText) ||
      (ops.nextLineSetSpacingShowText !== undefined && fn === ops.nextLineSetSpacingShowText)
    ) {
      if (
        (ops.nextLineShowText !== undefined && fn === ops.nextLineShowText) ||
        (ops.nextLineSetSpacingShowText !== undefined && fn === ops.nextLineSetSpacingShowText)
      ) {
        lineMatrix = mulMatrix(lineMatrix, [1, 0, 0, 1, 0, -leading]);
        textMatrix = [...lineMatrix];
      }
      const args = argsArray[i];
      if (fn === ops.nextLineSetSpacingShowText && Array.isArray(args)) {
        state.wordSpacing = typeof args[0] === 'number' ? args[0] : NaN;
        state.charSpacing = typeof args[1] === 'number' ? args[1] : NaN;
      }
      const textArg =
        ops.nextLineSetSpacingShowText !== undefined && fn === ops.nextLineSetSpacingShowText && Array.isArray(args)
          ? args[2]
          : Array.isArray(args)
            ? args[0]
            : undefined;
      const text = extractGlyphRunText(textArg);
      const trimmed = text.trim();
      if (trimmed.length > 0) {
        const fullM = mulMatrix(mulMatrix(viewportTransform, state.ctm), textMatrix);
        const isStrokeOnly = state.trMode === 1 || state.trMode === 5;
        const isInvisibleMode = state.trMode === 3 || state.trMode === 7;
        const isTransparent = isStrokeOnly ? state.strokeAlpha <= 0.01 : state.fillAlpha <= 0.01;
        textOps.push({
          opIndex: i,
          text: trimmed,
          charSpacing: state.charSpacing,
          wordSpacing: state.wordSpacing,
          fontSize: state.fontSize,
          originX: fullM[4],
          originY: fullM[5],
          invisible: isInvisibleMode || isTransparent,
        });
      }
    } else if (fn === ops.constructPath && state.fillAlpha > 0.5) {
      const args = argsArray[i];
      if (Array.isArray(args) && args.length >= 2 && typeof args[0] === 'number' && fillOps.has(args[0])) {
        const rawData = args[1];
        const maybeBuf = Array.isArray(rawData) ? rawData[0] : rawData;
        if (maybeBuf !== null && maybeBuf !== undefined && isNumericBufferLike(maybeBuf) && maybeBuf.length > 0) {
          const m = mulMatrix(viewportTransform, state.ctm);
          let minX = Number.POSITIVE_INFINITY;
          let minY = Number.POSITIVE_INFINITY;
          let maxX = Number.NEGATIVE_INFINITY;
          let maxY = Number.NEGATIVE_INFINITY;
          const addPt = (px: number, py: number): void => {
            if (px < minX) minX = px;
            if (px > maxX) maxX = px;
            if (py < minY) minY = py;
            if (py > maxY) maxY = py;
          };
          let j = 0;
          while (j < maybeBuf.length) {
            const cmd = maybeBuf[j];
            j += 1;
            if (cmd === 0) {
              pushFilledSubpath(i, minX, minY, maxX, maxY, m);
              minX = Number.POSITIVE_INFINITY;
              minY = Number.POSITIVE_INFINITY;
              maxX = Number.NEGATIVE_INFINITY;
              maxY = Number.NEGATIVE_INFINITY;
              if (j + 1 >= maybeBuf.length) break;
              addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
              j += 2;
            } else if (cmd === 1) {
              if (j + 1 >= maybeBuf.length) break;
              addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
              j += 2;
            } else if (cmd === 2) {
              if (j + 5 >= maybeBuf.length) break;
              addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
              addPt(maybeBuf[j + 2] ?? 0, maybeBuf[j + 3] ?? 0);
              addPt(maybeBuf[j + 4] ?? 0, maybeBuf[j + 5] ?? 0);
              j += 6;
            } else if (cmd === 3) {
              if (j + 3 >= maybeBuf.length) break;
              addPt(maybeBuf[j] ?? 0, maybeBuf[j + 1] ?? 0);
              addPt(maybeBuf[j + 2] ?? 0, maybeBuf[j + 3] ?? 0);
              j += 4;
            } else if (cmd === 4) {
              // closePath
            } else {
              break;
            }
          }
          pushFilledSubpath(i, minX, minY, maxX, maxY, m);
        }
      }
    } else if (fn === ops.paintImageXObject || fn === ops.paintInlineImageXObject) {
      if (fn === ops.paintImageXObject) {
        const args = argsArray[i];
        if (Array.isArray(args) && typeof args[0] === 'string') {
          imageObjIds.push(args[0]);
        }
      }
      if (state.fillAlpha > 0.5) {
        const m = mulMatrix(viewportTransform, state.ctm);
        const [a, b, c, d, e, f] = m;
        const xs = [e, a + e, c + e, a + c + e];
        const ys = [f, b + f, d + f, b + d + f];
        const minX = Math.min(...xs);
        const maxX = Math.max(...xs);
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);
        const w = maxX - minX;
        const h = maxY - minY;
        if (w >= 2 && h >= 2) {
          const rec: OpaqueCoverPaintRecord = {
            opIndex: i,
            bbox: { x: minX, y: minY, w, h },
            kind: 'image',
          };
          opaqueImagePaints.push(rec);
          opaqueCovers.push(rec);
        }
      }
    }
  }

  return { textOps, opaqueImagePaints, opaqueCovers, imageObjIds };
}
