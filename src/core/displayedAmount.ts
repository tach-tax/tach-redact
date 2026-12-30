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
  readonly text: string;
  readonly source: 'native' | 'widget' | 'ocr';
}

export interface UnresolvedSignAmount {
  readonly kind: 'unresolvedSign';
  readonly page: number;
  readonly magnitudeCents: number;
  readonly zone: BBox;
  readonly bbox: BBox;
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
const DETACHED_MINUS_RE = /^[-−–—]\$?$|^\$-$/;
const DETACHED_PLUS_RE = /^\+\$?$/;
const DETACHED_OPEN_PAREN_RE = /^\(\$?$/;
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

/**
 * Checks the horizontal sign zone immediately to the left of an unsigned monetary token
 * for any unexplained sign-like ink (black or faint minus dash, or opening parenthesis)
 * that OCR or the visibility filter may have dropped.
 */
function hasUnexplainedSignInk(zone: BBox, ctx: SignZoneLumaContext): boolean {
  if (zone.w < 2 || zone.h < 2) return false;
  const rasterZone = unrotateBBoxFromUpright(asUprightBBox(zone), ctx.pageWidth, ctx.pageHeight, ctx.rotationDeg);
  const x0 = Math.max(0, Math.floor(rasterZone.x * ctx.scaleX));
  const y0 = Math.max(0, Math.floor(rasterZone.y * ctx.scaleY));
  // Trim 1px on the right edge so the dollar sign glyph itself cannot bleed into the sign zone.
  const x1 = Math.min(ctx.luma.width, Math.ceil((rasterZone.x + rasterZone.w) * ctx.scaleX) - 1);
  const y1 = Math.min(ctx.luma.height, Math.ceil((rasterZone.y + rasterZone.h) * ctx.scaleY));
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw < 3 || rh < 2) return false;

  // Adaptive background + noise check: catches faint gray-0.94 minus signs (luma ~240) on clean white paper
  // while rejecting 2x2 speckle noise on degraded scans!
  let bgSum = 0, bgCount = 0, bgMin = 255, bgMax = 0;
  const { data, width } = ctx.luma;
  for (let x = x0; x < x1; x += 1) {
    const t = data[y0 * width + x] ?? 255;
    const b = data[(y1 - 1) * width + x] ?? 255;
    bgSum += t + b; bgCount += 2;
    if (t < bgMin) bgMin = t; if (b < bgMin) bgMin = b;
    if (t > bgMax) bgMax = t; if (b > bgMax) bgMax = b;
  }
  const bgLuma = bgCount > 0 ? bgSum / bgCount : 255;
  const bgNoise = bgMax - bgMin;
  const contrastCutoff =
    bgNoise <= 4 && bgLuma >= 250
      ? Math.min(SIGN_CHECK_LUMA_THRESHOLD, Math.round(bgLuma - 10))
      : Math.min(240, Math.round(bgLuma - Math.max(18, bgNoise * 1.5)));

  // Scan the vertical middle band (where minus signs and parens live) for a contiguous sign stroke.
  const midY0 = y0 + Math.floor(rh * 0.15);
  const midY1 = Math.max(midY0 + 1, y1 - Math.floor(rh * 0.15));
  const minDashWidthPx = Math.max(3, Math.round(2.0 * ctx.scaleX));
  let totalSignPx = 0;
  let maxRowRun = 0;
  let inkColCount = 0;
  const colHit = new Uint8Array(rw);

  // Exclude columns belonging to a straight vertical form-box border (ink extending cleanly past both
  // top and bottom of the text line in the same column — never true of a minus sign or curved paren).
  const isVerticalBorderCol = (x: number): boolean => {
    const ext = Math.max(2, Math.round(rh * 0.25));
    const topY = Math.max(0, y0 - ext);
    const botY = Math.min(ctx.luma.height - 1, y1 + ext);
    if (botY - topY < rh + 3) return false;
    let covered = 0;
    for (let y = topY; y <= botY; y += 1) {
      if ((data[y * width + x] ?? 255) <= contrastCutoff) covered += 1;
    }
    return covered >= (botY - topY + 1) * 0.85;
  };
  const borderCol = new Uint8Array(rw);
  for (let x = x0; x < x1; x += 1) {
    if (isVerticalBorderCol(x)) borderCol[x - x0] = 1;
  }

  const bandH = midY1 - midY0;
  const bandGrid = new Uint8Array(rw * bandH);
  for (let y = midY0; y < midY1; y += 1) {
    const row = y * width;
    const by = (y - midY0) * rw;
    let run = 0;
    for (let x = x0; x < x1; x += 1) {
      const idx = row + x;
      const isInk = borderCol[x - x0] === 0 && ctx.ruleFreeMask[idx] === 1 && (data[idx] ?? 255) <= contrastCutoff;
      if (isInk) {
        totalSignPx += 1;
        colHit[x - x0] = 1;
        bandGrid[by + (x - x0)] = 1;
        run += 1;
        if (run > maxRowRun) maxRowRun = run;
      } else {
        run = 0;
      }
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

function buildCanonicalSignedText(
  rawMagnitudeText: string,
  cents: number,
  style: 'minus' | 'paren' | undefined,
): string {
  const trimmed = rawMagnitudeText.trim();
  if (cents < 0) {
    if (trimmed.startsWith('-') || trimmed.startsWith('−') || trimmed.startsWith('(') || trimmed.startsWith('$-')) {
      return trimmed;
    }
    return style === 'paren' ? `(${trimmed})` : `-${trimmed}`;
  }
  return trimmed;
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
    for (let i = 0; i < line.tokens.length; i += 1) {
      const tok = line.tokens[i]!;
      const parsed = parseMoneyToken(tok.str, page.ocrUsed);
      if (parsed === null) continue;

      const glyphTokens: PageToken[] = [tok];
      let signKind = parsed.inlineSign;
      let signStyle = parsed.style;
      const signMarkKeys: string[] = [];

      // Attach immediate detached '$' to the left (e.g. "$ (1,250.00)" or "$ 1,250.00").
      let leadIdx = i;
      if (!tok.str.includes('$') && leadIdx > 0) {
        const left = line.tokens[leadIdx - 1]!;
        const gap = tok.x - (left.x + left.w);
        if (left.str.trim() === '$' && gap >= -2 && gap <= Math.max(tok.fontSize * 1.8, 16)) {
          glyphTokens.unshift(left);
          leadIdx -= 1;
        }
      }

      if (signKind !== 'none') {
        signMarkKeys.push(tokKey(page.pageIndex, tok.tokenIndex));
      } else {
        // Check detached sign token immediately to the left (up to 26pt gap; NEVER bound to an earlier word across a gap!).
        const leadTok = glyphTokens[0]!;
        const prev = leadIdx > 0 ? line.tokens[leadIdx - 1] : undefined;
        const prev2 = leadIdx > 1 ? line.tokens[leadIdx - 2] : undefined;
        const maxSignGap = Math.max(tok.fontSize * 2.6, 26);
        if (prev !== undefined) {
          const gap = leadTok.x - (prev.x + prev.w);
          const prevTrim = prev.str.trim();
          const boundToEarlierWord =
            prev2 !== undefined &&
            /\p{L}$/u.test(prev2.str.trim()) &&
            gap > 10 &&
            prev.x - (prev2.x + prev2.w) < gap * 0.4;
          if (gap >= -2 && gap <= maxSignGap && !boundToEarlierWord) {
            if (DETACHED_MINUS_RE.test(prevTrim)) {
              signKind = 'negative';
              signStyle = 'minus';
              glyphTokens.unshift(prev);
              signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex));
            } else if (DETACHED_OPEN_PAREN_RE.test(prevTrim)) {
              const next = i + 1 < line.tokens.length ? line.tokens[i + 1] : undefined;
              const nextGap = next !== undefined ? next.x - (tok.x + tok.w) : Infinity;
              if (next !== undefined && DETACHED_CLOSE_PAREN_RE.test(next.str.trim()) && nextGap <= Math.max(tok.fontSize * 1.5, 16)) {
                signKind = 'negative';
                signStyle = 'paren';
                glyphTokens.unshift(prev);
                glyphTokens.push(next);
                signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex), tokKey(page.pageIndex, next.tokenIndex));
              }
            } else if (DETACHED_PLUS_RE.test(prevTrim)) {
              signKind = 'positive';
              glyphTokens.unshift(prev);
              signMarkKeys.push(tokKey(page.pageIndex, prev.tokenIndex));
            }
          }
        }
        // Check trailing detached minus (accounting style: "$1,250.00 -" or "1,250.00 -")
        if (signKind === 'none' && i + 1 < line.tokens.length) {
          const next = line.tokens[i + 1]!;
          const nextGap = next.x - (tok.x + tok.w);
          if (nextGap >= -2 && nextGap <= Math.max(tok.fontSize * 1.4, 14) && /^[-−–—]$/.test(next.str.trim())) {
            signKind = 'negative';
            signStyle = 'minus';
            glyphTokens.push(next);
            signMarkKeys.push(tokKey(page.pageIndex, next.tokenIndex));
          }
        }
      }

      const leftmost = glyphTokens[0]!;
      const leftNeighborIdx = line.tokens.indexOf(leftmost) - 1;
      const leftNeighbor = leftNeighborIdx >= 0 ? line.tokens[leftNeighborIdx] : undefined;
      const maxZoneW = Math.max(tok.h * 2.5, 24);
      const minX = Math.max(
        0,
        leftmost.x - maxZoneW,
        leftNeighbor !== undefined ? leftNeighbor.x + leftNeighbor.w + 1.5 : 0,
      );
      const signZone: BBox = {
        x: minX,
        y: leftmost.y,
        w: Math.max(0, leftmost.x - minX),
        h: leftmost.h,
      };

      const glyphKeys = glyphTokens.map((t) => tokKey(page.pageIndex, t.tokenIndex)) as [string, ...string[]];
      const fullBBox = glyphTokens.length === 1 ? bboxFromToken(tok) : bboxUnion(glyphTokens.map(bboxFromToken));

      if (signKind === 'none' && lumaCtx !== undefined && hasUnexplainedSignInk(signZone, lumaCtx)) {
        reads.push({
          kind: 'unresolvedSign',
          page: page.pageIndex,
          magnitudeCents: parsed.magnitudeCents,
          zone: signZone,
          bbox: fullBBox,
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

      const amount: DisplayedAmount = Object.freeze({
        id: asAmountId(page.pageIndex, tok.tokenIndex),
        page: page.pageIndex,
        cents: asSignedCents(signedVal),
        sign: Object.freeze(sign),
        glyphs: Object.freeze(glyphKeys) as readonly [string, ...string[]],
        bbox: Object.freeze(fullBBox),
        text: buildCanonicalSignedText(tok.str, signedVal, signStyle),
        source: tokenSource(tok),
      });
      reads.push(Object.freeze({ kind: 'amount', amount }));
    }
  }

  return Object.freeze(reads);
}

/** Canonical signed amount extraction over surviving audited tokens (shared by prepare.ts — single sign parser!). */
export function extractSurvivingAmountReads(
  tokens: readonly SurvivingToken[],
  pageIndex: number,
  width: number,
  height: number,
): readonly { readonly read: DisplayedAmount; readonly tokens: readonly SurvivingToken[] }[] {
  const byId = new Map(tokens.map((t) => [t.id, t]));
  const pageData: PageData = {
    pageIndex, width, height, rawCharCount: 0, isImageOnly: false, ocrUsed: false,
    tokens: tokens.map((t) => ({
      str: t.text, x: t.rect.x, y: t.rect.y, w: t.rect.w, h: t.rect.h,
      fontSize: Math.max(t.rect.h, 6), page: pageIndex, tokenIndex: t.id,
      provenance: t.source === 'ocr' ? 'ocr' : 'text',
    })),
  };
  const out: { readonly read: DisplayedAmount; readonly tokens: readonly SurvivingToken[] }[] = [];
  for (const ar of extractPageAmountReads(pageData)) {
    if (ar.kind !== 'amount') continue;
    const matched = ar.amount.glyphs
      .map((k) => byId.get(Number(k.split(':')[1])))
      .filter((t): t is SurvivingToken => t !== undefined);
    if (matched.length > 0) out.push({ read: ar.amount, tokens: matched });
  }
  return out;
}

/**
 * Reconciles frozen input `AmountRead` obligations against output `AmountRead` observations
 * by POSITIONAL identity FIRST (tight row/column bounds) and exact signed cents SECOND,
 * so nearby rows can NEVER trade opposite signs (kills Astra P0-3 & P0-01).
 */
export function reconcileDisplayedAmounts(
  inputReads: readonly AmountRead[],
  outputReads: readonly AmountRead[],
  burnedKeys: ReadonlySet<string>,
  occludedKeys?: ReadonlySet<string>,
): AmountReconciliationResult {
  const unresolvedSigns: UnresolvedSignAmount[] = [];
  const mismatches: { readonly input: DisplayedAmount; readonly reason: 'burned' | 'missing' | 'sign_mismatch' }[] = [];
  const outAmounts = outputReads
    .filter((r): r is { readonly kind: 'amount'; readonly amount: DisplayedAmount } => r.kind === 'amount')
    .map((r) => r.amount);
  const usedOut = new Set<number>();

  let expected = 0;
  let preserved = 0;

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

    // Match by POSITION FIRST (regardless of sign!) within tight vertical row tolerance so nearby rows NEVER swap signs.
    const maxDy = Math.max(amt.bbox.h * 1.5, 13);
    const maxDx = Math.max(amt.bbox.w * 1.5, 95);
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let j = 0; j < outAmounts.length; j += 1) {
      if (usedOut.has(j)) continue;
      const cand = outAmounts[j]!;
      if (cand.page !== amt.page) continue;
      if (Math.abs(cand.cents) !== Math.abs(amt.cents)) continue;
      const dx = Math.abs(cand.bbox.x - amt.bbox.x);
      const dy = Math.abs(cand.bbox.y - amt.bbox.y);
      if (dy > maxDy || dx > maxDx) continue;
      const dist = dx + dy * 2;
      if (dist < bestDist) { bestDist = dist; bestIdx = j; }
    }

    if (bestIdx >= 0) {
      usedOut.add(bestIdx);
      const cand = outAmounts[bestIdx]!;
      if (cand.cents === amt.cents) {
        preserved += 1;
      } else {
        mismatches.push({ input: amt, reason: 'sign_mismatch' });
      }
      continue;
    }

    mismatches.push({ input: amt, reason: 'missing' });
  }

  return { expected, preserved, unresolvedSigns, mismatches };
}
