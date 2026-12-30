import {
  asUprightBBox, bboxFromToken, bboxUnion, groupTokensIntoLines, unrotateBBoxFromUpright,
} from './geometry.ts';
import type { SurvivingToken } from './document.ts';
import { buildInkMask, removeGridRules } from './inkMap.ts';
import { normalizeTextDashesAndMasks } from './captions.ts';
import type { BBox, LumaImage, PageData, PageToken, RotationDegrees } from './types.ts';

declare const SignedCentsBrand: unique symbol;
export type SignedCents = number & { readonly [SignedCentsBrand]: true };

declare const DisplayedAmountIdBrand: unique symbol;
export type DisplayedAmountId = string & { readonly [DisplayedAmountIdBrand]: true };

export type AmountSignEvidence =
  | { readonly kind: 'blankZone'; readonly checkedZone: BBox }
  | { readonly kind: 'negative'; readonly style: 'minus' | 'paren'; readonly marks: readonly [string, ...string[]] }
  | { readonly kind: 'positive'; readonly marks: readonly [string, ...string[]] };

export interface DisplayedAmount {
  readonly id: DisplayedAmountId;
  readonly page: number;
  readonly cents: SignedCents;
  readonly sign: AmountSignEvidence;
  readonly glyphs: readonly [string, ...string[]];
  readonly bbox: BBox;
  /** BBox of the numeric token itself (excluding detached sign/currency tokens) for sign-invariant positional matching. */
  readonly coreBBox: BBox;
  readonly text: string;
  readonly source: 'native' | 'widget' | 'ocr';
}

export interface UnresolvedSignAmount {
  readonly kind: 'unresolvedSign';
  readonly page: number;
  readonly magnitudeCents: number;
  readonly zone: BBox;
  readonly bbox: BBox;
  /** BBox of the numeric token itself for sign-invariant positional blocking during reconciliation. */
  readonly coreBBox: BBox;
  readonly glyphKeys: readonly [string, ...string[]];
  readonly reason: 'unexplained_sign_ink' | 'sign_zone_unchecked' | 'ambiguous_sign_mark';
}

export type AmountRead =
  | { readonly kind: 'amount'; readonly amount: DisplayedAmount }
  | UnresolvedSignAmount;

export interface SignZoneLumaContext {
  readonly luma: LumaImage;
  readonly ruleFreeMask: Uint8Array;
  readonly scaleX: number;
  readonly scaleY: number;
  readonly pageWidth: number;
  readonly pageHeight: number;
  readonly rotationDeg: RotationDegrees;
}

export interface AmountReconciliationResult {
  readonly expected: number;
  readonly preserved: number;
  readonly unresolvedSigns: readonly UnresolvedSignAmount[];
  readonly mismatches: readonly {
    readonly input: DisplayedAmount;
    readonly reason: 'burned' | 'missing' | 'sign_mismatch';
  }[];
}

const SIGN_CHECK_LUMA_THRESHOLD = 244;
const MONEY_CORE_RE = /^(?:\$)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,4}))?$/;
const OCR_S_MONEY_RE = /^S(\d{1,3}(?:,\d{3})+\.\d{2})$/;
const DETACHED_MINUS_RE = /^[-−–—]\$?$|^\$[-−–—]$/;
const DETACHED_PLUS_RE = /^\+\$?$/;
const DETACHED_OPEN_PAREN_RE = /^(?:\(\$?|\$\()$/;
const DETACHED_CLOSE_PAREN_RE = /^\)$/;

function asSignedCents(n: number): SignedCents {
  return n as SignedCents;
}

function asAmountId(page: number, tokenIndex: number): DisplayedAmountId {
  return `amt:${page}:${tokenIndex}` as DisplayedAmountId;
}

function tokKey(page: number, tokenIndex: number): string {
  return `${page}:${tokenIndex}`;
}

/**
 * Parses a printed monetary token into exact integer magnitude cents and any inline sign.
 * Returns null for non-monetary numbers (bare integers without $ / commas / .cc).
 */
export function parseMoneyToken(
  raw: string,
  ocrUsed = false,
): {
  readonly magnitudeCents: number;
  readonly inlineSign: 'negative' | 'positive' | 'none';
  readonly style?: 'minus' | 'paren';
} | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const norm = normalizeTextDashesAndMasks(trimmed);

  // Strip optional label prefix like "RSU:$1,250.00"
  const labeledMatch = /^[A-Za-z][A-Za-z0-9._-]{0,18}:(.+)$/.exec(norm);
  let body = labeledMatch?.[1] !== undefined ? labeledMatch[1] : norm;

  let inlineSign: 'negative' | 'positive' | 'none' = 'none';
  let style: 'minus' | 'paren' | undefined;

  if (body.startsWith('(') && body.endsWith(')')) {
    inlineSign = 'negative';
    style = 'paren';
    body = body.slice(1, -1).trim();
  } else if (body.startsWith('$(') && body.endsWith(')')) {
    inlineSign = 'negative';
    style = 'paren';
    body = `$${body.slice(2, -1).trim()}`;
  } else if (body.startsWith('-')) {
    inlineSign = 'negative';
    style = 'minus';
    body = body.slice(1).trim();
  } else if (body.startsWith('$-')) {
    inlineSign = 'negative';
    style = 'minus';
    body = `$${body.slice(2).trim()}`;
  } else if (body.endsWith('-') && body.length > 2) {
    inlineSign = 'negative';
    style = 'minus';
    body = body.slice(0, -1).trim();
  } else if (body.startsWith('+')) {
    inlineSign = 'positive';
    body = body.slice(1).trim();
  }

  if (ocrUsed) {
    const ocrS = OCR_S_MONEY_RE.exec(body);
    if (ocrS?.[1] !== undefined) body = `$${ocrS[1]}`;
  }

  const hasCurrencyCue = body.startsWith('$') || /,\d{3}/.test(body) || /\.\d{2}$/.test(body);
  if (!hasCurrencyCue) return null;

  const m = MONEY_CORE_RE.exec(body);
  if (m === null) return null;
  const wholeStr = (m[1] ?? '').replace(/,/g, '');
  const fracRaw = m[2] ?? '';
  if (fracRaw.length > 2) return null; // 3-8 decimal places are share quantities, not currency cents
  const whole = Number.parseInt(wholeStr, 10);
  const frac = fracRaw.length === 0 ? 0 : fracRaw.length === 1 ? Number.parseInt(fracRaw, 10) * 10 : Number.parseInt(fracRaw, 10);
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) return null;
  const magnitudeCents = whole * 100 + frac;
  if (!Number.isSafeInteger(magnitudeCents)) return null;
  return { magnitudeCents, inlineSign, ...(style !== undefined ? { style } : {}) };
}

/** Builds a reusable sensitive rule-free mask for sign-zone ink inspection (catches both black and faint gray-0.94 signs). */
export function buildSignZoneLumaContext(
  luma: LumaImage,
  scaleX: number,
  scaleY: number,
  pageWidth: number,
  pageHeight: number,
  rotationDeg: RotationDegrees = 0,
): SignZoneLumaContext {
  const rawMask = buildInkMask(luma, SIGN_CHECK_LUMA_THRESHOLD);
  const ruleFreeMask = removeGridRules(rawMask, luma.width, luma.height, scaleX, scaleY);
  return { luma, ruleFreeMask, scaleX, scaleY, pageWidth, pageHeight, rotationDeg };
}

const SOLID_DARK_LUMA_THRESHOLD = 120;

function computeContrastCutoff(bgSamples: number[], paperLuma = 255): number {
  if (bgSamples.length === 0) {
    return paperLuma <= SIGN_CHECK_LUMA_THRESHOLD
      ? Math.max(140, Math.round(paperLuma - 18))
      : Math.min(SIGN_CHECK_LUMA_THRESHOLD, 245);
  }
  bgSamples.sort((a, b) => a - b);
  const n = bgSamples.length;
  const median = bgSamples[Math.floor(n * 0.5)]!;
  const p10Idx = n >= 3 ? Math.max(1, Math.floor(n * 0.1)) : 0;
  const p90Idx = n >= 4 ? Math.min(n - 2, Math.floor(n * 0.9)) : n - 1;
  const bgNoise = bgSamples[p90Idx]! - bgSamples[p10Idx]!;
  return Math.max(
    140,
    bgNoise <= 4 && median >= 250
      ? Math.min(SIGN_CHECK_LUMA_THRESHOLD, Math.round(median - 10))
      : Math.min(240, Math.round(median - Math.max(18, bgNoise * 1.5))),
  );
}

/**
 * Dedicated solid-dark (luma <= 120) stroke check using contiguous run-length grid-rule exclusion ONLY.
 * Handles T-junction/corner box borders cleanly AND is immune to 5-25% gray shading (uniform OR mixed white+shaded cell edges) at 0/90/270 deg!
 */
function hasSolidDarkSignStroke(
  data: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  scaleX: number,
  scaleY: number,
  rotated90: boolean,
): boolean {
  const rw = x1 - x0;
  const rh = y1 - y0;
  const darkAt = (x: number, y: number): boolean => (data[y * width + x] ?? 255) <= SOLID_DARK_LUMA_THRESHOLD;
  const minHRun = rotated90 ? rw + Math.max(3, Math.round(rw * 0.25)) : Math.max(rw + 4, Math.round(20 * scaleX));
  const minVRun = rotated90 ? Math.max(rh + 4, Math.round(20 * scaleY)) : rh + Math.max(3, Math.round(rh * 0.25));
  const isLongDarkH = (x: number, y: number): boolean => {
    let lx = x, rx = x;
    while (lx > 0 && rx - lx + 1 < minHRun && darkAt(lx - 1, y)) lx -= 1;
    while (rx + 1 < width && rx - lx + 1 < minHRun && darkAt(rx + 1, y)) rx += 1;
    return rx - lx + 1 >= minHRun;
  };
  const isLongDarkV = (x: number, y: number): boolean => {
    let ty = y, by = y;
    while (ty > 0 && by - ty + 1 < minVRun && darkAt(x, ty - 1)) ty -= 1;
    while (by + 1 < height && by - ty + 1 < minVRun && darkAt(x, by + 1)) by += 1;
    return by - ty + 1 >= minVRun;
  };
  if (rotated90) {
    const midX0 = x0 + Math.floor(rw * 0.15);
    const midX1 = Math.max(midX0 + 1, x1 - Math.floor(rw * 0.15));
    const minDashPx = Math.max(3, Math.round(2.0 * scaleY));
    const bandW = midX1 - midX0;
    const grid = new Uint8Array(bandW * rh);
    const rowHit = new Uint8Array(rh);
    let total = 0, maxRun = 0, rows = 0;
    for (let x = midX0; x < midX1; x += 1) {
      let run = 0;
      for (let y = y0; y < y1; y += 1) {
        const hasUp = (y > y0 && darkAt(x, y - 1) && !isLongDarkH(x, y - 1)) || (y > y0 + 1 && darkAt(x, y - 2) && !isLongDarkH(x, y - 2));
        const hasDn = (y + 1 < y1 && darkAt(x, y + 1) && !isLongDarkH(x, y + 1)) || (y + 2 < y1 && darkAt(x, y + 2) && !isLongDarkH(x, y + 2));
        const isSign = darkAt(x, y) && !isLongDarkV(x, y) && (!isLongDarkH(x, y) || (hasUp && hasDn));
        if (isSign) {
          total += 1; rowHit[y - y0] = 1; grid[(y - y0) * bandW + (x - midX0)] = 1;
          if (++run > maxRun) maxRun = run;
        } else run = 0;
      }
    }
    for (let i = 0; i < rh; i += 1) if (rowHit[i] === 1) rows += 1;
    if (total >= 4 && maxRun >= minDashPx && rows >= minDashPx) return true;
    const minParen = Math.max(5, Math.round(rw * 0.45));
    for (let ry = 0; ry < rh; ry += 1) {
      let hRun = 0;
      for (let dx = 0; dx < bandW; dx += 1) {
        const hit = grid[ry * bandW + dx] === 1 || (ry + 1 < rh && grid[(ry + 1) * bandW + dx] === 1) || (ry + 2 < rh && grid[(ry + 2) * bandW + dx] === 1);
        if (hit) { if (++hRun >= minParen) return true; } else hRun = 0;
      }
    }
    return false;
  }
  const midY0 = y0 + Math.floor(rh * 0.15);
  const midY1 = Math.max(midY0 + 1, y1 - Math.floor(rh * 0.15));
  const minDashPx = Math.max(3, Math.round(2.0 * scaleX));
  const bandH = midY1 - midY0;
  const grid = new Uint8Array(rw * bandH);
  const colHit = new Uint8Array(rw);
  let total = 0, maxRun = 0, cols = 0;
  for (let y = midY0; y < midY1; y += 1) {
    const by = (y - midY0) * rw;
    let run = 0;
    for (let x = x0; x < x1; x += 1) {
      const hasL = (x > x0 && darkAt(x - 1, y) && !isLongDarkV(x - 1, y)) || (x > x0 + 1 && darkAt(x - 2, y) && !isLongDarkV(x - 2, y));
      const hasR = (x + 1 < x1 && darkAt(x + 1, y) && !isLongDarkV(x + 1, y)) || (x + 2 < x1 && darkAt(x + 2, y) && !isLongDarkV(x + 2, y));
      const isSign = darkAt(x, y) && !isLongDarkH(x, y) && (!isLongDarkV(x, y) || (hasL && hasR));
      if (isSign) {
        total += 1; colHit[x - x0] = 1; grid[by + (x - x0)] = 1;
        if (++run > maxRun) maxRun = run;
      } else run = 0;
    }
  }
  for (let i = 0; i < rw; i += 1) if (colHit[i] === 1) cols += 1;
  if (total >= 4 && maxRun >= minDashPx && cols >= minDashPx) return true;
  const minParen = Math.max(5, Math.round(rh * 0.45));
  for (let cx = 0; cx < rw; cx += 1) {
    let vRun = 0;
    for (let dy = 0; dy < bandH; dy += 1) {
      const o = dy * rw + cx;
      const hit = grid[o] === 1 || (cx + 1 < rw && grid[o + 1] === 1) || (cx + 2 < rw && grid[o + 2] === 1);
      if (hit) { if (++vRun >= minParen) return true; } else vRun = 0;
    }
  }
  return false;
}

/**
 * Checks the horizontal sign zone immediately to the left of an unsigned monetary token
 * for any unexplained sign-like ink (black or faint minus dash, or opening parenthesis)
 * that OCR or the visibility filter may have dropped.
 */
function hasUnexplainedSignInk(zone: BBox, ctx: SignZoneLumaContext): boolean {
  if (zone.w < 2 || zone.h < 2) return false;
  const rotated90 = ctx.rotationDeg === 90 || ctx.rotationDeg === 270;
  const rasterZone = unrotateBBoxFromUpright(asUprightBBox(zone), ctx.pageWidth, ctx.pageHeight, ctx.rotationDeg);
  const x0 = Math.max(0, Math.floor(rasterZone.x * ctx.scaleX));
  const y0 = Math.max(0, Math.floor(rasterZone.y * ctx.scaleY));
  // Trim 1px on the upright-right edge so the dollar sign glyph itself cannot bleed into the sign zone.
  const x1 = Math.min(ctx.luma.width, Math.ceil((rasterZone.x + rasterZone.w) * ctx.scaleX) - (rotated90 ? 0 : 1));
  const y1 = Math.min(ctx.luma.height, Math.ceil((rasterZone.y + rasterZone.h) * ctx.scaleY));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rotated90 ? (rw < 2 || rh < 3) : (rw < 3 || rh < 2)) return false;

  const { data, width, height } = ctx.luma;
  // First check solid-dark strokes (luma <= 120) with thin-grid-rule exclusion only: immune to mixed white+shaded cell edges!
  if (hasSolidDarkSignStroke(data, width, height, x0, y0, x1, y1, ctx.scaleX, ctx.scaleY, rotated90)) return true;
  // Estimate local paper/shading luma (p80 of zone pixels) BEFORE grid-rule masking so 5-10% gray shaded boxes
  // (luma <= 244) NEVER treat the entire cell as ink and erase solid black minus signs (kills Opus P1 #4)!
  const zoneSamples: number[] = [];
  for (let y = y0; y < y1; y += 1) {
    const rowOff = y * width;
    for (let x = x0; x < x1; x += 1) zoneSamples.push(data[rowOff + x] ?? 255);
  }
  zoneSamples.sort((a, b) => a - b);
  const paperLuma = zoneSamples.length > 0 ? zoneSamples[Math.floor((zoneSamples.length - 1) * 0.8)]! : 255;
  const isShadedBg = paperLuma <= SIGN_CHECK_LUMA_THRESHOLD;
  const ruleThresh = isShadedBg ? Math.max(140, Math.round(paperLuma - 24)) : SIGN_CHECK_LUMA_THRESHOLD;

  // Codex P0-1 & P0-4: On 90°/270° rotated scans, upright horizontal minus strokes are vertical in raster space (and parens horizontal).
  // Use per-row local background & shaded-fill detection so mixed white+shaded cell edges NEVER erase luma 121-200 minus signs!
  if (rotated90) {
    const rowMed = new Uint8Array(rh);
    for (let dy = 0; dy < rh; dy += 1) {
      const s: number[] = [];
      for (let x = x0; x < x1; x += 1) s.push(data[(y0 + dy) * width + x] ?? 255);
      s.sort((a, b) => a - b);
      rowMed[dy] = s[Math.floor(s.length * 0.5)] ?? 255;
    }
    const isShadedFillRow = (dy: number): boolean => {
      const m = rowMed[dy]!;
      if (m < 175 || m > SIGN_CHECK_LUMA_THRESHOLD) return false;
      let same = 0;
      for (let ny = Math.max(0, dy - 2); ny <= Math.min(rh - 1, dy + 2); ny += 1) {
        if (ny !== dy && Math.abs(rowMed[ny]! - m) <= 14) same += 1;
      }
      return same >= 2;
    };
    const isHorizBorderRow = (y: number): boolean => {
      const dy = y - y0;
      if (isShadedFillRow(dy)) return false;
      const ext = Math.max(2, Math.round(rw * 0.25));
      const leftX = Math.max(0, x0 - ext);
      const rightX = Math.min(width - 1, x1 + ext);
      if (rightX - leftX < rw + 3) return false;
      let neighborBg = 0;
      for (let ny = Math.max(0, dy - 2); ny <= Math.min(rh - 1, dy + 2); ny += 1) {
        if (ny !== dy && rowMed[ny]! > neighborBg) neighborBg = rowMed[ny]!;
      }
      if (neighborBg === 0) neighborBg = paperLuma;
      const rCut = neighborBg <= SIGN_CHECK_LUMA_THRESHOLD ? Math.max(140, Math.round(neighborBg - 18)) : ruleThresh;
      let covered = 0;
      for (let x = leftX; x <= rightX; x += 1) {
        if ((data[y * width + x] ?? 255) <= rCut) covered += 1;
      }
      return covered >= (rightX - leftX + 1) * 0.85;
    };
    const borderRow = new Uint8Array(rh);
    for (let y = y0; y < y1; y += 1) if (isHorizBorderRow(y)) borderRow[y - y0] = 1;
    const shadedVertCache = new Map<number, boolean>();
    const isShadedVertRuleCol = (x: number, thresh: number): boolean => {
      const key = (x << 9) | thresh;
      const cached = shadedVertCache.get(key);
      if (cached !== undefined) return cached;
      const ext = Math.max(8, Math.round(rh * 0.6));
      const topY = Math.max(0, y0 - ext);
      const botY = Math.min(height - 1, y1 + ext);
      if (botY - topY < Math.max(rh + 8, 22)) { shadedVertCache.set(key, false); return false; }
      let covered = 0;
      for (let y = topY; y <= botY; y += 1) if ((data[y * width + x] ?? 255) <= thresh) covered += 1;
      const hit = covered >= (botY - topY + 1) * 0.85;
      shadedVertCache.set(key, hit);
      return hit;
    };
    const isVertRuleCol = (x: number): boolean => {
      if (isShadedBg) return isShadedVertRuleCol(x, ruleThresh);
      let darkRule = 0;
      let checked = 0;
      for (let y = y0; y < y1; y += 1) {
        if (borderRow[y - y0] === 1 || isShadedFillRow(y - y0)) continue;
        checked += 1;
        const idx = y * width + x;
        if ((data[idx] ?? 255) <= SIGN_CHECK_LUMA_THRESHOLD && ctx.ruleFreeMask[idx] === 0) darkRule += 1;
      }
      return checked > 0 && darkRule >= checked * 0.7;
    };
    const leftBgOk = !isVertRuleCol(x0);
    const rightBgOk = !isVertRuleCol(x1 - 1);
    const bgSamples: number[] = [];
    for (let y = y0; y < y1; y += 1) {
      if (borderRow[y - y0] === 1 || isShadedFillRow(y - y0)) continue;
      if (leftBgOk) bgSamples.push(data[y * width + x0] ?? 255);
      if (rightBgOk) bgSamples.push(data[y * width + (x1 - 1)] ?? 255);
    }
    const contrastCutoff = computeContrastCutoff(bgSamples, paperLuma);
    const rowShaded = new Uint8Array(rh);
    const rowLocalCut = new Uint8Array(rh);
    for (let dy = 0; dy < rh; dy += 1) {
      if (isShadedFillRow(dy) || isShadedBg) {
        rowShaded[dy] = 1;
        const loc: number[] = [];
        for (let ny = Math.max(0, dy - 2); ny <= Math.min(rh - 1, dy + 2); ny += 1) {
          if (borderRow[ny] === 1) continue;
          const vL = data[(y0 + ny) * width + x0] ?? 255;
          const vR = data[(y0 + ny) * width + (x1 - 1)] ?? 255;
          if (leftBgOk && vL >= 175) loc.push(vL);
          if (rightBgOk && vR >= 175) loc.push(vR);
        }
        loc.sort((a, b) => a - b);
        const bg = loc.length > 0 ? loc[Math.floor(loc.length * 0.5)]! : rowMed[dy]!;
        rowLocalCut[dy] = Math.max(140, Math.min(240, Math.round(bg - 18)));
      }
    }
    const midX0 = x0 + Math.floor(rw * 0.15);
    const midX1 = Math.max(midX0 + 1, x1 - Math.floor(rw * 0.15));
    const minDashPx = Math.max(3, Math.round(2.0 * ctx.scaleY));
    const bandW = midX1 - midX0;
    const bandGrid = new Uint8Array(bandW * rh);
    const rowHit = new Uint8Array(rh);
    for (let x = midX0; x < midX1; x += 1) {
      const bx = x - midX0;
      for (let y = y0; y < y1; y += 1) {
        const dy = y - y0;
        if (borderRow[dy] === 1) continue;
        const idx = y * width + x;
        const v = data[idx] ?? 255;
        const isInk = rowShaded[dy] === 1
          ? v <= rowLocalCut[dy]! && !isShadedVertRuleCol(x, rowLocalCut[dy]!)
          : v <= contrastCutoff && ctx.ruleFreeMask[idx] === 1;
        if (isInk) bandGrid[dy * bandW + bx] = 1;
      }
    }
    // Bridge 1-2px horizontal border rows bisected by a vertical sign stroke on the same column!
    for (let x = midX0; x < midX1; x += 1) {
      const bx = x - midX0;
      for (let dy = 0; dy < rh; dy += 1) {
        if (borderRow[dy] !== 1) continue;
        const v = data[(y0 + dy) * width + x] ?? 255;
        const cut = rowShaded[dy] === 1 ? rowLocalCut[dy]! : contrastCutoff;
        if (v > cut) continue;
        const hasUp = (dy > 0 && bandGrid[(dy - 1) * bandW + bx] === 1) || (dy > 1 && bandGrid[(dy - 2) * bandW + bx] === 1);
        const hasDn = (dy + 1 < rh && bandGrid[(dy + 1) * bandW + bx] === 1) || (dy + 2 < rh && bandGrid[(dy + 2) * bandW + bx] === 1);
        if (hasUp && hasDn) bandGrid[dy * bandW + bx] = 1;
      }
    }
    let totalSignPx = 0, maxColRun = 0, inkRowCount = 0;
    for (let bx = 0; bx < bandW; bx += 1) {
      let run = 0;
      for (let dy = 0; dy < rh; dy += 1) {
        if (bandGrid[dy * bandW + bx] === 1) {
          totalSignPx += 1;
          rowHit[dy] = 1;
          if (++run > maxColRun) maxColRun = run;
        } else run = 0;
      }
    }
    for (let i = 0; i < rh; i += 1) if (rowHit[i] === 1) inkRowCount += 1;
    if (totalSignPx >= 4 && maxColRun >= minDashPx && inkRowCount >= minDashPx) return true;
    const minParenHoriz = Math.max(5, Math.round(rw * 0.45));
    for (let ry = 0; ry < rh; ry += 1) {
      let hRun = 0;
      for (let dx = 0; dx < bandW; dx += 1) {
        const o = ry * bandW + dx;
        const hit = bandGrid[o] === 1 || (ry + 1 < rh && bandGrid[(ry + 1) * bandW + dx] === 1) || (ry + 2 < rh && bandGrid[(ry + 2) * bandW + dx] === 1);
        if (hit) { if (++hRun >= minParenHoriz) return true; } else hRun = 0;
      }
    }
    return false;
  }
  // Upright: per-column shaded-fill detection + local background contrast so mixed white+shaded cell edges NEVER erase luma 121-200 minus signs!
  const colMed = new Uint8Array(rw);
  for (let dx = 0; dx < rw; dx += 1) {
    const s: number[] = [];
    for (let y = y0; y < y1; y += 1) s.push(data[y * width + (x0 + dx)] ?? 255);
    s.sort((a, b) => a - b);
    colMed[dx] = s[Math.floor(s.length * 0.5)] ?? 255;
  }
  const isShadedFillCol = (dx: number): boolean => {
    const m = colMed[dx]!;
    if (m < 175 || m > SIGN_CHECK_LUMA_THRESHOLD) return false;
    let same = 0;
    for (let nx = Math.max(0, dx - 2); nx <= Math.min(rw - 1, dx + 2); nx += 1) {
      if (nx !== dx && Math.abs(colMed[nx]! - m) <= 14) same += 1;
    }
    return same >= 2;
  };
  const isVerticalBorderCol = (x: number): boolean => {
    const dx = x - x0;
    if (isShadedFillCol(dx)) return false;
    const ext = Math.max(2, Math.round(rh * 0.25));
    const topY = Math.max(0, y0 - ext);
    const botY = Math.min(height - 1, y1 + ext);
    if (botY - topY < rh + 3) return false;
    let neighborBg = 0;
    for (let nx = Math.max(0, dx - 2); nx <= Math.min(rw - 1, dx + 2); nx += 1) {
      if (nx !== dx && colMed[nx]! > neighborBg) neighborBg = colMed[nx]!;
    }
    if (neighborBg === 0) neighborBg = paperLuma;
    const cCut = neighborBg <= SIGN_CHECK_LUMA_THRESHOLD ? Math.max(140, Math.round(neighborBg - 18)) : ruleThresh;
    let covered = 0;
    for (let y = topY; y <= botY; y += 1) {
      if ((data[y * width + x] ?? 255) <= cCut) covered += 1;
    }
    return covered >= (botY - topY + 1) * 0.85;
  };
  const borderCol = new Uint8Array(rw);
  for (let x = x0; x < x1; x += 1) {
    if (isVerticalBorderCol(x)) borderCol[x - x0] = 1;
  }

  const shadedHorizCache = new Map<number, boolean>();
  const isShadedHorizRuleRow = (y: number, thresh: number): boolean => {
    const key = (y << 9) | thresh;
    const cached = shadedHorizCache.get(key);
    if (cached !== undefined) return cached;
    const ext = Math.max(8, Math.round(rw * 0.6));
    const leftX = Math.max(0, x0 - ext);
    const rightX = Math.min(width - 1, x1 + ext);
    if (rightX - leftX < Math.max(rw + 8, 22)) { shadedHorizCache.set(key, false); return false; }
    let covered = 0;
    for (let x = leftX; x <= rightX; x += 1) if ((data[y * width + x] ?? 255) <= thresh) covered += 1;
    const hit = covered >= (rightX - leftX + 1) * 0.85;
    shadedHorizCache.set(key, hit);
    return hit;
  };
  const isHorizRuleRow = (y: number): boolean => {
    if (isShadedBg) return isShadedHorizRuleRow(y, ruleThresh);
    let darkRule = 0;
    let checked = 0;
    for (let x = x0; x < x1; x += 1) {
      if (borderCol[x - x0] === 1 || isShadedFillCol(x - x0)) continue;
      checked += 1;
      const idx = y * width + x;
      if ((data[idx] ?? 255) <= SIGN_CHECK_LUMA_THRESHOLD && ctx.ruleFreeMask[idx] === 0) darkRule += 1;
    }
    return checked > 0 && darkRule >= checked * 0.7;
  };
  const topBgOk = !isHorizRuleRow(y0);
  const botBgOk = !isHorizRuleRow(y1 - 1);

  const bgSamples: number[] = [];
  for (let x = x0; x < x1; x += 1) {
    if (borderCol[x - x0] === 1 || isShadedFillCol(x - x0)) continue;
    if (topBgOk) bgSamples.push(data[y0 * width + x] ?? 255);
    if (botBgOk) bgSamples.push(data[(y1 - 1) * width + x] ?? 255);
  }
  const contrastCutoff = computeContrastCutoff(bgSamples, paperLuma);
  const colShaded = new Uint8Array(rw);
  const colLocalCut = new Uint8Array(rw);
  for (let dx = 0; dx < rw; dx += 1) {
    if (isShadedFillCol(dx) || isShadedBg) {
      colShaded[dx] = 1;
      const loc: number[] = [];
      for (let nx = Math.max(0, dx - 2); nx <= Math.min(rw - 1, dx + 2); nx += 1) {
        if (borderCol[nx] === 1) continue;
        const vT = data[y0 * width + (x0 + nx)] ?? 255;
        const vB = data[(y1 - 1) * width + (x0 + nx)] ?? 255;
        if (topBgOk && vT >= 175) loc.push(vT);
        if (botBgOk && vB >= 175) loc.push(vB);
      }
      loc.sort((a, b) => a - b);
      const bg = loc.length > 0 ? loc[Math.floor(loc.length * 0.5)]! : colMed[dx]!;
      colLocalCut[dx] = Math.max(140, Math.min(240, Math.round(bg - 18)));
    }
  }

  // Scan the vertical middle band (where minus signs and parens live) for a contiguous sign stroke.
  const midY0 = y0 + Math.floor(rh * 0.15);
  const midY1 = Math.max(midY0 + 1, y1 - Math.floor(rh * 0.15));
  const minDashWidthPx = Math.max(3, Math.round(2.0 * ctx.scaleX));
  let totalSignPx = 0;
  let maxRowRun = 0;
  let inkColCount = 0;
  const colHit = new Uint8Array(rw);

  const bandH = midY1 - midY0;
  const bandGrid = new Uint8Array(rw * bandH);
  for (let y = midY0; y < midY1; y += 1) {
    const row = y * width;
    const by = (y - midY0) * rw;
    for (let x = x0; x < x1; x += 1) {
      const dx = x - x0;
      if (borderCol[dx] === 1) continue;
      const idx = row + x;
      const v = data[idx] ?? 255;
      const isInk = colShaded[dx] === 1
        ? v <= colLocalCut[dx]! && !isShadedHorizRuleRow(y, colLocalCut[dx]!)
        : v <= contrastCutoff && ctx.ruleFreeMask[idx] === 1;
      if (isInk) bandGrid[by + dx] = 1;
    }
  }
  // Bridge 1-2px vertical border columns bisected by a horizontal sign stroke on the same row!
  for (let y = midY0; y < midY1; y += 1) {
    const row = y * width;
    const by = (y - midY0) * rw;
    for (let dx = 0; dx < rw; dx += 1) {
      if (borderCol[dx] !== 1) continue;
      const v = data[row + x0 + dx] ?? 255;
      const cut = colShaded[dx] === 1 ? colLocalCut[dx]! : contrastCutoff;
      if (v > cut) continue;
      const hasL = (dx > 0 && bandGrid[by + dx - 1] === 1) || (dx > 1 && bandGrid[by + dx - 2] === 1);
      const hasR = (dx + 1 < rw && bandGrid[by + dx + 1] === 1) || (dx + 2 < rw && bandGrid[by + dx + 2] === 1);
      if (hasL && hasR) bandGrid[by + dx] = 1;
    }
  }
  for (let dy = 0; dy < bandH; dy += 1) {
    const by = dy * rw;
    let run = 0;
    for (let dx = 0; dx < rw; dx += 1) {
      if (bandGrid[by + dx] === 1) {
        totalSignPx += 1;
        colHit[dx] = 1;
        if (++run > maxRowRun) maxRowRun = run;
      } else run = 0;
    }
  }
  for (let i = 0; i < rw; i += 1) {
    if (colHit[i] === 1) inkColCount += 1;
  }

  // 1. Minus sign: contiguous horizontal stroke >= 2pt wide (>= 3px) and >= 4 pixels total.
  if (totalSignPx >= 4 && maxRowRun >= minDashWidthPx && inkColCount >= minDashWidthPx) {
    return true;
  }
  const minParenVert = Math.max(5, Math.round(rh * 0.45));
  for (let cx = 0; cx < rw; cx += 1) {
    let vertRun = 0;
    for (let dy = 0; dy < bandH; dy += 1) {
      const o = dy * rw + cx;
      const hit = bandGrid[o] === 1 || (cx + 1 < rw && bandGrid[o + 1] === 1) || (cx + 2 < rw && bandGrid[o + 2] === 1);
      if (hit) { if (++vertRun >= minParenVert) return true; } else vertRun = 0;
    }
  }
  return false;
}

function tokenSource(tok: PageToken): 'native' | 'widget' | 'ocr' {
  if (tok.provenance === 'ocr') return 'ocr';
  if (tok.provenance === 'annot') return 'widget';
  return 'native';
}

function tokSize(t: PageToken): number {
  return Math.max(t.h, 6);
}

function buildCanonicalSignedText(
  rawMagnitudeText: string,
  cents: number,
  style: 'minus' | 'paren' | undefined,
  hasDetachedDollar = false,
): string {
  const trimmed = rawMagnitudeText.trim();
  if (cents < 0) {
    const norm = normalizeTextDashesAndMasks(trimmed);
    const hasBalancedParens = (norm.startsWith('(') || norm.startsWith('$(')) && norm.endsWith(')');
    if ((norm.startsWith('-') || norm.startsWith('$-') || hasBalancedParens) && (!hasDetachedDollar || norm.includes('$'))) {
      return norm;
    }
    if (norm.endsWith('-')) {
      const body = norm.slice(0, -1).trim();
      return `-${hasDetachedDollar && !body.includes('$') ? '$' : ''}${body}`;
    }
    let core = norm;
    if (core.startsWith('$(')) core = `$${core.slice(2)}`;
    else if (core.startsWith('(')) core = core.slice(1);
    else if (core.startsWith('$-')) core = `$${core.slice(2)}`;
    else if (core.startsWith('-')) core = core.slice(1);
    if (core.endsWith(')')) core = core.slice(0, -1);
    core = core.trim();
    if (hasDetachedDollar && !core.includes('$')) core = `$${core}`;
    return style === 'paren' ? `(${core})` : `-${core}`;
  }
  return hasDetachedDollar && !trimmed.includes('$') ? `$${trimmed}` : trimmed;
}

export function isPartialParenAmount(s: string, ocrUsed: boolean): boolean {
  const mOpen = /^(?:\(\$?|\$\()(.+)$/.exec(s);
  if (mOpen?.[1] !== undefined && !s.endsWith(')')) {
    return parseMoneyToken(s.startsWith('$(') || s.startsWith('($') ? `$${mOpen[1]}` : mOpen[1], ocrUsed) !== null;
  }
  if (s.endsWith(')') && !s.startsWith('(') && !s.startsWith('$(')) {
    return parseMoneyToken(s.slice(0, -1), ocrUsed) !== null;
  }
  return false;
}

type FollowingAmountClass =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsigned'; readonly lead: PageToken }
  | { readonly kind: 'signedOrPartial'; readonly lead: PageToken };

/** Single unified 3-token lookahead after a detached '-' (distinguishes unsigned, signed/partial, and absent amounts). */
function classifyFollowingAmount(
  tokens: readonly PageToken[],
  startIdx: number,
  ocrUsed: boolean,
): FollowingAmountClass {
  const first = tokens[startIdx];
  if (first === undefined) return { kind: 'none' };
  let sawSign = false;
  let sawCurrency = false;
  for (let offset = 0; offset < 3 && startIdx + offset < tokens.length; offset += 1) {
    const cur = tokens[startIdx + offset]!;
    if (offset > 0) {
      const prev = tokens[startIdx + offset - 1]!;
      const maxStep = prev.str.trim() === '$' ? Math.max(tokSize(prev) * 8.0, 80) : Math.max(tokSize(prev) * 3.0, 32);
      if (cur.x - (prev.x + prev.w) > maxStep) return { kind: 'none' };
    }
    const p = parseMoneyToken(cur.str, ocrUsed);
    if (p !== null) {
      return p.inlineSign === 'none' && !sawSign
        ? { kind: 'unsigned', lead: first }
        : { kind: 'signedOrPartial', lead: first };
    }
    const s = normalizeTextDashesAndMasks(cur.str.trim());
    if (isPartialParenAmount(s, ocrUsed)) return { kind: 'signedOrPartial', lead: first };
    if (s === '$') { sawCurrency = true; continue; }
    if (DETACHED_OPEN_PAREN_RE.test(s) || DETACHED_MINUS_RE.test(s) || DETACHED_PLUS_RE.test(s)) {
      sawSign = true;
      continue;
    }
    if ((sawCurrency || sawSign) && /^\d+(?:,\d{3})*(?:\.\d{1,2})?$/.test(s)) {
      return sawSign ? { kind: 'signedOrPartial', lead: first } : { kind: 'unsigned', lead: first };
    }
    return { kind: 'none' };
  }
  return { kind: 'none' };
}

/**
 * Extracts signed `AmountRead` entries for every monetary amount on a page.
 * Pairs detached sign tokens (`-`, `(`, `)`, `+`) on the same row and inspects the
 * left sign zone for unexplained sign ink whenever a `SignZoneLumaContext` is available.
 */
export function extractPageAmountReads(
  page: PageData,
  lumaCtx?: SignZoneLumaContext,
  opts?: { readonly includeInvisibleText?: boolean; readonly extraWidgetTokens?: readonly PageToken[] },
): readonly AmountRead[] {
  const includeInvisible = opts?.includeInvisibleText === true;
  const widgetTokens = opts?.extraWidgetTokens ?? page.explainedWidgetTokens ?? [];
  const widgetIdxSet = new Set(widgetTokens.map((t) => t.tokenIndex));

  const visible = page.tokens.filter(
    (t) =>
      (t.provenance !== 'annot' || widgetIdxSet.has(t.tokenIndex)) &&
      (includeInvisible || t.invisibleText !== true) &&
      t.occludedByLaterPaint !== true &&
      t.x + t.w > 0 &&
      t.y + t.h > 0 &&
      t.x < page.width &&
      t.y < page.height &&
      t.str.trim().length > 0,
  );
  const lines = groupTokensIntoLines(visible);
  const reads: AmountRead[] = [];

  for (const line of lines) {
    const consumedSignTokens = new Set<number>();
    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i]!;
      let parsed = parseMoneyToken(tok.str, page.ocrUsed);
      let unclosedInlineParen = false;
      let trailingInlineCloseParen = false;
      if (parsed === null) {
        const tNorm = normalizeTextDashesAndMasks(tok.str.trim());
        const mOpen = /^(?:\(\$?|\$\()(.+)$/.exec(tNorm);
        if (mOpen?.[1] !== undefined && !tNorm.endsWith(')')) {
          const inner = parseMoneyToken(tNorm.startsWith('$(') || tNorm.startsWith('($') ? `$${mOpen[1]}` : mOpen[1], page.ocrUsed);
          if (inner !== null && inner.inlineSign === 'none') {
            parsed = inner;
            unclosedInlineParen = true;
          }
        } else if (tNorm.endsWith(')') && !tNorm.startsWith('(') && !tNorm.startsWith('$(')) {
          // Opus P1-1: split "( 1,250.00)" where ')' is glued onto the numeric token!
          const inner = parseMoneyToken(tNorm.slice(0, -1), page.ocrUsed);
          if (inner !== null && inner.inlineSign === 'none') {
            parsed = inner;
            trailingInlineCloseParen = true;
          }
        } else if (/^\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?$|^\d+(?:\.\d{1,2})?$/.test(tNorm) && i > 0) {
          // Detached '$' (or '-$'/'$-') followed by bare integer (e.g. "$ 500" or "- $ [40pt] 500"): match lookahead semantics consistently!
          const left = line.tokens[i - 1]!;
          const leftTrim = normalizeTextDashesAndMasks(left.str.trim());
          const gap = tok.x - (left.x + left.w);
          const left2 = i > 1 ? line.tokens[i - 2] : undefined;
          const left2IsSign = left2 !== undefined && !consumedSignTokens.has(left2.tokenIndex) && (DETACHED_MINUS_RE.test(normalizeTextDashesAndMasks(left2.str.trim())) || DETACHED_OPEN_PAREN_RE.test(normalizeTextDashesAndMasks(left2.str.trim())));
          const maxBareGap = leftTrim === '$' && !left2IsSign ? Math.max(tokSize(tok) * 3.0, 32) : Math.max(tokSize(tok) * 8.0, 80);
          if (!consumedSignTokens.has(left.tokenIndex) && (leftTrim === '$' || (DETACHED_MINUS_RE.test(leftTrim) && leftTrim.includes('$'))) && gap >= -2 && gap <= maxBareGap) {
            parsed = parseMoneyToken(`$${tNorm}`, page.ocrUsed);
          }
        }
      }
      if (parsed === null) continue;

      const tSize = tokSize(tok);
      const glyphTokens: PageToken[] = [tok];
      let signKind = parsed.inlineSign;
      let signStyle = parsed.style;
      const signMarkKeys: string[] = [];
      let ambiguousSignMark = false;
      let ambiguousZone: BBox | undefined;

      if (unclosedInlineParen) {
        const next = i + 1 < line.tokens.length ? line.tokens[i + 1] : undefined;
        const nextGap = next !== undefined ? next.x - (tok.x + tok.w) : Infinity;
        if (next !== undefined && !consumedSignTokens.has(next.tokenIndex) && DETACHED_CLOSE_PAREN_RE.test(next.str.trim()) && nextGap <= Math.max(tSize * 1.5, 16)) {
          signKind = 'negative';
          signStyle = 'paren';
          glyphTokens.push(next);
          consumedSignTokens.add(next.tokenIndex);
          signMarkKeys.push(tokKey(page.pageIndex, tok.tokenIndex), tokKey(page.pageIndex, next.tokenIndex));
        } else {
          ambiguousSignMark = true;
          ambiguousZone = bboxFromToken(tok);
        }
      }

      // Attach immediate detached '$' to the left (up to 32pt accounting column gap: "$ 1,250.00", "- $ 20.00", or "$ (500.00 )").
      let leadIdx = i;
      if (!tok.str.includes('$') && leadIdx > 0) {
        const left = line.tokens[leadIdx - 1]!;
        const gap = tok.x - (left.x + left.w);
        if (!consumedSignTokens.has(left.tokenIndex) && left.str.trim() === '$' && gap >= -2 && gap <= Math.max(tSize * 3.0, 32)) {
          glyphTokens.unshift(left);
          leadIdx -= 1;
        }
      }

      if (trailingInlineCloseParen) {
        const leadTok = glyphTokens[0]!;
        const prev = leadIdx > 0 ? line.tokens[leadIdx - 1] : undefined;
        const prev2 = leadIdx > 1 ? line.tokens[leadIdx - 2] : undefined;
        const maxSignGap = Math.max(tSize * 2.6, 26);
        const gap = prev !== undefined ? leadTok.x - (prev.x + prev.w) : Infinity;
        const boundToEarlierWord =
          prev !== undefined &&
          prev2 !== undefined &&
          /\p{L}$/u.test(prev2.str.trim()) &&
          gap > 10 &&
          prev.x - (prev2.x + prev2.w) < gap * 0.4;
        if (prev !== undefined && !consumedSignTokens.has(prev.tokenIndex) && DETACHED_OPEN_PAREN_RE.test(prev.str.trim()) && gap >= -2 && gap <= maxSignGap && !boundToEarlierWord) {
          signKind = 'negative';
          signStyle = 'paren';
          glyphTokens.unshift(prev);
          consumedSignTokens.add(prev.tokenIndex);
          signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex), tokKey(page.pageIndex, tok.tokenIndex));
        } else {
          // Unmatched trailing ')' (wide gap > 26pt, Adjusted (, or missing '(') -> NEVER drop or read positive!
          ambiguousSignMark = true;
          ambiguousZone = bboxFromToken(tok);
        }
      }

      if (signKind !== 'none') {
        if (signMarkKeys.length === 0) signMarkKeys.push(tokKey(page.pageIndex, tok.tokenIndex));
      } else if (!ambiguousSignMark) {
        // Check detached sign token immediately to the left (up to 26pt normal; wide gap or unpaired '(' -> unresolvedSign!).
        const leadTok = glyphTokens[0]!;
        const prev = leadIdx > 0 ? line.tokens[leadIdx - 1] : undefined;
        const prev2 = leadIdx > 1 ? line.tokens[leadIdx - 2] : undefined;
        const maxSignGap = Math.max(tSize * 2.6, 26);
        const maxAmbiguousGap = Math.max(tSize * 5.5, 55);
        if (prev !== undefined && !consumedSignTokens.has(prev.tokenIndex)) {
          const gap = leadTok.x - (prev.x + prev.w);
          const prevTrim = normalizeTextDashesAndMasks(prev.str.trim());
          const isOpenParen = DETACHED_OPEN_PAREN_RE.test(prevTrim);
          // Opening '(' and currency-bearing '-$'/'$-' NEVER bind to an earlier word (kills Opus P1 & Codex P0-1)!
          const boundToEarlierWord =
            !isOpenParen &&
            !prevTrim.includes('$') &&
            prev2 !== undefined &&
            /\p{L}$/u.test(prev2.str.trim()) &&
            gap > 10 &&
            prev.x - (prev2.x + prev2.w) < gap * 0.4;
          if (gap >= -2 && gap <= maxSignGap && !boundToEarlierWord) {
            if (DETACHED_MINUS_RE.test(prevTrim)) {
              signKind = 'negative';
              signStyle = 'minus';
              glyphTokens.unshift(prev);
              consumedSignTokens.add(prev.tokenIndex);
              signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex));
            } else if (isOpenParen) {
              const next = i + 1 < line.tokens.length ? line.tokens[i + 1] : undefined;
              const nextGap = next !== undefined ? next.x - (tok.x + tok.w) : Infinity;
              if (next !== undefined && !consumedSignTokens.has(next.tokenIndex) && DETACHED_CLOSE_PAREN_RE.test(next.str.trim()) && nextGap <= Math.max(tSize * 1.5, 16)) {
                signKind = 'negative';
                signStyle = 'paren';
                glyphTokens.unshift(prev);
                glyphTokens.push(next);
                consumedSignTokens.add(prev.tokenIndex);
                consumedSignTokens.add(next.tokenIndex);
                signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex), tokKey(page.pageIndex, next.tokenIndex));
              } else {
                // Opus P1-3 & Codex P0-5: Unpaired '(' left of amount -> NEVER silently read as positive!
                glyphTokens.unshift(prev);
                consumedSignTokens.add(prev.tokenIndex);
                ambiguousSignMark = true;
                ambiguousZone = bboxFromToken(prev);
              }
            } else if (DETACHED_PLUS_RE.test(prevTrim)) {
              signKind = 'positive';
              glyphTokens.unshift(prev);
              consumedSignTokens.add(prev.tokenIndex);
              signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex));
            }
          } else if (
            gap >= -2 &&
            ((DETACHED_MINUS_RE.test(prevTrim) &&
              gap <= (prevTrim.includes('$') ? Math.max(tSize * 8, 80) : maxAmbiguousGap)) ||
              (isOpenParen && gap <= Math.max(tSize * 12, 120)))
          ) {
            // Covers BOTH wide-gap signs AND bare '-' after a word within 11..55pt (e.g. "Loss - [15pt] 1,250.00")!
            glyphTokens.unshift(prev);
            consumedSignTokens.add(prev.tokenIndex);
            ambiguousSignMark = true;
            ambiguousZone = bboxFromToken(prev);
          } else if (prevTrim === '$' && gap > maxSignGap && gap <= Math.max(tSize * 8, 80) && prev2 !== undefined && !consumedSignTokens.has(prev2.tokenIndex)) {
            // Opus P1 & Codex P0-4: "- $ [33..80pt] 1,250.00" or "( $ [33..80pt] 1,250.00" -> unresolvedSign!
            const prev2Trim = normalizeTextDashesAndMasks(prev2.str.trim());
            const gapToDollar = prev.x - (prev2.x + prev2.w);
            if (gapToDollar >= -2 && gapToDollar <= maxSignGap && (DETACHED_MINUS_RE.test(prev2Trim) || DETACHED_OPEN_PAREN_RE.test(prev2Trim))) {
              glyphTokens.unshift(prev2, prev);
              consumedSignTokens.add(prev2.tokenIndex);
              consumedSignTokens.add(prev.tokenIndex);
              ambiguousSignMark = true;
              ambiguousZone = bboxFromToken(prev2);
            }
          }
        }
        // Opus P0-1 & Codex P0-5: ANY unconsumed detached ')' right after an unsigned amount (up to 40pt)
        // -> ALWAYS unresolvedSign (ambiguous_sign_mark), NEVER silently positive!
        if (signKind === 'none' && !ambiguousSignMark && i + 1 < line.tokens.length) {
          const next = line.tokens[i + 1]!;
          const nextGap = next.x - (tok.x + tok.w);
          if (!consumedSignTokens.has(next.tokenIndex) && DETACHED_CLOSE_PAREN_RE.test(next.str.trim()) && nextGap >= -2 && nextGap <= Math.max(tSize * 4.0, 40)) {
            glyphTokens.push(next);
            consumedSignTokens.add(next.tokenIndex);
            ambiguousSignMark = true;
            ambiguousZone = bboxFromToken(next);
          }
        }
        // Check trailing detached minus (accounting style: "$1,250.00 -") with exclusive ownership (geometry-derived tokSize for exact audit/prepare parity!):
        if (signKind === 'none' && !ambiguousSignMark && i + 1 < line.tokens.length) {
          const next = line.tokens[i + 1]!;
          const nextGap = next.x - (tok.x + tok.w);
          const maxTrailGap = Math.max(tSize * 1.4, 14);
          const maxTrailAmbigGap = Math.max(tSize * 4.0, 40);
          if (!consumedSignTokens.has(next.tokenIndex) && nextGap >= -2 && nextGap <= maxTrailAmbigGap && /^-$/.test(normalizeTextDashesAndMasks(next.str.trim()))) {
            const afterClass = classifyFollowingAmount(line.tokens, i + 2, page.ocrUsed);
            const afterLead = afterClass.kind === 'unsigned' ? afterClass.lead : undefined;
            const gapToAfter = afterLead !== undefined ? afterLead.x - (next.x + next.w) : Infinity;
            const afterLeadInSignRange =
              afterLead !== undefined && gapToAfter <= Math.max(tokSize(afterLead) * 4.0, 40);
            const nextAnyTok = line.tokens[i + 2];
            const gapToNextAny = afterClass.kind !== 'none' ? afterClass.lead.x - (next.x + next.w) : Infinity;
            const gapToNextWord = nextAnyTok !== undefined ? nextAnyTok.x - (next.x + next.w) : Infinity;
            const nextIsSameSegProse =
              afterClass.kind === 'none' &&
              nextAnyTok !== undefined &&
              /^\p{L}/u.test(nextAnyTok.str.trim()) &&
              gapToNextWord <= Math.max(Math.min(tokSize(next), tSize) * 1.8, 18);
            const hugsAmountBeforeProse =
              nextGap <= Math.max(tSize * 0.38, 2.5) &&
              gapToNextWord >= Math.max(nextGap * 2.5, tSize * 0.5);
            const afterSignedNear = afterClass.kind === 'signedOrPartial' && gapToNextAny <= Math.max(tSize * 4.0, 40);
            const tightlyBoundTrailing =
              nextGap <= Math.max(tSize * 0.4, 4) && gapToNextAny >= Math.max(nextGap * 3, 8);
            if (!afterLeadInSignRange || tightlyBoundTrailing) {
              if (nextGap <= maxTrailGap && (!afterSignedNear || tightlyBoundTrailing) && (!nextIsSameSegProse || hugsAmountBeforeProse)) {
                signKind = 'negative';
                signStyle = 'minus';
                glyphTokens.push(next);
                consumedSignTokens.add(next.tokenIndex);
                signMarkKeys.push(tokKey(page.pageIndex, next.tokenIndex));
              } else {
                // Detached trailing '-' in (14pt, 40pt], dash before signed/partial amount, or ambiguous prose dash -> unresolvedSign!
                glyphTokens.push(next);
                consumedSignTokens.add(next.tokenIndex);
                ambiguousSignMark = true;
                ambiguousZone = bboxFromToken(next);
              }
            }
          }
        }
      }

      const leftmost = glyphTokens[0]!;
      const leftNeighborIdx = line.tokens.indexOf(leftmost) - 1;
      const leftNeighbor = leftNeighborIdx >= 0 ? line.tokens[leftNeighborIdx] : undefined;
      // Codex P1-2: When an unattached wide-gap '$' sits to the left (within 80pt), scan the ENTIRE gap between '$' and digits!
      const wideDollarLeft =
        leftNeighbor !== undefined &&
        leftNeighbor.str.trim() === '$' &&
        leftmost.x - (leftNeighbor.x + leftNeighbor.w) <= 80;
      const maxZoneW = Math.max(tok.h * 2.5, 24);
      const minX = wideDollarLeft
        ? Math.max(0, leftNeighbor.x + leftNeighbor.w + 1.0)
        : Math.max(0, leftmost.x - maxZoneW, leftNeighbor !== undefined ? leftNeighbor.x + leftNeighbor.w + 1.5 : 0);
      const signZone: BBox = {
        x: minX,
        y: leftmost.y,
        w: Math.max(0, leftmost.x - minX),
        h: leftmost.h,
      };
      // Codex P0-6: When a detached '$' sits to the left of the numeric token with a gap, inspect the gap BETWEEN '$' and digits too!
      const innerDollarZone: BBox | undefined =
        leftmost !== tok && tok.x - (leftmost.x + leftmost.w) >= 3
          ? { x: leftmost.x + leftmost.w + 0.5, y: tok.y, w: Math.max(0, tok.x - (leftmost.x + leftmost.w) - 0.5), h: tok.h }
          : undefined;
      // Codex P1-2: Check a narrow trailing right zone for drawn accounting minus/paren ink that OCR/text-layer missed.
      const rightmost = glyphTokens[glyphTokens.length - 1]!;
      const rightNeighborIdx = line.tokens.indexOf(rightmost) + 1;
      const rightNeighbor = rightNeighborIdx < line.tokens.length ? line.tokens[rightNeighborIdx] : undefined;
      const trailX = rightmost.x + rightmost.w + 1.5;
      const maxTrailRight = Math.min(
        page.width,
        trailX + Math.max(tok.h * 2.2, 22),
        rightNeighbor !== undefined ? rightNeighbor.x - 1.5 : page.width,
      );
      const trailingSignZone: BBox | undefined =
        maxTrailRight - trailX >= 3 ? { x: trailX, y: rightmost.y, w: maxTrailRight - trailX, h: rightmost.h } : undefined;

      const glyphKeys = glyphTokens.map((t) => tokKey(page.pageIndex, t.tokenIndex)) as [string, ...string[]];
      const coreBBox = bboxFromToken(tok);
      const fullBBox = glyphTokens.length === 1 ? coreBBox : bboxUnion(glyphTokens.map(bboxFromToken));

      if (ambiguousSignMark) {
        reads.push({
          kind: 'unresolvedSign',
          page: page.pageIndex,
          magnitudeCents: parsed.magnitudeCents,
          zone: ambiguousZone ?? signZone,
          bbox: fullBBox,
          coreBBox,
          glyphKeys,
          reason: 'ambiguous_sign_mark',
        });
        continue;
      }

      const unexplainedZone =
        signKind === 'none' && lumaCtx !== undefined
          ? hasUnexplainedSignInk(signZone, lumaCtx)
            ? signZone
            : innerDollarZone !== undefined && hasUnexplainedSignInk(innerDollarZone, lumaCtx)
              ? innerDollarZone
              : trailingSignZone !== undefined && hasUnexplainedSignInk(trailingSignZone, lumaCtx)
                ? trailingSignZone
                : undefined
          : undefined;
      if (unexplainedZone !== undefined) {
        reads.push({
          kind: 'unresolvedSign',
          page: page.pageIndex,
          magnitudeCents: parsed.magnitudeCents,
          zone: unexplainedZone,
          bbox: fullBBox,
          coreBBox,
          glyphKeys,
          reason: 'unexplained_sign_ink',
        });
        continue;
      }

      const signedVal = signKind === 'negative' ? -parsed.magnitudeCents : parsed.magnitudeCents;
      const sign: AmountSignEvidence =
        signKind === 'negative'
          ? { kind: 'negative', style: signStyle ?? 'minus', marks: signMarkKeys as [string, ...string[]] }
          : signKind === 'positive'
            ? { kind: 'positive', marks: signMarkKeys as [string, ...string[]] }
            : { kind: 'blankZone', checkedZone: signZone };

      const hasDetachedDollar = !tok.str.includes('$') && glyphTokens.some((g) => g.str.includes('$'));
      const amount: DisplayedAmount = Object.freeze({
        id: asAmountId(page.pageIndex, tok.tokenIndex),
        page: page.pageIndex,
        cents: asSignedCents(signedVal),
        sign: Object.freeze(sign),
        glyphs: Object.freeze(glyphKeys) as readonly [string, ...string[]],
        bbox: Object.freeze(fullBBox),
        coreBBox: Object.freeze(coreBBox),
        text: buildCanonicalSignedText(tok.str, signedVal, signStyle, hasDetachedDollar),
        source: tokenSource(tok),
      });
      reads.push(Object.freeze({ kind: 'amount', amount }));
    }
  }

  return Object.freeze(reads);
}

export type SurvivingAmountEntry =
  | { readonly kind: 'amount'; readonly read: DisplayedAmount; readonly tokens: readonly SurvivingToken[] }
  | { readonly kind: 'unresolvedSign'; readonly unresolved: UnresolvedSignAmount; readonly tokens: readonly SurvivingToken[] };

/** Canonical signed amount extraction over surviving audited tokens (shared by prepare.ts — single sign parser!). */
export function extractSurvivingAmountReads(
  tokens: readonly SurvivingToken[],
  pageIndex: number,
  width: number,
  height: number,
  ocrUsedOverride?: boolean,
): readonly SurvivingAmountEntry[] {
  const byId = new Map(tokens.map((t) => [t.id, t]));
  const pageData: PageData = {
    pageIndex, width, height, rawCharCount: 0, isImageOnly: false,
    ocrUsed: ocrUsedOverride ?? tokens.some((t) => t.source === 'ocr'),
    tokens: tokens.map((t) => ({
      str: t.text, x: t.rect.x, y: t.rect.y, w: t.rect.w, h: t.rect.h,
      fontSize: Math.max(t.rect.h, 6), page: pageIndex, tokenIndex: t.id,
      provenance: t.source === 'ocr' ? 'ocr' : 'text',
    })),
  };
  const out: SurvivingAmountEntry[] = [];
  for (const ar of extractPageAmountReads(pageData)) {
    const keys = ar.kind === 'amount' ? ar.amount.glyphs : ar.glyphKeys;
    const matched = keys
      .map((k) => byId.get(Number(k.split(':')[1])))
      .filter((t): t is SurvivingToken => t !== undefined);
    if (matched.length === 0) continue;
    if (ar.kind === 'amount') out.push({ kind: 'amount', read: ar.amount, tokens: matched });
    else out.push({ kind: 'unresolvedSign', unresolved: ar, tokens: matched });
  }
  return out;
}

/**
 * Reconciles frozen input `AmountRead` obligations against output `AmountRead` observations
 * by POSITIONAL identity FIRST (global nearest 1-to-1 match within tight row/column bounds,
 * regardless of magnitude or sign) and exact signed cents SECOND, so adjacent rows can NEVER
 * trade signs or magnitudes (kills Codex P0-6 & P0-01).
 */
export function reconcileDisplayedAmounts(
  inputReads: readonly AmountRead[],
  outputReads: readonly AmountRead[],
  burnedKeys: ReadonlySet<string>,
  occludedKeys?: ReadonlySet<string>,
): AmountReconciliationResult {
  const unresolvedSigns: UnresolvedSignAmount[] = [];
  const mismatches: { readonly input: DisplayedAmount; readonly reason: 'burned' | 'missing' | 'sign_mismatch' }[] = [];
  // Codex P1-3: Keep output unresolvedSign entries as positional blockers so an input amount can NEVER
  // skip a corrupted/unresolved output at its own row and borrow an adjacent row's amount!
  const outSlots: readonly (
    | { readonly kind: 'amount'; readonly amount: DisplayedAmount; readonly page: number; readonly coreBBox: BBox }
    | { readonly kind: 'unresolvedSign'; readonly unresolved: UnresolvedSignAmount; readonly page: number; readonly coreBBox: BBox }
  )[] = outputReads.map((r) =>
    r.kind === 'amount'
      ? { kind: 'amount', amount: r.amount, page: r.amount.page, coreBBox: r.amount.coreBBox }
      : { kind: 'unresolvedSign', unresolved: r, page: r.page, coreBBox: r.coreBBox },
  );

  let expected = 0;
  let preserved = 0;
  const activeInputs: DisplayedAmount[] = [];

  for (const read of inputReads) {
    if (read.kind === 'unresolvedSign') {
      const wasBurned = read.glyphKeys.every((k) => burnedKeys.has(k));
      if (!wasBurned) { expected += 1; unresolvedSigns.push(read); }
      continue;
    }
    const amt = read.amount;
    expected += 1;
    if (amt.glyphs.some((k) => burnedKeys.has(k) || occludedKeys?.has(k) === true)) {
      mismatches.push({ input: amt, reason: 'burned' });
      continue;
    }
    activeInputs.push(amt);
  }

  // Build all positionally valid (inputIdx, outputSlotIdx) pairs using NUMBER-CORE BBOX (sign-invariant!).
  const pairs: { readonly i: number; readonly j: number; readonly dist: number }[] = [];
  for (let i = 0; i < activeInputs.length; i += 1) {
    const amt = activeInputs[i]!;
    const maxDy = Math.min(Math.max(amt.coreBBox.h * 1.4, 12), 16);
    const maxDx = Math.max(amt.coreBBox.w * 1.5, 95);
    for (let j = 0; j < outSlots.length; j += 1) {
      const cand = outSlots[j]!;
      if (cand.page !== amt.page) continue;
      const dx = Math.abs(cand.coreBBox.x - amt.coreBBox.x);
      const dy = Math.abs(cand.coreBBox.y - amt.coreBBox.y);
      if (dy > maxDy || dx > maxDx) continue;
      pairs.push({ i, j, dist: dx + dy * 4 });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist || a.i - b.i || a.j - b.j);

  const matchedOutForIn = new Map<number, number>();
  const usedOut = new Set<number>();
  for (const p of pairs) {
    if (matchedOutForIn.has(p.i) || usedOut.has(p.j)) continue;
    matchedOutForIn.set(p.i, p.j);
    usedOut.add(p.j);
  }

  for (let i = 0; i < activeInputs.length; i += 1) {
    const amt = activeInputs[i]!;
    const j = matchedOutForIn.get(i);
    if (j === undefined) {
      mismatches.push({ input: amt, reason: 'missing' });
      continue;
    }
    const slot = outSlots[j]!;
    if (slot.kind === 'unresolvedSign') {
      unresolvedSigns.push(slot.unresolved);
      mismatches.push({ input: amt, reason: 'sign_mismatch' });
      continue;
    }
    const cand = slot.amount;
    if (cand.cents === amt.cents) {
      preserved += 1;
    } else if (Math.abs(cand.cents) === Math.abs(amt.cents)) {
      mismatches.push({ input: amt, reason: 'sign_mismatch' });
    } else {
      mismatches.push({ input: amt, reason: 'missing' });
    }
  }

  return { expected, preserved, unresolvedSigns, mismatches };
}
