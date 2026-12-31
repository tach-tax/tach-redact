import {
  isPartialParenAmount,
  parseBareAmountWithCurrency,
  parseMoneyComponents,
  type LexedLineFragment,
  type MoneyComponents,
} from './moneySyntax.ts';
import { SIGN_GEOMETRY } from './signInk.ts';
import type { BBox } from './types.ts';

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
): ResolvedExpression | null {
  const frag = frags[i]!;
  const tSize = fragSize(frag);
  const maxSignGap = SIGN_GEOMETRY.leftSignGap(tSize);
  const maxDollarGap = SIGN_GEOMETRY.leftDollarGap(tSize);
  const maxCloseParenGap = SIGN_GEOMETRY.closeParenGap(tSize);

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
  const p1 = p1Idx >= 0 && !isFragConsumed(frags[p1Idx]!, consumed) ? frags[p1Idx] : undefined;
  const p2 = p2Idx >= 0 && !isFragConsumed(frags[p2Idx]!, consumed) ? frags[p2Idx] : undefined;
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
    if (pk1 === 'dollar' && !parsed.hasDollar && gap1 <= maxDollarGap) {
      prefixFrags.push(p1);
      hasDetachedDollar = true;
      if (parsed.inlineSign === 'none' && !unclosedInlineParen && p2 !== undefined && pk2 !== null && gap2 >= -2) {
        const bound2 = isBoundToEarlierWord(frags, p2Idx, gap2, pk2);
        if (gap2 <= maxSignGap && !bound2) {
          if (pk2 === 'minus') { prefixFrags.unshift(p2); prefixSign = 'negative'; prefixStyle = 'minus'; }
          else if (pk2 === 'plus') { prefixFrags.unshift(p2); prefixSign = 'positive'; }
          else if (pk2 === 'openParen') { prefixFrags.unshift(p2); prefixOpenParen = true; }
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
        const minusLimit = isRowLeadMinus ? SIGN_GEOMETRY.leftRowLeadMinusGap(tSize) : SIGN_GEOMETRY.leftAmbiguousMinusGap(tSize);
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
    const nextGap = next.bbox.x - (frag.bbox.x + frag.bbox.w);
    const nextTrim = next.text.trim();
    const next2 = i + 2 < frags.length ? frags[i + 2] : undefined;
    const next3 = i + 3 < frags.length ? frags[i + 3] : undefined;
    const maxCueGap = SIGN_GEOMETRY.trailingAccountingCueGap(tSize);
    const isShortOrParenCue = /^(?:\(\s*(?:cr|dr|db|loss|credit|debit|deficit|neg(?:ative)?|minus)\.?\s*\)|(?:cr|dr|db)\.?)$/i.test(nextTrim);
    const isWordAccountingCue = /^(?:credit|debit|loss|deficit|neg(?:ative)?|minus)\.?$/i.test(nextTrim);
    const next2ContinuesProse =
      next2 !== undefined &&
      /^\p{L}/u.test(next2.text) &&
      next2.bbox.x - (next.bbox.x + next.bbox.w) <= Math.max(tSize * 1.8, 18);
    const isSplitParenCue =
      nextTrim === '(' &&
      next2 !== undefined &&
      next3 !== undefined &&
      !isFragConsumed(next2, consumed) &&
      !isFragConsumed(next3, consumed) &&
      /^(?:cr|dr|db|loss|credit|debit|deficit|neg(?:ative)?|minus)\.?$/i.test(next2.text.trim()) &&
      next3.text.trim() === ')' &&
      next2.bbox.x - (next.bbox.x + next.bbox.w) <= Math.max(tSize * 2.0, 20) &&
      next3.bbox.x - (next2.bbox.x + next2.bbox.w) <= Math.max(tSize * 2.0, 20);
    if (!isFragConsumed(next, consumed) && isSplitParenCue && nextGap >= -2 && nextGap <= maxCueGap) {
      glyphFrags.push(next, next2!, next3!);
      ambiguousSignMark = true;
      ambiguousZone = next.bbox;
    } else if (
      !isFragConsumed(next, consumed) &&
      nextGap >= -2 &&
      nextGap <= maxCueGap &&
      (isShortOrParenCue || (isWordAccountingCue && (nextGap <= Math.max(tSize * 2.5, 24) || !next2ContinuesProse)))
    ) {
      glyphFrags.push(next);
      ambiguousSignMark = true;
      ambiguousZone = next.bbox;
    } else if (!isFragConsumed(next, consumed) && DETACHED_CLOSE_PAREN_RE.test(next.norm) && nextGap >= -2 && nextGap <= SIGN_GEOMETRY.trailingAmbiguousGap(tSize)) {
      glyphFrags.push(next);
      ambiguousSignMark = true;
      ambiguousZone = next.bbox;
    } else if (!isFragConsumed(next, consumed) && nextGap >= -2 && nextGap <= SIGN_GEOMETRY.trailingAmbiguousGap(tSize) && next.norm === '-') {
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
