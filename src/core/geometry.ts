import type { BBox, PageToken, RotationDegrees, TokenProvenance } from './types.ts';

export interface TextLine {
  readonly page: number;
  readonly y: number;
  readonly h: number;
  readonly x: number;
  readonly xEnd: number;
  readonly tokens: readonly PageToken[];
  readonly text: string;
  readonly tokenCharRanges: readonly { readonly tokenIndex: number; readonly start: number; readonly end: number }[];
}

export function bboxFromToken(token: PageToken): BBox {
  return { x: token.x, y: token.y, w: Math.max(token.w, 1), h: Math.max(token.h, 1) };
}

export function bboxIntersects(a: BBox, b: BBox, margin = 0): boolean {
  return (
    a.x - margin < b.x + b.w &&
    a.x + a.w + margin > b.x &&
    a.y - margin < b.y + b.h &&
    a.y + a.h + margin > b.y
  );
}

export function bboxOverlapArea(a: BBox, b: BBox): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

export function bboxUnion(boxes: readonly BBox[]): BBox {
  const first = boxes[0];
  if (first === undefined) return { x: 0, y: 0, w: 0, h: 0 };
  let minX = first.x;
  let minY = first.y;
  let maxX = first.x + first.w;
  let maxY = first.y + first.h;
  for (let i = 1; i < boxes.length; i += 1) {
    const b = boxes[i];
    if (b === undefined) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.w > maxX) maxX = b.x + b.w;
    if (b.y + b.h > maxY) maxY = b.y + b.h;
  }
  return { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) };
}

export function bboxExpand(b: BBox, pad: number, pageW: number, pageH: number): BBox {
  const x = Math.max(0, b.x - pad);
  const y = Math.max(0, b.y - pad);
  const x2 = Math.min(pageW, b.x + b.w + pad);
  const y2 = Math.min(pageH, b.y + b.h + pad);
  return { x, y, w: Math.max(0, x2 - x), h: Math.max(0, y2 - y) };
}

interface ClippedRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function unionIntervalLength(intervals: [number, number][]): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curS = intervals[0]![0];
  let curE = intervals[0]![1];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i]!;
    if (s <= curE) {
      curE = Math.max(curE, e);
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  return total + (curE - curS);
}

/** Exact 2D geometric union area of axis-aligned rectangles (zero double-counting on overlaps). */
function unionRectArea(rects: readonly ClippedRect[]): number {
  if (rects.length === 0) return 0;
  if (rects.length === 1) {
    const r = rects[0]!;
    return Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
  }
  const xs: number[] = [];
  for (const r of rects) {
    xs.push(r.x0, r.x1);
  }
  xs.sort((a, b) => a - b);
  let area = 0;
  for (let i = 0; i + 1 < xs.length; i += 1) {
    const xL = xs[i]!;
    const xR = xs[i + 1]!;
    const dx = xR - xL;
    if (dx <= 0) continue;
    const yIntervals: [number, number][] = [];
    for (const r of rects) {
      if (r.x0 <= xL && r.x1 >= xR) {
        yIntervals.push([r.y0, r.y1]);
      }
    }
    if (yIntervals.length > 0) {
      area += dx * unionIntervalLength(yIntervals);
    }
  }
  return area;
}

/** Fraction of the token covered by the union of all painted masks. */
export function maskCoverage(token: BBox, masks: readonly BBox[]): number {
  const clips: ClippedRect[] = [];
  for (const b of masks) {
    if (!bboxIntersects(token, b)) continue;
    clips.push({
      x0: Math.max(token.x, b.x),
      y0: Math.max(token.y, b.y),
      x1: Math.min(token.x + token.w, b.x + b.w),
      y1: Math.min(token.y + token.h, b.y + b.h),
    });
  }
  return unionRectArea(clips) / Math.max(1, token.w * token.h);
}

/** Rotate about the raster center. Retain local dimensions for oriented mask verification. */
export function rotateRasterBox(
  b: RasterBBox, width: number, height: number, angleDeg: number, bounds = true,
): RasterBBox {
  if (angleDeg === 0) return b;
  const rad = angleDeg * Math.PI / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = b.x + (b.w - width) / 2;
  const dy = b.y + (b.h - height) / 2;
  const w = bounds ? b.w * Math.abs(cos) + b.h * Math.abs(sin) : b.w;
  const h = bounds ? b.h * Math.abs(cos) + b.w * Math.abs(sin) : b.h;
  return asRasterBBox({
    x: (width - w) / 2 + dx * cos - dy * sin,
    y: (height - h) / 2 + dx * sin + dy * cos,
    w, h,
  });
}

export function bboxIou(a: BBox, b: BBox): number {
  const inter = bboxOverlapArea(a, b);
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export function normalizeBBox(b: BBox, pageW: number, pageH: number): BBox {
  const wDiv = pageW > 0 ? pageW : 1;
  const hDiv = pageH > 0 ? pageH : 1;
  return {
    x: round4(b.x / wDiv),
    y: round4(b.y / hDiv),
    w: round4(b.w / wDiv),
    h: round4(b.h / hDiv),
  };
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

declare const UPRIGHT_BBOX: unique symbol;
declare const RASTER_BBOX: unique symbol;
export type UprightBBox = BBox & { readonly [UPRIGHT_BBOX]: true };
export type RasterBBox = BBox & { readonly [RASTER_BBOX]: true };
export const asUprightBBox = (box: BBox): UprightBBox => box as UprightBBox; // upright-space boundary brand
export const asRasterBBox = (box: BBox): RasterBBox => box as RasterBBox; // raster-space boundary brand

/** Maps an unrotated raster box `(origW, origH)` into upright coords after `rotCw` clockwise rotation. */
export function rotateBBoxToUpright(box: RasterBBox, origW: number, origH: number, rotCw: RotationDegrees): UprightBBox {
  if (rotCw === 0) return asUprightBBox(box);
  if (rotCw === 90) return asUprightBBox({ x: Math.max(0, origH - (box.y + box.h)), y: Math.max(0, box.x), w: box.h, h: box.w });
  if (rotCw === 180) return asUprightBBox({ x: Math.max(0, origW - (box.x + box.w)), y: Math.max(0, origH - (box.y + box.h)), w: box.w, h: box.h });
  return asUprightBBox({ x: Math.max(0, box.y), y: Math.max(0, origW - (box.x + box.w)), w: box.h, h: box.w });
}

/** Maps an upright box (after `rotCw` clockwise rotation) back to unrotated `(origW, origH)` raster space. */
export function unrotateBBoxFromUpright(box: UprightBBox, origW: number, origH: number, rotCw: RotationDegrees): RasterBBox {
  if (rotCw === 0) return asRasterBBox(box);
  if (rotCw === 90) return asRasterBBox({ x: Math.max(0, box.y), y: Math.max(0, origH - (box.x + box.w)), w: box.h, h: box.w });
  if (rotCw === 180) return asRasterBBox({ x: Math.max(0, origW - (box.x + box.w)), y: Math.max(0, origH - (box.y + box.h)), w: box.w, h: box.h });
  return asRasterBBox({ x: Math.max(0, origW - (box.y + box.h)), y: Math.max(0, box.x), w: box.h, h: box.w });
}

/** Oriented text-run basis in top-left viewport coordinates for exact 4-corner rotated word boxes. */
export interface OrientedRunBasis {
  readonly originX: number;
  readonly originY: number;
  readonly ux: number;
  readonly uy: number;
  readonly vx: number;
  readonly vy: number;
  readonly advance: number;
  readonly ascent: number;
  readonly descent: number;
}

export interface RawTextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fontSize: number;
  readonly provenance?: TokenProvenance;
  readonly untrusted?: boolean;
  readonly angleDeg?: number;
  readonly runBasis?: OrientedRunBasis;
  readonly widgetRect?: BBox;
  readonly widgetCategory?: 'SSN' | 'COMB9';
  readonly invisibleText?: boolean;
  readonly occludedByLaterPaint?: boolean;
  readonly paintOpIndex?: number;
}

export function isInverted180Angle(angleDeg?: number): boolean {
  if (angleDeg === undefined) return false;
  const deg = ((angleDeg % 360) + 360) % 360;
  return deg >= 135 && deg <= 225;
}

export function isVerticalAngle(angleDeg?: number): boolean {
  if (angleDeg === undefined) return false;
  const deg = ((angleDeg % 360) + 360) % 360;
  return (deg > 45 && deg < 135) || (deg > 225 && deg < 315);
}

/** Distance between two consecutive tokens along their reading direction (handles 0, 90, 180, 270 deg). */
export function readingGapBetweenTokens(prev: PageToken, cur: PageToken): number {
  if (isVerticalAngle(prev.angleDeg)) {
    return Math.max(0, cur.y - (prev.y + prev.h), prev.y - (cur.y + cur.h));
  }
  if (isInverted180Angle(prev.angleDeg)) {
    return prev.x - (cur.x + cur.w);
  }
  return cur.x - (prev.x + prev.w);
}

function charWeight(ch: string): number {
  if (/[0-9]/.test(ch)) return 0.56;
  if (ch === '-' || ch === '\u2013' || ch === '\u2011' || ch === '\u2014' || ch === '\u2212') return 0.34;
  if (ch === ' ') return 0.28;
  if (/[ilI.,|!':;()[\]\\/]/.test(ch)) return 0.26;
  if (/[fjrt]/.test(ch)) return 0.34;
  if (/[mw]/.test(ch)) return 0.82;
  if (/[MW@#%&]/.test(ch)) return 0.92;
  if (/[a-z]/.test(ch)) return 0.54;
  if (/[JLTFEPSZ]/.test(ch)) return 0.62;
  if (/[A-Z]/.test(ch)) return 0.72;
  return 0.60;
}

function computeOrientedSubBox(
  basis: OrientedRunBasis,
  fracStart: number,
  fracEnd: number,
): BBox {
  const s0 = basis.advance * fracStart;
  const s1 = basis.advance * fracEnd;
  const x0 = basis.originX + s0 * basis.ux - basis.descent * basis.vx;
  const y0 = basis.originY + s0 * basis.uy - basis.descent * basis.vy;
  const x1 = basis.originX + s1 * basis.ux - basis.descent * basis.vx;
  const y1 = basis.originY + s1 * basis.uy - basis.descent * basis.vy;
  const x2 = basis.originX + s1 * basis.ux + basis.ascent * basis.vx;
  const y2 = basis.originY + s1 * basis.uy + basis.ascent * basis.vy;
  const x3 = basis.originX + s0 * basis.ux + basis.ascent * basis.vx;
  const y3 = basis.originY + s0 * basis.uy + basis.ascent * basis.vy;

  const minX = Math.max(0, Math.min(x0, x1, x2, x3));
  const minY = Math.max(0, Math.min(y0, y1, y2, y3));
  const maxX = Math.max(x0, x1, x2, x3);
  const maxY = Math.max(y0, y1, y2, y3);
  return {
    x: minX,
    y: minY,
    w: Math.max(2, maxX - minX),
    h: Math.max(2, maxY - minY),
  };
}

const ZIP_PLUS4_WORD_RE = /^(\d{5})([-\u2010-\u2014\u2212]\d{4})([,;.]?)$/;

/**
 * Splits a multi-word pdfjs text item into per-word PageTokens with realistic proportional
 * upper/lowercase x/w bboxes, exact 4-corner rotated run boxes, and ZIP+4 suffix splitting.
 */
export function splitRawTextItemsToWordTokens(
  items: readonly RawTextItem[],
  pageIndex: number,
): PageToken[] {
  const tokens: PageToken[] = [];
  let tokenIndex = 0;

  for (const item of items) {
    const raw = item.str;
    if (raw.trim().length === 0) continue;

    const cumW: number[] = [0];
    for (let ci = 0; ci < raw.length; ci += 1) {
      cumW.push((cumW[ci] ?? 0) + charWeight(raw[ci] ?? 'a'));
    }
    const totalWeight = Math.max(cumW[raw.length] ?? 1, 1);
    const rawMatches = [...raw.matchAll(/\S+/g)];
    const pieces: { readonly word: string; readonly offset: number; readonly endOffset: number }[] = [];

    for (const m of rawMatches) {
      const word = m[0];
      const offset = m.index ?? 0;
      const endOffset = Math.min(raw.length, offset + word.length);
      const zip4 = ZIP_PLUS4_WORD_RE.exec(word);
      if (zip4 !== null && zip4[1] !== undefined && zip4[2] !== undefined) {
        const zip5 = zip4[1];
        const plus4 = `${zip4[2]}${zip4[3] ?? ''}`;
        pieces.push({ word: zip5, offset, endOffset: offset + zip5.length });
        pieces.push({ word: plus4, offset: offset + zip5.length, endOffset });
      } else {
        pieces.push({ word, offset, endOffset });
      }
    }

    const isSubSpanSplit = pieces.length > 1;
    const isRotated = item.angleDeg !== undefined && Math.abs(item.angleDeg % 360) > 5 && Math.abs((item.angleDeg % 360) - 360) > 5;

    for (const piece of pieces) {
      const fracStart = (cumW[piece.offset] ?? 0) / totalWeight;
      const fracEnd = (cumW[piece.endOffset] ?? totalWeight) / totalWeight;
      const fracWidth = Math.max(0.04, fracEnd - fracStart);

      let wordX: number;
      let wordY: number;
      let wordW: number;
      let wordH: number;

      if (isRotated && item.runBasis !== undefined) {
        const box = computeOrientedSubBox(item.runBasis, fracStart, Math.min(1, fracStart + fracWidth));
        wordX = box.x;
        wordY = box.y;
        wordW = box.w;
        wordH = box.h;
      } else {
        const pieceWeight = (cumW[piece.endOffset] ?? totalWeight) - (cumW[piece.offset] ?? 0);
        wordX = item.x + item.w * fracStart;
        wordY = item.y;
        wordW = Math.max(item.w * fracWidth, Math.min(item.fontSize * 0.72 * pieceWeight, Math.max(item.w, 4)));
        wordH = Math.max(item.h, item.fontSize, 6);
      }

      tokens.push({
        str: piece.word,
        x: wordX,
        y: wordY,
        w: wordW,
        h: wordH,
        fontSize: Math.max(item.fontSize, 6),
        page: pageIndex,
        tokenIndex,
        ...(item.provenance !== undefined ? { provenance: item.provenance } : {}),
        ...(item.untrusted === true ? { untrusted: true } : {}),
        ...(item.angleDeg !== undefined && item.angleDeg !== 0 ? { angleDeg: item.angleDeg } : {}),
        ...(item.widgetRect !== undefined ? { widgetRect: item.widgetRect } : {}),
        ...(item.widgetCategory !== undefined ? { widgetCategory: item.widgetCategory } : {}),
        ...(item.invisibleText === true ? { invisibleText: true } : {}),
        ...(item.occludedByLaterPaint === true ? { occludedByLaterPaint: true } : {}),
        ...(item.paintOpIndex !== undefined ? { paintOpIndex: item.paintOpIndex } : {}),
        ...(isSubSpanSplit ? { isSubSpanSplit: true } : {}),
      });
      tokenIndex += 1;
    }
  }
  return tokens;
}

/**
 * Groups page tokens into visual lines ordered top-to-bottom, left-to-right.
 *  - Horizontal tokens compare against the horizontally nearest token so 2-5 degree
 *    tilted phone scans keep adjacent tokens ("Account:" + "PE-8008-RSU") on the same line.
 *  - Vertical rotated tokens (90/270 deg) are grouped along their X column band and ordered
 *    along their reading direction (bottom-to-top for ~270 deg, top-to-bottom for ~90 deg)
 *    so rotated labels & values like `Employee: REBECCA TURNER` stay intact as one line.
 */
export function groupTokensIntoLines(tokens: readonly PageToken[]): TextLine[] {
  if (tokens.length === 0) return [];

  const horizUprightTokens: PageToken[] = [];
  const horizInvertedTokens: PageToken[] = [];
  const vertTokens: PageToken[] = [];
  for (const tok of tokens) {
    if (isVerticalAngle(tok.angleDeg)) vertTokens.push(tok);
    else if (isInverted180Angle(tok.angleDeg)) horizInvertedTokens.push(tok);
    else horizUprightTokens.push(tok);
  }

  const buildLineObj = (g: PageToken[]): TextLine => {
    const first = g[0]!;
    const union = bboxUnion(g.map(bboxFromToken));
    let text = '';
    const ranges: { readonly tokenIndex: number; readonly start: number; readonly end: number }[] = [];
    for (let i = 0; i < g.length; i += 1) {
      const tok = g[i];
      if (tok === undefined) continue;
      if (i > 0) text += ' ';
      const start = text.length;
      text += tok.str;
      ranges.push({ tokenIndex: tok.tokenIndex, start, end: text.length });
    }
    return {
      page: first.page,
      y: union.y,
      h: union.h,
      x: union.x,
      xEnd: union.x + union.w,
      tokens: g,
      text,
      tokenCharRanges: ranges,
    };
  };

  const lines: TextLine[] = [];

  const groupHorizontalSet = (srcTokens: readonly PageToken[], inverted180: boolean): void => {
    if (srcTokens.length === 0) return;
    const sorted = [...srcTokens].sort((a, b) => {
      const yDiff = a.y - b.y;
      if (Math.abs(yDiff) > Math.max(a.h, b.h) * 0.55) return yDiff;
      return inverted180 ? b.x - a.x : a.x - b.x;
    });

    const groups: PageToken[][] = [];
    for (const tok of sorted) {
      const midY = tok.y + tok.h * 0.5;
      let bestGroupIdx = -1;
      let bestDy = Infinity;

      for (let i = groups.length - 1; i >= 0 && i >= groups.length - 12; i -= 1) {
        const g = groups[i];
        if (g === undefined || g.length === 0) continue;
        let nearest = g[0]!;
        let minDx = Math.abs(tok.x - nearest.x);
        for (let k = 1; k < g.length; k += 1) {
          const cand = g[k]!;
          const dx = Math.abs(tok.x - cand.x);
          if (dx < minDx) {
            minDx = dx;
            nearest = cand;
          }
        }
        const repMid = nearest.y + nearest.h * 0.5;
        const dy = Math.abs(midY - repMid);
        const tol = Math.max(nearest.h, tok.h) * (minDx <= 110 ? 0.62 : 0.48);
        if (dy <= tol && dy < bestDy) {
          bestDy = dy;
          bestGroupIdx = i;
        }
      }

      if (bestGroupIdx >= 0) {
        groups[bestGroupIdx]!.push(tok);
      } else {
        groups.push([tok]);
      }
    }

    for (const g of groups) {
      g.sort((a, b) => (inverted180 ? b.x - a.x : a.x - b.x));
    }

    // Post-pass merge for mildly tilted scans where trailing words opened an earlier group.
    if (!inverted180) {
      let mergedAny = true;
      while (mergedAny) {
        mergedAny = false;
        for (let i = 0; i < groups.length; i += 1) {
          const a = groups[i];
          if (a === undefined || a.length === 0) continue;
          const aLast = a[a.length - 1]!;
          const aRight = aLast.x + aLast.w;
          const aMidY = aLast.y + aLast.h * 0.5;
          let bestJ = -1;
          let bestGap = Infinity;
          for (let j = 0; j < groups.length; j += 1) {
            if (i === j) continue;
            const b = groups[j];
            if (b === undefined || b.length === 0) continue;
            const bFirst = b[0]!;
            const gap = bFirst.x - aRight;
            const maxGap = Math.max(aLast.fontSize * 2.2, 20);
            if (gap < -2 || gap > maxGap) continue;
            const bMidY = bFirst.y + bFirst.h * 0.5;
            const dy = Math.abs(bMidY - aMidY);
            if (dy > Math.max(aLast.h, bFirst.h) * 0.65) continue;
            if (gap < bestGap) {
              bestGap = gap;
              bestJ = j;
            }
          }
          if (bestJ >= 0) {
            const b = groups[bestJ]!;
            a.push(...b);
            a.sort((u, v) => u.x - v.x);
            groups.splice(bestJ, 1);
            mergedAny = true;
            break;
          }
        }
      }
    }

    for (const g of groups) {
      lines.push(buildLineObj(g));
    }
  };

  // 1. Horizontal lines (upright 0 deg and upside-down 180 deg separately for exact reading order)
  groupHorizontalSet(horizUprightTokens, false);
  groupHorizontalSet(horizInvertedTokens, true);

  // 2. Vertical rotated lines (90 deg top-to-bottom, 270 deg bottom-to-top)
  if (vertTokens.length > 0) {
    const sortedV = [...vertTokens].sort((a, b) => {
      const xDiff = a.x - b.x;
      if (Math.abs(xDiff) > Math.max(a.w, b.w) * 0.65) return xDiff;
      return a.y - b.y;
    });

    const vGroups: PageToken[][] = [];
    for (const tok of sortedV) {
      const midX = tok.x + tok.w * 0.5;
      const tokDeg = ((tok.angleDeg ?? 0) % 360 + 360) % 360;
      const tokUp = tokDeg > 180; // ~270 deg reads bottom-to-top
      let bestGroupIdx = -1;
      let bestDx = Infinity;

      for (let i = vGroups.length - 1; i >= 0 && i >= vGroups.length - 12; i -= 1) {
        const g = vGroups[i];
        if (g === undefined || g.length === 0) continue;
        const firstDeg = ((g[0]!.angleDeg ?? 0) % 360 + 360) % 360;
        if ((firstDeg > 180) !== tokUp) continue;
        let nearest = g[0]!;
        let minDy = Math.abs(tok.y - nearest.y);
        for (let k = 1; k < g.length; k += 1) {
          const cand = g[k]!;
          const dy = Math.abs(tok.y - cand.y);
          if (dy < minDy) {
            minDy = dy;
            nearest = cand;
          }
        }
        const repMidX = nearest.x + nearest.w * 0.5;
        const dx = Math.abs(midX - repMidX);
        const tol = Math.max(nearest.w, tok.w) * 0.72;
        if (dx <= tol && dx < bestDx) {
          bestDx = dx;
          bestGroupIdx = i;
        }
      }

      if (bestGroupIdx >= 0) {
        vGroups[bestGroupIdx]!.push(tok);
      } else {
        vGroups.push([tok]);
      }
    }

    for (const g of vGroups) {
      const firstDeg = ((g[0]!.angleDeg ?? 0) % 360 + 360) % 360;
      const readsBottomToTop = firstDeg > 180;
      g.sort((a, b) => (readsBottomToTop ? b.y - a.y : a.y - b.y));
      lines.push(buildLineObj(g));
    }
  }

  lines.sort((a, b) => (Math.abs(a.y - b.y) > 2 ? a.y - b.y : a.x - b.x));
  return lines;
}

const NUMERIC_CELL_RE = /^\(?-?\$?\d{1,3}(?:,\d{3})*(?:\.\d+)?%?\)?$/;
const DATE_CELL_RE = /^(?:\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|VARIOUS)$/i;

export function detectTabularLineIndices(lines: readonly TextLine[]): Set<number> {
  const tabular = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    let numericCount = 0;
    let dateCount = 0;
    let wideGapCount = 0;
    for (let j = 0; j < line.tokens.length; j += 1) {
      const tok = line.tokens[j];
      if (tok === undefined) continue;
      if (NUMERIC_CELL_RE.test(tok.str)) numericCount += 1;
      if (DATE_CELL_RE.test(tok.str)) dateCount += 1;
      const prev = j > 0 ? line.tokens[j - 1] : undefined;
      if (prev !== undefined && tok.x - (prev.x + prev.w) > Math.max(prev.fontSize, 8) * 1.8) {
        wideGapCount += 1;
      }
    }
    if (numericCount >= 2 || (numericCount >= 1 && dateCount >= 1) || (wideGapCount >= 3 && numericCount >= 1)) {
      tabular.add(i);
    }
  }
  return tabular;
}

export function buildLinePreservingText(
  tokens: readonly PageToken[],
  redactedTokenIndices: ReadonlySet<number>,
  placeholdersByLine?: ReadonlyMap<number, readonly { readonly x: number; readonly label: string }[]>,
): string {
  const lines = groupTokensIntoLines(tokens);
  const outLines: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const pieces: { readonly x: number; readonly text: string }[] = [];
    for (const tok of line.tokens) {
      if (!redactedTokenIndices.has(tok.tokenIndex)) {
        pieces.push({ x: tok.x, text: tok.str });
      }
    }
    const ph = placeholdersByLine?.get(i);
    if (ph !== undefined) {
      for (const p of ph) {
        pieces.push({ x: p.x, text: p.label });
      }
    }
    if (pieces.length === 0) continue;
    const isRev180 = isInverted180Angle(line.tokens[0]?.angleDeg);
    pieces.sort((a, b) => (isRev180 ? b.x - a.x : a.x - b.x));
    outLines.push(pieces.map((p) => p.text).join(' '));
  }
  return outLines.join('\n');
}

/**
 * Two-pass RANSAC baseline skew estimator for scanned OCR pages (positive = clockwise droop left-to-right).
 */
export function estimatePageSkewDegrees(tokens: readonly PageToken[]): number {
  if (tokens.length < 15) return 0;
  const coarse: number[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const a = tokens[i];
    if (a === undefined || a.w < 4) continue;
    const aRight = a.x + a.w;
    const aBase = a.y + a.h * 0.5;
    let bestNeighbor: PageToken | undefined;
    let bestDx = Infinity;

    for (let j = 0; j < tokens.length; j += 1) {
      if (i === j) continue;
      const b = tokens[j];
      if (b === undefined || b.w < 4) continue;
      const dx = b.x - aRight;
      if (dx < 2 || dx > 90) continue;
      if (Math.abs(b.y + b.h * 0.5 - aBase) > 14 || Math.abs(a.h - b.h) > Math.max(a.h, b.h) * 0.45) continue;
      if (dx < bestDx) {
        bestDx = dx;
        bestNeighbor = b;
      }
    }

    if (bestNeighbor !== undefined) {
      const dxCenter = bestNeighbor.x + bestNeighbor.w * 0.5 - (a.x + a.w * 0.5);
      const dyBase = bestNeighbor.y + bestNeighbor.h * 0.5 - aBase;
      if (dxCenter > 10) {
        const deg = (Math.atan2(dyBase, dxCenter) * 180) / Math.PI;
        if (Math.abs(deg) <= 10) coarse.push(deg);
      }
    }
  }

  if (coarse.length < 12) return 0;
  coarse.sort((x, y) => x - y);
  const coarseMed = coarse[Math.floor(coarse.length / 2)] ?? 0;
  if (Math.abs(coarseMed) < 1.2 || Math.abs(coarseMed) > 8.0) return 0;

  const absDevs = coarse.map((v) => Math.abs(v - coarseMed)).sort((x, y) => x - y);
  const mad = absDevs[Math.floor(absDevs.length / 2)] ?? 99;
  if (mad > 1.2) return 0;

  const refined: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const a = tokens[i];
    if (a === undefined || a.w < 6) continue;
    const aBase = a.y + a.h * 0.5;
    const aCx = a.x + a.w * 0.5;
    for (let j = 0; j < tokens.length; j += 1) {
      if (i === j) continue;
      const b = tokens[j];
      if (b === undefined || b.w < 6) continue;
      const dx = b.x + b.w * 0.5 - aCx;
      if (dx < 80 || dx > 320) continue;
      if (Math.abs(a.h - b.h) > Math.max(a.h, b.h) * 0.35) continue;
      const deg = (Math.atan2(b.y + b.h * 0.5 - aBase, dx) * 180) / Math.PI;
      if (Math.abs(deg - coarseMed) <= 1.2) refined.push(deg);
    }
  }

  if (refined.length >= 10) {
    refined.sort((x, y) => x - y);
    const fineMed = refined[Math.floor(refined.length / 2)] ?? coarseMed;
    return Math.round(fineMed * 10) / 10;
  }
  return Math.round(coarseMed * 10) / 10;
}
