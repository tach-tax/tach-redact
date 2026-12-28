import { bboxFromToken, bboxIntersects, bboxOverlapArea } from './geometry.ts';
import { classifyPageTokens } from './tokenClass.ts';
import type {
  ClassifiedToken,
  LedgerSummary,
  PageData,
  PageToken,
  RedactionSpan,
  ReviewItem,
  TokenDisposition,
} from './types.ts';

/**
 * Immutable token ledger:
 *  - Freezes `value` preservation obligations BEFORE any detector or burner runs.
 *  - Tracks Token x Class x Disposition (`kept` | `burned`) with strict conservation.
 *  - Emits zero-PII review items for `ambiguous` tokens (whether kept or burned) and
 *    dropped `value` obligations or unburned `identifier` tokens.
 */

export interface FrozenPreservationObligations {
  readonly classifiedByPage: ReadonlyMap<number, readonly ClassifiedToken[]>;
  /** Keys `${pageIndex}:${tokenIndex}` of every visible `value` token that MUST survive visibly. */
  readonly frozenValueKeys: ReadonlySet<string>;
  /** Keys `${pageIndex}:${tokenIndex}` of every visible `ambiguous` token. */
  readonly ambiguousKeys: ReadonlySet<string>;
  readonly valueTokens: readonly PageToken[];
}

export function tokenKey(page: number, tokenIndex: number): string {
  return `${page}:${tokenIndex}`;
}

/**
 * Classifies every visible page token via the geometry-free same-row classifier and freezes
 * all `value` preservation obligations immutably BEFORE detection or masking begins.
 */
export function freezePreservationObligations(
  pages: readonly PageData[],
  options: { readonly redactEin: boolean },
): FrozenPreservationObligations {
  const classifiedByPage = new Map<number, readonly ClassifiedToken[]>();
  const frozenValueKeys = new Set<string>();
  const ambiguousKeys = new Set<string>();
  const valueTokens: PageToken[] = [];

  for (const page of pages) {
    const classified = classifyPageTokens(page, options);
    classifiedByPage.set(page.pageIndex, classified);
    const byIdx = new Map<number, PageToken>();
    for (const tok of page.tokens) byIdx.set(tok.tokenIndex, tok);

    for (const entry of classified) {
      const key = tokenKey(entry.page, entry.tokenIndex);
      if (entry.tokenClass === 'value') {
        frozenValueKeys.add(key);
        const tok = byIdx.get(entry.tokenIndex);
        if (tok !== undefined) valueTokens.push(tok);
      } else if (entry.tokenClass === 'ambiguous') {
        ambiguousKeys.add(key);
      }
    }
  }

  return Object.freeze({
    classifiedByPage,
    frozenValueKeys,
    ambiguousKeys,
    valueTokens: Object.freeze(valueTokens),
  });
}

/**
 * Computes which visible tokens were burned by the final redaction spans or visually occluded.
 */
export function collectBurnedTokenKeys(
  pages: readonly PageData[],
  finalSpans: readonly RedactionSpan[],
  visuallyOccludedTokens?: ReadonlySet<PageToken>,
): ReadonlySet<string> {
  const burned = new Set<string>();
  const spansByPage = new Map<number, RedactionSpan[]>();
  for (const s of finalSpans) {
    const list = spansByPage.get(s.page);
    if (list !== undefined) list.push(s);
    else spansByPage.set(s.page, [s]);
    for (const idx of s.tokenIndices) {
      burned.add(tokenKey(s.page, idx));
    }
  }

  if (visuallyOccludedTokens !== undefined) {
    for (const tok of visuallyOccludedTokens) {
      burned.add(tokenKey(tok.page, tok.tokenIndex));
    }
  }

  for (const page of pages) {
    const pageSpans = spansByPage.get(page.pageIndex);
    if (pageSpans === undefined || pageSpans.length === 0) continue;
    for (const tok of page.tokens) {
      const key = tokenKey(page.pageIndex, tok.tokenIndex);
      if (burned.has(key)) continue;
      const tb = bboxFromToken(tok);
      const area = Math.max(1, tb.w * tb.h);
      for (const span of pageSpans) {
        if (span.tokenIndices.length === 0 && bboxIntersects(tb, span.bbox, 0)) {
          if (bboxOverlapArea(tb, span.bbox) / area >= 0.25) {
            burned.add(key);
            break;
          }
        }
      }
    }
  }
  return burned;
}

/**
 * Reconciles every visible classified token against its final disposition (`kept` | `burned`),
 * verifies strict token conservation, and builds the zero-PII review item list.
 */
export function reconcileLedger(
  obligations: FrozenPreservationObligations,
  burnedKeys: ReadonlySet<string>,
): LedgerSummary {
  let totalVisibleTokens = 0;
  let valueCount = 0;
  let valueKept = 0;
  let valueBurned = 0;
  let identifierCount = 0;
  let identifierBurned = 0;
  let identifierKept = 0;
  let structuralCount = 0;
  let ambiguousCount = 0;
  let ambiguousKept = 0;
  let ambiguousBurned = 0;
  const reviewItems: ReviewItem[] = [];

  for (const entries of obligations.classifiedByPage.values()) {
    for (const entry of entries) {
      totalVisibleTokens += 1;
      const disposition: TokenDisposition = burnedKeys.has(tokenKey(entry.page, entry.tokenIndex))
        ? 'burned'
        : 'kept';

      if (entry.tokenClass === 'value') {
        valueCount += 1;
        if (disposition === 'kept') {
          valueKept += 1;
        } else {
          valueBurned += 1;
          reviewItems.push({
            page: entry.page,
            tokenIndex: entry.tokenIndex,
            tokenClass: 'value',
            disposition,
            reason: entry.reason,
          });
        }
      } else if (entry.tokenClass === 'identifier') {
        identifierCount += 1;
        if (disposition === 'burned') {
          identifierBurned += 1;
        } else {
          identifierKept += 1;
          reviewItems.push({
            page: entry.page,
            tokenIndex: entry.tokenIndex,
            tokenClass: 'identifier',
            disposition,
            reason: entry.reason,
          });
        }
      } else if (entry.tokenClass === 'structural') {
        structuralCount += 1;
      } else {
        ambiguousCount += 1;
        if (disposition === 'kept') ambiguousKept += 1;
        else ambiguousBurned += 1;
        reviewItems.push({
          page: entry.page,
          tokenIndex: entry.tokenIndex,
          tokenClass: 'ambiguous',
          disposition,
          reason: entry.reason,
        });
      }
    }
  }

  // Strict conservation invariant: every visible token accounted for exactly once.
  const accounted =
    valueKept + valueBurned + identifierBurned + identifierKept + structuralCount + ambiguousKept + ambiguousBurned;
  if (accounted !== totalVisibleTokens || valueKept + valueBurned !== valueCount ||
      identifierBurned + identifierKept !== identifierCount || ambiguousKept + ambiguousBurned !== ambiguousCount) {
    throw new Error('Internal ledger conservation invariant violated.');
  }

  return {
    totalVisibleTokens,
    valueCount,
    valueKept,
    valueBurned,
    identifierCount,
    identifierBurned,
    identifierKept,
    structuralCount,
    ambiguousCount,
    ambiguousKept,
    ambiguousBurned,
    reviewItems,
  };
}
