import type { BBox, PageToken, RotationDegrees } from './types.ts';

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
    a.y - margin < b.y + b.h * 0.5 &&
    a.y + a.h + margin > b.y
  );
}

export function bboxOverlapArea(a: BBox, b: BBox): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.h, b.y + b.h * 0.5) - Math.max(a.y, b.y));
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

/**
 * Maps an upright bounding box (obtained after rotating a source image clockwise by `rotCw` degrees)
 * back to the original unrotated `(origW, origH)` coordinate space.
 */
export function unrotateBBoxFromUpright(
  box: BBox,
  origW: number,
  origH: number,
  rotCw: RotationDegrees,
): BBox {
  if (rotCw === 0) return box;
  if (rotCw === 90) {
    // Forward 90 CW: (ox, oy) -> (ux = origH - oy, uy = ox)
    return {
      x: Math.max(0, box.y),
      y: Math.max(0, origH - (box.x + box.w)),
      w: box.h,
      h: box.w,
    };
  }
  if (rotCw === 180) {
    // Forward 180: (ox, oy) -> (ux = origW - ox, uy = origH - oy)
    return {
      x: Math.max(0, origW - (box.x + box.w)),
      y: Math.max(0, origH - (box.y + box.h)),
      w: box.w,
      h: box.h,
    };
  }
  // Forward 270 CW (90 CCW): (ox, oy) -> (ux = oy, uy = origW - ox)
  return {
    x: Math.max(0, origW - (box.y + box.h)),
    y: Math.max(0, box.x),
    w: box.h,
    h: box.w,
  };
}

export interface RawTextItem {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fontSize: number;
  readonly widgetRect?: BBox;
  readonly widgetCategory?: 'SSN' | 'COMB9';
}

/**
 * Splits a multi-word pdfjs text item into per-word PageTokens with proportional x/w bboxes.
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
    // Tabular digits 0-9 (including '1') have uniform width ~1.0; hyphens are narrow (~0.55).
    const charWeight = (ch: string): number => {
      if (/[0-9]/.test(ch)) return 1.0;
      if (ch === '-' || ch === '\u2013' || ch === '\u2011') return 0.55;
      if (/[iIl.,|!':;()\[\]\\\/]/.test(ch)) return 0.45;
      if (/[mwMW@#%&]/.test(ch)) return 1.38;
      if (ch === ' ') return 0.52;
      return 1.0;
    };
    const cumW: number[] = [0];
    for (let ci = 0; ci < raw.length; ci += 1) {
      cumW.push((cumW[ci] ?? 0) + charWeight(raw[ci] ?? 'a'));
    }
    const totalWeight = Math.max(cumW[raw.length] ?? 1, 1);
    const matches = [...raw.matchAll(/\S+/g)];
    const isSubSpanSplit = matches.length > 1;
    for (const m of matches) {
      const word = m[0];
      const offset = m.index ?? 0;
      const endOffset = Math.min(raw.length, offset + word.length);
      const fracStart = (cumW[offset] ?? 0) / totalWeight;
      const fracWidth = Math.max(0.04, ((cumW[endOffset] ?? totalWeight) - (cumW[offset] ?? 0)) / totalWeight);
      const wordX = item.x + item.w * fracStart;
      const wordW = Math.max(item.w * fracWidth, Math.min(item.fontSize * 0.45 * word.length, Math.max(item.w, 4)));
      tokens.push({
        str: word,
        x: wordX,
        y: item.y,
        w: wordW,
        h: Math.max(item.h, item.fontSize, 6),
        fontSize: Math.max(item.fontSize, 6),
        page: pageIndex,
        tokenIndex,
        ...(item.widgetRect !== undefined ? { widgetRect: item.widgetRect } : {}),
        ...(item.widgetCategory !== undefined ? { widgetCategory: item.widgetCategory } : {}),
        ...(isSubSpanSplit ? { isSubSpanSplit: true } : {}),
      });
      tokenIndex += 1;
    }
  }
  return tokens;
}

/**
 * Groups page tokens into visual lines ordered top-to-bottom, left-to-right.
 * Compares against the horizontally nearest token in each candidate line so 2-5 degree
 * tilted phone scans keep adjacent tokens ("Account:" + "PE-8008-RSU") on the same line.
 */
export function groupTokensIntoLines(tokens: readonly PageToken[]): TextLine[] {
  if (tokens.length === 0) return [];
  const sorted = [...tokens].sort((a, b) => {
    const yDiff = a.y - b.y;
    if (Math.abs(yDiff) > Math.max(a.h, b.h) * 0.55) return yDiff;
    return a.x - b.x;
  });

  const groups: PageToken[][] = [];
  for (const tok of sorted) {
    const midY = tok.y + tok.h * 0.5;
    let bestGroupIdx = -1;
    let bestDy = Infinity;

    for (let i = groups.length - 1; i >= 0 && i >= groups.length - 12; i -= 1) {
      const g = groups[i];
      if (g === undefined || g.length === 0) continue;
      // Pick the horizontally nearest token in g to handle tilted baselines cleanly.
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

  const lines: TextLine[] = [];
  for (const g of groups) {
    g.sort((a, b) => a.x - b.x);
    const first = g[0];
    if (first === undefined) continue;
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
    lines.push({
      page: first.page,
      y: union.y,
      h: union.h,
      x: union.x,
      xEnd: union.x + union.w,
      tokens: g,
      text,
      tokenCharRanges: ranges,
    });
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
    pieces.sort((a, b) => a.x - b.x);
    outLines.push(pieces.map((p) => p.text).join(' '));
  }
  return outLines.join('\n');
}

/**
 * Two-pass RANSAC baseline skew estimator for scanned OCR pages (positive = clockwise droop left-to-right).
 * Pass 1 estimates coarse median slope from adjacent token pairs; Pass 2 refines over long-span
 * same-baseline token pairs (dx in [80, 320] pt) within +-1.5 deg of Pass 1 for sub-0.1 deg accuracy.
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

  // Pass 2: refine using long-span baseline pairs consistent with coarseMed.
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
