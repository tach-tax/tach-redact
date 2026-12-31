import { bboxFromToken, bboxUnion, groupTokensIntoLines } from './geometry.ts';
import type { SurvivingToken } from './document.ts';
import {
  enclosingCellX,
  fragSize,
  isFragConsumed,
  resolveAccountingExpression,
} from './amountOwnership.ts';
import {
  buildCanonicalSignedText,
  isPartialParenAmount,
  lexLineMoneyFragments,
  parseMoneyToken,
} from './moneySyntax.ts';
import {
  SIGN_GEOMETRY,
  buildSignZoneLumaContext,
  hasUnexplainedSignInk,
  type SignZoneLumaContext,
} from './signInk.ts';
import {
  projectOutputPageToUpright,
  projectUprightBoxToOutput,
  reconcileDisplayedAmounts,
  type AmountReconciliationResult,
  type OutputPageTransform,
  type ReconcileDisplayedAmountsOptions,
} from './amountReconciliation.ts';
import type { BBox, PageData, PageToken, RuleSegment } from './types.ts';

export {
  buildSignZoneLumaContext,
  isPartialParenAmount,
  parseMoneyToken,
  projectOutputPageToUpright,
  projectUprightBoxToOutput,
  reconcileDisplayedAmounts,
  type AmountReconciliationResult,
  type OutputPageTransform,
  type ReconcileDisplayedAmountsOptions,
  type SignZoneLumaContext,
};

declare const SignedCentsBrand: unique symbol;
export type SignedCents = number & { readonly [SignedCentsBrand]: true };

declare const DisplayedAmountIdBrand: unique symbol;
export type DisplayedAmountId = string & { readonly [DisplayedAmountIdBrand]: true };

export type AmountSignEvidence =
  | { readonly kind: 'blankZone'; readonly checkedZone: BBox }
  | { readonly kind: 'uncheckedZone'; readonly zone: BBox }
  | { readonly kind: 'negative'; readonly style: 'minus' | 'paren'; readonly marks: readonly [string, ...string[]] }
  | { readonly kind: 'positive'; readonly marks: readonly [string, ...string[]] };

export interface DisplayedAmount {
  readonly id: DisplayedAmountId;
  readonly page: number;
  readonly cents: SignedCents;
  readonly sign: AmountSignEvidence;
  readonly glyphs: readonly [string, ...string[]];
  readonly bbox: BBox;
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
  readonly coreBBox: BBox;
  readonly glyphKeys: readonly [string, ...string[]];
  readonly reason: 'unexplained_sign_ink' | 'sign_zone_unchecked' | 'ambiguous_sign_mark';
}

export type AmountRead =
  | { readonly kind: 'amount'; readonly amount: DisplayedAmount }
  | UnresolvedSignAmount;

export type SurvivingAmountEntry =
  | { readonly kind: 'amount'; readonly read: DisplayedAmount; readonly tokens: readonly SurvivingToken[] }
  | { readonly kind: 'unresolvedSign'; readonly unresolved: UnresolvedSignAmount; readonly tokens: readonly SurvivingToken[] };

function asSignedCents(n: number): SignedCents { return n as SignedCents; }
function asAmountId(page: number, tokenIndex: number): DisplayedAmountId { return `amt:${page}:${tokenIndex}` as DisplayedAmountId; }
function tokKey(page: number, tokenIndex: number): string { return `${page}:${tokenIndex}`; }
function freezeBBox(b: BBox): BBox { return Object.freeze({ x: b.x, y: b.y, w: b.w, h: b.h }); }

function freezeSignEvidence(sign: AmountSignEvidence): AmountSignEvidence {
  if (sign.kind === 'blankZone') return Object.freeze({ kind: 'blankZone', checkedZone: freezeBBox(sign.checkedZone) });
  if (sign.kind === 'uncheckedZone') return Object.freeze({ kind: 'uncheckedZone', zone: freezeBBox(sign.zone) });
  if (sign.kind === 'negative') {
    return Object.freeze({ kind: 'negative', style: sign.style, marks: Object.freeze([...sign.marks]) as readonly [string, ...string[]] });
  }
  return Object.freeze({ kind: 'positive', marks: Object.freeze([...sign.marks]) as readonly [string, ...string[]] });
}

function freezeDisplayedAmount(amt: DisplayedAmount): AmountRead {
  return Object.freeze({
    kind: 'amount',
    amount: Object.freeze({
      ...amt,
      sign: freezeSignEvidence(amt.sign),
      glyphs: Object.freeze([...amt.glyphs]) as readonly [string, ...string[]],
      bbox: freezeBBox(amt.bbox),
      coreBBox: freezeBBox(amt.coreBBox),
    }),
  });
}

/** Deeply clones and freezes any cached or external `AmountRead` so obligations never share mutable refs (P1-08). */
export function cloneAndFreezeAmountRead(ar: AmountRead): AmountRead {
  return ar.kind === 'amount' ? freezeDisplayedAmount(ar.amount) : freezeUnresolvedSign(ar);
}

function freezeUnresolvedSign(u: UnresolvedSignAmount): UnresolvedSignAmount {
  return Object.freeze({
    ...u,
    zone: freezeBBox(u.zone),
    bbox: freezeBBox(u.bbox),
    coreBBox: freezeBBox(u.coreBBox),
    glyphKeys: Object.freeze([...u.glyphKeys]) as readonly [string, ...string[]],
  });
}

function tokenSource(tok: PageToken): 'native' | 'widget' | 'ocr' {
  if (tok.provenance === 'ocr') return 'ocr';
  if (tok.provenance === 'annot') return 'widget';
  return 'native';
}

/**
 * Extracts immutable signed `AmountRead` entries for every monetary amount on a page.
 * Uses bounded contiguous fragment lexing, unified accounting-expression ownership,
 * shared `SIGN_GEOMETRY` raster zones, and explicit `blankZone` vs `uncheckedZone` provenance.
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
    const frags = lexLineMoneyFragments(line.tokens);
    const consumed = new Set<number>();

    for (let i = 0; i < frags.length; i += 1) {
      const frag = frags[i]!;
      if (isFragConsumed(frag, consumed)) continue;

      const resolved = resolveAccountingExpression(frags, i, consumed, page.ocrUsed, page.ruleSegments);
      if (resolved === null) continue;

      for (const gf of resolved.glyphFrags) {
        for (const t of gf.tokens) consumed.add(t.tokenIndex);
      }

      const tSize = fragSize(frag);
      const glyphTokens = resolved.glyphFrags.flatMap((gf) => gf.tokens);
      const leftmost = resolved.glyphFrags[0]!;
      const rightmost = resolved.glyphFrags[resolved.glyphFrags.length - 1]!;
      const leftIdx = frags.indexOf(leftmost) - 1;
      const leftNeighbor = leftIdx >= 0 ? frags[leftIdx] : undefined;
      const rightIdx = frags.indexOf(rightmost) + 1;
      const rightNeighbor = rightIdx < frags.length ? frags[rightIdx] : undefined;

      const leftIsCurrency =
        leftNeighbor !== undefined &&
        (leftNeighbor.norm === '$' || /^us\$?$/i.test(leftNeighbor.norm) || /^usd$/i.test(leftNeighbor.norm));
      const wideDollarLeft =
        leftIsCurrency &&
        leftmost.bbox.x - (leftNeighbor.bbox.x + leftNeighbor.bbox.w) <= SIGN_GEOMETRY.leftWideCurrencySignGap(tSize);
      const glyphIdxSet = new Set(glyphTokens.map((t) => t.tokenIndex));
      let anyLeftOverlapRight = leftNeighbor !== undefined ? leftNeighbor.bbox.x + leftNeighbor.bbox.w + 1.5 : 0;
      let anyRightOverlapLeft = rightNeighbor !== undefined ? rightNeighbor.bbox.x - 1.5 : page.width;
      const overlapsInkBand = (vt: PageToken, box: BBox): boolean =>
        Math.min(vt.y + vt.h, box.y + box.h * 0.85) - Math.max(vt.y, box.y + box.h * 0.15) > 0;
      for (const vt of visible) {
        if (glyphIdxSet.has(vt.tokenIndex)) continue;
        if (overlapsInkBand(vt, leftmost.bbox) && vt.x + vt.w <= leftmost.bbox.x + 1.5) {
          anyLeftOverlapRight = Math.max(anyLeftOverlapRight, vt.x + vt.w + 1.5);
        }
        if (overlapsInkBand(vt, rightmost.bbox) && vt.x >= rightmost.bbox.x + rightmost.bbox.w - 1.5) {
          anyRightOverlapLeft = Math.min(anyRightOverlapLeft, vt.x - 1.5);
        }
      }
      const cellX = enclosingCellX(frag.bbox, page.ruleSegments);
      const ruleLeftFloor = cellX.left !== undefined ? cellX.left + 1.5 : 0;
      const ruleRightCeil = cellX.right !== undefined ? cellX.right - 1.5 : page.width;
      const maxZoneW = cellX.enclosed ? Math.max(SIGN_GEOMETRY.leftRasterZoneWidth(tSize), leftmost.bbox.x - ruleLeftFloor) : SIGN_GEOMETRY.leftRasterZoneWidth(tSize);
      const minX = wideDollarLeft
        ? Math.max(ruleLeftFloor, leftNeighbor.bbox.x + leftNeighbor.bbox.w + 1.0, anyLeftOverlapRight)
        : Math.max(ruleLeftFloor, leftmost.bbox.x - maxZoneW, anyLeftOverlapRight);
      const signZone: BBox = {
        x: minX,
        y: leftmost.bbox.y,
        w: Math.max(0, leftmost.bbox.x - minX),
        h: leftmost.bbox.h,
      };
      const preDollarMinX = wideDollarLeft
        ? Math.max(ruleLeftFloor, leftNeighbor.bbox.x - SIGN_GEOMETRY.leftAmbiguousMinusGap(tSize))
        : 0;
      const preDollarZone: BBox | undefined =
        wideDollarLeft && leftNeighbor.bbox.x - preDollarMinX >= 3
          ? { x: preDollarMinX, y: leftNeighbor.bbox.y, w: leftNeighbor.bbox.x - preDollarMinX, h: leftNeighbor.bbox.h }
          : undefined;
      const innerDollarZone: BBox | undefined =
        leftmost !== frag && frag.bbox.x - (leftmost.bbox.x + leftmost.bbox.w) >= 3
          ? { x: leftmost.bbox.x + leftmost.bbox.w + 0.5, y: frag.bbox.y, w: Math.max(0, frag.bbox.x - (leftmost.bbox.x + leftmost.bbox.w) - 0.5), h: frag.bbox.h }
          : undefined;
      const trailX = rightmost.bbox.x + rightmost.bbox.w + 1.5;
      const maxTrailW = cellX.enclosed ? Math.max(SIGN_GEOMETRY.trailingRasterZoneWidth(tSize), ruleRightCeil - trailX) : SIGN_GEOMETRY.trailingRasterZoneWidth(tSize);
      const maxTrailRight = Math.min(page.width, ruleRightCeil, trailX + maxTrailW, anyRightOverlapLeft);
      const trailingSignZone: BBox | undefined =
        maxTrailRight - trailX >= 3 ? { x: trailX, y: rightmost.bbox.y, w: maxTrailRight - trailX, h: rightmost.bbox.h } : undefined;

      const glyphKeys = glyphTokens.map((t) => tokKey(page.pageIndex, t.tokenIndex)) as [string, ...string[]];
      const coreBBox = frag.bbox;
      const fullBBox = glyphTokens.length === 1 ? coreBBox : bboxUnion(glyphTokens.map(bboxFromToken));

      if (resolved.ambiguousSignMark) {
        reads.push(freezeUnresolvedSign({
          kind: 'unresolvedSign',
          page: page.pageIndex,
          magnitudeCents: resolved.parsed.magnitudeCents,
          zone: resolved.ambiguousZone ?? signZone,
          bbox: fullBBox,
          coreBBox,
          glyphKeys,
          reason: 'ambiguous_sign_mark',
        }));
        continue;
      }

      const unexplainedZone =
        resolved.signKind === 'none' && lumaCtx !== undefined
          ? hasUnexplainedSignInk(signZone, lumaCtx)
            ? signZone
            : preDollarZone !== undefined && hasUnexplainedSignInk(preDollarZone, lumaCtx)
              ? preDollarZone
              : innerDollarZone !== undefined && hasUnexplainedSignInk(innerDollarZone, lumaCtx)
              ? innerDollarZone
              : trailingSignZone !== undefined && hasUnexplainedSignInk(trailingSignZone, lumaCtx)
                ? trailingSignZone
                : undefined
          : undefined;
      if (unexplainedZone !== undefined) {
        reads.push(freezeUnresolvedSign({
          kind: 'unresolvedSign',
          page: page.pageIndex,
          magnitudeCents: resolved.parsed.magnitudeCents,
          zone: unexplainedZone,
          bbox: fullBBox,
          coreBBox,
          glyphKeys,
          reason: 'unexplained_sign_ink',
        }));
        continue;
      }

      const signedVal = resolved.signKind === 'negative' ? -resolved.parsed.magnitudeCents : resolved.parsed.magnitudeCents;
      const signMarks = resolved.signMarkTokenIndices.map((idx) => tokKey(page.pageIndex, idx));
      const sign: AmountSignEvidence =
        resolved.signKind === 'negative'
          ? { kind: 'negative', style: resolved.signStyle ?? 'minus', marks: signMarks as [string, ...string[]] }
          : resolved.signKind === 'positive'
            ? { kind: 'positive', marks: signMarks as [string, ...string[]] }
            : lumaCtx !== undefined
              ? { kind: 'blankZone', checkedZone: signZone }
              : { kind: 'uncheckedZone', zone: signZone };

      reads.push(freezeDisplayedAmount({
        id: asAmountId(page.pageIndex, frag.tokens[0]!.tokenIndex),
        page: page.pageIndex,
        cents: asSignedCents(signedVal),
        sign,
        glyphs: glyphKeys,
        bbox: fullBBox,
        coreBBox,
        text: buildCanonicalSignedText(resolved.parsed, resolved.signKind, resolved.signStyle, resolved.hasDetachedDollar),
        source: tokenSource(frag.tokens[0]!),
      }));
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
  ocrUsedOverride?: boolean,
  ruleSegments?: readonly RuleSegment[],
): readonly SurvivingAmountEntry[] {
  const byId = new Map(tokens.map((t) => [t.id, t]));
  const pageData: PageData = {
    pageIndex, width, height, rawCharCount: 0, isImageOnly: false,
    ocrUsed: ocrUsedOverride ?? tokens.some((t) => t.source === 'ocr'),
    ...(ruleSegments && ruleSegments.length > 0 ? { ruleSegments } : {}),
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
