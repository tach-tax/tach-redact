import {
  isPartialParenAmount,
  parseBareAmountWithCurrency,
  parseMoneyComponents,
  type LexedLineFragment,
  type MoneyComponents,
} from './moneySyntax.ts';
import { SIGN_GEOMETRY } from './signInk.ts';
import type { BBox, RuleSegment } from './types.ts';

/**
 * REDACT-S2 unified bounded accounting-expression ownership grammar over lexed line fragments.
 * Handles split currency/sign/paren tokenizations (`($ 500 )`, `$ ( 500 )`, `$ - 500`, `$ -500`,
 * `$ 500-`, `$ - 500.00`, wide `-$`, trailing `-`) in one single-pass deterministic grammar.
 */

export type PrefixKind = 'dollar' | 'minus' | 'minusDollar' | 'plus' | 'plusDollar' | 'openParen' | 'openParenDollar';

export interface ResolvedExpression {
  readonly parsed: MoneyComponents;
  readonly glyphFrags: readonly LexedLineFragment[];
  readonly signKind: 'negative' | 'positive' | 'none';
  readonly signStyle?: 'minus' | 'paren';
  readonly signMarkTokenIndices: readonly number[];
  readonly hasDetachedDollar: boolean;
  readonly ambiguousSignMark: boolean;
  readonly ambiguousZone?: BBox;
}

const DETACHED_CLOSE_PAREN_RE = /^\)$/;
const LEADING_ACCT_WORD_RE = /^(?:[([<]\s*[-−]\s*[)\]>]|(?:[([<]\s*)?(?:c\s*\.?\s*r\.?|d\s*\.?\s*r\.?|d\s*\.?\s*b\.?|crd\.?|(?:net\s+)?loss|(?:credit|debit)(?:\s+(?:balance|memo))?|deficit|neg(?:ative)?|minus|overpayment|reversal|refund)(?:\s*[)\]>])?\.?)$/i;
const GLUED_DOLLAR_ACCT_RE = /^\$\s*(?:[([<]\s*(?:[-−]|c\s*\.?\s*r\.?|d\s*\.?\s*r\.?|d\s*\.?\s*b\.?|crd\.?)[)\]>]|(?:c\s*\.?\s*r\.?|d\s*\.?\s*r\.?))$/i;
const CAPTION_PRECEDER_RE = /\b(?:tax|income|child|foreign|earned|education|adoption|energy|premium|savers|dependent|business|capital|ordinary|passive|rental|farming|schedule|state|local|federal|gain|gains|profit|profits|or|and)$/i;
const TRAILING_PAREN_CUE_RE = /^[([<]\s*(?:[-−]|c\s*\.?\s*r\.?|d\s*\.?\s*r\.?|d\s*\.?\s*b\.?|crd\.?|(?:net\s+)?loss|(?:credit|debit)(?:\s+(?:balance|memo))?|deficit|neg(?:ative)?|minus|overpayment|reversal|refund)\.?\s*[)\]>]\.?$/i;
const TRAILING_ABBR_CUE_RE = /^(?:c\s*\.?\s*r\.?|d\s*\.?\s*r\.?|d\s*\.?\s*b\.?|crd\.?)$/i;
const TRAILING_WORD_CUE_RE = /^(?:(?:net\s+)?loss|(?:credit|debit)(?:\s+(?:balance|memo))?|deficit|neg(?:ative)?|minus|overpayment|reversal|refund)\.?$/i;

export interface CellXBounds {
  readonly left: number | undefined;
  readonly right: number | undefined;
  readonly enclosed: boolean;
}

/** Finds nearest enclosing vertical rule walls spanning box vertically (within 260pt). */
export function enclosingCellX(box: BBox, rules?: readonly RuleSegment[]): CellXBounds {
  if (!rules || rules.length === 0) return { left: undefined, right: undefined, enclosed: false };
  const midY = box.y + box.h * 0.5;
  let left: number | undefined;
  let right: number | undefined;
  for (const r of rules) {
    if (r.orientation !== 'v') continue;
    if (r.start > midY + 4 || r.end < midY - 4) continue;
    if (r.pos <= box.x + 2 && box.x - r.pos <= 260 && (left === undefined || r.pos > left)) left = r.pos;
    if (r.pos >= box.x + box.w - 2 && r.pos - (box.x + box.w) <= 260 && (right === undefined || r.pos < right)) right = r.pos;
  }
  return { left, right, enclosed: left !== undefined && right !== undefined && right - left <= 320 };
}

/** Checks if any vertical rule crosses horizontally between two boxes on the same row. */
export function hasVerticalRuleBetween(a: BBox, b: BBox, rules?: readonly RuleSegment[]): boolean {
  if (!rules || rules.length === 0) return false;
  const x0 = Math.min(a.x + a.w, b.x + b.w);
  const x1 = Math.max(a.x, b.x);
  if (x1 <= x0) return false;
  const midY = (a.y + a.h * 0.5 + b.y + b.h * 0.5) * 0.5;
  return rules.some((r) => r.orientation === 'v' && r.pos > x0 + 0.5 && r.pos < x1 - 0.5 && r.start <= midY + 4 && r.end >= midY - 4);
}

export function fragSize(f: LexedLineFragment): number {
  return Math.max(f.bbox.h, 6);
}

export function isFragConsumed(f: LexedLineFragment, consumed: ReadonlySet<number>): boolean {
  return f.tokens.some((t) => consumed.has(t.tokenIndex));
}

export function classifyPrefix(norm: string): PrefixKind | null {
  const up = norm.toUpperCase();
  if (up === '$' || up === 'USD' || up === 'US$') return 'dollar';
  if (up === '-') return 'minus';
  if (up === '-$' || up === '$-' || up === '-USD' || up === 'USD-' || up === '-US$' || up === 'US$-') return 'minusDollar';
  if (up === '+') return 'plus';
  if (up === '+$' || up === '$+' || up === '+USD' || up === 'USD+' || up === '+US$' || up === 'US$+') return 'plusDollar';
  if (up === '(') return 'openParen';
  if (up === '($' || up === '$(' || up === '(USD' || up === 'USD(' || up === '(US$' || up === 'US$(') return 'openParenDollar';
  return null;
}

type FollowingAmountClass =
  | { readonly kind: 'none' }
  | { readonly kind: 'unsigned'; readonly lead: LexedLineFragment }
  | { readonly kind: 'signedOrPartial'; readonly lead: LexedLineFragment };

function classifyFollowingAmount(
  frags: readonly LexedLineFragment[],
  startIdx: number,
  ocrUsed: boolean,
): FollowingAmountClass {
  const first = frags[startIdx];
  if (first === undefined) return { kind: 'none' };
  let sawSign = false;
  let sawCurrency = false;
  for (let offset = 0; offset < 3 && startIdx + offset < frags.length; offset += 1) {
    const cur = frags[startIdx + offset]!;
    if (offset > 0) {
      const prev = frags[startIdx + offset - 1]!;
      const maxStep = prev.norm === '$' ? Math.max(fragSize(prev) * 8.0, 80) : Math.max(fragSize(prev) * 3.0, 32);
      if (cur.bbox.x - (prev.bbox.x + prev.bbox.w) > maxStep) return { kind: 'none' };
    }
    const p = parseMoneyComponents(cur.text, ocrUsed);
    if (p !== null) {
      return p.inlineSign === 'none' && !sawSign
        ? { kind: 'unsigned', lead: first }
        : { kind: 'signedOrPartial', lead: first };
    }
    if (isPartialParenAmount(cur.norm, ocrUsed)) return { kind: 'signedOrPartial', lead: first };
    const pk = classifyPrefix(cur.norm);
    if (pk === 'dollar') { sawCurrency = true; continue; }
    if (pk !== null) {
      sawSign = true;
      if (pk === 'minusDollar' || pk === 'plusDollar' || pk === 'openParenDollar') sawCurrency = true;
      continue;
    }
    if (sawCurrency && parseBareAmountWithCurrency(cur.norm, ocrUsed) !== null) {
      return sawSign ? { kind: 'signedOrPartial', lead: first } : { kind: 'unsigned', lead: first };
    }
    return { kind: 'none' };
  }
  return { kind: 'none' };
}

function isBoundToEarlierWord(
  frags: readonly LexedLineFragment[],
  prefixIdx: number,
  gapToNext: number,
  pk: PrefixKind,
): boolean {
  if (pk !== 'minus' && pk !== 'plus') return false;
  if (prefixIdx <= 0 || gapToNext <= 10) return false;
  const pref = frags[prefixIdx]!;
  const before = frags[prefixIdx - 1]!;
  return /\p{L}$/u.test(before.text) && pref.bbox.x - (before.bbox.x + before.bbox.w) < gapToNext * 0.4;
}

/** Attempts to resolve a complete monetary expression anchored at `frags[i]`. */
export function resolveAccountingExpression(
  frags: readonly LexedLineFragment[],
  i: number,
  consumed: ReadonlySet<number>,
  ocrUsed: boolean,
  rules?: readonly RuleSegment[],
): ResolvedExpression | null {
  const frag = frags[i]!;
  const tSize = fragSize(frag);
  const maxSignGap = SIGN_GEOMETRY.leftSignGap(tSize);
  const maxDollarGap = SIGN_GEOMETRY.leftDollarGap(tSize);
  const maxCloseParenGap = SIGN_GEOMETRY.closeParenGap(tSize);
  const cellX = enclosingCellX(frag.bbox, rules);
  const maxWideDollarGap = cellX.enclosed ? Math.max(maxDollarGap, frag.bbox.x - (cellX.left ?? 0)) : Math.max(maxDollarGap, 180);

  let parsed: MoneyComponents | null = parseMoneyComponents(frag.text, ocrUsed);
  let unclosedInlineParen = false;
  let trailingInlineCloseParen = false;
  let requiresCurrencyPrefix = false;

  if (parsed === null) {
    const tNorm = frag.norm;
    const mOpen = /^(?:\(\$?|\$\()(.+)$/.exec(tNorm);
    if (mOpen?.[1] !== undefined && !tNorm.endsWith(')')) {
      const hasInlineDollar = tNorm.startsWith('$(') || tNorm.startsWith('($');
      const inner = parseMoneyComponents(hasInlineDollar ? `$${mOpen[1]}` : mOpen[1], ocrUsed);
      if (inner !== null && inner.inlineSign === 'none') {
        parsed = inner;
        unclosedInlineParen = true;
      } else if (!hasInlineDollar) {
        const bare = parseBareAmountWithCurrency(mOpen[1], ocrUsed);
        if (bare !== null && bare.inlineSign === 'none') {
          parsed = bare;
          unclosedInlineParen = true;
          requiresCurrencyPrefix = true;
        }
      }
    } else if (tNorm.endsWith(')') && !tNorm.startsWith('(') && !tNorm.startsWith('$(')) {
      const innerStr = tNorm.slice(0, -1);
      const inner = parseMoneyComponents(innerStr, ocrUsed);
      if (inner !== null && inner.inlineSign === 'none') {
        parsed = inner;
        trailingInlineCloseParen = true;
      } else {
        const bare = parseBareAmountWithCurrency(innerStr, ocrUsed);
        if (bare !== null && bare.inlineSign === 'none') {
          parsed = bare;
          trailingInlineCloseParen = true;
          requiresCurrencyPrefix = true;
        }
      }
    } else {
      const bare = parseBareAmountWithCurrency(tNorm, ocrUsed);
      if (bare !== null) {
        parsed = bare;
        requiresCurrencyPrefix = true;
      }
    }
  }
  if (parsed === null) return null;

  const p1Idx = i - 1;
  const p2Idx = i - 2;
  const rawP1 = p1Idx >= 0 && !isFragConsumed(frags[p1Idx]!, consumed) ? frags[p1Idx] : undefined;
  const p1 = rawP1 !== undefined && !hasVerticalRuleBetween(rawP1.bbox, frag.bbox, rules) ? rawP1 : undefined;
  const rawP2 = p1 !== undefined && p2Idx >= 0 && !isFragConsumed(frags[p2Idx]!, consumed) ? frags[p2Idx] : undefined;
  const p2 = p1 !== undefined && rawP2 !== undefined && !hasVerticalRuleBetween(rawP2.bbox, p1.bbox, rules) ? rawP2 : undefined;
  const pk1 = p1 !== undefined ? classifyPrefix(p1.norm) : null;
  const pk2 = p2 !== undefined ? classifyPrefix(p2.norm) : null;
  const gap1 = p1 !== undefined ? frag.bbox.x - (p1.bbox.x + p1.bbox.w) : Infinity;
  const gap2 = p1 !== undefined && p2 !== undefined ? p1.bbox.x - (p2.bbox.x + p2.bbox.w) : Infinity;

  const prefixFrags: LexedLineFragment[] = [];
  let hasDetachedDollar = false;
  let prefixSign: 'negative' | 'positive' | 'none' = 'none';
  let prefixStyle: 'minus' | 'paren' | undefined;
  let prefixOpenParen = false;
  let ambiguousSignMark = false;
  let ambiguousZone: BBox | undefined;

  if (p1 !== undefined && pk1 !== null && gap1 >= -2) {
    if (pk1 === 'dollar' && !parsed.hasDollar && gap1 <= maxWideDollarGap) {
      prefixFrags.push(p1);
      hasDetachedDollar = true;
      if (parsed.inlineSign === 'none' && !unclosedInlineParen && p2 !== undefined && pk2 !== null && gap2 >= -2) {
        const bound2 = isBoundToEarlierWord(frags, p2Idx, gap2, pk2);
        if (gap1 <= maxSignGap && gap2 <= maxSignGap && !bound2) {
          if (pk2 === 'minus') { prefixFrags.unshift(p2); prefixSign = 'negative'; prefixStyle = 'minus'; }
          else if (pk2 === 'plus') { prefixFrags.unshift(p2); prefixSign = 'positive'; }
          else if (pk2 === 'openParen') { prefixFrags.unshift(p2); prefixOpenParen = true; }
        } else if (gap1 > maxSignGap && gap2 <= maxSignGap && (pk2 === 'minus' || pk2 === 'openParen')) {
          prefixFrags.unshift(p2);
          ambiguousSignMark = true;
          ambiguousZone = p2.bbox;
        } else if (
          (pk2 === 'minus' && gap2 <= SIGN_GEOMETRY.leftAmbiguousMinusGap(tSize)) ||
          (pk2 === 'openParen' && gap2 <= SIGN_GEOMETRY.leftOpenParenAmbiguousGap(tSize))
        ) {
          prefixFrags.unshift(p2);
          ambiguousSignMark = true;
          ambiguousZone = p2.bbox;
        }
      }
    } else if (parsed.inlineSign === 'none' && !unclosedInlineParen && pk1 !== 'dollar') {
      const bound1 = isBoundToEarlierWord(frags, p1Idx, gap1, pk1);
      if (gap1 <= maxSignGap && !bound1) {
        if (pk1 === 'minus' || pk1 === 'minusDollar') {
          prefixFrags.push(p1);
          prefixSign = 'negative';
          prefixStyle = 'minus';
          if (pk1 === 'minusDollar') hasDetachedDollar = true;
          if (pk1 === 'minus' && !parsed.hasDollar && p2 !== undefined && pk2 === 'dollar' && gap2 >= -2 && gap2 <= maxDollarGap) {
            prefixFrags.unshift(p2);
            hasDetachedDollar = true;
          }
        } else if (pk1 === 'plus' || pk1 === 'plusDollar') {
          prefixFrags.push(p1);
          prefixSign = 'positive';
          if (pk1 === 'plusDollar') hasDetachedDollar = true;
          if (pk1 === 'plus' && !parsed.hasDollar && p2 !== undefined && pk2 === 'dollar' && gap2 >= -2 && gap2 <= maxDollarGap) {
            prefixFrags.unshift(p2);
            hasDetachedDollar = true;
          }
        } else if (pk1 === 'openParen' || pk1 === 'openParenDollar') {
          prefixFrags.push(p1);
          prefixOpenParen = true;
          if (pk1 === 'openParenDollar') hasDetachedDollar = true;
          if (pk1 === 'openParen' && !parsed.hasDollar && p2 !== undefined && pk2 === 'dollar' && gap2 >= -2 && gap2 <= maxDollarGap) {
            prefixFrags.unshift(p2);
            hasDetachedDollar = true;
          }
        }
      } else {
        const isCurrSign = pk1 === 'minusDollar' || pk1 === 'openParenDollar';
        const isRowLeadMinus = pk1 === 'minus' && p1Idx === 0;
        const minusLimit = cellX.enclosed ? Math.max(SIGN_GEOMETRY.leftRowLeadMinusGap(tSize), frag.bbox.x - (cellX.left ?? 0)) : isRowLeadMinus ? SIGN_GEOMETRY.leftRowLeadMinusGap(tSize) : SIGN_GEOMETRY.leftAmbiguousMinusGap(tSize);
        if (
          (isCurrSign && gap1 <= SIGN_GEOMETRY.leftWideCurrencySignGap(tSize)) ||
          (pk1 === 'minus' && gap1 <= minusLimit) ||
          (pk1 === 'openParen' && gap1 <= SIGN_GEOMETRY.leftOpenParenAmbiguousGap(tSize))
        ) {
          prefixFrags.push(p1);
          if (isCurrSign) hasDetachedDollar = true;
          ambiguousSignMark = true;
          ambiguousZone = p1.bbox;
        }
      }
    } else if (
      parsed.inlineSign === 'none' &&
      !unclosedInlineParen &&
      pk1 === 'dollar' &&
      gap1 > maxSignGap &&
      gap1 <= SIGN_GEOMETRY.leftWideCurrencySignGap(tSize) &&
      p2 !== undefined &&
      (pk2 === 'minus' || pk2 === 'openParen') &&
      gap2 >= -2 &&
      gap2 <= maxSignGap
    ) {
      prefixFrags.push(p2, p1);
      hasDetachedDollar = true;
      ambiguousSignMark = true;
      ambiguousZone = p2.bbox;
    }
  }

  // Glued currency + accounting cue (`$(-) 1,250.00`, `$[-] 1,250.00`, `$ (-) 1,250.00`) BEFORE requiresCurrencyPrefix!
  if (prefixSign === 'none' && parsed.inlineSign === 'none' && !ambiguousSignMark && p1 !== undefined && gap1 >= -2 && gap1 <= maxWideDollarGap) {
    for (let gl = Math.min(3, i); gl >= 1 && !ambiguousSignMark; gl -= 1) {
      const sl = frags.slice(i - gl, i);
      if (sl.some((f) => isFragConsumed(f, consumed)) || hasVerticalRuleBetween(sl[0]!.bbox, frag.bbox, rules)) continue;
      if (sl.slice(1).some((f, k) => f.bbox.x - (sl[k]!.bbox.x + sl[k]!.bbox.w) > Math.max(tSize * 2.0, 20))) continue;
      if (GLUED_DOLLAR_ACCT_RE.test(sl.map((f) => f.text.trim()).join(' '))) { prefixFrags.unshift(...sl); hasDetachedDollar = true; ambiguousSignMark = true; ambiguousZone = sl[0]!.bbox; }
    }
  }
  if (requiresCurrencyPrefix && !hasDetachedDollar) return null;

  const glyphFrags: LexedLineFragment[] = [...prefixFrags, frag];
  let signKind: 'negative' | 'positive' | 'none' = parsed.inlineSign !== 'none' ? parsed.inlineSign : prefixSign;
  let signStyle: 'minus' | 'paren' | undefined = parsed.style !== undefined ? parsed.style : prefixStyle;
  const signMarkTokenIndices: number[] = [];

  if (parsed.inlineSign !== 'none') {
    signMarkTokenIndices.push(frag.tokens[0]!.tokenIndex);
  } else if (prefixSign !== 'none' && prefixFrags.length > 0) {
    const signFrag = prefixFrags.find((f) => classifyPrefix(f.norm) !== 'dollar') ?? prefixFrags[0]!;
    signMarkTokenIndices.push(signFrag.tokens[0]!.tokenIndex);
  }

  if (unclosedInlineParen || prefixOpenParen) {
    const openFrag = prefixFrags.find((f) => {
      const k = classifyPrefix(f.norm);
      return k === 'openParen' || k === 'openParenDollar';
    }) ?? frag;
    if (trailingInlineCloseParen) {
      signKind = 'negative';
      signStyle = 'paren';
      signMarkTokenIndices.push(openFrag.tokens[0]!.tokenIndex, frag.tokens[frag.tokens.length - 1]!.tokenIndex);
    } else {
      const next = i + 1 < frags.length ? frags[i + 1] : undefined;
      const nextGap = next !== undefined ? next.bbox.x - (frag.bbox.x + frag.bbox.w) : Infinity;
      if (next !== undefined && !isFragConsumed(next, consumed) && DETACHED_CLOSE_PAREN_RE.test(next.norm) && nextGap >= -2 && nextGap <= maxCloseParenGap) {
        signKind = 'negative';
        signStyle = 'paren';
        glyphFrags.push(next);
        signMarkTokenIndices.push(openFrag.tokens[0]!.tokenIndex, next.tokens[0]!.tokenIndex);
      } else {
        ambiguousSignMark = true;
        ambiguousZone = (prefixOpenParen ? prefixFrags[0] : frag)?.bbox;
      }
    }
  } else if (trailingInlineCloseParen) {
    ambiguousSignMark = true;
    ambiguousZone = frag.bbox;
  }

  // Leading accounting-word / paren cues (symmetrical 1..4 fragments & unruled short-cue gap, excluding IRS tax-line noun captions)
  if (signKind === 'none' && !ambiguousSignMark) {
    const leadIdx = prefixFrags.length > 0 ? frags.indexOf(prefixFrags[0]!) : i;
    const leadBox = prefixFrags.length > 0 ? prefixFrags[0]!.bbox : frag.bbox;
    const cellLeftRoom = cellX.enclosed && cellX.left !== undefined ? Math.max(0, leadBox.x - cellX.left) : 0;
    const maxShortLeadGap = cellX.enclosed ? Math.max(SIGN_GEOMETRY.trailingAccountingCueGap(tSize), cellLeftRoom) : Math.max(SIGN_GEOMETRY.trailingAccountingCueGap(tSize), 140);
    const maxWordLeadGap = cellX.enclosed ? Math.max(40, cellLeftRoom) : Math.max(tSize * 3.5, 38);
    for (let len = 4; len >= 1 && !ambiguousSignMark; len -= 1) {
      const sIdx = leadIdx - len;
      if (sIdx < 0) continue;
      const slice = frags.slice(sIdx, leadIdx);
      if (slice.some((f) => isFragConsumed(f, consumed)) || hasVerticalRuleBetween(slice[0]!.bbox, leadBox, rules)) continue;
      if (slice.slice(1).some((f, k) => f.bbox.x - (slice[k]!.bbox.x + slice[k]!.bbox.w) > Math.max(tSize * 2.0, 20))) continue;
      const gapToLead = leadBox.x - (slice[slice.length - 1]!.bbox.x + slice[slice.length - 1]!.bbox.w);
      const joined = slice.map((f) => f.text.trim()).join(' ');
      if (!LEADING_ACCT_WORD_RE.test(joined)) continue;
      const isShortSym = TRAILING_PAREN_CUE_RE.test(joined) || TRAILING_ABBR_CUE_RE.test(joined);
      const prevF = sIdx > 0 ? frags[sIdx - 1] : undefined;
      const tightPrev = prevF !== undefined && slice[0]!.bbox.x - (prevF.bbox.x + prevF.bbox.w) <= Math.max(tSize * 2.0, 20);
      if (tightPrev && /^(?:credit|refund|\(?loss\)?)$/i.test(joined) && CAPTION_PRECEDER_RE.test(prevF!.text.trim())) continue;
      if (gapToLead >= -2 && gapToLead <= (isShortSym ? maxShortLeadGap : maxWordLeadGap)) {
        glyphFrags.unshift(...slice);
        ambiguousSignMark = true;
        ambiguousZone = slice[0]!.bbox;
      }
    }
  }

  // Ambiguous non-standard leading sign cues (~, _, < ... >, [ ... ]) -> unresolvedSign (never silently positive)
  if (signKind === 'none' && !ambiguousSignMark && p1 !== undefined && gap1 >= -2 && gap1 <= maxSignGap) {
    const p1Trim = p1.text.trim();
    const next = i + 1 < frags.length ? frags[i + 1] : undefined;
    const nextGap = next !== undefined ? next.bbox.x - (frag.bbox.x + frag.bbox.w) : Infinity;
    if (p1Trim === '~' || p1Trim === '_') {
      glyphFrags.unshift(p1);
      ambiguousSignMark = true;
      ambiguousZone = p1.bbox;
    } else if (
      ((p1Trim === '<' && next?.text.trim() === '>') || (p1Trim === '[' && next?.text.trim() === ']')) &&
      next !== undefined && !isFragConsumed(next, consumed) && nextGap >= -2 && nextGap <= maxCloseParenGap
    ) {
      glyphFrags.unshift(p1);
      glyphFrags.push(next);
      ambiguousSignMark = true;
      ambiguousZone = p1.bbox;
    }
  }

  if (signKind === 'none' && !ambiguousSignMark && i + 1 < frags.length) {
    const next = frags[i + 1]!;
    if (!isFragConsumed(next, consumed) && !hasVerticalRuleBetween(frag.bbox, next.bbox, rules)) {
      const nextGap = next.bbox.x - (frag.bbox.x + frag.bbox.w);
      const cellRightRoom = cellX.enclosed && cellX.right !== undefined ? Math.max(0, cellX.right - (frag.bbox.x + frag.bbox.w)) : 0;
      const maxShortCueGap = cellX.enclosed ? Math.max(SIGN_GEOMETRY.trailingAccountingCueGap(tSize), cellRightRoom) : Math.max(SIGN_GEOMETRY.trailingAccountingCueGap(tSize), 140);
      const maxWordCueGap = cellX.enclosed ? Math.max(40, cellRightRoom) : Math.max(tSize * 3.5, 38);
      const maxTrailDashGap = cellX.enclosed ? Math.max(SIGN_GEOMETRY.trailingAmbiguousGap(tSize), cellRightRoom) : SIGN_GEOMETRY.trailingAmbiguousGap(tSize);

      // Unified 1..4-fragment trailing accounting phrase check
      let matchedCue: LexedLineFragment[] | undefined;
      for (let len = Math.min(4, frags.length - (i + 1)); len >= 1; len -= 1) {
        const slice = frags.slice(i + 1, i + 1 + len);
        if (slice.some((f) => isFragConsumed(f, consumed))) continue;
        if (hasVerticalRuleBetween(frag.bbox, slice[slice.length - 1]!.bbox, rules)) continue;
        let tight = true;
        for (let k = 1; k < slice.length; k += 1) {
          if (slice[k]!.bbox.x - (slice[k - 1]!.bbox.x + slice[k - 1]!.bbox.w) > Math.max(tSize * 2.0, 20)) { tight = false; break; }
        }
        if (!tight) continue;
        const joined = slice.map((f) => f.text.trim()).join(' ');
        const afterTok = frags[i + 1 + len];
        const continuesProse =
          afterTok !== undefined &&
          /^\p{L}/u.test(afterTok.text) &&
          afterTok.bbox.x - (slice[slice.length - 1]!.bbox.x + slice[slice.length - 1]!.bbox.w) <= Math.max(tSize * 1.8, 18);
        if (TRAILING_PAREN_CUE_RE.test(joined) || TRAILING_ABBR_CUE_RE.test(joined)) {
          if (nextGap >= -2 && nextGap <= maxShortCueGap) { matchedCue = slice; break; }
        } else if (TRAILING_WORD_CUE_RE.test(joined) && nextGap >= -2 && nextGap <= maxWordCueGap && (nextGap <= Math.max(tSize * 2.5, 24) || !continuesProse)) {
          matchedCue = slice; break;
        }
      }

      if (matchedCue !== undefined) {
        glyphFrags.push(...matchedCue);
        ambiguousSignMark = true;
        ambiguousZone = matchedCue[0]!.bbox;
      } else if (DETACHED_CLOSE_PAREN_RE.test(next.norm) && nextGap >= -2 && nextGap <= maxTrailDashGap) {
        glyphFrags.push(next);
        ambiguousSignMark = true;
        ambiguousZone = next.bbox;
      } else if (nextGap >= -2 && nextGap <= maxTrailDashGap && next.norm === '-') {
        const afterClass = classifyFollowingAmount(frags, i + 2, ocrUsed);
        const afterLead = afterClass.kind === 'unsigned' ? afterClass.lead : undefined;
        const gapToAfter = afterLead !== undefined ? afterLead.bbox.x - (next.bbox.x + next.bbox.w) : Infinity;
        const afterLeadInSignRange = afterLead !== undefined && gapToAfter <= Math.max(fragSize(afterLead) * 4.0, 40);
        const nextAny = frags[i + 2];
        const gapToNextAny = afterClass.kind !== 'none' ? afterClass.lead.bbox.x - (next.bbox.x + next.bbox.w) : Infinity;
        const gapToNextWord = nextAny !== undefined ? nextAny.bbox.x - (next.bbox.x + next.bbox.w) : Infinity;
        const nextIsSameSegProse =
          afterClass.kind === 'none' && nextAny !== undefined && /^\p{L}/u.test(nextAny.text) &&
          gapToNextWord <= Math.max(Math.min(fragSize(next), tSize) * 1.8, 18);
        const hugsAmountBeforeProse =
          nextGap <= Math.max(tSize * 0.38, 2.5) && gapToNextWord >= Math.max(nextGap * 2.5, tSize * 0.5);
        const afterSignedNear = afterClass.kind === 'signedOrPartial' && gapToNextAny <= Math.max(tSize * 4.0, 40);
        const tightlyBoundTrailing = nextGap <= Math.max(tSize * 0.4, 4) && gapToNextAny >= Math.max(nextGap * 3, 8);
        if (!afterLeadInSignRange || tightlyBoundTrailing) {
          if (nextGap <= SIGN_GEOMETRY.trailingSignGap(tSize) && (!afterSignedNear || tightlyBoundTrailing) && (!nextIsSameSegProse || hugsAmountBeforeProse)) {
            signKind = 'negative';
            signStyle = 'minus';
            glyphFrags.push(next);
            signMarkTokenIndices.push(next.tokens[0]!.tokenIndex);
          } else {
            glyphFrags.push(next);
            ambiguousSignMark = true;
            ambiguousZone = next.bbox;
          }
        }
      }
    }
  }

  return {
    parsed,
    glyphFrags,
    signKind,
    ...(signStyle !== undefined ? { signStyle } : {}),
    signMarkTokenIndices,
    hasDetachedDollar,
    ambiguousSignMark,
    ...(ambiguousZone !== undefined ? { ambiguousZone } : {}),
  };
}
